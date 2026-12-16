/**
 * 通用 OpenAI 兼容图像适配器（备用出口）
 * 适用于任何实现 POST /images/generations 的服务：官方混元开放平台网关、
 * 自建 ComfyUI 网关、第三方聚合等。
 */

export function createOpenAIProvider(cfg) {
  const base = (cfg.baseUrl || '').replace(/\/+$/, '');
  const key = cfg.apiKey;
  const timeoutMs = Number(cfg.timeoutMs || 180_000);
  if (!base) throw new Error('缺少 OPENAI_IMAGE_BASE_URL');

  return {
    name: 'openai-compat',
    async generate(req) {
      const body = {
        model: req.model,
        prompt: req.prompt,
        n: req.n || 1,
        size: req.size || '1024x1024',
        response_format: 'b64_json',
      };
      const res = await fetch(`${base}/images/generations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(key ? { Authorization: `Bearer ${key}` } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`上游 HTTP ${res.status}：${json.error?.message || JSON.stringify(json)}`);
      return { images: json.data || [], credit: json.usage?.credit };
    },
    async edit() {
      throw new Error('openai-compat 适配器暂未实现 edits，请使用 workbuddy 适配器或自行扩展');
    },
  };
}
