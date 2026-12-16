/**
 * 浏览器登录（OAuth 式握手）
 *
 * 完整复刻 WorkBuddy 客户端的 account-scoped 登录：
 *   1. POST /v2{prefix}/auth/state?platform=workbuddy   → { state, authUrl }
 *   2. 用户在浏览器打开 authUrl 完成登录
 *   3. 本服务轮询 GET /v2{prefix}/auth/token?state=xxx
 *        code=11217 → 登录中，继续等
 *        code=0 + data.accessToken → 成功
 *   4. GET /v2{prefix}/account（Bearer）→ 当前账号信息（uin 等）
 *   5. token 加密入库
 *
 * 网关只持有 state，不接触用户口令；token 仍由官方登录页发放。
 *
 * 站点（国内版 / 国际版）：
 *   登录协议两版完全一致（同一组 /v2{prefix}/auth/* 接口），差异只在
 *   baseUrl 与 platform。站点由 lib/sites.mjs 统一定义。默认站点仍是国内版
 *   （与历史行为逐字节一致），只有 start({ site }) 显式指定时才切到国际版。
 *   站点在会话创建时锁定：state、轮询、account 全程用同一站点，绝不混用，
 *   否则会出现「拿 A 站 state 去 B 站换 token」的串号失败。
 */

import { resolveSite, buildSites } from './sites.mjs';

const NO_AUTH_HEADERS = {
  'X-No-Authorization': 'true',
  'X-No-User-Id': 'true',
  'X-No-Enterprise-Id': 'true',
  'X-No-Department-Info': 'true',
};

const LOGIN_PENDING_CODE = 11217;

export class LoginManager {
  constructor({ baseUrl, prefixPath = '/plugin', platform = 'workbuddy', store, logger, pollMs = 1200, timeoutMs = 300_000, launchSchema = '', sites }) {
    this.baseUrl = (baseUrl || 'https://www.workbuddy.cn').replace(/\/+$/, '');
    this.prefixPath = prefixPath || '';
    this.platform = platform || 'workbuddy';
    this.store = store;
    this.logger = logger;
    this.pollMs = pollMs;
    this.timeoutMs = timeoutMs;
    this.launchSchema = launchSchema;
    // 站点表可选：未传时退化为「单一站点」行为，域名/platform 用构造参数，
    // 这样老调用方与单元测试无需任何改动。
    this.sites = sites ? buildSites(sites) : null;
    this.sessions = new Map();
  }

