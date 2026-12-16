/**
 * SSE 工具：读流、取 data 段、把 OpenAI chat chunk 合并成一条完整回复。
 *
 * 上游的文本接口只支持流式（非流式会返回 code=11101），
 * 所以网关对外既能原样转发 SSE，也能在内部把 chunk 拼成非流式响应。
 */

/** 逐行读取 SSE 流（保留空行，调用方可自行判断帧边界） */
export async function* readSseLines(stream) {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of stream) {
    buf += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      let line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      yield line;
    }
  }
  buf += decoder.decode();
  if (buf) yield buf.replace(/\r$/, '');
}

/** 从一行里取 data 内容；注释行 / 非 data 行返回 null */
export function sseData(line) {
  const t = line.trim();
  if (!t || t.startsWith(':')) return null;
  if (!t.startsWith('data:')) return null;
  return t.slice(5).trim();
}

export function newAccumulator() {
  return {
    id: '',
    model: '',
    created: null,
    role: 'assistant',
    content: '',
    reasoning: '',
    toolCalls: new Map(), // index -> { id, type, name, arguments }
    finishReason: null,
    usage: null,
  };
}

/** 把一条 `chat.completion.chunk` 并入累加器 */
export function mergeChunk(acc, json) {
  if (!json || typeof json !== 'object') return acc;
  if (json.id) acc.id = json.id;
  if (json.model) acc.model = json.model;
  if (json.created) acc.created = json.created;
  if (json.usage) acc.usage = json.usage;

  for (const choice of json.choices || []) {
    const delta = choice.delta || {};
    if (delta.role) acc.role = delta.role;
    if (typeof delta.content === 'string') acc.content += delta.content;
    if (typeof delta.reasoning_content === 'string') acc.reasoning += delta.reasoning_content;

    for (const tc of delta.tool_calls || []) {
      const idx = tc.index ?? 0;
      const cur = acc.toolCalls.get(idx) || { id: '', type: 'function', name: '', arguments: '' };
      if (tc.id) cur.id = tc.id;
      if (tc.type) cur.type = tc.type;
      if (tc.function?.name) cur.name += tc.function.name;
      if (typeof tc.function?.arguments === 'string') cur.arguments += tc.function.arguments;
      acc.toolCalls.set(idx, cur);
    }

    if (choice.finish_reason) acc.finishReason = choice.finish_reason;
  }
  return acc;
}

/** 累加器 → 非流式 `chat.completion` 对象 */
export function toCompletion(acc) {
  const message = { role: acc.role || 'assistant', content: acc.content };
  if (acc.reasoning) message.reasoning_content = acc.reasoning;
  if (acc.toolCalls.size) {
    message.tool_calls = [...acc.toolCalls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([idx, tc]) => ({
        index: idx,
        id: tc.id || `call_${idx}`,
        type: tc.type || 'function',
        function: { name: tc.name, arguments: tc.arguments || '{}' },
      }));
  }

  const out = {
    id: acc.id || `chatcmpl-${crypto.randomUUID()}`,
    object: 'chat.completion',
    created: acc.created || Math.floor(Date.now() / 1000),
    model: acc.model,
    choices: [{ index: 0, message, logprobs: null, finish_reason: acc.finishReason || 'stop' }],
  };
  if (acc.usage) {
    out.usage = {
      ...acc.usage,
      ...(typeof acc.usage.credit === 'number' ? { credit: acc.usage.credit } : {}),
    };
  }
  return out;
}
