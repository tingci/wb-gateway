/**
 * replay-chat.mjs —— 把落盘的请求体「原样」打到上游，用于 11128 复现与二分定位
 *
 * 与 diag:channel 的分工：
 *   diag:channel 会把内容拍平成一条 system、也可能补做归一化 → 适合「找特征串」；
 *   replay:chat 一个字节都不改，含角色、tools、思考强度 → 适合「复现真实失败」。
 *   所以：diag 说通过、真实请求却失败时，先用 replay 复现。
 *
 * 用法：
 *   node --env-file-if-exists=.env scripts/replay-chat.mjs <请求体.json>
 *     [--model deepseek-v4.1-flash]   覆盖 model
 *     [--effort xhigh]                覆盖 reasoning_effort（none = 删除该字段）
 *     [--tools <tools.json>]          补上 tools（旧版落盘文件只存了数量时用）
 *     [--no-tools]                    强制去掉 tools
 *     [--messages <messages.json>]    换一份 messages（二分切片用）
 *
 * 退出码：0 = 上游放行；3 = 11128（CHANNEL_BLOCKED）；1 = 其他错误
 */

import { readFileSync } from 'node:fs';

import { loadDotenv } from '../lib/paths.mjs';
import { probe, inspectRoles, formatRoles } from './lib/direct-chat.mjs';

loadDotenv();

const env = process.env;
const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};
const has = (name) => args.includes(`--${name}`);

if (!file) {
  console.error('用法: node scripts/replay-chat.mjs <请求体.json> [--model id] [--effort xhigh] [--tools f.json] [--no-tools] [--messages f.json]');
  process.exit(2);
}

const raw = JSON.parse(readFileSync(file, 'utf8'));

// 三种输入都接受：① WB_CHANNEL_DUMP 落盘的 {at, model, upstream, payload}
//                ② 旧版落盘的 {at, model, tools: <数量>, messages}
//                ③ 直接是 OpenAI 请求体
const body = raw.payload && Array.isArray(raw.payload.messages) ? raw.payload : raw;

const payload = {
  ...(body.messages ? { messages: body.messages } : {}),
  model: opt('model', body.model || raw.model || env.DEFAULT_CHAT_MODEL || 'fast-model'),
  stream: true,
  // 上游只吃流式；非流式会 400 11101，别让重放被这个干扰
};

if (Array.isArray(body.tools) && body.tools.length) payload.tools = body.tools;
if (body.tool_choice) payload.tool_choice = body.tool_choice;
if (body.temperature !== undefined) payload.temperature = body.temperature;
if (body.max_tokens !== undefined) payload.max_tokens = body.max_tokens;
if (body.reasoning_effort !== undefined) payload.reasoning_effort = body.reasoning_effort;

const toolsFile = opt('tools', null);
if (toolsFile) {
  const t = JSON.parse(readFileSync(toolsFile, 'utf8'));
  payload.tools = Array.isArray(t) ? t : t.tools;
}
if (has('no-tools')) delete payload.tools;

const messagesFile = opt('messages', null);
if (messagesFile) payload.messages = JSON.parse(readFileSync(messagesFile, 'utf8'));

const effort = opt('effort', null);
if (effort !== null) {
  if (effort === 'none') delete payload.reasoning_effort;
  else payload.reasoning_effort = effort;
}

if (!Array.isArray(payload.messages) || !payload.messages.length) {
  console.error('请求体里没有 messages');
  process.exit(2);
}

// 统计口径与真实请求对齐，方便肉眼比
const nonUser = payload.messages.filter((m) => m.role !== 'user');
const charCount = (m) =>
  typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content ?? '').length;
console.log(
  `重放：${payload.messages.length} 条消息（非 user ${nonUser.length} 条，` +
    `${nonUser.reduce((n, m) => n + charCount(m), 0)} 字符），` +
    `tools ${Array.isArray(payload.tools) ? payload.tools.length : 0} 个，` +
    `model=${payload.model}，effort=${payload.reasoning_effort ?? '未传'}`,
);
const { hist, illegal } = inspectRoles(payload.messages);
console.log(`角色：${formatRoles(hist)}`);
// 上游只认 system/user/assistant/tool；出现别的角色必被 11128，先提示，免得白花一次请求
if (illegal.length) {
  console.log(`⚠ 含非白名单角色 ${illegal.join('/')}——上游会直接 11128，与内容无关`);
}

const r = await probe(payload);
if (r.ok) {
  console.log(`放行：HTTP ${r.status}`);
  process.exit(0);
}
if (r.code === 'CHANNEL_BLOCKED') {
  console.log(`被拦：11128 CHANNEL_BLOCKED（上游 code ${r.upstreamCode}）`);
  process.exit(3);
}
console.log(`其他错误：HTTP ${r.status ?? '?'} code=${r.upstreamCode ?? '-'}：${r.message}`);
process.exit(1);
