/**
 * 直连上游的请求探针 —— 供 replay:chat / diag:channel 共用。
 *
 * 只做一件事：把 payload 一个字节不改地发给 /v2/chat/completions，回报结果。
 * 不经过网关，所以网关的角色降级、指纹替换都不会介入——这样才能测出「上游到底拦不拦」。
 */

import { AccountStore } from '../../lib/store.mjs';
import { AuthService } from '../../lib/auth.mjs';
import { createLogger } from '../../lib/logger.mjs';
import { createWorkbuddyChatProvider } from '../../providers/workbuddy-chat.mjs';

/** 上游角色白名单：出现别的角色必被 11128，与内容无关 */
export const ALLOWED_ROLES = ['system', 'user', 'assistant', 'tool'];

let cached = null;

function prepare() {
  if (cached) return cached;
  const env = process.env;
  const logger = createLogger({ level: 'error' });
  const store = new AccountStore(env.DATA_DIR || 'data');
  const auth = new AuthService({
    store,
    baseUrl: env.WB_BASE_URL || 'https://www.workbuddy.cn',
    prefixPath: env.WB_PREFIX_PATH ?? '/plugin',
    logger,
  });
  const chat = createWorkbuddyChatProvider({
    baseUrl: env.WB_BASE_URL || 'https://www.workbuddy.cn',
    headerTimeoutMs: 90_000,
  });
  const account = store.all?.()[0];
  if (!account) throw new Error('data/accounts.json 里没有账号');
  cached = { auth, chat, account };
  return cached;
}

/**
 * @returns {Promise<{ok:boolean, status?:number, code?:string, upstreamCode?:number, message?:string}>}
 */
export async function probe(payload, { timeoutMs = 180_000 } = {}) {
  const { auth, chat, account } = prepare();
  try {
    const res = await auth.withAccount(account.id, (sec) =>
      chat.open(payload, sec, { signal: AbortSignal.timeout(timeoutMs) }),
    );
    try {
      await res.body?.cancel?.();
    } catch {}
    return { ok: true, status: res.status };
  } catch (e) {
    return {
      ok: false,
      status: e.upstreamStatus,
      code: e.code,
      upstreamCode: e.upstreamCode,
      message: e.message,
    };
  }
}

/** 角色直方图 + 非白名单角色列表 */
export function inspectRoles(messages) {
  const hist = {};
  for (const m of messages || []) {
    const r = m?.role ?? '?';
    hist[r] = (hist[r] || 0) + 1;
  }
  const illegal = Object.keys(hist).filter((r) => !ALLOWED_ROLES.includes(r));
  return { hist, illegal };
}

export function formatRoles(hist) {
  return Object.entries(hist)
    .map(([r, n]) => `${r}×${n}`)
    .join('，');
}
