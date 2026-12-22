/**
 * 账号池：同站点多账号粘性复用 + 失败切换（默认开启，可用 ACCOUNT_POOL=0 关闭）。
 *
 * 为什么需要：
 *   同一站点下常常登录了多个账号（例如 5 个国内、2 个国际）。
 *   过去每次请求要么用「当前账号」、要么用 X-Account 手工指定，切换靠人工。
 *   模型合并后下游只认模型 id，账号层应该由网关按站点自动挑选与切换。
 *
 * 挑选策略（保守、可预期）：
 *   1. X-Account 显式指定 → 只用该账号，绝不池化/不切换（保留人工覆盖）。
 *   2. 控制台策略（data/pool.json，可热切换，无需重启）：
 *      - sticky「粘性账号」（默认）：自动选定一个账号后持续复用，仅在该账号失败/受限/
 *        额度耗尽时才推进到下一个并继续粘住；适合需要稳定上游 prompt cache 的长会话。
 *      - prefer「优先消耗」：所选账号所属站点先尝试该账号，用完/失败时回落到同站点其它账号；
 *      - single「仅使用」：所选账号所属站点只调用该账号，不轮换、不切号。
 *      prefer / single 只作用于所选账号所属站点；其它站点始终用 sticky。
 *      旧配置 mode=pool 作为兼容别名静默迁移到 sticky。
 *   3. 候选 = 同站点账号；优先排除 status=expired 的账号（若同站点全是 expired 再用全部）。
 *   4. 跳过正在冷却（近期额度/限流失败）或余额缓存显示已用尽（left<=0）的账号；
 *      若健康的都被过滤光，再退回基础名单。
 *   5. sticky 不逐请求推进游标，而是把选中的账号按站点记在 pool.json，后续请求固定用它，
 *      直到该账号额度耗尽/被冷却或调用失败才顺序切换到下一个。
 *   6. 请求失败时按错误类型决定是否换下一个账号重试（见 isPoolRetryable）；
 *      额度类失败会把账号放进冷却期（默认 60s）并作废余额缓存。
 *
 * 说明：积分余额来自控制台/签到等已有查询的缓存（CreditsService.peek），
 * 不会为了挑账号在每次请求前额外打一次计费接口。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DEFAULT_SITE_ID } from './sites.mjs';

const POOL_MODES = ['sticky', 'prefer', 'single'];
const PIN_MODES = new Set(['prefer', 'single']); // 需要控制台指定账号的模式
const DEFAULT_MODE = 'sticky';
const MODE_ALIASES = { pool: DEFAULT_MODE }; // 旧配置兼容：逐请求轮询已移除，静默迁移到 sticky

/**
 * 自动选号的排序策略（只影响 sticky 的首次选定与失败切换顺序）：
 *   list     —— 列表顺序（accounts.json 创建时间升序，兼容旧行为）
 *   credits  —— 剩余积分多的优先
 *   expiring —— 积分最早到期的优先（同档按剩余积分降序）
 *   smart    —— 推荐：优先消耗「30 天内到期且剩余 ≥ 100 credit」的账号，
 *                按到期时间升序；尾量账号与无到期数据的账号靠后，兼顾不浪费与少切号
 */
const POOL_ORDERS = ['list', 'credits', 'expiring', 'smart'];
const DEFAULT_ORDER = 'list';
const ORDER_LABELS = {
  list: '列表顺序',
  credits: '积分多优先',
  expiring: '即将过期优先',
  smart: '过期优先+余额兜底',
};
const SMART_MIN_LEFT = 100;
const EXPIRY_DAYS = 30;
const WARM_INTERVAL_MS = 5 * 60_000;

export function siteIdOfAccount(acc) {
  return String(acc?.site || DEFAULT_SITE_ID).trim().toLowerCase() || DEFAULT_SITE_ID;
}

/**
 * 这个错误换同站点另一个账号重试是否有意义？
 *   - 是：鉴权过期、401/403/429/5xx、额度/积分不足、限流风控、账号未开通该模型路由
 *   - 否：渠道内容校验 11128、客户端主动断开、参数非法（10001 / 空 messages 等）
 */
