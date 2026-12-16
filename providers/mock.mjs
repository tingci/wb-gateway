/**
 * Mock 适配器：无凭据也能跑通整条链路，用于本地联调与 CI。
 * 返回 1x1 透明 PNG。
 */

const PNG_1X1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

export function createMockProvider() {
  return {
    name: 'mock',
    async generate(req) {
      await sleep(50);
      return {
        images: Array.from({ length: Math.max(1, Math.min(Number(req.n) || 1, 4)) }, () => ({ b64_json: PNG_1X1 })),
        credit: 0,
        requestId: `mock-${Date.now()}`,
        echo: { model: req.model, prompt: req.prompt, size: req.size },
      };
    },
    async edit(req) {
      await sleep(50);
      return {
        images: [{ b64_json: PNG_1X1 }],
        credit: 0,
        requestId: `mock-${Date.now()}`,
        echo: { model: req.model, prompt: req.prompt, inputs: req.images?.length || 0 },
      };
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
