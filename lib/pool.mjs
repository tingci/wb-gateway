/**
 * 账号池：同站点多账号自动轮换 + 失败切换（默认开启，可用 ACCOUNT_POOL=0 关闭）。
 *
 * 为什么需要：
 *   同一站点下常常登录了多个账号（例如 5 个国内、2 个国际）。
 *   过去每次请求要么用「当前账号」、要么用 X-Account 手工指定，切换靠人工。
 *   模型合并后下游只认模型 id，账号层应该由网关按站点自动挑选与切换。
 *
 * 挑选策略（保守、可预期）：
 *   1. X-Account 显式指定 → 只用该账号，绝不池化/不切换（保留人工覆盖）。
 *   2. 控制台策略（data/pool.json，可热切换，无需重启）：
 *      - pool（默认）：同站点账号轮询，失败自动切换；
 *      - prefer「优先消耗」：所选账号所属站点先尝试该账号，用完/失败时回落到同站点号池；
 *      - single「仅使用」：所选账号所属站点只调用该账号，不轮换、不切号。
 *      策略只作用于所选账号所属站点；其它站点继续按默认号池运行。
 *   3. 候选 = 同站点账号；优先排除 status=expired 的账号（若同站点全是 expired 再用全部）。
 *   4. 跳过正在冷却（近期额度/限流失败）或余额缓存显示已用尽（left<=0）的账号；
 *      若健康的都被过滤光，再退回基础名单。
 *   5. 在候选列表上做轮询（round-robin），逐请求均衡使用各账号积分。
 *   6. 请求失败时按错误类型决定是否换下一个账号重试（见 isPoolRetryable）；
 *      额度类失败会把账号放进冷却期（默认 60s）并作废余额缓存。
 *
 * 说明：积分余额来自控制台/签到等已有查询的缓存（CreditsService.peek），
 * 不会为了挑账号在每次请求前额外打一次计费接口。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DEFAULT_SITE_ID } from './sites.mjs';

const POOL_MODES = ['pool', 'prefer', 'single'];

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
  if (/额度|余额|积分|配额|quota|insufficient|not enough|too many requests|rate.?limit|风控|繁忙|频繁|limit reached|limit exceeded|credit.*(?:不足|用完|exhaust|insufficient|zero)|no credit/i.test(msg)) return true;

  // 账号未开通 / 未配置该模型路由：同站点其它账号可能可用
  if (/service info not found|route config not found|model.*not found|无权限|forbidden/i.test(msg)) return true;

  return false;
}

export class AccountPool {
  constructor({ store, credits, logger, enabled = true, cooldownMs = 60_000, file = null } = {}) {
    this.store = store;
    this.credits = credits;
    this.logger = logger;
    this.enabled = enabled !== false;
    this.cooldownMs = Math.max(5_000, Number(cooldownMs) || 60_000);
    this.file = file || null;
    this.cursors = new Map();       // siteId -> 下一个轮询起点
    this.coolingUntil = new Map();  // accountId -> 冷却截止时间戳
    const saved = this.#loadSettings();
    this.mode = saved.mode;
    this.accountId = saved.accountId;
  }

  isEnabled() {
    return this.enabled;
  }

  #loadSettings() {
    const fallback = { mode: 'pool', accountId: null };
    if (!this.file) return fallback;
    try {
      if (!existsSync(this.file)) return fallback;
      const raw = JSON.parse(readFileSync(this.file, 'utf-8'));
      const mode = POOL_MODES.includes(raw?.mode) ? raw.mode : 'pool';
      const accountId = raw?.accountId ? String(raw.accountId) : null;
      if (mode !== 'pool' && !accountId) return fallback;
      return { mode, accountId: mode === 'pool' ? null : accountId };
    } catch (e) {
      this.logger?.warn?.(`读取账号池设置失败（按默认号池运行）：${e.message}`);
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
        updatedAt: Date.now(),
      }, null, 2), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch (e) {
      this.logger?.warn?.(`保存账号池设置失败：${e.message}`);
    }
  }

  /**
   * 控制台切换调用策略（热生效，只影响之后的新请求）。
   * @param {{ mode?: string, accountId?: string|null }} opts
   * @returns {object} 最新 status()
   */
  updateSettings({ mode, accountId } = {}) {
    const nextMode = String(mode ?? 'pool').trim().toLowerCase();
    if (!POOL_MODES.includes(nextMode)) {
      const err = new Error(`未知的账号策略 mode=${mode}，可选 pool / prefer / single`);
      err.status = 400;
      throw err;
    }
    let nextId = null;
    if (nextMode !== 'pool') {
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
    const changed = nextMode !== this.mode || nextId !== this.accountId;
    this.mode = nextMode;
    this.accountId = nextId;
    if (changed) {
      this.#saveSettings();
      if (nextMode === 'pool') {
        this.logger?.info?.('账号池策略：已切回「同站点号池轮询」');
      } else {
        const acc = this.store?.get?.(nextId);
        this.logger?.info?.(
          `账号池策略：${nextMode === 'prefer' ? '优先消耗' : '仅使用'}账号「${acc?.label || nextId}」（站点 ${siteIdOfAccount(acc)}）`,
        );
      }
    }
    return this.status();
  }

  /** 当前站点命中的指定账号；未配置、已删除或属于其它站点时返回 null */
  #pinFor(siteId) {
    if (this.mode === 'pool' || !this.accountId) return null;
    const acc = this.store?.get?.(this.accountId) || null;
    if (!acc || siteIdOfAccount(acc) !== siteId) return null;
    return acc;
  }

  #siteAccounts(siteId) {
    let all = [];
    try { all = this.store?.all?.() || []; } catch { all = []; }
    return all.filter((a) => siteIdOfAccount(a) === siteId);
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

    const active = all.filter((a) => a.status !== 'expired');
    const base = active.length ? active : all;
    const healthy = base.filter((a) => !this.#cooling(a) && !this.#knownDepleted(a));

    let primary = healthy;
    if (!primary.length) primary = base.filter((a) => !this.#cooling(a));
    if (!primary.length) primary = base;

    // 优先消耗指定账号：只要它当前健康就置顶；其它账号保持原有顺序作为回落。
    // 不推进轮询游标——等它用完/失败被跳过时，号池从原来的游标继续。
    if (pin && this.mode === 'prefer' && pin.status !== 'expired' && primary.includes(pin)) {
      const others = primary.filter((a) => a.id !== pin.id);
      const n = others.length;
      const start = n ? (this.cursors.get(siteId) || 0) % n : 0;
      const orderedOthers = [...others.slice(start), ...others.slice(0, start)];
      const rest = base.filter((a) => a.id !== pin.id && !orderedOthers.includes(a));
      const tail = [...orderedOthers, ...rest];
      return { accounts: [pin, ...tail], pooled: tail.length > 0, pinMode: 'prefer' };
    }

    const n = primary.length;
    const start = (this.cursors.get(siteId) || 0) % n;
    const orderedPrimary = [...primary.slice(start), ...primary.slice(0, start)];
    this.cursors.set(siteId, (start + 1) % n);

    // 被跳过（冷却 / 余额为 0）的账号放到最后兜底：主候选全部失败时仍可一试
    const rest = base.filter((a) => !primary.includes(a));
    const accounts = [...orderedPrimary, ...rest];
    return { accounts, pooled: accounts.length > 1, pinMode: null };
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
    const quotaish = /额度|余额|积分|配额|quota|insufficient|not enough|too many requests|rate.?limit|风控|limit reached|limit exceeded|credit.*(?:不足|用完|exhaust|insufficient|zero)|no credit/i.test(msg)
      || err?.upstreamStatus === 429 || err?.upstreamStatus === 402;
    if (!quotaish) return;
    this.coolingUntil.set(accountId, Date.now() + this.cooldownMs);
    this.credits?.invalidate?.(accountId);
    this.logger?.warn?.(`账号池：账号 ${String(accountId).slice(0, 8)} 疑似额度耗尽/受限，冷却 ${Math.round(this.cooldownMs / 1000)}s`);
  }

  /** 供状态/排查的摘要 */
  status() {
    const now = Date.now();
    const cooling = [];
    for (const [id, until] of this.coolingUntil) {
      if (until > now) cooling.push({ id, secondsLeft: Math.round((until - now) / 1000) });
    }
    const mode = POOL_MODES.includes(this.mode) ? this.mode : 'pool';
    const pinned = mode !== 'pool' && this.accountId ? (this.store?.get?.(this.accountId) || null) : null;
    const missing = mode !== 'pool' && !pinned;
    return {
      enabled: this.enabled,
      cooldownMs: this.cooldownMs,
      mode,
      accountId: mode === 'pool' ? null : this.accountId,
      accountLabel: pinned?.label || '',
      accountSite: pinned ? siteIdOfAccount(pinned) : '',
      missing,
      // 实际生效策略：关闭池化时 off；账号被删时自动回落 pool
      effectiveMode: !this.enabled ? 'off' : (mode === 'pool' || missing ? 'pool' : mode),
      cursors: Object.fromEntries(this.cursors),
      cooling,
    };
  }
}
