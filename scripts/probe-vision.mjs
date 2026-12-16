/**
 * 视觉能力探针：造一张可判读的测试图，走网关 /v1/chat/completions 问模型「图里是什么颜色」。
 *
 * 用来判定「图片输入不被支持」到底发生在哪一层：
 *   - 上游 400 / code=14401 之类 → 该模型 / 该渠道不支持图像；
 *   - 200 且答对颜色 → 上游支持，问题出在客户端（DSH）的能力声明或拦截。
 *
 * 用法：node scripts/probe-vision.mjs [model]
 */

import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { PROJECT_ROOT } from '../lib/paths.mjs';

const MODEL = process.argv[2] || 'deepseek-v4.1-flash';
const PORT = process.env.API_PORT || 8787;
const KEY = process.env.GATEWAY_API_KEY || '';

/* ---------- 极简 PNG 编码器：左半纯红、右半纯蓝，中间一条黑色竖带 ---------- */
const W = 240;
const H = 120;

function crc32(buf) {
  let c;
  const table = [];
  for (let n = 0; n < 256; n++) {
    c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function makePng() {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolor RGB
  const raw = Buffer.alloc(H * (1 + W * 3));
  for (let y = 0; y < H; y++) {
    const row = y * (1 + W * 3);
    raw[row] = 0; // filter: none
    for (let x = 0; x < W; x++) {
      const p = row + 1 + x * 3;
      const isBar = x >= 110 && x < 130;
      raw[p] = isBar ? 0 : x < 120 ? 220 : 0;
      raw[p + 1] = isBar ? 0 : x < 120 ? 30 : 40;
      raw[p + 2] = isBar ? 0 : x < 120 ? 40 : 230;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const png = makePng();
const dir = join(PROJECT_ROOT, 'tmp');
mkdirSync(dir, { recursive: true });
const file = join(dir, 'vision-probe.png');
writeFileSync(file, png);
console.log(`测试图：${file}（${png.length} bytes，左红右蓝，中间黑竖条）\n`);

const body = {
  model: MODEL,
  stream: false,
  max_tokens: 200,
  messages: [
    {
      role: 'user',
      content: [
        { type: 'text', text: '这张图左半边和右半边分别是什么颜色？只回答颜色，不要解释。' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${png.toString('base64')}` } },
      ],
    },
  ],
};

const started = Date.now();
const res = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(120_000),
});

const text = await res.text();
console.log(`HTTP ${res.status}  耗时 ${Date.now() - started}ms`);
try {
  const json = JSON.parse(text);
  console.log(JSON.stringify(json, null, 2).slice(0, 2500));
} catch {
  console.log(text.slice(0, 2500));
}
