/**
 * 站点档位（variant）——国内版 / 国际版差异的单一事实来源
 *
 * 为什么需要这一层：
 *   WorkBuddy 国内版与国际版是「同一套登录协议、不同后端」的两个独立租户。
 *   登录三步（auth/state → auth/token → account）与 /v2/plugin 前缀完全一致，
 *   差异集中在四个值：域名、platform、launch_schema、客户端 applicationName。
 *   把这四个值集中在这里，其它模块只认 site id，不再各自散落域名/平台字面量，
 *   避免「拿国内版的 state 去国际版换 token」这类跨档位串号（见下方 resolveSite）。
 *
 * 数据来源（2026-12-16 本机实测，非臆测）：
 *   国内版 product.json：endpoint=www.workbuddy.cn, authentication.platform=workbuddy,
 *     authentication.id=workbuddy-desktop, type=account-scoped-external-link
 *   国际版 acc-product-config-v3.json（~/.workbuddy-ai--old/cache/）：
 *     endpoint=www.workbuddy.ai, authentication.platform=workbuddy-ai,
 *     applicationName=workbuddy-ai, authentication.id=workbuddy-desktop-ai,
 *     type=cli-external-link, urlProtocol=workbuddy-ai
 *   国际版 auth/state 实测：POST https://www.workbuddy.ai/v2/plugin/auth/state?platform=workbuddy-ai
 *     返回 {state, authUrl:https://www.workbuddy.ai/login?platform=workbuddy-ai&state=...}，code=0。
 *
 * 设计约束（重要）：
 *   - 默认站点是 cn，默认 baseUrl 保持 www.workbuddy.cn —— 国内版行为零变化。
 *   - 账号/会话未标记 site 时一律按 cn 处理，老账号无需迁移、接口契约不变。
 *   - 站点在「发起登录」时锁定并写进会话，整个轮询过程不得改站点：
     否则会出现「拿 A 站的 state 去 B 站换 token」的经典错误。
 */

/** 内置站点表。key 即对外 site id，稳定不变，前端/接口直接用这些值。 */
export const SITES = Object.freeze({
  cn: Object.freeze({
    id: 'cn',
    label: '国内版',
    applicationName: 'workbuddy',
    baseUrl: 'https://www.workbuddy.cn',
    platform: 'workbuddy',
    launchSchema: '',
  }),
  intl: Object.freeze({
    id: 'intl',
    baseUrl: 'https://www.workbuddy.ai',
    platform: 'workbuddy-ai',
    launchSchema: '',
    applicationName: 'workbuddy-ai',
    label: '国际版',
  }),
});

/** 默认站点 id。老账号、老配置、未显式指定的登录都归到它。 */
export const DEFAULT_SITE_ID = 'cn';

/**
 * 合并「内置站点表」与「用户自定义站点」。
 * 自定义站点用于覆盖域名（如自建代理 / staging），只需给出要改的字段：
 *   { intl: { baseUrl: "https://staging.example.com", platform: "workbuddy-ai" } }
 * 未给出的字段回落到内置定义；同名 id 覆盖内置项。
 *
 * @param {Record<string,object>} [overrides]
 * @returns {Record<string,object>} 归一化后的站点表（每项含 id）
 */
export function buildSites(overrides = {}) {
  const out = {};
  for (const [id, def] of Object.entries(SITES)) out[id] = { ...def, id };
  for (const [id, patch] of Object.entries(overrides || {})) {
    if (!patch || typeof patch !== 'object') continue;
    const base = out[id] || { ...SITES.cn, id, label: id, applicationName: id };
    out[id] = { ...base, ...patch, id };
  }
  return out;
}

/**
 * 按 site id 取站点定义。未知 id / 空值一律回落默认站点——
 * 这样任何历史数据、手写的 site 字段都不会让请求打到错误域名。
 *
 * @param {string|object} ref site id，或带 .site / .id 的对象
 * @param {Record<string,object>} [sites]
 * @returns {object} 站点定义（含 id/baseUrl/platform）
 */
export function resolveSite(ref, sites = buildSites()) {
  let id = ref;
  if (ref && typeof ref === 'object') id = ref.site ?? ref.id ?? ref.variant;
  if (!id) return sites[DEFAULT_SITE_ID] ?? buildSites()[DEFAULT_SITE_ID];
  const key = String(id).trim().toLowerCase();
  return sites[key] ?? sites[DEFAULT_SITE_ID] ?? buildSites()[DEFAULT_SITE_ID];
}

/** 站点表对外暴露的精简视图（不含敏感信息，给控制台用） */
export function siteViews(sites = buildSites()) {
  return Object.values(sites).map((s) => ({
    id: s.id,
    label: s.label || s.id,
    applicationName: s.applicationName || s.id,
    baseUrl: s.baseUrl,
    platform: s.platform,
    default: s.id === DEFAULT_SITE_ID,
  }));
}

/**
 * 解析带站点前缀的模型别名：`<site>/<model id>`（例：intl/gpt-6.3-astra、cn/deepseek-v4.1-flash）。
 * 只有第一段命中已知站点 id 才视为前缀；像 custom-local:qwen/qwen3.6-27b 这类
 * 自带斜杠的模型 id 不会被误拆。前缀剥离后才是真正发给上游的模型 id。
 *
 * @param {string} model
 * @param {Record<string,object>} [sites]
 * @returns {{raw:string, prefixed:boolean, site:string|null, model:string}}
 */
export function parseModelRef(model, sites = buildSites()) {
  const raw = String(model ?? '');
  const i = raw.indexOf('/');
  if (i > 0) {
    const prefix = raw.slice(0, i);
    const rest = raw.slice(i + 1);
    if (rest && Object.prototype.hasOwnProperty.call(sites, prefix)) {
      return { raw, prefixed: true, site: prefix, model: rest };
    }
  }
  return { raw, prefixed: false, site: null, model: raw };
}
