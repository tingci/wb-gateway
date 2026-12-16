/**
 * WorkBuddy 图像通道适配器（按账号调用）
 *
 *   POST {base}/v2/images/generations
 *   POST {base}/v2/images/edits
 *
 * 请求头与错误处理在 workbuddy-common.mjs，与视频 / 文本适配器共用。
 */

import { createUpstreamClient } from './workbuddy-common.mjs';

export function createWorkbuddyProvider(cfg = {}) {
  const client = createUpstreamClient(cfg);
  const modelBranch = cfg.modelBranch || 'auto';

  function buildBody(req, model) {
    const branch = modelBranch !== 'auto'
      ? modelBranch
      : (String(model).startsWith('hunyuan-') ? 'hunyuan' : 'openai');

    const body = { model, prompt: req.prompt, size: req.size || '1024x1024' };

    if (branch === 'hunyuan') {
      body.n = req.n || 1;
      if (req.footnote) body.footnote = req.footnote;
      if (req.revise !== undefined) body.revise = { value: req.revise };
    } else {
      body.response_format = 'b64_json';
      if (req.n) body.n = req.n;
      if (req.quality) body.quality = req.quality;
      if (req.style) body.style = req.style;
      if (req.background) body.background = req.background;
    }

    if (req.images?.length) {
      body.image = req.images.length === 1 ? req.images[0] : req.images;
      if (req.input_fidelity) body.input_fidelity = req.input_fidelity;
    }
    return body;
  }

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
      images: items.map((it) => ({ b64_json: it.b64_json, url: it.url })),
      credit: payload.usage?.credit,
      requestId,
      model,
      prompt,
    };
  }

  return {
    name: 'workbuddy',
    async generate(req, account, model) {
      return call('/v2/images/generations', buildBody(req, model), account, model, req.prompt);
    },
    async edit(req, account, model) {
      if (!req.images?.length) throw new Error('edits 接口必须提供至少一张输入图');
      return call('/v2/images/edits', buildBody(req, model), account, model, req.prompt);
    },
  };
}