  /**
   * 某站点的鉴权基址。站点表存在时以站点定义的 baseUrl/platform 为准，
   * 否则用构造参数——保证历史行为的 baseUrl/platform 完全不变。
   */
  #siteOf(siteId) {
    const site = this.sites ? resolveSite(siteId, this.sites) : null;
    return {
      id: site ? site.id : 'cn',
      baseUrl: (site ? site.baseUrl : this.baseUrl).replace(/\/+$/, ''),
      platform: site ? site.platform : this.platform,
      // 站点未给出 launchSchema（内置站点默认为空）时回落构造参数，
      // 避免传入 sites 后把 .env 的 WB_LAUNCH_SCHEMA 悄悄清掉。
      launchSchema: (site && site.launchSchema) || this.launchSchema,
    };
  }

  authBaseFor(siteId) {
    const s = this.#siteOf(siteId);
    return `${s.baseUrl}/v2${this.prefixPath}`;
  }

  /** 发起登录：拿到 authUrl 与 state。site 省略时为默认站点（国内版）。 */
  async start({ label = '', site = null } = {}) {
    // 站点在会话创建瞬间锁定，后续轮询只认 session.site，不再读外部状态。
    const locked = this.#siteOf(site);
    const res = await fetch(`${this.authBaseFor(locked.id)}/auth/state?platform=${encodeURIComponent(locked.platform)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...NO_AUTH_HEADERS },
      body: '{}',
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    let body;
    try { body = JSON.parse(text); } catch { body = null; }

    if (!res.ok || !body?.data?.authUrl) {
      throw new Error(`获取登录地址失败（HTTP ${res.status}）：${body?.msg || text.slice(0, 160)}`);
    }

    const { state, authUrl } = body.data;
    if (!state) throw new Error('登录接口未返回 state');

    let url = authUrl;
    if (locked.launchSchema) {
      const u = new URL(url);
      u.searchParams.set('launch_schema', locked.launchSchema);
      url = u.toString();
    }

    const id = crypto.randomUUID();
    const session = {
      id,
      state,
      site: locked.id,
      baseUrl: locked.baseUrl,
      platform: locked.platform,
      authUrl: url,
      label: label.trim(),
      status: 'pending',
      createdAt: Date.now(),
      expiresAt: Date.now() + this.timeoutMs,
      attempts: 0,
      error: '',
      accountId: null,
      reused: false, // 完成后标记：是否命中已有账号（去重更新而非新增）
    };
    this.sessions.set(id, session);

    this.logger.info(`发起浏览器登录（站点=${locked.id} / ${locked.platform}，state=${state.slice(0, 8)}…），请在弹出的页面完成登录`);
    this.#poll(session);
    return this.#view(session);
  }

  status(id) {
    const s = this.sessions.get(id);
    if (!s) return null;
    return this.#view(s);
  }

  cancel(id) {
    const s = this.sessions.get(id);
    if (!s) return false;
    if (s.status === 'pending') {
      s.status = 'canceled';
      this.logger.info('登录已取消');
    }
    return true;
  }

  list() {
    return [...this.sessions.values()].map((s) => this.#view(s));
  }

  #view(s) {
    return {
      id: s.id,
      status: s.status,
      site: s.site || 'cn',
      authUrl: s.authUrl,
      label: s.label,
      error: s.error,
      accountId: s.accountId,
      reused: !!s.reused,
      createdAt: s.createdAt,
      expiresAt: s.expiresAt,
    };
  }

  #poll(session) {
    const tick = async () => {
      if (session.status !== 'pending') return;
      if (Date.now() > session.expiresAt) {
        session.status = 'expired';
        session.error = '登录等待超时，请重新发起';
        this.logger.warn(session.error);
        return;
      }

      session.attempts++;
      try {
        const res = await fetch(`${session.baseUrl}/v2${this.prefixPath}/auth/token?state=${encodeURIComponent(session.state)}`, {
          headers: NO_AUTH_HEADERS,
          signal: AbortSignal.timeout(12_000),
        });
        const text = await res.text();
        let body = null;
        try { body = JSON.parse(text); } catch {}

        if (res.status === 401 || res.status === 403) {
          session.status = 'error';
          session.error = '登录会话已失效，请重新发起';
          this.logger.warn(session.error);
          return;
        }
        if (!res.ok) {
          session.lastError = `HTTP ${res.status}`;
          return setTimeout(tick, this.pollMs);
        }

        const code = body?.code;
        if (code === LOGIN_PENDING_CODE) return setTimeout(tick, this.pollMs); // 登录中

        const auth = body?.data;
        if (code === 0 && auth?.accessToken) {
          await this.#finish(session, auth);
          return;
        }

        if (code !== 0 && code !== undefined) {
          session.status = 'error';
          session.error = `登录失败 code=${code} ${body?.msg || ''}`.trim();
          this.logger.error(session.error);
          return;
        }
        // code=0 但还没有 token：继续等
        return setTimeout(tick, this.pollMs);
      } catch (e) {
        session.lastError = e.message;
        return setTimeout(tick, this.pollMs);
      }
    };

    setTimeout(tick, this.pollMs);
  }

  async #finish(session, auth) {
    let uid = '';
    let name = '';
    try {
      const headers = { Authorization: `Bearer ${auth.accessToken}` };
      if (auth.domain) headers['X-Domain'] = String(auth.domain);
      const res = await fetch(`${session.baseUrl}/v2${this.prefixPath}/account`, {
        headers,
        signal: AbortSignal.timeout(12_000),
      });
      if (res.ok) {
        const body = await res.json().catch(() => null);
        const acc = body?.data;
        if (acc) {
          uid = String(acc.uin ?? acc.uid ?? '');
          name = acc.name || acc.nickname || acc.userName || '';
        }
      }
    } catch (e) {
      this.logger.warn(`取账号信息失败（不影响入库）：${e.message}`);
    }

    const label = session.label || name || (uid ? `账号 ${uid}` : `账号 ${new Date().toLocaleString('zh-CN', { hour12: false })}`);
    // 去重：同一站点 + 同一 uid 再次登录时更新已有账号，而不是新增一条。
    // 浏览器已有会话（如 Google）再次授权会静默返回同一账号，没有这一步就会越登越多。
    const existing = this.store.findByUid ? this.store.findByUid(uid, session.site) : null;
    const view = this.store.upsert({
      id: existing?.id,
      label,
      site: session.site,
      baseUrl: session.baseUrl,
      platform: session.platform,
      accessToken: auth.accessToken,
      refreshToken: auth.refreshToken,
      uid,
      domain: auth.domain,
      type: auth.type,
      enterpriseId: auth.enterpriseId,
    });

    session.status = 'done';
    session.accountId = view.id;
    session.error = '';
    session.reused = !!existing;
    const action = existing ? '已更新登录态（同一账号，未重复新增）' : '已保存';
    this.logger.info(`登录成功，账号「${view.label}」${action}${auth.refreshToken ? '（含 refreshToken，可自动续期）' : '（无 refreshToken，到期需重新登录）'}`);
    if (existing) {
      // 关键诊断：同一 state 链接被多个窗口打开时，先完成登录的窗口会兑换掉它。
      // 若当前浏览器已登录旧账号且链接也在那里打开，就会抢先返回旧账号，表现为"新账号没新增"。
      this.logger.info(`去重核对：上游按本次 token 返回 uid=${uid || '空'}，与已有账号 ${String(existing.id).slice(0, 8)}… 相同（站点=${session.site}）。若本意是登录另一个账号，请改用「生成链接（无痕登其他号）」并只在无痕窗口打开该链接。`);
    }
  }
}
