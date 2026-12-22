/**
 * WorkBuddy 图像通道适配器（按账号调用）
 *
 *   POST {base}/v2/images/generations
 *   POST {base}/v2/images/edits
 *
 * 请求头与错误处理在 workbuddy-common.mjs，与视频 / 文本适配器共用。
 *
 * 上游字段以 Go struct 为准（经零额度类型错配探测确认）：
 *   CreateImageRequest: prompt, n, size, quality, style, background,
 *     response_format, footnote, moderation(string), revise(BoolWrapper),
 *     use_search_tool(BoolWrapper), user, extra_parameters{aspect_ratio,resolution}, stream
 *   EditImageRequest: 以上全部 + image([]string), image_url([]string),
 *     mask(string), seed(int32), input_fidelity, messages([]*ImageMessage), image_data
 * 多轮 messages 必须配合 stream=true；cn 后端走 SSE 并返回 assembled_history，
 * 国际版 maas 后端不支持 stream=true（11103）。
 */

import { createUpstreamClient } from './workbuddy-common.mjs';

/**
 * 上游多轮 SSE 返回的图片地址有时落在 cos-internal 内网域名，本机/下游都不可达；
 * 同 bucket 的公网 COS 域名对同一签名有效（q-header-list 为空），替换后即可正常下载。
 */
function publicImageUrl(url) {
  return String(url || '').replace(
    /\.cos-internal\.([a-z0-9-]+)\.tencentcos\.cn/i,
    '.cos.$1.myqcloud.com',
  );
}

/** v2.BoolWrapper 接受 {value: bool}；网关统一转成这个形状 */
function boolWrapper(v) {
  if (v === undefined || v === null) return undefined;
  return { value: Boolean(v) };
}

function buildBody(req, model, isEdit, modelBranch = 'auto') {
  const multiTurn = isEdit && Array.isArray(req.messages) && req.messages.length > 0;
  const useHunyuan = modelBranch === 'hunyuan'
    || (modelBranch === 'auto' && String(model).startsWith('hunyuan-'));

  // 多轮编辑走 Chat/Messages 协议：上游要求 stream=true，且不再带 prompt/image
  if (multiTurn) {
    const body = { model, stream: true, messages: req.messages };
    if (req.size) body.size = req.size;
    if (req.footnote !== undefined) body.footnote = req.footnote;
    if (req.use_search_tool !== undefined) body.use_search_tool = boolWrapper(req.use_search_tool);
    if (req.user !== undefined) body.user = req.user;
    if (req.seed !== undefined) body.seed = req.seed;
    if (req.mask !== undefined) body.mask = req.mask;
    addExtraParameters(body, req);
    return body;
  }

  const body = { model, prompt: req.prompt, size: req.size || '1024x1024' };

  if (useHunyuan) {
    body.n = req.n || 1;
    if (req.footnote) body.footnote = req.footnote;
    if (req.revise !== undefined) body.revise = boolWrapper(req.revise);
  } else {
    body.response_format = 'b64_json';
    if (req.n) body.n = req.n;
    if (req.quality) body.quality = req.quality;
    if (req.style) body.style = req.style;
    if (req.background) body.background = req.background;
    if (req.footnote !== undefined) body.footnote = req.footnote;
    if (req.revise !== undefined) body.revise = boolWrapper(req.revise);
  }

  if (req.use_search_tool !== undefined) body.use_search_tool = boolWrapper(req.use_search_tool);
  if (req.user !== undefined) body.user = req.user;
  addExtraParameters(body, req);

  // /v2/images/edits 的 image 是 []string，单图也必须是数组；
  // /v2/images/generations 的 Go struct 根本没有 image 字段，传了会被静默丢弃。
  if (isEdit) {
    if (req.images?.length) body.image = req.images;
    if (req.image_url?.length) body.image_url = req.image_url;
    if (req.mask !== undefined) body.mask = req.mask;
    if (req.input_fidelity !== undefined) body.input_fidelity = req.input_fidelity;
    if (req.seed !== undefined) body.seed = req.seed;
  }
  return body;
}

