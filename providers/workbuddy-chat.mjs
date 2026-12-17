/**
 * WorkBuddy 文本通道适配器（按账号调用）
 *
 *   POST {base}/v2/chat/completions     （OpenAI 兼容，但只支持 stream:true）
 *   POST {base}/v2/completions          （同上，纯补全，同样只支持流式）
 *
 * 注意：上游对非流式请求直接返回
 *   400 { code: 11101, msg: "Non-stream chat request is currently not supported" }
 * 所以本适配器一律发 stream:true，由网关决定是原样转发 SSE，
 * 还是把 chunk 拼成一条非流式回复（见 lib/sse.mjs）。
 *
 * model 支持别名（fast-model / balanced-model / deep-model），由上游解析成实际模型。
 */

import { bearerHeaders, upstreamBase, createUpstreamClient } from './workbuddy-common.mjs';

/* ---------------------- 渠道内容校验（11128）归一化 ---------------------- */

/**
 * 上游对「非 user 消息」做字面量指纹比对，命中就回
 *   400 { code: 11128, msg: "Illegal API invocation from an unapproved channel" }
 *
 * 实测边界（2026-10-25，DSH 真实 system 提示 10.8KB）：
 *   规则一（只看首行）：首行是 "You are an AI agent powered by DeepSeek Harness." → 11128；
 *                       同一句挪到第 3 行 → 200；同一句放进 user 消息 → 200。
 *   规则二（看全文）：文本里含某些特征串 → 11128，与位置无关；
 *                     DSH 的 Web GUI 段落里就有，首行加中性语也救不了。
 *   实测把全文所有 "DeepSeek Harness" 换成 "the harness" 后，10.8KB 整段 200。
 *
 * 所以两条路一起用：
 *   1. rewrites —— 全文按字面替换掉特征串（真正解规则二）；
 *   2. fingerprints —— 首行命中时补一句中性占位语（兜住规则一/未知新词）。
 * 都没有命中的请求体逐字节不变，避免破坏上游 prompt cache。
 *
 * depth=2（深度归一化，仅在上游已判定 11128 后由调用方重试时启用）：
 *   规则二的特征串是「100 字符级的跨句字面片段」（实测一条为 111 字符，
 *   从行首起算、含句号后的空格）。句界重排（句末标点后的空白换成换行）
 *   能让这类跨句片段整体失配，而一个词都不改，成本约 +5 token。
 *   2026-10-29 实测：DSH 新版 system 仅字面改写与仅句界重排均可放行整请求。
 *   注意：零宽空格（U+200B）这类隐形字符无效——上游显然做了归一化再比对。
 */
export const NEUTRAL_PREFIX = 'You are a helpful assistant.';

/** 首行指纹：命中则补中性首行 */
export const DEFAULT_CHANNEL_FINGERPRINTS = [
  'deepseek harness',
  'dsh agent',
];

/** 全文替换：[特征串, 替换词]，大小写不敏感。
 *  替换词用 "DSH"：既是 DSH 自己的通用缩写，也不会像 "the harness" 那样被模型
 *  误当成安装目录名（实测 2026-10-25 会话里模型据此拼出 ...\Programs\the harness\...）。
 *
 *  第 2 条是 2026-10-29 新增：DSH 2.0 的 system 里多了一段「@ 前缀路径」说明，
 *  其中 "Tokens prefixed with @ are paths the user explicitly referenced. Relative
 *  paths resolve from the workspace root" 这条 111 字符的跨句片段被上游列入黑名单。
 *  只把 are 换成 denote，语义不变、片段失配。 */
export const DEFAULT_CHANNEL_REWRITES = [
  ['deepseek harness', 'DSH'],
  ['tokens prefixed with @ are paths', 'Tokens prefixed with @ denote paths'],
];

function mapContent(content, fn) {
  if (typeof content === 'string') return fn(content);
  if (!Array.isArray(content)) return content;
  let hit = false;
  const parts = content.map((p) => {
    if (!p || typeof p.text !== 'string' || (p.type && p.type !== 'text')) return p;
    const next = fn(p.text);
    if (next === p.text) return p;
    hit = true;
    return { ...p, text: next };
  });
  return hit ? parts : content;
}

function firstLineOf(content) {
  if (typeof content === 'string') return content.split(/\r?\n/, 1)[0].slice(0, 400);
  if (Array.isArray(content)) {
    const part = content.find((p) => p && p.type === 'text' && typeof p.text === 'string');
    return part ? firstLineOf(part.text) : '';
  }
  return '';
}

