/**
 * WorkBuddy 视频通道适配器（按账号调用）
 *
 *   POST {base}/v2/videos/generations   → { data: { id: <taskId> } }
 *   POST {base}/v2/videos/tasks         → { data: { status, data: [{ url }], usage } }
 *
 * 异步任务：提交拿 taskId，再轮询到 completed / failed。
 * 轮询循环放在网关层（server.mjs），这里只做单次提交与单次查询，
 * 这样 HTTP 接口既能"提交即返回"，也能"等到底再返回"，两条路复用同一份协议。
 *
 * 请求体（逆向自客户端 VideoService）：
 *   { prompt, model, seconds, negative_prompt, watermark: true,
 *     image_url?, last_image_url?,
 *     extra_parameters: { resolution, enable_audio, aspect_ratio? } }
 * aspect_ratio 只在文生视频时有意义，带首帧时上游会忽略，这里直接不发。
 */

import { createUpstreamClient } from './workbuddy-common.mjs';

const MAX_PROMPT = 2500;
const ASPECT_RATIOS = ['16:9', '9:16', '1:1'];

const badRequest = (msg) => Object.assign(new Error(msg), { status: 400 });

export function createWorkbuddyVideoProvider(cfg = {}) {
  const client = createUpstreamClient(cfg);

  /**
   * @param {object} req  { prompt, seconds, negative_prompt, image, last_image, resolution, enable_audio, aspect_ratio }
   * @param {object} account
   * @param {string} model
   * @param {object} caps 模型能力（来自本机产品配置），用于填默认值
   */
  async function submit(req, account, model, caps = {}) {
    const prompt = String(req.prompt ?? '');
    const hasImage = !!(req.image || req.last_image);

    if (!hasImage && !prompt.trim()) throw badRequest('文生视频必须提供 prompt');
    if (prompt.length > MAX_PROMPT) throw badRequest(`prompt 不能超过 ${MAX_PROMPT} 字`);
    if ((req.negative_prompt?.length ?? 0) > MAX_PROMPT) throw badRequest(`negative_prompt 不能超过 ${MAX_PROMPT} 字`);

    const minSeconds = caps.minSeconds;
    const maxSeconds = caps.maxSeconds;
    const seconds = req.seconds ?? caps.defaultSeconds ?? 5;
    if (req.seconds !== undefined && req.seconds !== null) {
      if (!Number.isFinite(Number(req.seconds))) throw badRequest('seconds 必须是数字');
      if (minSeconds !== undefined && maxSeconds !== undefined && (seconds < minSeconds || seconds > maxSeconds)) {
        throw badRequest(`模型 ${model} 的 seconds 只支持 ${minSeconds}~${maxSeconds}`);
      }
    }

    const allowedRes = caps.resolutions?.length ? new Set(caps.resolutions) : null;
    const fallbackRes = caps.defaultResolution || '1080P';
    let resolution = req.resolution || fallbackRes;
    const warnings = [];
    if (req.resolution && allowedRes && !allowedRes.has(req.resolution)) {
      warnings.push(`模型 ${model} 不支持 resolution=${req.resolution}，已改用 ${fallbackRes}`);
      resolution = fallbackRes;
    }

    const body = {
      prompt,
      model,
      seconds,
      negative_prompt: req.negative_prompt ?? '',
      watermark: true,
    };
    if (req.image) body.image_url = req.image;
    if (req.last_image) body.last_image_url = req.last_image;

    const extra = { resolution, enable_audio: req.enable_audio !== false };
    if (hasImage) {
      if (req.aspect_ratio) warnings.push('图生视频由首帧决定画幅，aspect_ratio 已忽略');
    } else {
      const ar = req.aspect_ratio || caps.defaultAspectRatio || '16:9';
      if (!ASPECT_RATIOS.includes(ar)) throw badRequest(`aspect_ratio 只支持 ${ASPECT_RATIOS.join(' / ')}`);
      extra.aspect_ratio = ar;
    }
    body.extra_parameters = extra;

    const { data, requestId } = await client.postJson('/v2/videos/generations', body, account);
    const taskId = data?.id;
    if (!taskId) {
      const err = new Error('上游未返回任务 id');
      err.status = 502;
      throw err;
    }

    return { taskId, requestId, mode: hasImage ? 'image-to-video' : 'text-to-video', body, warnings };
  }

  /** 单次查询任务状态，不轮询 */
  async function task(taskId, account) {
    if (!taskId) throw badRequest('task_id 不能为空');
    const { data, requestId } = await client.postJson('/v2/videos/tasks', { task_id: taskId }, account);
    const d = data || {};
    const status = d.status || 'unknown';
    return {
      taskId,
      status,
      done: status === 'completed' || status === 'failed',
      failed: status === 'failed',
      videos: Array.isArray(d.data) ? d.data.filter((x) => x?.url).map((x) => ({ url: x.url })) : [],
      credit: d.usage?.credit,
      requestId,
      raw: d,
    };
  }

  return { name: 'workbuddy-video', submit, task };
}
