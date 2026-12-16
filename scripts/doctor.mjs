/**
 * doctor.mjs —— 启动前自检
 *
 * 用法：
 *   node --env-file-if-exists=.env scripts/doctor.mjs          仅检查配置
 *   node --env-file-if-exists=.env scripts/doctor.mjs --live   额外验证网关连通并试生成一张图
 *
 * 注意：--live 会真实消耗一次账号额度（mock 除外）。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { loadDotenv, resolveUserPath } from '../lib/paths.mjs';

// 从任意目录执行都不影响：.env 与 data 一律按项目根定位
loadDotenv();

const env = process.env;
const live = process.argv.includes('--live');

const ok = (m) => console.log(`  [OK]   ${m}`);
const warn = (m) => console.log(`  [WARN] ${m}`);
const bad = (m) => console.log(`  [FAIL] ${m}`);

let fatal = 0;
let warned = 0;

const provider = (env.PROVIDER || 'workbuddy').toLowerCase();
const port = Number(env.API_PORT || 8787);
const host = env.API_HOST || '127.0.0.1';
const dataDir = resolveUserPath(env.DATA_DIR || 'data');
const prefix = env.WB_PREFIX_PATH ?? '/plugin';
const platform = env.WB_PLATFORM || 'workbuddy';
const mask = (s) => (!s ? '' : s.length <= 8 ? `${s.slice(0, 2)}***` : `${s.slice(0, 4)}***${s.slice(-4)}`);

console.log('\nwb-gateway 自检\n=================');
console.log(`  provider       : ${provider}`);
console.log(`  listen         : http://${host}:${port}`);
console.log(`  data dir       : ${dataDir}`);
console.log(`  default model  : ${env.DEFAULT_IMAGE_MODEL || 'hunyuan-image-v3.0'}`);
console.log('');

console.log('配置检查');
if (!['workbuddy', 'openai', 'mock'].includes(provider)) {
  bad(`PROVIDER="${provider}" 无效，可选 workbuddy | openai | mock`);
  fatal++;
}

if (provider === 'workbuddy') {
  ok(`WB_BASE_URL: ${env.WB_BASE_URL || 'https://www.workbuddy.cn（默认）'}`);
  ok(`鉴权接口前缀: /v2${prefix}  platform=${platform}`);
  ok('登录方式: 启动后在控制台点「浏览器登录」，无需手抄 token');

  const file = join(dataDir, 'accounts.json');
  if (!existsSync(file)) {
    warn(`尚无账号库（${file}），首次启动后请到控制台登录`);
    warned++;
  } else {
    try {
      const data = JSON.parse(readFileSync(file, 'utf-8'));
      const accounts = data.accounts || [];
      const expired = accounts.filter((a) => a.status === 'expired').length;
      if (!accounts.length) { warn('账号库为空，请到控制台登录'); warned++; }
      else if (expired) { warn(`已有 ${accounts.length} 个账号，其中 ${expired} 个已失效，需重新登录`); warned++; }
      else ok(`账号库：${accounts.length} 个账号，均可用`);
      // 迁移时最容易漏的：只带了 accounts.json 没带 secret.key，密文解不开
      if (accounts.length && !existsSync(join(dataDir, 'secret.key'))) {
        warn(`缺少密钥 ${join(dataDir, 'secret.key')}：账号密文无法解密，需要连同 secret.key 一起迁过来`);
        warned++;
      }
    } catch {
      bad(`${file} 解析失败，可能已损坏`);
      fatal++;
    }
  }

  const branch = env.WB_MODEL_BRANCH || 'auto';
  const model = env.DEFAULT_IMAGE_MODEL || 'hunyuan-image-v3.0';
  if (branch === 'auto') {
    const guess = model.startsWith('hunyuan-') ? 'hunyuan' : 'openai';
    warn(`WB_MODEL_BRANCH=auto → 按 id 前缀判定为 "${guess}" 分支（${model}）`);
  } else ok(`WB_MODEL_BRANCH=${branch}`);
}

if (provider === 'openai') {
  if (env.OPENAI_IMAGE_BASE_URL) ok(`OPENAI_IMAGE_BASE_URL: ${env.OPENAI_IMAGE_BASE_URL}`);
  else { bad('OPENAI_IMAGE_BASE_URL 未设置'); fatal++; }
  if (env.OPENAI_IMAGE_API_KEY) ok(`OPENAI_IMAGE_API_KEY 已设置（${mask(env.OPENAI_IMAGE_API_KEY)}）`);
  else warn('OPENAI_IMAGE_API_KEY 未设置：若上游需要鉴权会返回 401');
}

if (provider === 'mock') ok('mock 适配器：无需任何凭据，仅用于联调');

if (env.GATEWAY_API_KEY) ok(`GATEWAY_API_KEY 已设置（${mask(env.GATEWAY_API_KEY)}）`);
else { warn('GATEWAY_API_KEY 未设置：任何能访问该端口的人都能调用，生产必须设置'); warned++; }

if (env.ALLOWED_MODELS) ok(`ALLOWED_MODELS: ${env.ALLOWED_MODELS}`);
else { warn('ALLOWED_MODELS 为空：调用方可指定任意模型 id'); warned++; }

if (host !== '127.0.0.1' && host !== 'localhost' && !env.GATEWAY_API_KEY) {
  bad(`监听 ${host} 但未设 GATEWAY_API_KEY，等于把账号额度对外开放`);
  fatal++;
}

console.log('');
if (!live) {
  console.log(fatal ? `结论：${fatal} 项阻断问题，先修再启动` : `结论：配置可用${warned ? `（${warned} 项建议改进）` : ''}，可启动 server.mjs`);
  process.exit(fatal ? 1 : 0);
}

console.log('连通性检查（--live）');
const base = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`;
const auth = env.GATEWAY_API_KEY ? { Authorization: `Bearer ${env.GATEWAY_API_KEY}` } : {};

try {
  const h = await fetch(`${base}/healthz`);
  ok(`/healthz → ${JSON.stringify(await h.json())}`);
} catch (e) {
  bad(`连不上 ${base}/healthz：${e.message}（网关没起？先运行 npm start）`);
  process.exit(1);
}

if (provider === 'workbuddy') {
  try {
    const r = await fetch(`${base}/api/status`, { headers: auth });
    const st = await r.json();
    const total = st.accounts?.total ?? 0;
    if (!total) { bad('网关里还没有账号，先打开控制台点「浏览器登录」'); process.exit(1); }
    ok(`账号 ${total} 个，当前：${st.accounts.current?.label}（${st.accounts.current?.status}）`);
  } catch (e) {
    bad(`账号状态查询失败：${e.message}`);
    process.exit(1);
  }
}

try {
  const r = await fetch(`${base}/v1/images/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...auth },
    body: JSON.stringify({ prompt: 'a red circle on white background', n: 1 }),
  });
  const j = await r.json();
  if (!r.ok) {
    bad(`生成失败 HTTP ${r.status}: ${j.error?.message || JSON.stringify(j)}`);
    process.exit(1);
  }
  const b64 = j.data?.[0]?.b64_json || '';
  const bytes = Math.round((b64.length * 3) / 4);
  const size = bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`;
  ok(`生成成功：${j.data?.length} 张，约 ${size}${j.usage?.credit !== undefined ? `，credit=${j.usage.credit}` : ''}`);
  console.log('\n结论：端到端可用。');
} catch (e) {
  bad(`生成请求异常：${e.message}`);
  process.exit(1);
}