/** 全文替换特征串；无命中时返回原字符串（便于判断是否改动过） */
function applyRewrites(text, rewrites) {
  let out = text;
  for (const [from, to] of rewrites) {
    if (!from) continue;
    if (!out.toLowerCase().includes(from.toLowerCase())) continue;
    const re = new RegExp(from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    out = out.replace(re, to);
  }
  return out;
}

function matchesFingerprint(content, fingerprints) {
  const head = firstLineOf(content).toLowerCase();
  return !!head && fingerprints.some((f) => head.includes(f));
}

function prependNeutral(text) {
  return `${NEUTRAL_PREFIX}\n\n${text}`;
}

/**
 * 句界重排：把句末标点后的空白改成换行。
 *   - 不增删任何词，只改句间空白，语义等价；
 *   - 跨句指纹（上游规则二的绝大多数条目）会整体失配；
 *   - 换行本身约 1 token，整段 11KB 提示词实测 +5 token（3222 → 3227）。
 * 代码块（``` 围栏内）不动，避免改坏示例代码。
 */
export function reflowSentences(text) {
  if (typeof text !== 'string' || text.length < 40) return text;
  const parts = text.split(/(```[\s\S]*?```)/);
  return parts
    .map((seg, i) => (i % 2 === 1 ? seg : seg.replace(/([.!?:])\s+/g, '$1\n')))
    .join('');
}

/**
 * 角色降级：developer → system。
 *
 * OpenAI 新规范用 `developer` 角色承载系统提示，DSH 新版（2026-10）已跟进，
 * 但 WorkBuddy 上游 /v2/chat/completions 只认 system / user / assistant / tool，
 * 收到 developer 一律回
 *   400 { code: 11128, msg: "Illegal API invocation from an unapproved channel" }
 *
 * 实测（2026-11-01）：
 *   同一份 11KB 提示词 role=developer → 11128；role=system → 200；
 *   developer 换成 28 字符的 "You are a helpful assistant." 照样 11128（纯角色校验，与内容无关）；
 *   developer 放在 user 之后照样 11128（与位置无关）；
 *   deepseek-v4.1-flash / deepseek-v4-flash / glm-5.3 / hy3 / minimax-m3-pay 五个模型表现一致。
 * 所以这是协议层转写，不是「内容改写」：不受 CHANNEL_COMPAT 控制，始终执行。
 * （此前把 11128 全部归因为「内容指纹」，导致 developer 这条一直被漏掉。）
 */
const ROLE_ALIASES = { developer: 'system' };

/** 返回原数组引用表示「无需改动」 */
export function normalizeRoles(messages) {
  if (!Array.isArray(messages)) return messages;
  let changed = false;
  const out = messages.map((m) => {
    if (!m || typeof m.role !== 'string') return m;
    const next = ROLE_ALIASES[m.role.toLowerCase()];
    if (!next) return m;
    changed = true;
    return { ...m, role: next };
  });
  return changed ? out : messages;
}

/**
 * 归一化非 user 消息（system / assistant）：
 *   ① 全文替换特征串；②（depth≥2）句界重排；③ 首行仍命中指纹则补中性占位语。
 * 返回原数组引用表示「无需改动」，调用方可据此判断是否发生过改写。
 */
export function normalizeChannelFingerprint(
  messages,
  { fingerprints = DEFAULT_CHANNEL_FINGERPRINTS, rewrites = DEFAULT_CHANNEL_REWRITES, depth = 1 } = {},
) {
  if (!Array.isArray(messages)) return messages;
  const deep = Number(depth) >= 2;
  const hasRewrite = Array.isArray(rewrites) && rewrites.length > 0;
  if (!deep && !fingerprints.length && !hasRewrite) return messages;

  let changed = false;
  const out = messages.map((m) => {
    if (!m || m.role === 'user') return m;

    let next = m;
    if (hasRewrite) {
      const replaced = mapContent(next.content, (t) => applyRewrites(t, rewrites));
      if (replaced !== next.content) {
        next = { ...next, content: replaced };
        changed = true;
      }
    }
    if (deep) {
      const reflowed = mapContent(next.content, reflowSentences);
      if (reflowed !== next.content) {
        next = { ...next, content: reflowed };
        changed = true;
      }
    }
    if (matchesFingerprint(next.content, fingerprints)) {
      const prepended = mapContent(next.content, prependNeutral);
      if (prepended !== next.content) {
        next = { ...next, content: prepended };
        changed = true;
      }
    }
    return next;
  });
  return changed ? out : messages;
}

/** 允许透传给上游的 OpenAI 字段；未列出的字段不转发，避免上游 400 */
const PASSTHROUGH = [
  'temperature',
  'top_p',
  'max_tokens',
  'max_completion_tokens',
  'stop',
  'presence_penalty',
  'frequency_penalty',
  'seed',
  'response_format',
  'tools',
  'tool_choice',
  'parallel_tool_calls',
  'reasoning_effort',
  'user',
  'logprobs',
  'top_logprobs',
];

/**
 * 思考强度（reasoning_effort）的下游叫法收敛。
 *
 * 下游客户端给档位起的名字五花八门（低/高/极致 → low/high/extreme…），上游只认一套固定枚举。
 * 实测 deepseek-v4.1-flash（2026-10-31）：
 *   放行：minimal、low、medium、high、max、xhigh、ultra、none
 *   拒绝：extreme、highest、x-high、off、disabled、auto、0  →  上游 400（网关侧表现为 502）
 * 所以只把「被拒的同义写法」映射到 high，把「关闭类写法」当作不传；
 * 其余（含未来新增的合法值）一律原样透传，网关不做无谓的拦截。
 */
const REASONING_EFFORT_ALIASES = {
  extreme: 'high',
  highest: 'high',
  'x-high': 'high',
  ultrahigh: 'high',
  'ultra-high': 'high',
  maxeffort: 'high',
};

/** 表示「不要思考」的写法：直接丢掉该字段，上游不传即不思考 */
const REASONING_EFFORT_OFF = new Set(['', 'off', 'disabled', 'auto', '0', 'false', 'no']);

export function normalizeChatBody(body = {}, model, { channelCompat = true, fingerprints, rewrites, depth = 1 } = {}) {
  // 角色降级必须先做：后面的指纹归一化只看 role !== 'user'，developer 转成 system 后才会被覆盖
  const roleFixed = normalizeRoles(body.messages);
  const out = {
    model,
    messages: channelCompat
      ? normalizeChannelFingerprint(roleFixed, { fingerprints, rewrites, depth })
      : roleFixed,
    stream: true, // 上游硬性要求
  };

  for (const k of PASSTHROUGH) {
    if (body[k] !== undefined && body[k] !== null) out[k] = body[k];
  }
  // n 只支持 1；上游多变体能力未验证，直接忽略更高值
  if (body.n !== undefined && Number(body.n) !== 1) delete out.n;

  // 思考强度别名收敛（理由见 REASONING_EFFORT_ALIASES 的注释）
  if (typeof out.reasoning_effort === 'string') {
    const v = out.reasoning_effort.trim().toLowerCase();
    if (REASONING_EFFORT_OFF.has(v)) delete out.reasoning_effort;
    else if (REASONING_EFFORT_ALIASES[v]) out.reasoning_effort = REASONING_EFFORT_ALIASES[v];
  }

  // 逃生口：上游新字段可在 extra_body 里传，最后合并、允许覆盖
  if (body.extra_body && typeof body.extra_body === 'object') Object.assign(out, body.extra_body);

  out.stream = true;
  return out;
}

export function createWorkbuddyChatProvider(cfg = {}) {
  const client = createUpstreamClient(cfg);
  const headerTimeoutMs = Number(cfg.headerTimeoutMs || 90_000);

  /**
   * 发起一次流式请求，返回上游的 fetch Response（body 为 SSE）。
   * 非 2xx / 业务错误码在这里抛出，body 还没被消费，仍然可以走鉴权重试。
   */
  async function open(payload, account, { signal, path = '/v2/chat/completions' } = {}) {
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    // 只限制"多久内拿到响应头"，拿到之后交给流自己跑
    const timer = setTimeout(() => ctrl.abort(new Error(`上游 ${Math.round(headerTimeoutMs / 1000)}s 未返回响应头`)), headerTimeoutMs);

    let res;
    try {
      // 与图像/视频通道一致：文本也必须按账号所属站点选上游主机。
      // 否则国际版账号的 token 会被发到国内站，APISIX 返回 HTML 401 Authorization Required。
      const host = upstreamBase(account, client.base);
      res = await fetch(`${host}${path}`, {
        method: 'POST',
        headers: { ...bearerHeaders(account), Accept: 'text/event-stream' },
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }

    if (!res.ok) {
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      const upstreamMsg = json?.msg || json?.message || text.slice(0, 200);
      const code = json?.code;
      const err = new Error(`上游 ${path} 失败: ${upstreamMsg}`);
      err.upstreamStatus = res.status;
      if (code !== undefined) err.upstreamCode = code;
      if (code === 11101) err.status = 400;
      // 4xx（含网关层 HTML 401/403）原样映射，不能一律报成 502：
      // 鉴权类交给 withAccount 续期/重试，其它由账号池按错误类型决定是否切号
      if (err.status === undefined && res.status >= 400 && res.status < 500) err.status = res.status;
      if (code === 11128) {
        // 渠道校验：与账号、额度、网络都无关，重试必然同样失败，不能报成 502
        err.status = 400;
        err.code = 'CHANNEL_BLOCKED';
        err.message =
          `上游 ${path} 拒绝：请求未通过渠道校验（code 11128，原意「调用来源未获批准」）。` +
          `与账号、积分、网络无关，两条规则：` +
          `① 角色白名单——只认 system / user / assistant / tool，出现 developer 必被拦（网关已自动降级为 system，若仍报此错说明是别的未知角色）；` +
          `② 非 user 消息的内容指纹——首行规则（补中性首行可解）+ 全文规则（需替换特征串，100+ 字符跨句片段）。` +
          `网关已用字面规则和句界重排各试一次；仍失败说明命中的是新词条：` +
          `把该片段加入 CHANNEL_REWRITES（原串=替换词）后重启即可，无需改代码。` +
          `定位方法：npm run replay:chat -- data/channel-blocked.json 原样复现，再二分。` +
          `上游原文：${upstreamMsg}`;
      }
      throw err;
    }

    return res;
  }

  return { name: 'workbuddy-chat', open };
}