export function isPoolRetryable(err) {
  if (!err) return false;
  if (err.code === 'CHANNEL_BLOCKED' || err.code === 'NO_SITE_ACCOUNT' || err.code === 'NO_ACCOUNT') return false;
  if (err.code === 'ABORT_ERR' || err.name === 'AbortError') return false;

  const msg = String(err.message || '');
  if (/客户端已断开|aborted/i.test(msg)) return false;

  if (err.name === 'AuthExpiredError' || err.code === 'AUTH_EXPIRED') return true;

  const us = Number(err.upstreamStatus);
  if (us === 401 || us === 403 || us === 429 || us >= 500) return true;

  const st = Number(err.status);
  if (st === 401 || st === 403 || st === 429 || st === 408 || st >= 500) return true;

  // 额度 / 积分 / 限流风控：上游常见为中文或英文短语
  if (/额度|余额|积分|配额|频率限制|超出频率|frequency limit|usage exceeds|quota|insufficient|not enough|too many requests|rate.?limit|风控|繁忙|频繁|limit reached|limit exceeded|credit.*(?:不足|用完|exhaust|insufficient|zero)|no credit/i.test(msg)) return true;

  // 账号未开通 / 未配置该模型路由：同站点其它账号可能可用
  if (/service info not found|route config not found|model.*not found|无权限|forbidden/i.test(msg)) return true;

  return false;
}

export class AccountPool {
  constructor({ store, credits, logger, enabled = true, cooldownMs = 60_000, file = null, syncCurrent = null } = {}) {
    this.store = store;
    this.credits = credits;
    this.logger = logger;
    this.enabled = enabled !== false;
    this.cooldownMs = Math.max(5_000, Number(cooldownMs) || 60_000);
    this.file = file || null;
    this.syncCurrent = typeof syncCurrent === 'function' ? syncCurrent : null;
    this.cursors = new Map();       // siteId -> 候选起点（首次选定与失败切换时用）
    this.coolingUntil = new Map();  // accountId -> 冷却截止时间戳
    this.sticky = new Map();        // siteId -> 当前粘住的 accountId
    this.expiryIndex = new Map();   // accountId -> { earliestExpireAt, totalLeft }
    this.expiryFetchedAt = 0;
    this.warming = null;
    const saved = this.#loadSettings();
    this.mode = saved.mode;
    this.accountId = saved.accountId;
    this.order = saved.order;
    this.sticky = saved.sticky;
  }

  isEnabled() {
    return this.enabled;
  }