function addExtraParameters(body, req) {
  const extra = {};
  if (req.extra_parameters && typeof req.extra_parameters === 'object') {
    if (req.extra_parameters.aspect_ratio !== undefined) extra.aspect_ratio = String(req.extra_parameters.aspect_ratio);
    if (req.extra_parameters.resolution !== undefined) extra.resolution = String(req.extra_parameters.resolution);
  }
  if (req.resolution !== undefined) extra.resolution = String(req.resolution);
  if (Object.keys(extra).length) body.extra_parameters = extra;
}

export function createWorkbuddyProvider(cfg = {}) {
  const client = createUpstreamClient(cfg);
  const modelBranch = cfg.modelBranch || 'auto';

  async function call(path, body, account, model, prompt) {
    const { data, requestId } = await client.postJson(path, body, account);
    const payload = data ?? {};
    const items = payload.data ?? payload.images ?? [];
    if (!items.length) {
      const err = new Error('上游未返回图像数据');
      err.status = 502;
      throw err;
    }

    return {
      images: items.map((it) => ({ b64_json: it.b64_json, url: publicImageUrl(it.url) })),
      credit: payload.usage?.credit,
      requestId,
      model,
      prompt,
    };
  }

  /**
   * 解析多轮编辑的 SSE 帧：收集 image delta、usage、assembled_history 与真实上游模型名。
   * 标准 OpenAI 图像同步响应之外，把 assembled_history 原样交还下游，供下一轮回灌。
   */
  async function callStream(path, body, account, model, prompt) {
    const { text } = await client.postText(path, body, account);
    let requestId = '';
    let upstreamModel = '';
    let upstreamRound = null;
    let usage = null;
    let assembledHistory = null;
    let streamError = null;
    const images = [];

    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let frame;
      try { frame = JSON.parse(payload); } catch { continue; }
      if (frame.id) requestId = frame.id;
      if (frame.model) upstreamModel = frame.model;
      if (frame.round !== undefined) upstreamRound = frame.round;
      if (frame.usage) usage = frame.usage;
      if (frame.assembled_history) assembledHistory = frame.assembled_history;
      if (frame.error) streamError = frame.error;
      const delta = frame.choices?.[0]?.delta;
      if (delta?.type === 'image' && delta.image?.url) {
        images.push({ url: publicImageUrl(delta.image.url), width: delta.image.width, height: delta.image.height });
      }
      if (frame.choices?.[0]?.finish_reason === 'error' && !streamError) {
        streamError = { message: '上游图像生成失败（finish_reason=error）' };
      }
    }

    if (assembledHistory) {
      assembledHistory = assembledHistory.map((msg) => ({
        ...msg,
        ...(Array.isArray(msg.content) ? {
          content: msg.content.map((part) => ({
            ...part,
            ...(part?.image_url?.url ? { image_url: { ...part.image_url, url: publicImageUrl(part.image_url.url) } } : {}),
          })),
        } : {}),
      }));
    }

    if (streamError) {
      const err = new Error(`上游图像流式错误: ${streamError.message || JSON.stringify(streamError)}`);
      err.status = 502;
      err.upstreamCode = streamError.code;
      throw err;
    }
    if (!images.length) {
      const err = new Error('上游未返回图像数据');
      err.status = 502;
      throw err;
    }

    return {
      images,
      requestId,
      model,
      prompt,
      upstreamModel,
      upstreamRound,
      usage,
      assembledHistory,
    };
  }

  return {
    name: 'workbuddy',
    async generate(req, account, model) {
      if (Array.isArray(req.messages) && req.messages.length) {
        const err = new Error('messages 多轮编辑仅支持 /v1/images/edits，请改用该接口');
        err.status = 400;
        throw err;
      }
      return call('/v2/images/generations', buildBody(req, model, false, modelBranch), account, model, req.prompt);
    },
    async edit(req, account, model) {
      if (!req.images?.length && !req.image_url?.length && !Array.isArray(req.messages)) {
        throw new Error('edits 接口必须提供至少一张输入图或 messages');
      }
      const body = buildBody(req, model, true, modelBranch);
      if (body.stream) return callStream('/v2/images/edits', body, account, model, req.prompt);
      return call('/v2/images/edits', body, account, model, req.prompt);
    },
  };
}
