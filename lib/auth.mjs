/**
 * 账号鉴权层：刷新、探活、单飞（single-flight）重试
 *
 * 依据 WorkBuddy CLI 的 account-scoped 鉴权行为复刻（注意 prefixPath，默认 /plugin）：
 *   刷新  POST {base}/v2{prefix}/auth/token/refresh
 *         headers: X-Domain、X-Refresh-Token、X-Auth-Refresh-Source: plugin
 *   探活  GET  {base}/v2{prefix}/account   （Bearer accessToken，不消耗图像额度）
 *   失效判定：上游 401 / 403
 */

import { resolveSite, buildSites } from './sites.mjs';

const REFRESH_AHEAD_MS = 60_000; // 提前 60s 视为需要刷新

export class AuthService {
  constructor({ store, baseUrl, prefixPath = '/plugin', logger, sites }) {
    this.store = store;
    this.baseUrl = (baseUrl || 'https://www.workbuddy.cn').replace(/\/+$/, '');
    this.prefixPath = prefixPath || '';
    this.logger = logger;
    this.inflight = new Map(); // id -> Promise
    // 站点表可选；未传时完全按实例默认 baseUrl 工作（历史行为不变）。
    this.sites = sites ? buildSites(sites) : null;
  }

  get authBase() {
    return `${this.baseUrl}/v2${this.prefixPath}`;
  }