  #loadSettings() {
    const fallback = { mode: DEFAULT_MODE, accountId: null, order: DEFAULT_ORDER, sticky: new Map() };
    if (!this.file) return fallback;
    try {
      if (!existsSync(this.file)) return fallback;
      const raw = JSON.parse(readFileSync(this.file, 'utf-8'));
      const requested = String(raw?.mode || DEFAULT_MODE).trim().toLowerCase();
      const mode = POOL_MODES.includes(requested) ? requested : (MODE_ALIASES[requested] || DEFAULT_MODE);
      const accountId = raw?.accountId ? String(raw.accountId) : null;
      const order = POOL_ORDERS.includes(String(raw?.order || '')) ? String(raw.order) : DEFAULT_ORDER;
      if (PIN_MODES.has(mode) && !accountId) return fallback;
      const sticky = new Map();
      if (raw?.sticky && typeof raw.sticky === 'object') {
        for (const [site, id] of Object.entries(raw.sticky)) {
          if (id) sticky.set(String(site), String(id));
        }
      }
      return { mode, accountId: PIN_MODES.has(mode) ? accountId : null, order, sticky };
    } catch (e) {
      this.logger?.warn?.(`读取账号池设置失败（按默认粘性账号运行）：${e.message}`);
      return fallback;
    }
  }

  #saveSettings() {
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify({
        version: 1,
        mode: this.mode,
        accountId: this.accountId,
        order: this.order,
        sticky: Object.fromEntries(this.sticky),
        updatedAt: Date.now(),
      }, null, 2), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch (e) {
      this.logger?.warn?.(`保存账号池设置失败：${e.message}`);
    }
  }

  /**
   * 预热排序所需数据：expiring / smart 用 30 天到期明细（同时会填充全部账号余额缓存），
   * credits 用余额缓存。5 分钟内只打一次，不随每个请求触发上游计费接口。
   */
  async warm({ force = false } = {}) {
    if (this.order === 'list' || !this.credits) return;
    if (!force && this.expiryFetchedAt && Date.now() - this.expiryFetchedAt < WARM_INTERVAL_MS) return;
    if (this.warming) return this.warming;
    this.warming = (async () => {
      try {
        const r = await this.credits.expiring({ days: EXPIRY_DAYS, force });
        this.noteExpiry(r);
        this.expiryFetchedAt = Date.now();
      } catch (e) {
        this.logger?.warn?.(`账号池预热积分/到期数据失败（暂用现有缓存）：${e.message}`);
      } finally {
        this.warming = null;
      }
    })();
    return this.warming;
  }

  /** 复用控制台/巡检已有的到期查询结果，避免重复打上游 */
  noteExpiry(result) {
    if (!result?.accounts) return;
    for (const a of result.accounts) {
      if (!a?.id || !a.earliestExpireAt) continue;
      this.expiryIndex.set(a.id, { earliestExpireAt: a.earliestExpireAt, totalLeft: a.totalLeft || 0 });
    }
  }

  /**
   * 控制台切换调用策略（热生效，只影响之后的新请求）。
   * @param {{ mode?: string, order?: string, accountId?: string|null }} opts
   * @returns {Promise<object>} 最新 status()
   */
  async updateSettings({ mode, order, accountId } = {}) {
    const requested = String(mode ?? DEFAULT_MODE).trim().toLowerCase();
    const nextMode = POOL_MODES.includes(requested) ? requested : MODE_ALIASES[requested];
    if (!nextMode) {
      const err = new Error(`未知的账号策略 mode=${mode}，可选 sticky / prefer / single`);
      err.status = 400;
      throw err;
    }
    const requestedOrder = String(order ?? this.order).trim().toLowerCase();
    if (!POOL_ORDERS.includes(requestedOrder)) {
      const err = new Error(`未知的选号排序 order=${order}，可选 ${POOL_ORDERS.join(' / ')}`);
      err.status = 400;
      throw err;
    }
    let nextId = null;
    if (PIN_MODES.has(nextMode)) {
      const ref = String(accountId ?? '').trim();
      if (!ref) {
        const err = new Error('请选择要指定使用的账号');
        err.status = 400;
        throw err;
      }
      const acc = this.store?.resolve?.(ref);
      if (!acc) {
        const err = new Error(`账号 ${ref} 不存在`);
        err.status = 404;
        throw err;
      }
      nextId = acc.id;
    }
    const orderChanged = requestedOrder !== this.order;
    const changed = nextMode !== this.mode || nextId !== this.accountId || orderChanged;
    this.mode = nextMode;
    this.accountId = nextId;
    this.order = requestedOrder;
    // 排序策略切换后清掉旧粘性账号，让新排序立即生效（下次请求按新顺序选定并粘住）
    if (orderChanged) this.sticky.clear();
    if (changed) {
      this.#saveSettings();
      if (nextMode === 'sticky') {
        this.logger?.info?.(
          `账号池策略：已切到「粘性账号」——按「${ORDER_LABELS[this.order]}」排序，失败/受限才切换`,
        );
      } else {
        const acc = this.store?.get?.(nextId);
        this.logger?.info?.(
          `账号池策略：${nextMode === 'prefer' ? '优先消耗' : '仅使用'}账号「${acc?.label || nextId}」（站点 ${siteIdOfAccount(acc)}），其它站点按「${ORDER_LABELS[this.order]}」`,
        );
      }
    }
    if (this.order !== 'list') await this.warm({ force: orderChanged });
    return this.status();
  }

  /**
   * 控制台「设为当前」在 sticky 模式下的联动：把该账号设为所属站点的粘性账号，
   * 让它成为该站点后续请求的实际调用账号；失败/受限时仍按 sticky 规则自动切换。
   * 仅池开启且策略为 sticky 时生效，其它策略返回 false（不改 sticky 映射）。
   * 同时清掉它的冷却与余额缓存——手动指定视为用户明确要尝试它；若实际不可用，
   * 调用失败后会重新冷却并按 sticky 规则切走。
   * @returns {boolean} 是否已将该账号写入 sticky 映射
   */
  setSticky(accountId) {
    if (!this.enabled || this.mode !== 'sticky') return false;
    const acc = this.store?.get?.(accountId);
    if (!acc) return false;
    const siteId = siteIdOfAccount(acc);
    const changed = this.sticky.get(siteId) !== acc.id;
    if (changed) {
      this.sticky.set(siteId, acc.id);
      this.#saveSettings();
    }
    this.coolingUntil.delete(acc.id);
    this.credits?.invalidate?.(acc.id);
    if (changed) this.logger?.info?.(`账号池[${siteId}] 粘性账号手动设为「${acc.label}」`);
    return true;
  }

  /** 当前站点命中的指定账号；未配置、已删除或属于其它站点时返回 null */
  #pinFor(siteId) {
    if (!PIN_MODES.has(this.mode) || !this.accountId) return null;
    const acc = this.store?.get?.(this.accountId) || null;
    if (!acc || siteIdOfAccount(acc) !== siteId) return null;
    return acc;
  }

  #siteAccounts(siteId) {
    let all = [];
    try { all = this.store?.all?.() || []; } catch { all = []; }
    return all.filter((a) => siteIdOfAccount(a) === siteId);
  }

  /**
   * 让「当前账号」跟随实际调用账号（sticky 选中的那个），使界面、模型目录站点的
   * 「当前」语义与实际调用一致。仅当 id 真的变化时才触发回调，避免每请求落盘/刷目录。
   */
  #followSticky(account) {
    if (!account || !this.syncCurrent) return;
    const cur = this.store?.current?.();
    if (cur && cur.id === account.id) return;
    this.syncCurrent(account);
  }

  #cooling(a) {
    return (this.coolingUntil.get(a.id) || 0) > Date.now();
  }

  #knownDepleted(a) {
    const b = this.credits?.peek?.(a.id);
    if (!b || !b.ok) return false;
    if (b.unlimited || b.total === -1) return false;
    return typeof b.left === 'number' && b.left <= 0;
  }

  /** 账号余额缓存（只读取内存，不发请求） */
  #leftOf(a) {
    const b = this.credits?.peek?.(a.id);
    if (!b || !b.ok) return null;
    if (b.unlimited || b.total === -1) return Number.MAX_SAFE_INTEGER;
    return typeof b.left === 'number' ? b.left : null;
  }

  /** 到期索引（30 天内最早到期的资源包时间；0 = 暂无数据） */
  #expiryOf(a) {
    return Number(this.expiryIndex.get(a.id)?.earliestExpireAt || 0);
  }

  /**
   * 按当前选号 order 排序（同档保持列表顺序，排序稳定）。
   * 无缓存数据的账号排在「有数据」的后面，避免把未知账号误判成最优。
   */
  #sortByOrder(accounts) {
    if (this.order === 'list') return accounts;
    const indexed = accounts.map((a, i) => ({ a, i, left: this.#leftOf(a), exp: this.#expiryOf(a) }));
    const byLeftDesc = (x, y) => (y.left ?? -1) - (x.left ?? -1) || x.i - y.i;
    const tier = (x) => {
      if (this.order === 'smart') {
        if (x.exp && (x.left === null || x.left >= SMART_MIN_LEFT)) return 0;
        if (x.exp) return 1;
        return 2;
      }
      return 0;
    };
    indexed.sort((x, y) => {
      const tx = tier(x), ty = tier(y);
      if (tx !== ty) return tx - ty;
      if (this.order === 'credits') {
        if (x.left === null && y.left !== null) return 1;
        if (y.left === null && x.left !== null) return -1;
        return byLeftDesc(x, y);
      }
      // expiring / smart：最早到期优先，同档按剩余积分降序
      if (x.exp && y.exp && x.exp !== y.exp) return x.exp - y.exp;
      if (x.exp && !y.exp) return -1;
      if (!x.exp && y.exp) return 1;
      return byLeftDesc(x, y);
    });
    return indexed.map((x) => x.a);
  }

  /**
   * 站点候选分层：health 账号作为主候选，冷却/余额为 0 的放到最后兜底。
   * plan 与 sticky 失败切换共用，保证两处挑出来的"下一个"顺序一致。
   */
  #orderedCandidates(siteId) {
    const all = this.#siteAccounts(siteId);
    const active = all.filter((a) => a.status !== 'expired');
    const base = this.#sortByOrder(active.length ? active : all);
    const healthy = base.filter((a) => !this.#cooling(a) && !this.#knownDepleted(a));
    let primary = healthy;
    if (!primary.length) primary = base.filter((a) => !this.#cooling(a));
    if (!primary.length) primary = base;
    const rest = base.filter((a) => !primary.includes(a));
    return { base, primary, rest };
  }

  /**
   * 从 anchor 之后开始的候选顺序；anchor 自身挪到末尾兜底。
   * plan 的 failover 尾巴与 fail 里的 sticky 推进都用它，保证
   * "本次请求切到的账号" 与 "下次请求粘住的账号" 是同一个。
   */
  #orderedFrom(siteId, anchorId) {
    const { primary, rest } = this.#orderedCandidates(siteId);
    const ordered = [...primary, ...rest];
    const idx = anchorId ? ordered.findIndex((a) => a.id === anchorId) : -1;
    if (idx < 0) return ordered;
    return [...ordered.slice(idx + 1), ...ordered.slice(0, idx), ordered[idx]];
  }

  /**
   * 为一次请求生成候选账号顺序。
   * @param {object} opts
   * @param {string} opts.siteId
   * @param {object|null} [opts.explicitAccount] X-Account 显式指定的账号（优先级最高，不池化）
   * @returns {{accounts: object[], pooled: boolean, pinMode: string|null}}
   */
  plan({ siteId, explicitAccount = null } = {}) {
    if (explicitAccount) return { accounts: [explicitAccount], pooled: false, pinMode: null };

    const all = this.#siteAccounts(siteId);
    if (!all.length) return { accounts: [], pooled: false, pinMode: null };

    if (!this.enabled) {
      // 关闭池化：保持旧语义——当前账号属于该站点就用当前，否则退回第一个可用账号。
      const cur = this.store?.current?.();
      if (cur && siteIdOfAccount(cur) === siteId) return { accounts: [cur], pooled: false, pinMode: null };
      const one = all.find((a) => a.status !== 'expired') || all[0];
      return { accounts: [one], pooled: false, pinMode: null };
    }

    const pin = this.#pinFor(siteId);
    // 仅使用指定账号：严格只用它（不轮换、不切号），即使它已过期/冷却也按用户选择尝试。
    if (pin && this.mode === 'single') {
      return { accounts: [pin], pooled: false, pinMode: 'single' };
    }

    const { base, primary, rest } = this.#orderedCandidates(siteId);

    // 优先消耗指定账号：只要它当前健康就置顶；其它账号保持原有顺序作为回落。
    // 不推进轮询游标——等它用完/失败被跳过时，从原来的游标继续。
    if (pin && this.mode === 'prefer' && pin.status !== 'expired' && primary.includes(pin)) {
      const others = primary.filter((a) => a.id !== pin.id);
      const n = others.length;
      const start = n ? (this.cursors.get(siteId) || 0) % n : 0;
      const orderedOthers = [...others.slice(start), ...others.slice(0, start)];
      const rest = base.filter((a) => a.id !== pin.id && !orderedOthers.includes(a));
      const tail = [...orderedOthers, ...rest];
      return { accounts: [pin, ...tail], pooled: tail.length > 0, pinMode: 'prefer' };
    }

    // 粘性账号（默认且唯一的自动策略）：每个站点固定一个账号，健康时一直复用
    // （不逐请求推进游标），直到该账号失败/受限被冷却（或余额耗尽/过期）才顺序切换。
    // 切换后把新 id 写回 pool.json，重启进程仍保持同一账号，缓存命中最稳定。
    const stuckId = this.sticky.get(siteId);
    const stuck = stuckId ? primary.find((a) => a.id === stuckId) : null;
    if (stuck) {
      this.#followSticky(stuck);
      const others = this.#orderedFrom(siteId, stuck.id).filter((a) => a.id !== stuck.id);
      return { accounts: [stuck, ...others], pooled: others.length > 0, pinMode: 'sticky' };
    }
    // 未粘住 / 原账号已不健康：按候选顺序选下一个并粘住。
    const n = primary.length;
    const start = n ? (this.cursors.get(siteId) || 0) % n : 0;
    const chosen = n ? primary[start] : null;
    if (n) this.cursors.set(siteId, (start + 1) % n);
    if (chosen && this.sticky.get(siteId) !== chosen.id) {
      this.sticky.set(siteId, chosen.id);
      this.#saveSettings();
    }
    if (chosen) this.#followSticky(chosen);
    const others = this.#orderedFrom(siteId, chosen?.id).filter((a) => a.id !== chosen?.id);
    return { accounts: chosen ? [chosen, ...others] : [], pooled: others.length > 0, pinMode: chosen ? 'sticky' : null };
  }

  /** 成功后清掉该账号的冷却标记（若之前被冷却过） */
  success(accountId) {
    if (!accountId) return;
    if (this.coolingUntil.delete(accountId)) {
      this.logger?.info?.(`账号池：账号 ${String(accountId).slice(0, 8)} 请求成功，移出冷却`);
    }
  }

  /**
   * 失败处理：只有额度/积分不足或 429 这类「这个账号暂时不能用」的错误才进冷却，
   * 并作废余额缓存，让后续挑选跳过它；其它错误交给账号状态/鉴权层管理。
   */
  fail(accountId, err) {
    if (!accountId) return;

    const msg = String(err?.message || '');
    const quotaish = /额度|余额|积分|配额|频率限制|超出频率|frequency limit|usage exceeds|quota|insufficient|not enough|too many requests|rate.?limit|风控|limit reached|limit exceeded|credit.*(?:不足|用完|exhaust|insufficient|zero)|no credit/i.test(msg)
      || err?.upstreamStatus === 429 || err?.upstreamStatus === 402;
    if (quotaish) {
      this.coolingUntil.set(accountId, Date.now() + this.cooldownMs);
      this.credits?.invalidate?.(accountId);
      this.logger?.warn?.(`账号池：账号 ${String(accountId).slice(0, 8)} 疑似额度耗尽/受限，冷却 ${Math.round(this.cooldownMs / 1000)}s`);
    }

    // sticky：失败就永久推进粘性账号到下一个健康账号，而不是等冷却结束又回到原账号。
    // 关键：先写入上面的冷却，再从"当前健康且非失败账号"里挑，否则同一请求内
    // A 失败→粘住 B、B 接着失败→又粘回 A，会在两个受限账号间来回横跳。
    // 没有健康候选时保持当前粘住不变，由下一次 plan() 重新挑选。
    const acc = this.store?.get?.(accountId);
    if (acc) {
      const siteId = siteIdOfAccount(acc);
      if (this.sticky.get(siteId) === accountId) {
        const healthy = this.#siteAccounts(siteId).filter(
          (a) => a.id !== accountId && a.status !== 'expired' && !this.#cooling(a) && !this.#knownDepleted(a),
        );
        const order = this.#orderedFrom(siteId, accountId);
        const next = order.find((a) => healthy.some((h) => h.id === a.id));
        if (next) {
          this.sticky.set(siteId, next.id);
          this.logger?.info?.(`账号池[${siteId}] 粘性账号「${acc.label}」调用失败，切换并粘住「${next.label}」`);
          this.#saveSettings();
          this.#followSticky(next);
        } else {
          this.logger?.warn?.(`账号池[${siteId}] 粘性账号「${acc.label}」失败，暂无其它健康账号，保持粘住等待恢复`);
        }
      }
    }
  }

  /** 供状态/排查的摘要 */
  status() {
    const now = Date.now();
    const cooling = [];
    for (const [id, until] of this.coolingUntil) {
      if (until > now) cooling.push({ id, secondsLeft: Math.round((until - now) / 1000) });
    }
    const mode = POOL_MODES.includes(this.mode) ? this.mode : DEFAULT_MODE;
    const pinned = PIN_MODES.has(mode) && this.accountId ? (this.store?.get?.(this.accountId) || null) : null;
    const missing = PIN_MODES.has(mode) && !pinned;
    const stickyAccounts = {};
    for (const [site, id] of this.sticky) {
      const acc = this.store?.get?.(id);
      if (acc) stickyAccounts[site] = { id, label: acc.label, site };
    }
    return {
      enabled: this.enabled,
      cooldownMs: this.cooldownMs,
      mode,
      order: this.order,
      orderLabel: ORDER_LABELS[this.order] || ORDER_LABELS[DEFAULT_ORDER],
      orders: POOL_ORDERS.map((id) => ({ id, label: ORDER_LABELS[id] })),
      expiryIndexAt: this.expiryFetchedAt || null,
      expiryIndexSize: this.expiryIndex.size,
      accountId: PIN_MODES.has(mode) ? this.accountId : null,
      accountLabel: pinned?.label || '',
      accountSite: pinned ? siteIdOfAccount(pinned) : '',
      missing,
      // 实际生效策略：关闭池化时 off；prefer/single 账号被删时自动回落 sticky
      effectiveMode: !this.enabled ? 'off' : (missing ? DEFAULT_MODE : mode),
      stickyAccounts,
      cursors: Object.fromEntries(this.cursors),
      cooling,
    };
  }
}
