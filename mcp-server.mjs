/**
 * mcp-server.mjs —— MCP stdio ↔ 网关 HTTP 的桥
 *
 * 工具定义与账号逻辑都在网关里，这里只做传输转换，避免两处维护。
 *
 * 环境变量：
 *   GATEWAY_URL       默认 http://127.0.0.1:8787
 *   GATEWAY_API_KEY   与网关一致的访问密钥
 */

import { createInterface } from 'node:readline';

const GATEWAY_URL = (process.env.GATEWAY_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const GATEWAY_KEY = process.env.GATEWAY_API_KEY || '';

const log = (...a) => process.stderr.write(`[wb-gateway-mcp] ${a.join(' ')}\n`);

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

async function forward(msg) {
  const headers = { 'Content-Type': 'application/json' };
  if (GATEWAY_KEY) headers.Authorization = `Bearer ${GATEWAY_KEY}`;

  // 视频工具默认等到成片再返回，单次调用可能超过 10 分钟，超时要给足
  const res = await fetch(`${GATEWAY_URL}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify(msg),
    signal: AbortSignal.timeout(660_000),
  });

  if (res.status === 202) return null; // 通知类消息
  const text = await res.text();
  try { return JSON.parse(text); } catch {
    throw new Error(`网关返回非 JSON（HTTP ${res.status}）: ${text.slice(0, 200)}`);
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return log('忽略非法 JSON 行'); }

  const isNotification = msg.id === undefined;
  forward(msg)
    .then((out) => { if (out && !isNotification) send(out); })
    .catch((e) => {
      log(`转发失败: ${e.message}`);
      if (!isNotification) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: e.message } });
    });
});

rl.on('close', () => process.exit(0));

log(`ready, gateway=${GATEWAY_URL}`);
