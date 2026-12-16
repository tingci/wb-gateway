/**
 * 计费类接口的共享客户端：/billing/meter/*
 *
 * 这些接口挂在业务主机根路径下（无 /v2、无 /plugin），鉴权与出图一致：
 *   Authorization: Bearer <accessToken>  +  X-Domain
 *
 * 统一走 auth.withAccount，所以：
 *   - token 临期会自动先续期
 *   - 上游 401/403 会续期后重试一次，仍失败则标记账号过期
 *   - 续期时同一账号的并发请求会被单飞（single-flight）合并
 */

export function createBillingClient({ auth, baseUrl, timeoutMs = 20_000 }) {
  const base = (baseUrl || 'https://www.workbuddy.cn').replace(/\/+$/, '');

  /** 逐账号域名优先（国际版账号落在 workbuddy.ai），老账号回落实例默认 */
  const baseFor = (sec) => String(sec?.baseUrl || base).replace(/\/+$/, '');

  return {
    base,

    /**
     * @param {string} id 账号 id
     * @param {string} path 例如 '/billing/meter/get-user-resource-summary'
     * @param {object} [opts] { headers: 额外请求头, body: 请求体（默认 {}） }
     * @returns {Promise<{httpStatus:number, body:any, text:string}>}
     */
    async post(id, path, { headers = {}, body } = {}) {
      return auth.withAccount(id, async (sec) => {
        const h = {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sec.accessToken}`,
          ...headers,
        };
        if (sec.domain) h['X-Domain'] = sec.domain;

        const res = await fetch(`${baseFor(sec)}${path}`, {
          method: 'POST',
          headers: h,
          body: JSON.stringify(body ?? {}),
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (res.status === 401 || res.status === 403) {
          throw Object.assign(new Error(`上游 ${res.status}（${path}）`), { upstreamStatus: res.status });
        }

        const text = await res.text();
        let payload = null;
        try { payload = JSON.parse(text); } catch {}
        return { httpStatus: res.status, body: payload, text };
      });
    },
  };
}