  /**
   * 按账号解析鉴权基址：优先用登录时记录的逐账号 baseUrl；
   * 否则有非默认 site 标记就从站点表解析；都没有则回落实例默认（国内版）。
   * 老账号无 site/baseUrl，结果就是实例默认——历史行为零改动。
   */
  #authBaseFor(sec) {
    let base = sec?.baseUrl;
    if (!base && sec?.site && sec.site !== 'cn' && this.sites) {
      base = resolveSite(sec.site, this.sites).baseUrl;
    }
    base = base || this.baseUrl;
    return `${String(base).replace(/\/+$/, '')}/v2${this.prefixPath}`;
  }

  getSecret(id) {
    const s = this.store.secret(id);
    if (!s) throw new Error('账号不存在');
    return s;
  }

  /** 是否需要刷新：已过期或临期，且有 refreshToken */
  needsRefresh(acc) {
    if (!acc.expiresAt) return !acc.lastOkAt; // 无 exp 信息，首次先探活
    return acc.expiresAt - Date.now() < REFRESH_AHEAD_MS;
  }

  async refresh(id, { force = false } = {}) {
    if (this.inflight.has(id)) return this.inflight.get(id);

    const task = (async () => {
      const sec = this.getSecret(id);
      if (!sec.refreshToken) throw new Error('该账号没有 refreshToken，无法自动续期');

      const headers = {
        'Content-Type': 'application/json',
        'X-Refresh-Token': sec.refreshToken,
        'X-Auth-Refresh-Source': 'plugin',
      };
      if (sec.domain) headers['X-Domain'] = sec.domain;

      const res = await fetch(`${this.#authBaseFor(sec)}/auth/token/refresh`, {
        method: 'POST',
        headers,
        body: '{}',
        signal: AbortSignal.timeout(20_000),
      });
      const text = await res.text();
      let body;
      try { body = JSON.parse(text); } catch { body = null; }

      if (res.status === 401 || res.status === 403) {
        this.store.markExpired(id, 'refreshToken 已失效，需重新登录');
        throw new AuthExpiredError('refreshToken 已失效，需重新登录');
      }
      if (!res.ok) {
        const msg = body?.msg || body?.message || text.slice(0, 200);
        throw new Error(`刷新接口 HTTP ${res.status}: ${msg}`);
      }

      const auth = body?.data ?? body;
      if (!auth?.accessToken) {
        this.store.markExpired(id, '刷新接口未返回 accessToken');
        throw new AuthExpiredError('刷新接口未返回 accessToken，需重新登录');
      }
      const view = this.store.applyAuth(id, auth);
      this.logger.info(`账号「${view.label}」token 已续期，新到期时间 ${fmt(view.expiresAt)}`);
      return view;
    })().finally(() => this.inflight.delete(id));

    this.inflight.set(id, task);
    return task;
  }

  /** 免额度探活：GET /v2{prefix}/account */
  async probe(id) {
    const sec = this.getSecret(id);
    const headers = { Authorization: `Bearer ${sec.accessToken}` };
    if (sec.domain) headers['X-Domain'] = sec.domain;

    const res = await fetch(`${this.#authBaseFor(sec)}/account`, {
      headers,
      signal: AbortSignal.timeout(15_000),
    });

    if (res.status === 401 || res.status === 403) {
      this.store.markExpired(id, '登录态已失效（401/403）');
      throw new AuthExpiredError('登录态已失效，需重新登录');
    }
    if (!res.ok) {
      const t = await res.text();
      throw new Error(`探活 HTTP ${res.status}: ${t.slice(0, 160)}`);
    }

    let account = null;
    try {
      const body = await res.json();
      account = body?.data ?? null;
    } catch {}

    this.store.markOk(id);
    const uid = account?.uin ?? account?.uid;
    if (uid) this.store.setUid(id, uid);
    return { ok: true, accounts: account ? 1 : 0, uid: uid ? String(uid) : '' };
  }

  /**
   * 用当前账号执行一次上游调用，自动处理：
   *   临期 → 先刷新；401/403 → 刷新后重试一次；仍失败 → 标记过期
   */
  async withAccount(id, fn) {
    const acc = this.store.get(id);
    if (!acc) throw new Error('账号不存在');

    if (acc.status === 'expired') {
      // 有 refreshToken 才值得再试一次
      const sec = this.getSecret(id);
      if (!sec.refreshToken) throw new AuthExpiredError('登录态已过期，需重新登录');
      await this.refresh(id, { force: true });
    } else if (this.needsRefresh(acc)) {
      try {
        await this.refresh(id);
      } catch (e) {
        if (!(e instanceof AuthExpiredError)) this.logger.warn(`续期失败但继续尝试：${e.message}`);
        else throw e;
      }
    }

    try {
      const result = await fn(this.getSecret(id));
      this.store.markOk(id);
      return result;
    } catch (e) {
      if (!isAuthError(e)) {
        this.store.markError(id, e.message);
        throw e;
      }
      // 401/403：刷新后重试一次
      this.logger.warn(`账号「${acc.label}」上游返回鉴权错误，尝试续期后重试`);
      try {
        await this.refresh(id, { force: true });
      } catch (re) {
        throw re instanceof AuthExpiredError ? re : new AuthExpiredError(re.message);
      }
      try {
        const result = await fn(this.getSecret(id));
        this.store.markOk(id);
        return result;
      } catch (e2) {
        // 刷新成功但新 token 仍被上游拒绝：标记过期，避免后续请求反复撞 401；
        // 统一抛 AuthExpiredError（401 + relogin），账号池才会切换到同站点下一个账号。
        if (isAuthError(e2)) {
          this.store.markExpired(id, '刷新后仍被上游拒绝（401/403），需重新登录');
          throw new AuthExpiredError('刷新后仍被上游拒绝（401/403），需重新登录');
        }
        this.store.markError(id, e2.message);
        throw e2;
      }
    }
  }
}

export class AuthExpiredError extends Error {
  constructor(message) {
    super(message || '登录态已失效');
    this.name = 'AuthExpiredError';
    this.code = 'AUTH_EXPIRED';
    this.status = 401;
  }
}

/** 上游 401/403 统一识别 */
export function isAuthError(e) {
  if (!e) return false;
  if (e.upstreamStatus === 401 || e.upstreamStatus === 403) return true;
  return /HTTP (401|403)|code=401|code=403|Unauthorized|无权限|登录/.test(String(e.message || ''));
}

export function fmt(ts) {
  if (!ts) return '未知';
  return new Date(ts).toLocaleString('zh-CN', { hour12: false });
}
