/**
 * 模型目录：上游接口优先，本地配置兜底。
 *
 * 为什么要独立一层：
 *   `/v1/models` 过去只读本机 product.json。客户端内置那份随安装包走，版本落后；
 *   账号级缓存 acc-product-config-v3-*.json 文件名带 pid+uuid，固定路径匹配不到。
 *   结果是上游已经上线的模型（kimi-k3.1-pro 等）在下游看不到。
 *
 * 现在的取值顺序：
 *   1. GET {baseUrl}/v3/config —— 客户端同款接口，账号维度、字段齐全（tags/credits/videoGeneration）
 *   2. data/product-catalog.json —— 上次成功结果的落盘缓存，断网/启动瞬间先用它
 *   3. 本机 product.json —— 现有产品配置探测（客户端内置 / WB_PRODUCT_CONFIG）
 *   4. KNOWN_UNLISTED_MODELS —— 手工登记层：服务端已开通、但上面两处都不列的 id（只补缺）
 *
 * 刷新时机：进程启动后延迟一次 + 每 CATALOG_REFRESH_MIN 分钟一次 + /api/catalog/refresh 手动触发。
 * 失败不清空：保留上一份可用目录，并退避 5 分钟，避免上游抖动时把列表刷成空。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { dirname, join } from 'node:path';

import { bearerHeaders } from '../providers/workbuddy-common.mjs';
import { DEFAULT_SITE_ID } from './sites.mjs';

/**
 * 上游没显式给出 UA 时的保守兜底：WorkBuddy/产品版本 CLI/命令行版本。
 * 上游只校验 UA 的「形状」（必须含 CLI 段），并不校验两个版本号的具体值，
 * 所以这里无需随客户端升级而追改；正常路径由 detectClientVersions() 从安装目录实时读取。
 * 取值对齐当前本机客户端（2026-11-18 核查：安装版本 5.11.3 / CLI 2.176.0）。
 */
const UA_FALLBACK = 'WorkBuddy/5.11.3 CLI/2.176.0';

/** 刷新失败后的冷静期：这段时间内不再主动打上游 */
const FAILURE_COOLDOWN_MS = 5 * 60_000;

/**
 * 客户端安装目录候选（不同平台 / 不同安装位置各试一遍）。
 * 不写死 `C:/Program Files`：拿不到对应环境变量就跳过，由 WB_PRODUCT_CONFIG 兜底。
 */
export function clientInstallRoots(env = process.env) {
  const roots = [];
  const add = (base, ...sub) => { if (base) roots.push(join(base, ...sub)); };

  if (platform() === 'win32') {
    for (const key of ['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']) add(env[key], 'WorkBuddyAI');
    add(env.LOCALAPPDATA, 'Programs', 'WorkBuddyAI');
    add(env.LOCALAPPDATA, 'WorkBuddyAI');
  } else if (platform() === 'darwin') {
    add('/Applications', 'WorkBuddyAI.app', 'Contents');
    add(join(homedir(), 'Applications'), 'WorkBuddyAI.app', 'Contents');
  } else {
    add('/opt', 'WorkBuddyAI');
    add('/usr/local/lib', 'WorkBuddyAI');
    add(join(homedir(), '.local', 'share'), 'WorkBuddyAI');
  }
  return roots;
}

function readJsonQuiet(file) {
  try { return JSON.parse(readFileSync(file, 'utf-8')); } catch { return null; }
}

/**
 * 从安装目录推断 UA 里的两个版本号。
 * 上游只校验 UA 形状（`WorkBuddy/<ver> ... CLI/<ver>`），不校验具体版本，
 * 但 CLI 段必须存在——不带 CLI 段时上游只返回 39 个模型，带上才是完整 60 个。
 */
export function detectClientVersions(roots = clientInstallRoots()) {
  let productVersion = '';
  let cliVersion = '';
  for (const root of roots) {
    for (const dir of ['resources', 'Resources']) {
      const base = join(root, dir, 'app.asar.unpacked', 'cli');
      if (!cliVersion) {
        const pkg = readJsonQuiet(join(base, 'package.json'));
        if (pkg?.version) cliVersion = String(pkg.version);
      }
      if (!productVersion) {
        const prod = readJsonQuiet(join(base, 'product.json'));
        if (prod?.genieVersion) productVersion = String(prod.genieVersion);
      }
    }
    if (productVersion && cliVersion) break;
  }
  return { productVersion, cliVersion };
}

export function buildUserAgent({ override = '', productVersion = '', cliVersion = '' } = {}) {
  if (override) return override;
  const v = productVersion || UA_FALLBACK.split(' ')[0].split('/')[1];
  const c = cliVersion || UA_FALLBACK.split('CLI/')[1];
  return `WorkBuddy/${v} CLI/${c}`;
}

