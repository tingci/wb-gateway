/**
 * 通道探针：确认上游各接口当前是否还在、参数形状有没有变。
 *
 * 全部用空 body 或极短请求，不触发真实生成、不消耗图片/视频额度
 * （文本会用 max_tokens:16 发一次，成本可以忽略）。
 *
 *   node scripts/probe-channels.mjs            # 只探路由是否存在
 *   node scripts/probe-channels.mjs --text     # 额外跑一次最小流式对话
 *
 * 读法：404 Route Not Found = 接口没了；400 + 业务码 = 接口还在但参数不全。
 */

import { AccountStore } from '../lib/store.mjs';
import { loadDotenv, resolveUserPath } from '../lib/paths.mjs';

const wantText = process.argv.includes('--text');

loadDotenv();
// 与网关同一锚点：相对 DATA_DIR 按项目根解析，不随启动目录变化
const store = new AccountStore(resolveUserPath(process.env.DATA_DIR || 'data'));
const cur = store.current();
if (!cur) {
  console.error('还没有账号，先在控制台导入登录态');
  process.exit(1);
}
const sec = store.secret(cur.id);
const domain = sec.domain || 'www.workbuddy.cn';
const host = `https://${domain}`;

const headers = {
  'Content-Type': 'application/json',
  Authorization: `Bearer ${sec.accessToken}`,
  'X-Domain': domain,
};

const paths = [
  // 已接入
  ['图像生成', '/v2/images/generations'],
  ['图像编辑', '/v2/images/edits'],
  ['视频提交', '/v2/videos/generations'],
  ['视频查询', '/v2/videos/tasks'],
  ['文本对话', '/v2/chat/completions'],
  ['文本补全', '/v2/completions'],
  // 未接入（存在但需要 COS 预签名上传）
  ['语音转写', '/v2/async/tasks/create'],
  // 预期不存在，用于确认前缀/版本号没变
  ['（对照·应 404）', '/v1/chat/completions'],
];

console.log(`账号：${cur.label}（${domain}）\n`);

for (const [label, p] of paths) {
  try {
    const r = await fetch(`${host}${p}`, { method: 'POST', headers, body: '{}', signal: AbortSignal.timeout(12_000) });
    const t = await r.text();
    const tag = r.status === 404 ? 'NOT FOUND' : r.status < 500 ? 'EXISTS' : 'ERR';
    console.log(`[${r.status}] ${tag.padEnd(9)} ${label.padEnd(6)} ${p}`);
    console.log(`        ${t.slice(0, 160).replace(/\s+/g, ' ')}`);
  } catch (e) {
    console.log(`[ERR] ${label} ${p} → ${e.message}`);
  }
}

if (wantText) {
  console.log('\n--- 最小流式对话（max_tokens=16） ---');
  const r = await fetch(`${host}/v2/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: process.env.PROBE_MODEL || 'fast-model',
      messages: [{ role: 'user', content: '回答两个字：你好' }],
      stream: true,
      max_tokens: 16,
    }),
  });
  console.log('HTTP', r.status, 'content-type:', r.headers.get('content-type'));
  console.log((await r.text()).slice(0, 1200));
}
