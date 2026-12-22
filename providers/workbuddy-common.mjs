/**
 * WorkBuddy 上游通道的公共件：请求头、错误归一化、JSON POST。
 *
 * 图像 / 视频 / 文本三个适配器共用同一套身份头与会话头，
 * 避免三处各写一遍、改一处漏两处。
 *
 * 账号对象：{ accessToken, uid, domain, enterpriseId, idSource, authMethod, site, baseUrl }
 * 抛出的错误带 upstreamStatus，供鉴权层识别 401/403 并触发续期重试。
 *
 * 域名路由：postJson 每次调用都按 account.baseUrl 选择上游主机（国际版账号落在
 * workbuddy.ai），未带该字段时回落构造时的默认 baseUrl——老账号行为逐字节不变。
 */

const DEFAULT_HEADERS = {
  'X-IDE-Type': 'workbuddy',
  'X-IDE-Name': 'WorkBuddy',
  'X-IDE-Version': '0.0.0',
  'X-Product': 'workbuddy',
  'X-Agent-Intent': 'craft',
};

/** 身份头：让上游知道这次调用属于哪个用户 / 哪个企业 */
export function identityHeaders(account = {}) {
  const h = {};
  if (account.uid) h['X-User-Id'] = account.uid;
  if (account.enterpriseId) h['X-Enterprise-Id'] = account.enterpriseId;
  if (account.authMethod) h['X-Auth-Method'] = account.authMethod;
  if (account.idSource) h['X-Id-Source'] = account.idSource;
  if (account.domain) h['X-Domain'] = account.domain;

  if (account.uid && (account.enterpriseId || account.idSource || account.authMethod)) {
    const userinfo = { uin: account.uid };
    if (account.enterpriseId) userinfo.owner_uin = account.enterpriseId;
    if (account.idSource) userinfo.id_source = account.idSource;
    if (account.authMethod) userinfo.token_source = account.authMethod;
    h['X-Userinfo'] = Buffer.from(JSON.stringify(userinfo), 'utf-8').toString('base64');
  }
  return h;
}

/** 会话头：一次调用算一轮会话，四个 id 保持一致 */
export function conversationHeaders() {
  const msgId = crypto.randomUUID();
  return {
    'X-Conversation-ID': crypto.randomUUID(),
    'X-Conversation-Request-ID': msgId,
    'X-Conversation-Message-ID': msgId,
    'X-Request-ID': msgId,
    'X-Agent-Type': 'standard',
  };
}

/** 逐账号选择上游主机：国际版账号记录的是 workbuddy.ai，老账号回落到默认 base */
export function upstreamBase(account, fallback = 'https://www.workbuddy.cn') {
  return String(account?.baseUrl || fallback || 'https://www.workbuddy.cn').replace(/\/+$/, '');
}

export function bearerHeaders(account, { session = true, json = true } = {}) {
  if (!account?.accessToken) {
    const err = new Error('未选择账号或账号缺少 accessToken');
    err.status = 401;
    err.code = 'NO_ACCOUNT';
    throw err;
  }
  return {
    ...(json ? { 'Content-Type': 'application/json' } : {}),
    Authorization: `Bearer ${account.accessToken}`,
    ...DEFAULT_HEADERS,
    ...(session ? conversationHeaders() : {}),
    ...identityHeaders(account),
  };
}

/** 上游业务码 → 对外 HTTP 状态，避免把「参数错」报成 502 */
const CODE_STATUS = {
  10001: 400, // 参数缺失 / 非法
  11101: 400, // 非流式请求不支持
  11128: 400, // 渠道内容校验未通过（按提示词指纹拦截，重试无效）
  14407: 400, // 模型路由未配置
  14410: 404, // 任务不存在
  401: 401,
  403: 403,
};

function upstreamError({ httpStatus, code, msg, requestId, path }) {
  const detail = msg || `HTTP ${httpStatus}`;
  const err = new Error(`上游${path ? ` ${path}` : ''} 失败: ${detail}${requestId ? ` (requestId: ${requestId})` : ''}`);
  err.upstreamStatus = httpStatus;
  if (code !== undefined) err.upstreamCode = code;
  if (requestId) err.requestId = requestId;
  const mapped = code !== undefined ? CODE_STATUS[code] : undefined;
  if (mapped) err.status = mapped;
  else if (httpStatus >= 400 && httpStatus < 500) err.status = httpStatus;
  return err;
}

export function createUpstreamClient(cfg = {}) {
  const base = (cfg.baseUrl || 'https://www.workbuddy.cn').replace(/\/+$/, '');
  const defaultTimeoutMs = Number(cfg.timeoutMs || 180_000);

  /**
   * POST 一个 JSON，返回解析后的 `{ code, msg, data, requestId }`。
   * 网络层错误原样抛出；HTTP 非 2xx 与业务 `code !== 0` 统一包装。
   */
  async function postJson(path, body, account, { timeoutMs, signal, session = true } = {}) {
    // 逐账号路由：国际版账号（site=intl）登录时记录了 workbuddy.ai，走自己的后端；
    // 老账号没有 baseUrl，继续用构造时的默认 base，行为不变。
    const host = upstreamBase(account, base);
    const res = await fetch(`${host}${path}`, {
      method: 'POST',
      headers: bearerHeaders(account, { session }),
      body: JSON.stringify(body ?? {}),
      signal: signal || AbortSignal.timeout(timeoutMs || defaultTimeoutMs),
    });

    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}

    if (!res.ok) {
      throw upstreamError({
        httpStatus: res.status,
        code: json?.code,
        msg: json?.msg || json?.message || text.slice(0, 200),
        requestId: json?.requestId || json?.request_id,
        path,
      });
    }
    if (json && json.code !== 0 && json.code !== undefined) {
      throw upstreamError({
        httpStatus: res.status,
        code: json.code,
        msg: json.msg,
        requestId: json.requestId || json.request_id,
        path,
      });
    }

    return {
      code: json?.code ?? 0,
      msg: json?.msg,
      data: json?.data ?? null,
      requestId: json?.requestId ?? json?.request_id,
      json,
      text,
    };
  }

  /**
   * POST 并返回原始文本（用于 SSE 流式接口，如 /v2/images/edits 的多轮 messages）。
   * 非 2xx 仍按业务错误归一化，成功时由调用方按 SSE 解析。
   */
  async function postText(path, body, account, { timeoutMs, signal } = {}) {
    const host = upstreamBase(account, base);
    const res = await fetch(`${host}${path}`, {
      method: 'POST',
      headers: bearerHeaders(account, { session: true }),
      body: JSON.stringify(body ?? {}),
      signal: signal || AbortSignal.timeout(timeoutMs || defaultTimeoutMs),
    });

    const text = await res.text();
    if (!res.ok) {
      let json = null;
      try { json = JSON.parse(text); } catch {}
      throw upstreamError({
        httpStatus: res.status,
        code: json?.code,
        msg: json?.msg || json?.message || text.slice(0, 200),
        requestId: json?.requestId || json?.request_id,
        path,
      });
    }
    return { status: res.status, text, contentType: res.headers.get('content-type') || '' };
  }

  return { base, defaultTimeoutMs, postJson, postText };
}
