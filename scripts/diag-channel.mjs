/**
 * diag-channel.mjs —— 11128（渠道校验）定位器
 *
 * 用途：文本通道报 400 / code CHANNEL_BLOCKED 时，按「由外到内」三层定位：
 *   ① 角色层：上游只认 system / user / assistant / tool，出现别的角色（如 OpenAI 新规的
 *      developer）必被拦，与内容无关。这一层不发请求就能判。
 *   ② 结构层：把整份请求（含 tools、消息顺序）一个字节不改地直连上游，看是否被拦。
 *      被拦 → 继续；放行 → 说明网关侧已能过，无需处理。
 *   ③ 内容层：把非 user 内容压成一段 system，走网关做段落/字符二分，找出命中的特征串。
 *
 * ★ 2026-11-01 修复漏报：旧版本跳过 ①，且 ②/③ 一律把非 user 消息拍平成一条 system，
 *   顺手把 developer 洗成了 system —— 于是真实请求被拦、脚本却报「整段通过」。
 *
 * 用法：
 *   node --env-file-if-exists=.env scripts/diag-channel.mjs <文件>
 *     <文件> 可以是：① WB_CHANNEL_DUMP 落盘的 {at, model, upstream, payload}
 *                   ② 报错那轮的请求体 JSON（含 messages，取非 user 消息做检测）
 *                   ③ 纯文本文件（当作 system 提示）
 *   可选：--model <id>（默认取请求体里的 model，再退回 DEFAULT_CHAT_MODEL）
 *
 * 成本：② 一次真实请求；③ 命中段落多时约 20~40 次。失败请求不扣费。
 */

import { readFileSync } from 'node:fs';

import { loadDotenv } from '../lib/paths.mjs';
import { probe, inspectRoles, formatRoles } from './lib/direct-chat.mjs';

loadDotenv();

const env = process.env;
const KEY = env.GATEWAY_API_KEY || '';
const HOST = env.API_HOST || '127.0.0.1';
const PORT = Number(env.API_PORT || 8787);
const URL = `http://${HOST}:${PORT}/v1/chat/completions`;

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

if (!file) {
  console.error('用法: node scripts/diag-channel.mjs <请求体.json | system.txt> [--model fast-model]');
  process.exit(2);
}
if (!KEY) {
  console.error('.env 里没有 GATEWAY_API_KEY，无法鉴权');
  process.exit(2);
}

let calls = 0;

/**
 * 判定一次：true = 快路径被上游拦下。
 * 网关会对 11128 自动做深度重试，成功时响应里带 X-Channel-Retry: deep——
 * 这种情况也算「命中」，否则脚本会把「靠兜底才过」误报成通过。
 */
async function blocked(content) {
  calls += 1;
  const res = await fetch(URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      stream: false,
      messages: [{ role: 'system', content: content || 'x' }, { role: 'user', content: 'hi' }],
    }),
  });
  if (res.status === 401) throw new Error('网关鉴权失败：检查 GATEWAY_API_KEY');
  if (res.headers.get('x-channel-retry')) {
    await res.text();
    return true;
  }
  const text = await res.text();
  let code = '';
  try {
    const j = JSON.parse(text);
    code = j.code || j.error?.code || '';
  } catch {}
  return res.status === 400 && code === 'CHANNEL_BLOCKED';
}

/** 最短触发子串：先二分最短前缀，再从左侧收缩 */
async function minimize(text) {
  let lo = 1;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (await blocked(text.slice(0, mid))) hi = mid;
    else lo = mid + 1;
  }
  const prefix = text.slice(0, lo);
  let left = 0;
  let right = prefix.length - 1;
  while (left < right) {
    const mid = (left + right + 1) >> 1;
    if (await blocked(prefix.slice(mid))) left = mid;
    else right = mid - 1;
  }
  return prefix.slice(left);
}