/**
 * 取一个可用于拉配置的账号：当前账号优先，其余 active 依次兜底。
 * 限定在同一站点内轮换——国际版站点绝不能用国内账号拉配置，否则会用
 * 国内 token + 国内域名拿到国内目录，却写进国际版缓存造成污染。
 * 老账号无 site 字段视为默认 cn，保持历史行为。
 */
function candidates(store, siteId = DEFAULT_SITE_ID) {
  const list = [];
  const match = (a) => (a?.site || DEFAULT_SITE_ID) === siteId;
  const cur = store.current();
  if (cur && match(cur)) list.push(cur);
  for (const a of store.all()) {
    if (a.status === 'expired') continue;
    if (!match(a)) continue;
    if (!list.some((x) => x.id === a.id)) list.push(a);
  }
  return list;
}

/**
 * 上游优先、本地补齐。
 *
 * 两边不是包含关系：上游账号目录只列"该账号当前可售"的模型，
 * 客户端内置 product.json 里有几条历史产品线（hunyuan-image-v3.0、kling-v3-t2v/i2v）
 * 上游不返回但仍可直调。纯用上游会让这些能力从下游下拉框里凭空消失，
 * 纯用本地又会缺新品，所以按 id 取并集：同 id 用上游字段（带 credits / tags），
 * 上游没有的保留本地条目并标注来源。
 */
function mergeModels(upstream, local) {
  const out = new Map();
  for (const x of upstream) out.set(x.m.id, x);
  let extra = 0;
  for (const x of local) {
    if (!x?.m?.id || out.has(x.m.id)) continue;
    out.set(x.m.id, { m: x.m, source: x.source || '本机 product.json' });
    extra++;
  }
  return { models: [...out.values()], extra };
}

/**
 * 手工登记：服务端已开通、但任何产品配置都没列出的模型。
 *
 * 为什么需要这一层：上游 `/v3/config` 只下发「该账号当前可售」的条目，客户端内置
 * product.json 又随安装包一起发布。两处都可能漏掉服务端实际已开路由的模型——
 * `hy-image-3.5` 就是典型：直调 `/v2/images/generations` 返回 200 正常出图
 * （1024x1024 实测 5.77 credit），但 2026-11-08 核查时上游 61 个模型、客户端 58 个
 * 模型里都没有它，结果 `/v1/models` 看不到、下游下拉框也选不到。
 *
 * 登记规则：
 *   - 只放**实测通得过**的 id（`node tmp/probe-image-route.mjs <model>` 返回 200 才算数）；
 *   - 优先级最低：同 id 在上游或本地配置里有时以它们为准，这里只补缺；
 *   - `credits` 留空——单价由上游按实际出图结算，写死会误导。
 *
 * 反例：`hy-image-3.5-preview` 不存在（400 / code 14401 route config not found），
 * 别照着这个命名规律往上加。
 */
const KNOWN_UNLISTED_MODELS = [
  {
    m: {
      id: 'hy-image-3.5',
      name: 'Hunyuan-Image-3.5',
      tags: ['text-to-image'],
    },
    source: '手工登记（上游未列出）',
  },
];

export class ProductCatalog {
  /**
   * @param {object} opts
   * @param {import('./store.mjs').AccountStore} opts.store
   * @param {import('./auth.mjs').AuthService} opts.auth
   * @param {string} opts.baseUrl      上游根地址（含协议）
   * @param {string} opts.dataDir      缓存落盘目录
   * @param {object} opts.logger
   * @param {() => {models: any[], defaultVideoModel?: string, errors?: string[]}} opts.loadLocal 本地兜底加载器
   * @param {number} [opts.refreshMin] 自动刷新间隔（分钟），0 = 关闭
   * @param {string} [opts.ua]         覆盖 UA
   * @param {number} [opts.timeoutMs]
   *
   * 站点跟随：目录按「当前账号所属站点」拉取 /v3/config 并缓存。切到国际版账号后
   * 自动改用 workbuddy.ai 域名与国际版缓存，列出 Claude/GPT/Gemini 等模型；
   * 缓存按站点隔离，默认站点 cn 沿用原文件名保证老用户零感知。
   */
  constructor({ store, auth, baseUrl, dataDir, logger, loadLocal, refreshMin = 30, ua = '', timeoutMs = 15_000 }) {
    this.store = store;
    this.auth = auth;
    this.baseUrl = String(baseUrl || '').replace(/\/+$/, '');
    this.dataDir = dataDir;
    this.logger = logger;
    this.loadLocal = loadLocal;
    this.refreshMin = Number(refreshMin) || 0;
    this.timeoutMs = Number(timeoutMs) || 15_000;
    this.ua = buildUserAgent({ override: ua, ...detectClientVersions() });
    this.refreshing = null;
    this.nextAllowedAt = 0;
    this.timer = null;

    this.local = null;   // 本地兜底结果，refresh 失败时仍可回退
    this.siteId = this.#currentSiteId();
    this.cacheFile = this.#cacheFileFor(this.siteId);
    this.state = this.#hydrate();
  }

