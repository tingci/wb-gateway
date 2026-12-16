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
 *   2. 候选 = 同站点账号；优先排除 status=expired 的账号（若同站点全是 expired 再用全部）。
 *   3. 跳过正在冷却（近期额度/限流失败）或余额缓存显示已用尽（left<=0）的账号；
 *      若健康的都被过滤光，再退回基础名单。
 *   4. 在候选列表上做轮询（round-robin），逐请求均衡使用各账号积分。
 *   5. 请求失败时按错误类型决定是否换下一个账号重试（见 isPoolRetryable）；
 *      额度类失败会把账号放进冷却期（默认 60s）并作废余额缓存。
 *
 * 说明：积分余额来自控制台/签到等已有查询的缓存（CreditsService.peek），
 * 不会为了挑账号在每次请求前额外打一次计费接口。
 */

import { DEFAULT_SITE_ID } from './sites.mjs';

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
  constructor({ store, credits, logger, enabled = true, cooldownMs = 60_000 } = {}) {
    this.store = store;
    this.credits = credits;
    this.logger = logger;
    this.enabled = enabled !== false;
    this.cooldownMs = Math.max(5_000, Number(cooldownMs) || 60_000);
    this.cursors = new Map();       // siteId -> 下一个轮询起点
    this.coolingUntil = new Map();  // accountId -> 冷却截止时间戳
  }

  isEnabled() {
    return this.enabled;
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
   * @returns {{accounts: object[], pooled: boolean}}
   */
  plan({ siteId, explicitAccount = null } = {}) {
    if (explicitAccount) return { accounts: [explicitAccount], pooled: false };

    const all = this.#siteAccounts(siteId);
    if (!all.length) return { accounts: [], pooled: false };

    if (!this.enabled) {
      // 关闭池化：保持旧语义——当前账号属于该站点就用当前，否则退回第一个可用账号。
      const cur = this.store?.current?.();
      if (cur && siteIdOfAccount(cur) === siteId) return { accounts: [cur], pooled: false };
      const one = all.find((a) => a.status !== 'expired') || all[0];
      return { accounts: [one], pooled: false };
    }

    const active = all.filter((a) => a.status !== 'expired');
    const base = active.length ? active : all;
    const healthy = base.filter((a) => !this.#cooling(a) && !this.#knownDepleted(a));

    let primary = healthy;
    if (!primary.length) primary = base.filter((a) => !this.#cooling(a));
    if (!primary.length) primary = base;

    const n = primary.length;
    const start = (this.cursors.get(siteId) || 0) % n;
    const orderedPrimary = [...primary.slice(start), ...primary.slice(0, start)];
    this.cursors.set(siteId, (start + 1) % n);

    // 被跳过（冷却 / 余额为 0）的账号放到最后兜底：主候选全部失败时仍可一试
    const rest = base.filter((a) => !primary.includes(a));
    const accounts = [...orderedPrimary, ...rest];
    return { accounts, pooled: accounts.length > 1 };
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
    return {
      enabled: this.enabled,
      cooldownMs: this.cooldownMs,
      cursors: Object.fromEntries(this.cursors),
      cooling,
    };
  }
}
