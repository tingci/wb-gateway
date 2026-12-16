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
 */

const NO_AUTH_HEADERS = {
  'X-No-Authorization': 'true',
  'X-No-User-Id': 'true',
  'X-No-Enterprise-Id': 'true',
  'X-No-Department-Info': 'true',
};

const LOGIN_PENDING_CODE = 11217;

export class LoginManager {
  constructor({ baseUrl, prefixPath = '/plugin', platform = 'workbuddy', store, logger, pollMs = 1200, timeoutMs = 300_000, launchSchema = '' }) {
    this.baseUrl = (baseUrl || 'https://www.workbuddy.cn').replace(/\/+$/, '');
    this.prefixPath = prefixPath || '';
    this.platform = platform || 'workbuddy';
    this.store = store;
    this.logger = logger;
    this.pollMs = pollMs;
    this.timeoutMs = timeoutMs;
    this.launchSchema = launchSchema;
    this.sessions = new Map();
  }

  get authBase() {
    return `${this.baseUrl}/v2${this.prefixPath}`;
  }

  /** 发起登录：拿到 authUrl 与 state */
  async start({ label = '' } = {}) {
    const res = await fetch(`${this.authBase}/auth/state?platform=${encodeURIComponent(this.platform)}`, {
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
    if (this.launchSchema) {
      const u = new URL(url);
      u.searchParams.set('launch_schema', this.launchSchema);
      url = u.toString();
    }

    const id = crypto.randomUUID();
    const session = {
      id,
      state,
      authUrl: url,
      label: label.trim(),
      status: 'pending',
      createdAt: Date.now(),
      expiresAt: Date.now() + this.timeoutMs,
      attempts: 0,
      error: '',
      accountId: null,
    };
    this.sessions.set(id, session);

    this.logger.info(`发起浏览器登录（state=${state.slice(0, 8)}…），请在弹出的页面完成登录`);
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
      authUrl: s.authUrl,
      label: s.label,
      error: s.error,
      accountId: s.accountId,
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
        const res = await fetch(`${this.authBase}/auth/token?state=${encodeURIComponent(session.state)}`, {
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
      const res = await fetch(`${this.authBase}/account`, {
        headers: { Authorization: `Bearer ${auth.accessToken}` },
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
    const view = this.store.upsert({
      label,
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
    this.logger.info(`登录成功，账号「${view.label}」已保存${auth.refreshToken ? '（含 refreshToken，可自动续期）' : '（无 refreshToken，到期需重新登录）'}`);
  }
}