  /** 当前账号所属站点 id；无账号或无 site 字段时回落默认 cn */
  #currentSiteId() {
    const acc = this.store?.current?.();
    const id = acc?.site || DEFAULT_SITE_ID;
    return String(id).trim().toLowerCase() || DEFAULT_SITE_ID;
  }

  /** 缓存文件按站点隔离：默认站点沿用旧文件名，避免老用户缓存失效 */
  #cacheFileFor(siteId) {
    return siteId === DEFAULT_SITE_ID
      ? join(this.dataDir, 'product-catalog.json')
      : join(this.dataDir, `product-catalog-${siteId}.json`);
  }

  /**
   * 目录站点标记，供 meta() 与控制台展示当前列出的是哪一版模型。
   * 构造/#syncSite 都会维护 this.siteId。
   */
  getSiteId() {
    return this.siteId;
  }

  /**
   * 检测当前账号站点是否已切换：切换时换用该站点缓存文件并重新 hydrate，
   * 之后 refresh 会强制拉一次上游。返回是否发生了变化。
   */
  #syncSite() {
    const site = this.#currentSiteId();
    if (site === this.siteId) return false;
    this.siteId = site;
    this.cacheFile = this.#cacheFileFor(site);
    this.state = this.#hydrate();
    this.lastError = '';
    this.nextAllowedAt = 0;
    this.logger?.info?.(`模型目录站点已切换到 ${site}，使用 ${this.cacheFile}`);
    return true;
  }

  /** 当前目录（同步、无 IO），供 /v1/models 与分类函数直接调用 */
  get() {
    // 站点跟随：每次读目录前先对齐当前账号站点，切账号后无需等定时刷新即可换目录。
    this.#syncSite();
    return this.state;
  }

  /** 目录元信息：来源 / 时间 / 账号 / 错误，给控制台展示 */
  meta() {
    const s = this.state;
    return {
      source: s.source,
      sourceLabel: s.source === 'upstream' ? '上游 /v3/config'
        : s.source === 'cache' ? '上游 /v3/config（本地缓存）'
          : '本机 product.json',
      site: this.siteId,
      account: s.accountLabel || '',
      fetchedAt: s.fetchedAt || null,
      ageSec: s.fetchedAt ? Math.round((Date.now() - s.fetchedAt) / 1000) : null,
      models: s.models.length,
      upstreamModels: s.source === 'upstream' || s.source === 'cache' ? s.models.length - (s.extraLocal || 0) : 0,
      extraLocal: s.extraLocal || 0,
      ua: this.ua,
      lastError: this.lastError || '',
      refreshMin: this.refreshMin,
    };
  }

  #hydrate() {
    this.local = this.loadLocal();
    // 手工登记表并进本地层：mergeModels 按「先到先得」合并，把登记表放第二个参数即「只补缺」，
    // 上游或本地配置同 id 有值时不会被覆盖。
    this.local.models = mergeModels(this.local.models, KNOWN_UNLISTED_MODELS).models;

    const cached = readJsonQuiet(this.cacheFile);
    if (Array.isArray(cached?.models) && cached.models.length) {
      const fromCache = cached.models
        .filter((x) => x?.m?.id)
        .map((x) => ({ m: x.m, source: x.source || '上游 /v3/config' }));
      // 缓存里已经混了上次合并进来的本地条目（来源是「账号产品配置」「客户端内置」等），
      // 按 source 认回来，否则 meta 会把"本地补充"报成 0，排查时误以为全是上游下发的
      const carried = fromCache.filter((x) => !String(x.source).includes('上游')).length;
      const { models, extra } = mergeModels(fromCache, this.local.models);
      return {
        models,
        extraLocal: carried + extra,
        defaultVideoModel: cached.defaultVideoModel || this.local.defaultVideoModel || '',
        source: 'cache',
        accountLabel: cached.accountLabel || '',
        fetchedAt: Number(cached.fetchedAt) || 0,
        errors: [],
      };
    }

    return {
      models: this.local.models,
      extraLocal: 0,
      defaultVideoModel: this.local.defaultVideoModel || '',
      source: 'local',
      accountLabel: '',
      fetchedAt: 0,
      errors: this.local.errors || [],
    };
  }

  #writeCache(state) {
    try {
      mkdirSync(dirname(this.cacheFile), { recursive: true });
      const tmp = `${this.cacheFile}.tmp`;
      writeFileSync(tmp, JSON.stringify({
        version: 1,
        fetchedAt: state.fetchedAt,
        accountLabel: state.accountLabel,
        defaultVideoModel: state.defaultVideoModel,
        models: state.models.map((x) => ({ m: x.m, source: x.source })),
      }, null, 2));
      renameSync(tmp, this.cacheFile);
    } catch (e) {
      this.logger?.warn?.(`模型目录缓存写入失败：${e.message}`);
    }
  }

  /** 上游取一次配置；账号缺失/失效时在同一站点的 candidates 间轮换 */
  async #fetchFromUpstream() {
    const errors = [];
    for (const acc of candidates(this.store, this.siteId)) {
      try {
        const data = await this.auth.withAccount(acc.id, (secret) => this.#requestConfig(secret));
        return { ...data, accountId: acc.id, accountLabel: acc.label };
      } catch (e) {
        errors.push(`${acc.label}: ${e.message}`);
      }
    }
    throw new Error(errors.length ? errors.join('; ') : '无可用账号');
  }

  async #requestConfig(account) {
    // 按当前账号的站点域名拉取：国际版账号（site=intl）带 workbuddy.ai，
    // 列出的是国际版可售模型；老账号无 baseUrl 时回落实例默认（国内版）。
    const host = String(account?.baseUrl || this.baseUrl).replace(/\/+$/, '');
    const res = await fetch(`${host}/v3/config`, {
      method: 'GET',
      headers: {
        ...bearerHeaders(account, { session: false, json: false }),
        'User-Agent': this.ua,
      },
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 下面统一按文本报错 */ }

    if (!res.ok || (json && json.code !== 0 && json.code !== undefined)) {
      const msg = json?.msg || text.slice(0, 160) || `HTTP ${res.status}`;
      throw new Error(`/v3/config ${res.status}: ${msg}`);
    }

    const data = json?.data ?? json ?? {};
    const models = Array.isArray(data.models) ? data.models.filter((m) => m && m.id) : [];
    if (!models.length) throw new Error('/v3/config 返回的 models 为空');

    return { models, defaultVideoModel: data.defaultVideoModel ? String(data.defaultVideoModel) : '' };
  }

  /**
   * 刷新目录。
   * @param {object} [opts]
   * @param {boolean} [opts.force] 忽略 TTL 与失败冷静期（手动刷新用）
   */
  async refresh({ force = false } = {}) {
    if (this.refreshing) return this.refreshing;

    // 站点切换视为强制刷新信号：忽略 TTL 与失败冷静期，立刻拉新站点目录。
    const siteChanged = this.#syncSite();
    const stale = !this.state.fetchedAt || Date.now() - this.state.fetchedAt >= this.refreshMin * 60_000;
    if (!force && !siteChanged && !stale) return this.state;
    if (!force && !siteChanged && Date.now() < this.nextAllowedAt) return this.state;

    this.refreshing = (async () => {
      try {
        const fresh = await this.#fetchFromUpstream();
        const { models, extra } = mergeModels(
          fresh.models.map((m) => ({ m, source: '上游 /v3/config' })),
          this.local.models,
        );
        const next = {
          models,
          extraLocal: extra,
          defaultVideoModel: fresh.defaultVideoModel || this.state.defaultVideoModel,
          source: 'upstream',
          accountLabel: fresh.accountLabel,
          fetchedAt: Date.now(),
          errors: [],
        };
        this.state = next;
        this.lastError = '';
        this.nextAllowedAt = 0;
        this.#writeCache(next);
        this.logger?.info?.(`模型目录已更新：${models.length} 个（上游 ${fresh.models.length} + 本地补充 ${extra}，${fresh.accountLabel}）`);
        return next;
      } catch (e) {
        this.lastError = e.message;
        this.nextAllowedAt = Date.now() + FAILURE_COOLDOWN_MS;
        this.logger?.warn?.(`模型目录刷新失败，继续使用${
          this.state.source === 'upstream' ? '上次上游结果' : this.state.source === 'cache' ? '本地缓存' : '本机 product.json'
        }：${e.message}`);
        return this.state;
      } finally {
        this.refreshing = null;
      }
    })();

    return this.refreshing;
  }

  /** 启动自动刷新：不阻塞主流程，定时器 unref 以免拖住进程退出 */
  start() {
    if (!this.refreshMin) return;
    const boot = setTimeout(() => { this.refresh().catch(() => {}); }, 1500);
    boot.unref?.();
    this.timer = setInterval(() => { this.refresh().catch(() => {}); }, this.refreshMin * 60_000);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