const rawText = readFileSync(file, 'utf8');
let body = null;
let system;
try {
  const parsed = JSON.parse(rawText);
  body = parsed.payload && Array.isArray(parsed.payload.messages) ? parsed.payload : parsed;
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  const nonUser = msgs.filter((m) => m && m.role !== 'user');
  system = nonUser
    .map((m) => (typeof m.content === 'string' ? m.content : (m.content || []).map((p) => p.text || '').join('')))
    .join('\n\n');
  console.log(`请求体：${msgs.length} 条消息，非 user ${nonUser.length} 条，${system.length} 字符`);
} catch {
  system = rawText;
  console.log(`纯文本：${system.length} 字符`);
}

const model = opt('model', (body && body.model) || parsedModelFromDump() || env.DEFAULT_CHAT_MODEL || 'fast-model');
function parsedModelFromDump() {
  try {
    return JSON.parse(rawText).model;
  } catch {
    return null;
  }
}

/* ---------------- ① 角色层：不发请求，先排掉必拦的角色 ---------------- */
if (body && Array.isArray(body.messages)) {
  const { hist, illegal } = inspectRoles(body.messages);
  console.log(`角色：${formatRoles(hist)}`);
  if (illegal.length) {
    console.log(`\n★ 定位结论：含非法角色 ${illegal.join('、')}。`);
    console.log('  上游只认 system / user / assistant / tool；developer 是 OpenAI 新规范，上游会判 11128');
    console.log('  「Illegal API invocation from an unapproved channel」，与内容、思考强度、tools 全部无关。');
    console.log('  网关 v2.5.7 起已自动把 developer 降级为 system；若仍在报，检查是否有别的未知角色。');
    process.exit(0);
  }
}

/* ---------------- ② 结构层：整份请求原样直连上游 ---------------- */
if (body && Array.isArray(body.messages)) {
  const payload = { ...body, model, stream: true };
  const r = await probe(payload);
  if (r.ok) {
    console.log(`\n整份请求直连上游：放行（HTTP ${r.status}）——当前内容与结构都能过，无需处理`);
    process.exit(0);
  }
  if (r.code !== 'CHANNEL_BLOCKED') {
    console.log(`\n整份请求直连上游：报了别的错（HTTP ${r.status} code=${r.upstreamCode ?? '-'}）：${r.message}`);
    process.exit(1);
  }
  console.log('整份请求直连上游：被拦（11128）——继续定位内容层');
}

/* ---------------- ③ 内容层：压成一段 system，走网关二分 ---------------- */
if (!(await blocked(system))) {
  console.log(`\n仅内容单独送检：通过（${calls} 次请求）`);
  if (body) {
    console.log('★ 结论：不是提示词内容的问题，而是请求结构（tools 定义 / 消息顺序 / 角色）触发校验。');
    console.log('  用 npm run replay:chat 对 tools 数组二分即可定位。');
  }
  process.exit(0);
}
console.log(`仅内容单独送检：被拦（${calls} 次请求），开始按段落定位…`);

// 段落级
const paras = system.split(/\n{2,}/).filter((p) => p.trim().length > 10);
const hits = [];
for (let i = 0; i < paras.length; i += 1) {
  if (await blocked(paras[i])) {
    hits.push(i);
    console.log(`  段落 ${i} 命中（${paras[i].length} 字符）：${paras[i].slice(0, 70).replace(/\s+/g, ' ')}…`);
  }
}

if (!hits.length) {
  console.log('单段都不命中，但整段命中——可能是多段拼接后才出现的跨段片段；请把整段文件发我进一步分析');
  process.exit(0);
}

// 字符级最小化
for (const i of hits) {
  console.log(`\n段落 ${i} 的最短触发片段：`);
  const min = await minimize(paras[i]);
  console.log(`  (${min.length} 字符) ${JSON.stringify(min)}`);
  const words = min.split(/\s+/);
  if (words.length >= 4) {
    console.log('  处理：把片段内部任意一个词换成同义说法（片段外的字改了没用），整条写进 .env 后重启：');
    console.log(`  CHANNEL_REWRITES=${words.slice(0, 6).join(' ')}=<同一句，改掉其中一个词>`);
  }
}

console.log(`\n共 ${calls} 次探测，失败请求不扣额度。`);
