/**
 * WorkBuddy 登录态图像扩展参数示例与自检脚本。
 *
 *   node scripts/example-image-ext.mjs                 # 跑全部用例
 *   node scripts/example-image-ext.mjs gen-extras edit-single
 *
 * 依赖：网关已启动、.env 里设置了 GATEWAY_API_KEY，且至少有 1 个 cn 与 1 个 intl 账号。
 * 注意：真实调用会消耗 credit（每个生成用例约 3～8 credit）。
 */
import { loadDotenv } from '../lib/paths.mjs';

loadDotenv();
const BASE = process.env.GATEWAY_BASE || 'http://127.0.0.1:8787';
const KEY = process.env.GATEWAY_API_KEY || '';
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const TINY_PNG_BUF = Buffer.from(TINY_PNG.split(',')[1], 'base64');

const ALL = ['gen-extras', 'edit-single', 'edit-json', 'edit-mask', 'multiturn', 'errors'];
const want = process.argv.slice(2);
const cases = want.length ? want : ALL;

function headers(json = true) {
  return { ...(json ? { 'Content-Type': 'application/json' } : {}), Authorization: `Bearer ${KEY}` };
}

async function post(path, body, json = true) {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: headers(json),
    body: json ? JSON.stringify(body) : body,
    signal: AbortSignal.timeout(180_000),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

function show(tag, r) {
  const j = r.json || {};
  const err = j.error;
  console.log(`  [${tag}] HTTP ${r.status} ${err ? `ERROR ${err.upstream_code || err.code || ''}: ${err.message}` : 'OK'}`);
  if (!err) {
    console.log(`    data=${j.data?.length || 0} credit=${j.usage?.credit ?? '-'} tokens=${j.usage?.total_tokens ?? '-'}` +
      ` request_id=${j.request_id || '-'} upstream_model=${j.upstream_model || '-'}` +
      ` assembled_history=${j.assembled_history?.length ?? '-'}`);
    if (j.data?.[0]?.url) console.log(`    url=${j.data[0].url.slice(0, 110)}...`);
  }
  return j;
}

const CASES = {
  /** 1. 文生图：footnote / revise / use_search_tool / user / quality / style / background */
  async 'gen-extras'() {
    return show('gen-extras', await post('/v1/images/generations', {
      model: 'intl/hy-image-3.5',
      prompt: '一只戴红围巾的橘猫，简洁背景',
      size: '512x512',
      n: 1,
      footnote: 'WB-TEST',
      revise: true,
      use_search_tool: false,
      user: 'demo-user',
      quality: 'standard',
      style: 'vivid',
      background: 'opaque',
    }));
  },

  /** 2. 单图 multipart 改图：image（文件）+ seed / footnote / input_fidelity */
  async 'edit-single'() {
    const png = TINY_PNG_BUF;
    const fd = new FormData();
    fd.append('prompt', '把图中主体改成一只红苹果');
    fd.append('model', 'intl/hy-image-3.5');
    fd.append('seed', '42');
    fd.append('footnote', 'EDIT-42');
    fd.append('input_fidelity', 'high');
    fd.append('use_search_tool', 'false');
    fd.append('user', 'demo-user');
    fd.append('image', new Blob([png], { type: 'image/png' }), 'tiny.png');
    return show('edit-single', await post('/v1/images/edits', fd, false));
  },

  /** 3. JSON 改图：image_url（参考图 URL 数组，支持 data URI 或公网 http(s)） */
  async 'edit-json'() {
    return show('edit-json', await post('/v1/images/edits', {
      model: 'intl/hy-image-3.5',
      prompt: '把图中主体改成一只蓝杯子',
      image_url: [TINY_PNG],
      size: '512x512',
      seed: 7,
    }));
  },

  /** 4. multipart 蒙版：mask（文件字段或文本 data URI / URL） */
  async 'edit-mask'() {
    const png = TINY_PNG_BUF;
    const fd = new FormData();
    fd.append('prompt', '把图中主体改成蓝色');
    fd.append('model', 'intl/hy-image-3.5');
    fd.append('seed', '99');
    fd.append('mask', TINY_PNG);
    fd.append('image', new Blob([png], { type: 'image/png' }), 'tiny.png');
    return show('edit-mask', await post('/v1/images/edits', fd, false));
  },

  /** 5. 多轮编辑（cn 站点）：messages + assembled_history 回灌 */
  async 'multiturn'() {
    const messages = [{ role: 'user', content: [
      { type: 'image_url', image_url: { url: TINY_PNG } },
      { type: 'text', text: '画一只红苹果' },
    ] }];
    const r1 = show('multiturn-round1', await post('/v1/images/edits', {
      model: 'cn/hy-image-3.5', messages, size: '512x512',
    }));
    if (!r1.assembled_history) return r1;
    const r2 = show('multiturn-round2', await post('/v1/images/edits', {
      model: 'cn/hy-image-3.5',
      messages: [...messages, ...r1.assembled_history, { role: 'user', content: [{ type: 'text', text: '把苹果换成梨' }] }],
      size: '512x512',
    }));
    const url = r2.data?.[0]?.url;
    if (url) {
      try {
        const d = await fetch(url, { signal: AbortSignal.timeout(10_000) });
        console.log(`    round2 图片可下载: HTTP ${d.status} ${d.headers.get('content-type')} ${(await d.arrayBuffer()).byteLength}B`);
      } catch (e) { console.log(`    round2 图片下载失败: ${e.message}`); }
    }
    return r2;
  },

  /** 6. 参数边界的负例（不消耗 credit） */
  async 'errors'() {
    const cases = [
      ['seed 越界', await post('/v1/images/edits', { model: 'intl/hy-image-3.5', prompt: 'x', images: [TINY_PNG], seed: 9999999999 })],
      ['messages 用于 generations', await post('/v1/images/generations', { model: 'cn/hy-image-3.5', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })],
      ['extra_parameters 不支持项', await post('/v1/images/edits', { model: 'intl/hy-image-3.5', prompt: 'x', images: [TINY_PNG], extra_parameters: { resolution: '720P' } })],
    ];
    for (const [tag, r] of cases) show(tag, r);
  },
};

console.log(`网关: ${BASE} | 用例: ${cases.join(', ')}\n`);
for (const tag of cases) {
  if (!CASES[tag]) { console.error(`未知用例: ${tag}（可选: ${ALL.join(', ')}）`); process.exitCode = 1; continue; }
  await CASES[tag]();
}
