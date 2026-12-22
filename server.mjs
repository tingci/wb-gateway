/**
 * wb-gateway 常驻网关
 *
 * 三套入口，同一进程：
 *   1) 对外 API     /v1/images/*、/v1/videos/*、/v1/chat/completions、/v1/models
 *   2) MCP 接口     POST /mcp                        （JSON-RPC 2.0 over HTTP）
 *   3) 控制台       GET /                           （状态 / 多账号 / 过期提醒）
 *
 * 三条通道共用一套多账号登录态：
 *   图像  同步 → b64/url
 *   视频  异步任务 → 提交拿 taskId，可选等待到完成
 *   文本  上游只支持流式 → 流式原样转发，或由网关拼成非流式回复
 *
 * 多账号：账号加密落盘，支持切换、续期、探活、过期标记与重新登录引导。
 */

import http from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { delimiter, join } from 'node:path';
import { createHash } from 'node:crypto';

import { PROJECT_ROOT, fromRoot, loadDotenv, resolveUserPath } from './lib/paths.mjs';
import { buildSites, siteViews, resolveSite, parseModelRef, DEFAULT_SITE_ID } from './lib/sites.mjs';

import { AccountStore } from './lib/store.mjs';
import { ProductCatalog, clientInstallRoots } from './lib/catalog.mjs';
import { AuthService, AuthExpiredError, isAuthError } from './lib/auth.mjs';
import { LoginManager } from './lib/login.mjs';
import { CheckinService } from './lib/checkin.mjs';
import { AutoCheckinService, normalizeTime } from './lib/auto-checkin.mjs';
import { CreditsService } from './lib/credits.mjs';
import { AccountPool, siteIdOfAccount, isPoolRetryable } from './lib/pool.mjs';
import { createBillingClient } from './lib/billing.mjs';
import { createUploadStore, createUguuClient, hashBuffer, parseHashQuery } from './lib/uploads.mjs';
import { createLogger, resolveLogLevel, LOG_LEVELS } from './lib/logger.mjs';
import { newAccumulator, mergeChunk, toCompletion, readSseLines, sseData } from './lib/sse.mjs';
import { createWorkbuddyProvider } from './providers/workbuddy.mjs';
import { createWorkbuddyVideoProvider } from './providers/workbuddy-video.mjs';
import { createWorkbuddyChatProvider, normalizeChatBody } from './providers/workbuddy-chat.mjs';
import { createMockProvider } from './providers/mock.mjs';
import { createOpenAIProvider } from './providers/openai-image.mjs';

/**
 * 先补 .env：正常用 start-server.cmd / npm start 时已由 --env-file-if-exists 加载，
 * 这里兜底「从任意目录直接 node server.mjs」的情况——否则配置全回落默认值，
 * 最危险的是 GATEWAY_API_KEY 丢失导致网关裸奔。已存在的环境变量不覆盖。
 */
loadDotenv();

const env = process.env;

/**
 * 日志级别：WB_LOG_LEVEL（.env 里写，或进程环境变量）> WB_LOG_LEVEL_DEFAULT
 * （start-server.cmd 顶部的兜底变量）> 内置 warn。
 *
 * 默认 warn = 不输出 info 类日志：启动横幅、每次出图/对话的耗时行都属 info，
 * 日常常驻时它们只会把窗口刷满。要排查时临时 WB_LOG_LEVEL=info 即可。
 * 本项只影响进程 stdout/stderr，控制台网页的日志面板与 /api/logs 始终全量。
 */
const LOG_LEVEL_RAW = env.WB_LOG_LEVEL || env.WB_LOG_LEVEL_DEFAULT;
const LOG_LEVEL = resolveLogLevel(LOG_LEVEL_RAW, 'warn');

const CONFIG = {
  port: Number(env.API_PORT || 8787),
  host: env.API_HOST || '127.0.0.1',
  gatewayKey: env.GATEWAY_API_KEY || '',
  // 控制台输出级别（归一化后的值），见上面的 LOG_LEVEL 说明
  logLevel: LOG_LEVEL.level,
  provider: (env.PROVIDER || 'workbuddy').toLowerCase(),
  defaultModel: env.DEFAULT_IMAGE_MODEL || 'hunyuan-image-v3.0',
  defaultVideoModel: env.DEFAULT_VIDEO_MODEL || '', // 留空则用本机产品配置的 defaultVideoModel
  defaultChatModel: env.DEFAULT_CHAT_MODEL || 'fast-model',
  allowedModels: (env.ALLOWED_MODELS || '').split(',').map((s) => s.trim()).filter(Boolean),
  videoTimeoutMs: Number(env.VIDEO_TIMEOUT_MS || 600_000),
  videoPollMs: Number(env.VIDEO_POLL_MS || 5_000),
  chatHeaderTimeoutMs: Number(env.CHAT_HEADER_TIMEOUT_MS || 90_000),
  // 渠道内容校验（11128）归一化：默认开；CHANNEL_COMPAT=0 关闭，恢复逐字节原样转发
  channelCompat: env.CHANNEL_COMPAT !== '0',
  // 上游判 11128 后是否自动做一次「深度归一化」（句界重排）重试；CHANNEL_DEEP_RETRY=0 关闭
  channelDeepRetry: env.CHANNEL_DEEP_RETRY !== '0',
  channelFingerprints: (env.CHANNEL_FINGERPRINTS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  // 全文替换规则，格式 "特征串=替换词,特征串2=替换词2"；留空用内置规则（deepseek harness → the harness）
  channelRewrites: (env.CHANNEL_REWRITES || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((pair) => {
      const i = pair.indexOf('=');
      return i > 0 ? [pair.slice(0, i).trim(), pair.slice(i + 1).trim()] : null;
    })
    .filter(Boolean),
  // 11128 打回时把出站请求体落盘一份（data/channel-blocked.json），供 diag:channel 定位特征串
  channelDump: env.WB_CHANNEL_DUMP === '1',
  baseUrl: env.WB_BASE_URL || 'https://www.workbuddy.cn',
  prefixPath: env.WB_PREFIX_PATH ?? '/plugin',
  platform: env.WB_PLATFORM || 'workbuddy',
  launchSchema: env.WB_LAUNCH_SCHEMA || '',
  // 站点（国内版 / 国际版）：默认站点始终是 cn，登录流程与历史逐字节一致。
  // WB_SITES_JSON 可覆盖/新增站点定义（JSON 对象：{ intl: { baseUrl, platform, ... } }）。
  siteOverrides: (() => {
    if (!env.WB_SITES_JSON) return null;
    try {
      const o = JSON.parse(env.WB_SITES_JSON);
      return o && typeof o === 'object' && !Array.isArray(o) ? o : null;
    } catch {
      return null;
    }
  })(),
  modelBranch: env.WB_MODEL_BRANCH || 'auto',
  timeoutMs: env.UPSTREAM_TIMEOUT_MS,
  // 相对路径一律按项目根解析（不随启动目录漂移）；需要放到别处就写绝对路径
  dataDir: resolveUserPath(env.DATA_DIR || 'data'),
  healthIntervalMin: Number(env.HEALTH_INTERVAL_MIN ?? 10),
  loginPollMs: Number(env.LOGIN_POLL_MS || 1200),
  creditsTtlSec: Number(env.CREDITS_TTL_SEC ?? 60),
  // 积分到期提醒：默认看未来 3 天，明细缓存 5 分钟，每 2 小时自动巡检一次
  creditsExpiryDays: Number(env.CREDITS_EXPIRY_DAYS ?? 3),
  creditsExpiryTtlSec: Number(env.CREDITS_EXPIRY_TTL_SEC ?? 300),
  creditsExpiryCheckMin: Number(env.CREDITS_EXPIRY_CHECK_MIN ?? 120),
  // 账号池：同站点多账号粘性复用与失败切换（ACCOUNT_POOL=0 关闭，退回只按当前账号 / X-Account）
  accountPool: env.ACCOUNT_POOL !== '0' && env.ACCOUNT_POOL !== 'false',
  poolCooldownSec: Math.max(5, Number(env.POOL_COOLDOWN_SEC || 60) || 60),
  // 自动签到：运行时设置存 data/auto-checkin.json（控制台可改），
  // 下面四项只在该文件尚未生成时作为默认值，之后以文件为准
  autoCheckinEnabled: /^(1|true|yes|on)$/i.test(String(env.AUTO_CHECKIN_ENABLED || '')),
  autoCheckinTime: normalizeTime(env.AUTO_CHECKIN_TIME) || '09:00',
  autoCheckinRetryMin: Math.max(1, Number(env.AUTO_CHECKIN_RETRY_MIN || 15) || 15),
  autoCheckinMaxAttempts: Math.max(1, Math.floor(Number(env.AUTO_CHECKIN_MAX_ATTEMPTS || 5) || 5)),
  // 模型目录刷新：默认每 30 分钟对齐一次上游 /v3/config；设 0 关闭自动刷新（仍可手动触发）
  catalogRefreshMin: env.CATALOG_REFRESH_MIN === undefined
    ? 30
    : Math.max(0, Number(env.CATALOG_REFRESH_MIN) || 0),
  // 上游 UA 覆盖；留空则按本机安装的客户端版本自动拼 WorkBuddy/<ver> CLI/<ver>
  catalogUa: env.WB_UPSTREAM_UA || '',
  // 临时文件上传（uguu.se）：官方保留 3 小时、单文件上限 128 MiB，两者都不可调
  uploadApiUrl: env.UGUU_API_URL || 'https://uguu.se/upload',
  uploadTtlMin: Math.max(0.1, Number(env.UGUU_TTL_MIN || 180) || 180),
  // 网关要先把文件读进内存再转发；默认 64 MiB，允许调到 uguu 上限 128
  uploadMaxMb: Math.max(1, Math.min(128, Number(env.UPLOAD_MAX_MB || 64) || 64)),
  uploadMaxFiles: Math.max(1, Math.min(20, Number(env.UPLOAD_MAX_FILES || 10) || 10)),
  // 内存记录条数上限，超出按上传时间丢最旧的
  uploadMaxRecords: Math.max(10, Number(env.UPLOAD_MAX_RECORDS || 200) || 200),
  // 控制台上传记录列表的自动刷新间隔（秒）
  uploadRefreshSec: Math.max(5, Number(env.UPLOAD_REFRESH_SEC || 20) || 20),
  uploadTimeoutMs: Math.max(10_000, Number(env.UGUU_TIMEOUT_MS || 120_000) || 120_000),
  // 命中缓存要求的最小剩余有效期（秒）：只剩几十秒的地址没有复用价值，直接重传
  uploadReuseMinSec: env.UPLOAD_REUSE_MIN_SEC === undefined
    ? 60
    : Math.max(0, Number(env.UPLOAD_REUSE_MIN_SEC) || 0),
  // 日志落盘：进程被宿主强杀时，stdout 会一起消失，只有文件能留下现场
  logDir: resolveUserPath(env.LOG_DIR || 'logs'),
  logKeepDays: Math.max(0, Number(env.LOG_KEEP_DAYS ?? 7) || 0),
  version: '2.7.0',
};

// 站点表一次构建，供登录 / 鉴权 / 控制台共用；默认内置 cn + intl，可被 WB_SITES_JSON 覆盖。
const SITES = buildSites(CONFIG.siteOverrides || undefined);

const logger = createLogger({ level: CONFIG.logLevel, logDir: CONFIG.logDir, keepDays: CONFIG.logKeepDays });
// 值写错不能静默：非法字符串一律回落 warn，这条提示必然看得见
if (!LOG_LEVEL.valid) {
  logger.warn(`WB_LOG_LEVEL="${LOG_LEVEL_RAW}" 不是合法级别，已按 ${CONFIG.logLevel} 输出；可选：${LOG_LEVELS.join(' | ')}`);
}

/* ------------------------------ 进程级兜底 ------------------------------ */
// 目标是「可取证 + 可自愈」，而不是掩盖问题：
//   unhandledRejection —— 记下完整栈继续跑。单个请求的时序失误不该让整个网关下线。
//   uncaughtException  —— 记录后退出。此时进程状态已不可信，硬撑比重启更容易出脏数据；
//                         计划任务（wb-gateway）配置了失败重启，会在一分钟内拉起。
//   SIGINT/SIGHUP      —— 控制台关闭会触发，留下这一条就能和「被强杀」区分开。

process.on('unhandledRejection', (reason) => {
  const detail = reason instanceof Error ? (reason.stack || reason.message) : String(reason);
  logger.error(`未捕获的 Promise 拒绝（已忽略，服务继续）：${detail}`);
});

let exiting = false;
process.on('uncaughtException', (err) => {
  logger.error(`未捕获异常，进程即将退出：${err?.stack || err}`);
  if (exiting) return;
  exiting = true;
  // 同步写盘已经完成，这里只需要让调用栈退干净再走
  setTimeout(() => process.exit(1), 100);
});

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    logger.warn(`收到 ${sig} 信号，进程退出；若这次不是本人在操作终端，说明它被外部终止了`);
    process.exit(0);
  });
}

const store = new AccountStore(CONFIG.dataDir);
const auth = new AuthService({ store, baseUrl: CONFIG.baseUrl, prefixPath: CONFIG.prefixPath, logger, sites: SITES });
/** 计费类接口（签到 / 积分余额）共用的客户端 */
const billing = createBillingClient({ auth, baseUrl: CONFIG.baseUrl, timeoutMs: Number(CONFIG.timeoutMs || 30_000) });
const login = new LoginManager({
  baseUrl: CONFIG.baseUrl,
  prefixPath: CONFIG.prefixPath,
  platform: CONFIG.platform,
  launchSchema: CONFIG.launchSchema,
  pollMs: CONFIG.loginPollMs,
  sites: SITES,
  store,
  logger,
});
const checkin = new CheckinService({
  store,
  billing,
  logger,
});
const credits = new CreditsService({
  store,
  billing,
  logger,
  ttlMs: CONFIG.creditsTtlSec * 1000,
  expiryTtlMs: CONFIG.creditsExpiryTtlSec * 1000,
});
/** 账号池：同站点多账号粘性复用 + 失败切换；控制台策略存 data/pool.json（热生效） */
const pool = new AccountPool({
  store,
  credits,
  logger,
  enabled: CONFIG.accountPool,
  cooldownMs: CONFIG.poolCooldownSec * 1000,
  file: join(CONFIG.dataDir, 'pool.json'),
  // 「当前账号」跟随实际调用账号：sticky 选中/切换时同步，让界面徽章与模型目录站点一致。
  // PRODUCT_CATALOG 在下方构造，用可变持有者延迟绑定；请求到来时它必然已就绪。
  syncCurrent: (account) => {
    try {
      store.activate(account.id);
      logger.info(`当前账号已跟随调用账号切换为「${account.label}」`);
      if (catalogRef.current) {
        catalogRef.current.refresh({ force: true }).catch((e) => {
          logger.warn(`跟随账号刷新模型目录失败：${e.message}`);
        });
      }
    } catch (e) {
      logger.warn(`同步当前账号失败：${e.message}`);
    }
  },
});
const catalogRef = { current: null }; // 延迟绑定 PRODUCT_CATALOG（构造顺序所致）

/**
 * 自动签到：按用户设定的每日时间为所有账号领取签到积分。
 * 启动时先做一次判定——若已过设定时间且当天仍有账号未签，立即补签；
 * 之后每 30s 轮询一次，机器休眠 / 改系统时间后醒来也能补上（见模块头注释）。
 * 领取成功要同步作废积分缓存，否则控制台还会显示旧余额。
 */
const autoCheckin = new AutoCheckinService({
  store,
  checkin,
  logger,
  file: join(CONFIG.dataDir, 'auto-checkin.json'),
  enabled: CONFIG.autoCheckinEnabled,
  time: CONFIG.autoCheckinTime,
  retryMin: CONFIG.autoCheckinRetryMin,
  maxAttempts: CONFIG.autoCheckinMaxAttempts,
  onClaimed: (id) => credits.invalidate(id),
});

/**
 * 临时文件上传：记录只存内存，重启即清空；过期由 purge 按 ttl 清理。
 * uguu 不给过期时间也不给删除接口，所以「到期」只能是上传时刻 + ttl。
 */
const uploads = createUploadStore({
  ttlMs: CONFIG.uploadTtlMin * 60_000,
  maxRecords: CONFIG.uploadMaxRecords,
  reuseMinMs: CONFIG.uploadReuseMinSec * 1000,
  logger,
});
const uguu = createUguuClient({
  apiUrl: CONFIG.uploadApiUrl,
  timeoutMs: CONFIG.uploadTimeoutMs,
  logger,
});

const workbuddy = createWorkbuddyProvider({
  baseUrl: CONFIG.baseUrl,
  modelBranch: CONFIG.modelBranch,
  timeoutMs: CONFIG.timeoutMs,
});
const video = createWorkbuddyVideoProvider({
  baseUrl: CONFIG.baseUrl,
  timeoutMs: Number(CONFIG.timeoutMs || 120_000),
});
const chat = createWorkbuddyChatProvider({
  baseUrl: CONFIG.baseUrl,
  headerTimeoutMs: CONFIG.chatHeaderTimeoutMs,
});
const mock = createMockProvider();
const openaiCompat = CONFIG.provider === 'openai'
  ? createOpenAIProvider({ baseUrl: env.OPENAI_IMAGE_BASE_URL, apiKey: env.OPENAI_IMAGE_API_KEY, timeoutMs: CONFIG.timeoutMs })
  : null;

const stats = {
  startedAt: Date.now(),
  requests: 0,
  ok: 0,
  failed: 0,
  authExpired: 0,
  credits: 0,
  lastRequestAt: null,
  video: { requests: 0, ok: 0, failed: 0, tasks: 0 },
  chat: { requests: 0, ok: 0, failed: 0, streamed: 0, assembled: 0, channelNormalized: 0, roleDowngraded: 0, channelRetried: 0, channelRetryOk: 0 },
  // 临时上传：files/bytes 只统计真正走 uguu 的文件；cacheHits 统计直接复用缓存地址的次数
  uploads: { files: 0, bytes: 0, failed: 0, cacheHits: 0 },
};

/**
 * 已计入 stats.credits 的视频任务（taskId → credit）。
 * 视频是异步任务，credit 只在任务查询返回 completed 时才出现；同一个 task
 * 会被轮询多次、也可能被客户端事后反复查询，不去重就会把「累计 credit」翻倍。
 */
const videoCreditCounted = new Map();
const VIDEO_CREDIT_MEMO_MAX = 1000;

/**
 * 视频任务归属：taskId -> { accountId, model }。
 * 提交时可能来自账号池/带站点前缀的模型；客户端轮询任务时不带 model，
 * 必须回到提交任务的同一账号去查，否则会查到别的账号上（报任务不存在）。
 */
const videoTaskOwners = new Map();
const VIDEO_OWNER_MAX = 2000;
function rememberVideoTask(taskId, accountId, model) {
  if (!taskId) return;
  videoTaskOwners.set(taskId, { accountId, model });
  if (videoTaskOwners.size > VIDEO_OWNER_MAX) {
    videoTaskOwners.delete(videoTaskOwners.keys().next().value);
  }
}

/* ------------------------------- 工具函数 ------------------------------- */

const sendJson = (res, status, obj, extraHeaders = {}) => {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
};

const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });

function readBuffer(req, maxBytes = 60 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(httpError(413, `请求体超过 ${Math.round(maxBytes / 1024 / 1024)}MB`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buf = await readBuffer(req);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf-8')); } catch { throw httpError(400, '请求体不是合法 JSON'); }
}

function sessionToken(key) {
  return createHash('sha256').update(String(key)).digest('hex').slice(0, 32);
}

function parseCookies(header = '') {
  return Object.fromEntries(header.split(';').map((p) => p.trim().split('=')).filter((p) => p.length === 2).map(([k, v]) => [k, decodeURIComponent(v)]));
}

/** 统一校验：Bearer 或（仅 /api）管理员 Cookie */
function requireAuth(req, { allowCookie = false } = {}) {
  if (!CONFIG.gatewayKey) return;
  const header = req.headers.authorization || '';
  if (header === `Bearer ${CONFIG.gatewayKey}`) return;
  if (allowCookie) {
    const cookie = parseCookies(req.headers.cookie || '');
    if (cookie.wbimg_session === sessionToken(CONFIG.gatewayKey)) return;
  }
  throw httpError(401, '鉴权失败：需要 Authorization: Bearer <GATEWAY_API_KEY>');
}

function publicStatus() {
  const accounts = store.all();
  const expired = accounts.filter((a) => a.status === 'expired');
  const current = accounts.find((a) => a.current) || null;
  return {
    ok: true,
    version: CONFIG.version,
    provider: PROVIDER_NAME,
    model: CONFIG.defaultModel,
    uptimeSec: Math.round((Date.now() - stats.startedAt) / 1000),
    listen: `http://${CONFIG.host}:${CONFIG.port}`,
    endpoints: {
      images: '/v1/images/generations',
      videos: '/v1/videos/generations',
      videoTask: '/v1/videos/{task_id}',
      chat: '/v1/chat/completions',
      models: '/v1/models',
      mcp: '/mcp',
      uploads: '/api/uploads',
      ui: '/',
    },
    models: { image: CONFIG.defaultModel, video: CONFIG.defaultVideoModel, chat: CONFIG.defaultChatModel },
    catalog: PRODUCT_CATALOG.meta(),
    keyProtected: !!CONFIG.gatewayKey,
    accounts: { total: accounts.length, expired: expired.length, current },
    expiredAccounts: expired.map((a) => ({ id: a.id, label: a.label, lastError: a.lastError })),
    autoCheckin: autoCheckin.status(),
    pool: pool.status(), // 账号池：轮询游标与冷却中的账号
    stats,
    config: {
      modelBranch: CONFIG.modelBranch,
      allowedModels: CONFIG.allowedModels,
      baseUrl: CONFIG.baseUrl,
      prefixPath: CONFIG.prefixPath,
      platform: CONFIG.platform,
      sites: siteViews(SITES), // 登录弹窗的站点下拉数据源；纯增量，不影响既有字段
      defaultSite: DEFAULT_SITE_ID,
      healthIntervalMin: CONFIG.healthIntervalMin,
      dataDir: CONFIG.dataDir,
      channelCompat: CONFIG.channelCompat,
      channelDeepRetry: CONFIG.channelDeepRetry,
      creditsExpiryDays: CONFIG.creditsExpiryDays,
      accountPool: CONFIG.accountPool,
      poolCooldownSec: CONFIG.poolCooldownSec,
      logLevel: CONFIG.logLevel,
    },
  };
}

let PROVIDER_NAME = CONFIG.provider;

/* --------------------------- 模型目录 / MCP 配置 --------------------------- */

/**
 * 本机产品配置里的模型分类。
 * 用标签白名单而不是 includes('image')，否则 text-to-video / image-to-video 会被误判成绘图模型。
 */
const IMAGE_TAGS = new Set(['text-to-image', 'image-to-image', 'image-edit', 'text-to-image-edit']);
const VIDEO_TAGS = new Set(['text-to-video', 'image-to-video']);
const CRAFT_TAG = 'craft';

/**
 * 同一个模型会有多个 id，差在部署渠道（后缀）。
 * 例：deepseek-v3-2-volc 是走火山引擎的 DeepSeek-V3.2，与 deepseek-v3-1-lkeap 是不同渠道的同族模型。
 */
const CHANNELS = [
  ['-volc', '火山引擎'],
  ['-lkeap', 'LK 合作渠道'],
  ['-taiji', '太极渠道'],
  ['-taco', '内部补全'],
];

function channelOf(id) {
  for (const [suffix, label] of CHANNELS) if (id.endsWith(suffix)) return { suffix, label };
  return null;
}

/** 单价字段格式不统一（"x0.21" / "x2.00 credits"），统一成 x<数字> */
function normalizeCredits(v) {
  if (typeof v !== 'string') return null;
  const hit = v.match(/(\d+(?:\.\d+)?)/);
  return hit ? `x${hit[1]}` : null;
}

/** 占位 id，不是真模型，别混进列表（default-1.x 是客户端补全占位，auto 是上游路由别名） */
const PLACEHOLDER_IDS = new Set(['default', 'auto']);

/**
 * 客户端安装目录探测在 lib/catalog.mjs —— 那里还要用它反推 UA 里的版本号，
 * 放两处会各改各的，最终 UA 与实际安装版本对不上。
 */

/**
 * 客户端登录后缓存的产品配置。
 *
 * 桌面端子进程走 private spill 模式，文件名是 `acc-product-config-v3-<pid>-<uuid>.json`，
 * 每启动一次就多一个；固定名 `acc-product-config-v3.json` 只出现在非桌面场景，本机基本没有。
 * 所以这里按前缀扫描、取 mtime 最新的一份：**不要合并多份**，不同 pid 可能属于不同账号，
 * 合并会把别人的定制模型混进来。
 */
function latestAccountConfig() {
  const dir = join(homedir(), '.workbuddy', 'cache');
  if (!existsSync(dir)) return null;
  let best = null;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith('acc-product-config-v3') || !name.endsWith('.json')) continue;
      const p = join(dir, name);
      const mtime = statSync(p).mtimeMs;
      if (!best || mtime > best.mtime) best = { path: p, mtime };
    }
  } catch {
    return null;
  }
  return best?.path || null;
}

/**
 * 产品配置（模型清单）的来源，按优先级排列：
 *   1. WB_PRODUCT_CONFIG —— 显式指定，文件或目录（传目录会自动补 product.json），
 *      多个用系统路径分隔符（Windows 是 `;`）隔开
 *   2. 客户端登录后缓存的产品配置（账号配置，带单价；取最新一份）
 *   3. 客户端安装目录里的内置 product.json（按平台探测）
 *
 * 注意这只是**兜底**：正常路径是先走上游 /v3/config（见 lib/catalog.mjs），
 * 这里的结果用于上游不可达、或还没登录账号时保证 /v1/models 不至于空着。
 */
function productConfigSources() {
  const asFile = (p) => (/\.json$/i.test(p) ? p : join(p, 'product.json'));
  const sources = [];
  const seen = new Set();
  // Windows 上 ProgramFiles 与 ProgramW6432 常指向同一目录，去重免得多读一遍
  const add = (path, label) => {
    const key = platform() === 'win32' ? path.toLowerCase() : path;
    if (seen.has(key)) return;
    seen.add(key);
    sources.push({ path, label });
  };

  for (const raw of String(env.WB_PRODUCT_CONFIG || '').split(delimiter)) {
    const item = raw.trim();
    if (item) add(asFile(resolveUserPath(item)), 'WB_PRODUCT_CONFIG');
  }

  const accountConfig = latestAccountConfig();
  if (accountConfig) add(accountConfig, '账号产品配置');

  for (const root of clientInstallRoots()) {
    // macOS 包内是 Resources，其余平台是 resources；两种都试，命中即用
    for (const dir of ['resources', 'Resources']) {
      const p = join(root, dir, 'app.asar.unpacked', 'cli', 'product.json');
      if (existsSync(p)) add(p, '客户端内置');
    }
  }

  return sources;
}

function loadProduct() {
  const sources = productConfigSources();
  const models = [];
  const errors = [];
  let defaultVideoModel = '';
  let missing = 0;
  let loaded = 0;

  for (const s of sources) {
    if (!existsSync(s.path)) { missing++; continue; }
    try {
      const data = JSON.parse(readFileSync(s.path, 'utf-8'));
      if (!defaultVideoModel && data.defaultVideoModel) defaultVideoModel = String(data.defaultVideoModel);
      for (const m of data.models || []) models.push({ m, source: s.label });
      loaded++;
    } catch (e) {
      // 存在但读不了/解析失败才是真问题，缺文件属正常情况（未装客户端 / 已登录缓存优先）
      errors.push(`${s.label}: ${e.message}`);
    }
  }

  if (!models.length && !errors.length) {
    errors.push(`未找到产品配置（已尝试 ${sources.length} 个位置，可用 WB_PRODUCT_CONFIG 指定）`);
  } else if (!loaded) {
    errors.push(`产品配置均不可用（${missing} 个位置不存在）`);
  }

  return { models, errors, defaultVideoModel };
}

/**
 * 模型目录：上游 /v3/config 优先，本地 product.json 兜底。
 * 构造时同步拿到本地兜底，启动后异步刷新成上游口径，之后按 CATALOG_REFRESH_MIN 定期对齐。
 */
const PRODUCT_CATALOG = new ProductCatalog({
  store,
  auth,
  baseUrl: CONFIG.baseUrl,
  dataDir: CONFIG.dataDir,
  logger,
  loadLocal: loadProduct,
  refreshMin: CONFIG.catalogRefreshMin,
  ua: CONFIG.catalogUa,
  timeoutMs: Math.min(Number(CONFIG.timeoutMs || 15_000), 30_000),
});
catalogRef.current = PRODUCT_CATALOG;

// 视频默认模型：env 优先 → 目录里的 defaultVideoModel → 兜底
if (!CONFIG.defaultVideoModel) CONFIG.defaultVideoModel = PRODUCT_CATALOG.get().defaultVideoModel || 'kling-video-v3';
CONFIG.chatAliases = ['fast-model', 'balanced-model', 'deep-model'];

/**
 * 文本模型怎么归类？
 *
 * 不是按 `craft` 标签——那只是"客户端 Agent 下拉框里能选谁"，
 * 真正能在 /v2/chat/completions 上直接调用的模型有 40 个，绝大多数没有 craft 标签。
 * 判据用 `credits` 字段：有单价 = 计费模型 = 可直调；没有的（codewise-*、wb-lite、
 * hunyuan-3b、deepseek-r1-0528-lkeap 等）是客户端内部辅助模型，归到 internal 组，默认折叠。
 */
function isDefaultForSite(cfgModel, site, modelId) {
  const ref = parseModelRef(cfgModel, SITES);
  // 配置默认值显式带站点前缀时只标对应站点；不带前缀时保持旧行为（同 id 均视为默认）
  return ref.prefixed ? (ref.site === site && ref.model === modelId) : ref.model === modelId;
}

/**
 * 把上游 /v3/config 的 modelTiers 归一化成「模型 id → 权限档位」映射。
 *
 * 权限是账号维度的硬限制，与单价无关：paywall 档位的模型只有付费账号能调，
 * 免费账号调用会被上游回 `model [x] is not allowed for user type [personal_free_user]`。
 * 目录里列出某模型只代表"认识这个 id"，不代表当前账号有权限——这层信息此前被
 * catalog 解析层丢掉，现随目录缓存一起透传，在这里还原给控制台与 /v1/models 标注。
 *
 * @param {object} catalog PRODUCT_CATALOG.get(site) 的返回值
 * @returns {Map<string, {paidOnly:boolean,label:string,hint:string,requiredUserType:string}>} 模型 id → paywall 档位
 */
function paywallTierOf(catalog) {
  const tiers = Array.isArray(catalog?.modelTiers) ? catalog.modelTiers : [];
  const map = new Map();
  for (const t of tiers) {
    if (!t || t.enabled === false || t.accessMode !== 'paywall') continue;
    const info = {
      label: t.badge?.label || t.badge?.labelEn || 'Pro 专属',
      hint: t.hover?.textZh || t.hover?.textEn || '模型仅面向 Pro 用户开放。',
      requiredUserType: t.requiredUserType || t.tier || '',
      paidOnly: true,
    };
    for (const id of (Array.isArray(t.modelIds) ? t.modelIds : [])) map.set(String(id), info);
  }
  return map;
}

/**
 * 分类某个站点的模型目录。
 * @param {string|null} [siteId] 不传=当前账号站点；传了按指定站点取（供合并列表逐站点调用）
 * @param {object} [opts]
 * @param {boolean} [opts.alias] true 时 id 加 `<site>/` 前缀并附 baseModel/site（给对外 /v1/models 合并列表）
 */
function readModelCatalog(siteId = null, { alias = false } = {}) {
  const currentSite = PRODUCT_CATALOG.getSiteId();
  const site = siteId ? String(siteId).trim().toLowerCase() : currentSite;
  const images = new Map();
  const videos = new Map();
  const texts = new Map();
  const internal = new Map();
  /**
   * 全局去重：同一个 id 只能落进一个分组。
   * 两份配置里同名模型字段可能不同（账号配置带单价、内置配置不带），
   * 不去重就会出现"同一个 id 既是文本模型又是内部模型"。
   */
  const seen = new Set();
  // 每次调用都取目录：上游刷新后无需重启即可生效
  const catalog = siteId ? PRODUCT_CATALOG.get(site) : PRODUCT_CATALOG.get();
  // 付费档位映射：上游 modelTiers 的 paywall 条目，用于标注「需要付费账号」
  const paywall = paywallTierOf(catalog);

  for (const { m, source } of catalog.models) {
    const tags = (Array.isArray(m.tags) ? m.tags : []).map(String);

    if (tags.some((t) => IMAGE_TAGS.has(t))) {
      if (seen.has(m.id)) continue; // 先读到的（账号配置）优先
      seen.add(m.id);
      images.set(m.id, {
        id: m.id,
        name: m.name || m.id,
        tags,
        canEdit: tags.some((t) => t.includes('image-to-image') || t.includes('edit')),
        isDefault: isDefaultForSite(CONFIG.defaultModel, site, m.id),
        credits: normalizeCredits(m.credits),
        source,
      });
      continue;
    }

    if (tags.some((t) => VIDEO_TAGS.has(t))) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      const g = m.videoGeneration || {};
      videos.set(m.id, {
        id: m.id,
        name: m.name || m.id,
        tags,
        source,
        isDefault: isDefaultForSite(CONFIG.defaultVideoModel, site, m.id),
        modes: tags.filter((t) => VIDEO_TAGS.has(t)),
        capabilities: {
          resolutions: g.resolutions || null,
          defaultResolution: g.defaultResolution || null,
          minSeconds: g.minSeconds ?? null,
          maxSeconds: g.maxSeconds ?? null,
          defaultSeconds: g.defaultSeconds ?? null,
          aspectRatios: g.aspectRatios || null,
          audioMode: g.audioMode || null,
          maxPromptLength: g.maxPromptLength ?? null,
        },
      });
      continue;
    }

    // custom-local:* 是本机自建模型，url 指向别处，与本网关无关
    if (tags.includes('custom')) continue;
    if (PLACEHOLDER_IDS.has(m.id)) continue;
    if (seen.has(m.id)) continue;
    seen.add(m.id);

    const credits = normalizeCredits(m.credits);
    const entry = {
      id: m.id,
      name: m.name || m.id,
      tags,
      source,
      alias: CONFIG.chatAliases.includes(m.id),
      craft: tags.includes(CRAFT_TAG),
      isDefault: isDefaultForSite(CONFIG.defaultChatModel, site, m.id),
      vendor: m.vendor || '',
      credits,
      channel: channelOf(m.id),
      description: m.descriptionZh || '',
      supportsImages: !!m.supportsImages,
      supportsToolCall: !!m.supportsToolCall,
      supportsReasoning: !!m.supportsReasoning,
      maxInputTokens: m.maxInputTokens ?? null,
      maxOutputTokens: m.maxOutputTokens ?? null,
      // 权限标注：命中 paywall 档位时前端显示「Pro 专属」并给出提示，不改变路由行为
      tier: paywall.get(m.id) || null,
    };

    // 有单价 = 计费模型 = 可直调；没有的归内部辅助组
    (credits ? texts : internal).set(m.id, entry);
  }

  // 文本按单价排序，贵的在前，方便挑；别名固定在最前
  const textList = [...texts.values()].sort((a, b) => {
    if (a.alias !== b.alias) return a.alias ? -1 : 1;
    return String(a.id).localeCompare(String(b.id));
  });

  const withId = (entry) => (alias
    ? { ...entry, id: `${site}/${entry.id}`, baseModel: entry.id, site }
    : entry);

  return {
    images: [...images.values()].map(withId),
    videos: [...videos.values()].map(withId),
    texts: textList.map(withId),
    internal: [...internal.values()].map(withId),
    errors: catalog.errors || [],
    catalog: PRODUCT_CATALOG.meta(site),
  };
}

/**
 * 模型条目的模态描述，供 /v1/models 输出。
 *
 * OpenAI 的 Model 对象只有 id/object/created/owned_by，本身不携带「能不能出图」，
 * 所以这个信息只能由各家自己扩展。下游 agent 普遍按两套事实约定探测：
 *   - OpenRouter：architecture.output_modalities（旧版还有 architecture.modality）
 *   - models.dev / AI SDK：modalities.output
 * 两者都没有时，客户端只能靠 id 猜，`hy-image-3.5` 这类命名会被漏掉。
 * 因此这里把同一份事实摊成两组别名，并保留网关自有的 kind（老接入方在读，不能删）。
 *
 * input 的判定不引入新数据源，只复用目录里已有的标签：能改图的才声明 image 输入，
 * 未知模型一律保守地只声明 text——宁可少报能力，也不要让客户端把纯文生图模型
 * 当成图生图去传参。
 */
function modelModalities(kind, item = {}) {
  const tags = Array.isArray(item.tags) ? item.tags : [];
  const editish = !!item.canEdit
    || tags.some((t) => t.includes('image-to-image') || t.includes('edit'));

  if (kind === 'image') {
    const input = editish ? ['text', 'image'] : ['text'];
    return { input, output: ['image'], modality: `${input.join('+')}->image` };
  }
  if (kind === 'video') {
    // 只有显式带 image-to-video 标签的模型才对外宣称支持首帧
    const input = tags.includes('image-to-video') ? ['text', 'image'] : ['text'];
    return { input, output: ['video'], modality: `${input.join('+')}->video` };
  }
  // 文本模型一律只声明 text 输入。上游 product.json 里 45 个文本模型的
  // supportsImages 全为 true、disabledMultimodal 也无区分度，那是协议级标记而非
  // 真实能力——照它输出会把 DeepSeek-V3.1 这类纯文本模型标成视觉模型，
  // 下游带图请求会直接失败。宁可少报。
  return { input: ['text'], output: ['text'], modality: 'text->text' };
}

/** 视频模型能力，用于填默认值 / 校验时长；模型未知时给空对象，让适配器用兜底值 */
function videoCapabilities(modelId, siteId = null) {
  const hit = readModelCatalog(siteId).videos.find((v) => v.id === modelId);
  return hit?.capabilities || {};
}

/** 各 MCP 客户端的配置落点：按平台推导，家目录优先级高于写死的 AppData 结构 */
function clientConfigPaths() {
  const home = homedir();
  const xdg = env.XDG_CONFIG_HOME || join(home, '.config');
  const claudeDesktop = platform() === 'win32'
    ? join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json')
    : platform() === 'darwin'
      ? join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
      : join(xdg, 'Claude', 'claude_desktop_config.json');

  return {
    workbuddy: join(home, '.workbuddy', 'mcp.json'),
    claudeDesktop,
    cursor: join(home, '.cursor', 'mcp.json'),
  };
}

function buildMcpConfig() {
  const clientHost = CONFIG.host === '0.0.0.0' || CONFIG.host === '::' ? '127.0.0.1' : CONFIG.host;
  const base = `http://${clientHost}:${CONFIG.port}`;
  const nodeBin = process.execPath;
  const script = fromRoot('mcp-server.mjs');

  const stdio = {
    mcpServers: {
      'wb-gateway': {
        command: nodeBin,
        args: [script],
        env: {
          GATEWAY_URL: base,
          ...(CONFIG.gatewayKey ? { GATEWAY_API_KEY: CONFIG.gatewayKey } : {}),
        },
      },
    },
  };

  const httpConfig = {
    url: `${base}/mcp`,
    ...(CONFIG.gatewayKey ? { headers: { Authorization: `Bearer ${CONFIG.gatewayKey}` } } : {}),
  };

  return {
    stdio,
    http: httpConfig,
    base,
    paths: clientConfigPaths(),
    tools: MCP_TOOLS.map((t) => t.name),
  };
}

/**
 * API 接入引导：把"要填什么 base_url、鉴权头怎么写、三种通道怎么调"直接拼好。
 * reveal=false 时密钥用占位符，避免投屏或截图泄漏；用户主动勾选才返回真值。
 */
function buildApiConfig({ reveal = false } = {}) {
  const clientHost = CONFIG.host === '0.0.0.0' || CONFIG.host === '::' ? '127.0.0.1' : CONFIG.host;
  const base = `http://${clientHost}:${CONFIG.port}`;
  const key = CONFIG.gatewayKey;
  const k = reveal ? key : '<GATEWAY_API_KEY>';
  // 没设密钥时 curl 里就别出现鉴权头了，免得复制出去一堆无效参数
  const authArg = key ? `-H "Authorization: Bearer ${k}"` : '';
  const sdkKey = key ? k : 'not-needed';
  const imgModel = CONFIG.defaultModel;
  const chatModel = CONFIG.defaultChatModel;
  const curlHeaders = ['-H "Content-Type: application/json"', authArg].filter(Boolean).join(' ');

  const curlImage = [
    `curl ${base}/v1/images/generations \\`,
    `  ${curlHeaders} \\`,
    `  -d '{"model":"${imgModel}","prompt":"雨夜霓虹街道，电影感","size":"1024x1024"}'`,
  ].join('\n');

  const curlVideo = [
    `# 提交：wait:false 立刻返回 task id；去掉则等到成片再返回（最长 ${Math.round(CONFIG.videoTimeoutMs / 60000)} 分钟）`,
    `curl ${base}/v1/videos/generations \\`,
    `  ${curlHeaders} \\`,
    `  -d '{"prompt":"一只橘猫坐在窗台上，阳光洒进来","seconds":3,"resolution":"720P","wait":false}'`,
    ``,
    `# 用上一步返回的 id 查进度 / 取地址`,
    `curl ${base}/v1/videos/<task_id>${authArg ? ' \\' : ''}`,
    `  ${authArg}`.trimEnd(),
  ].join('\n');

  const curlChat = [
    `# 非流式：网关把上游 SSE 拼成一条完整回复`,
    `curl ${base}/v1/chat/completions \\`,
    `  ${curlHeaders} \\`,
    `  -d '{"model":"${chatModel}","messages":[{"role":"user","content":"你好"}]}'`,
    ``,
    `# 流式：原样转发 SSE`,
    `curl -N ${base}/v1/chat/completions \\`,
    `  ${curlHeaders} \\`,
    `  -d '{"model":"${chatModel}","messages":[{"role":"user","content":"你好"}],"stream":true}'`,
  ].join('\n');

  const python = [
    `from openai import OpenAI`,
    `import base64, requests`,
    ``,
    `API = "${base}/v1"`,
    `client = OpenAI(base_url=API, api_key="${sdkKey}")`,
    ``,
    `# 文本：model 可填档位别名（fast-model / balanced-model / deep-model）或具体 id`,
    `r = client.chat.completions.create(`,
    `    model="${chatModel}",`,
    `    messages=[{"role": "user", "content": "你好"}],`,
    `)`,
    `print(r.choices[0].message.content)`,
    ``,
    `# 图像：返回 b64_json`,
    `img = client.images.generate(model="${imgModel}", prompt="雨夜霓虹街道", size="1024x1024")`,
    `open("out.png", "wb").write(base64.b64decode(img.data[0].b64_json))`,
    ``,
    `# 视频：OpenAI SDK 没有对应方法，用 requests 直连`,
    `HEAD = ${key ? `{"Authorization": "Bearer ${k}"}` : '{}'}`,
    `t = requests.post(f"{API}/videos/generations", headers=HEAD,`,
    `                  json={"prompt": "海边日落", "seconds": 3, "wait": False}).json()`,
    `print(requests.get(f"{API}/videos/{t['id']}", headers=HEAD).json())`,
  ].join('\n');

  // 没设密钥时，Node 示例里连 Authorization 头一起省掉
  const nodeAuth = key ? "Authorization: `Bearer ${KEY}`, " : '';
  const node = [
    `const BASE = '${base}';`,
    ...(key ? [`const KEY  = '${k}';`] : []),
    ``,
    `const JSON_HEADERS = { 'Content-Type': 'application/json', ${nodeAuth}};`.replace(', }', ' }'),
    ``,
    `// 文本`,
    `const chat = await fetch(\`\${BASE}/v1/chat/completions\`, {`,
    `  method: 'POST', headers: JSON_HEADERS,`,
    `  body: JSON.stringify({ model: '${chatModel}', messages: [{ role: 'user', content: '你好' }] }),`,
    `}).then((r) => r.json());`,
    `console.log(chat.choices[0].message.content);`,
    ``,
    `// 图像（b64_json，自己写盘或转 data URI）`,
    `import { writeFileSync } from 'node:fs';`,
    `const img = await fetch(\`\${BASE}/v1/images/generations\`, {`,
    `  method: 'POST', headers: JSON_HEADERS,`,
    `  body: JSON.stringify({ model: '${imgModel}', prompt: '雨夜霓虹街道' }),`,
    `}).then((r) => r.json());`,
    `writeFileSync('out.png', Buffer.from(img.data[0].b64_json, 'base64'));`,
    ``,
    `// 视频（默认等到成片，可能数分钟；加 wait: false 只拿 task id）`,
    `const video = await fetch(\`\${BASE}/v1/videos/generations\`, {`,
    `  method: 'POST', headers: JSON_HEADERS,`,
    `  body: JSON.stringify({ prompt: '海边日落', seconds: 3 }),`,
    `}).then((r) => r.json());`,
    `console.log(video.data?.[0]?.url);`,
  ].join('\n');

  const authHeaderArg = key ? `-H "Authorization: Bearer ${k}"` : '';

  const curlUpload = [
    `# 1) 上传：multipart 字段名 files（可重复），命中缓存则不再请求 uguu`,
    `curl ${base}/api/uploads \\`,
    ...(authHeaderArg ? [`  ${authHeaderArg} \\`] : []),
    `  -F "files=@./demo.png"`,
    ``,
    `# 2) 上传前先按内容 SHA-256 查缓存，命中就不必再传（这个请求不触发上传）`,
    `curl ${[authHeaderArg, `"${base}/api/uploads/by-hash/<sha256>"`].filter(Boolean).join(' ')}`,
    ``,
    `# 3) 批量查（最多 50 个 hash，可混用 sha256 与 md5: 前缀）`,
    `curl -X POST ${base}/api/uploads/lookup \\`,
    `  -H "Content-Type: application/json" \\`,
    ...(authHeaderArg ? [`  ${authHeaderArg} \\`] : []),
    `  -d '{"hashes":["<sha256>","md5:<md5>"]}'`,
  ].join('\n');

  return {
    base,
    apiBase: `${base}/v1`,
    keyProtected: !!key,
    keyShown: key ? (reveal ? key : `${key.slice(0, 3)}${'•'.repeat(Math.max(4, key.length - 6))}${key.slice(-3)}`) : '',
    revealed: !!reveal,
    endpoints: [
      { kind: '图像', method: 'POST', path: '/v1/images/generations', full: `${base}/v1/images/generations`, note: '同步返回 b64_json / url' },
      { kind: '图像', method: 'POST', path: '/v1/images/edits', full: `${base}/v1/images/edits`, note: 'multipart，改图' },
      { kind: '视频', method: 'POST', path: '/v1/videos/generations', full: `${base}/v1/videos/generations`, note: '默认等到成片，wait:false 即返回 task id' },
      { kind: '视频', method: 'GET', path: '/v1/videos/{task_id}', full: `${base}/v1/videos/{task_id}`, note: '查进度 / 取地址' },
      { kind: '文本', method: 'POST', path: '/v1/chat/completions', full: `${base}/v1/chat/completions`, note: 'stream 原样转发，否则网关拼装' },
      { kind: '模型', method: 'GET', path: '/v1/models', full: `${base}/v1/models`, note: '?kind=image|video|chat' },
      { kind: 'MCP', method: 'POST', path: '/mcp', full: `${base}/mcp`, note: 'JSON-RPC 2.0' },
    ],
    upload: {
      // 上传不在 OpenAI 协议里，挂在 /api 下；单独成块，避免有人拼到 /v1 后面
      basePath: '/api/uploads',
      limits: {
        maxTotalMb: CONFIG.uploadMaxMb,
        maxFiles: CONFIG.uploadMaxFiles,
        ttlSec: Math.round(CONFIG.uploadTtlMin * 60),
        reuseMinSec: CONFIG.uploadReuseMinSec,
        maxRecords: CONFIG.uploadMaxRecords,
      },
      endpoints: [
        { method: 'POST', path: '/api/uploads', full: `${base}/api/uploads`, note: `multipart 字段 files（可多个）；按 SHA-256 命中缓存直接复用，不请求 uguu` },
        { method: 'GET', path: '/api/uploads', full: `${base}/api/uploads`, note: '记录列表（已过期的自动剔除）' },
        { method: 'GET', path: '/api/uploads/by-hash/{hash}', full: `${base}/api/uploads/by-hash/{hash}`, note: '按 hash 查缓存，不触发上传' },
        { method: 'POST', path: '/api/uploads/lookup', full: `${base}/api/uploads/lookup`, note: '批量查缓存，{"hashes":[...]}，最多 50 个' },
        { method: 'GET', path: '/api/uploads/{id}', full: `${base}/api/uploads/{id}`, note: '按记录 id 查地址与剩余有效期' },
        { method: 'POST', path: '/api/uploads/verify', full: `${base}/api/uploads/verify`, note: 'HEAD 校验地址存活，404/410 的剔除' },
        { method: 'DELETE', path: '/api/uploads/{id}', full: `${base}/api/uploads/{id}`, note: '只删本地记录（uguu 无删除接口）' },
        { method: 'DELETE', path: '/api/uploads', full: `${base}/api/uploads`, note: '清理过期记录；?all=1 清空' },
      ],
      curl: curlUpload,
      notes: [
        '上传<b>不走</b> <span class="mono">/v1</span>，前缀是 <span class="mono">/api</span>；拼到 <span class="mono">base_url</span> 后面会 404。',
        `上限：单次总量 ≤ <b>${CONFIG.uploadMaxMb} MiB</b>、一次最多 <b>${CONFIG.uploadMaxFiles}</b> 个文件；网关要整体读进内存再转发，所以别按单文件上限去理解。`,
        '相同内容（SHA-256 一致）在有效期内直接返回原地址：响应里 <span class="mono">cached:true</span>、<span class="mono">upstreamMs:0</span>。想省掉本地传输，先打 <span class="mono">by-hash</span>，命中就不必上传。',
        'uguu.se 只保留 <b>3 小时</b>且没有删除接口，过期时间由网关按上传时刻记账；记录只存内存，<b>重启即清空</b>（远端文件仍会活到自然过期）。',
        '上传即公开：拿到链接的人都能访问，敏感文件不要走这里。',
      ],
    },
    headers: {
      auth: key ? `Authorization: Bearer ${k}` : '（未设置密钥，无需鉴权头）',
      account: 'X-Account: <账号名或id>',
      contentType: 'Content-Type: application/json',
    },
    snippets: { curlImage, curlVideo, curlChat, python, node },
    notes: [
      'base_url 要带 <span class="mono">/v1</span>：OpenAI SDK 会在后面自己拼 <span class="mono">/images/generations</span>、<span class="mono">/chat/completions</span>。',
      '密钥就是登录本控制台时输入的 <span class="mono">GATEWAY_API_KEY</span>；<span class="mono">.env</span> 留空时不做校验，等于任何人可调。',
      '多账号可用请求头 <span class="mono">X-Account</span> 指定；缺省按控制台「调用账号策略」（粘性账号 / 优先消耗 / 仅使用指定账号）自动选择，中文名要百分号编码。',
      '文本上游只支持流式，所以网关永远发 <span class="mono">stream:true</span>；你要非流式时它会把 chunk 拼好给你。',
      '视频默认等到成片（封顶 ' + Math.round(CONFIG.videoTimeoutMs / 60000) + ' 分钟），超时返回 504 但任务不会丢，用 <span class="mono">GET /v1/videos/{id}</span> 继续查。',
    ],
  };
}

/* -------------------------------- 业务 -------------------------------- */

function resolveAccount(req) {
  const ref = req.headers['x-account'];
  if (!ref) return store.current();
  // 中文账号名在 HTTP 头里必须百分号编码，这里先按原值匹配，再按解码值匹配
  const direct = store.resolve(String(ref));
  if (direct) return direct;
  try {
    const decoded = decodeURIComponent(String(ref));
    const acc = store.resolve(decoded);
    if (acc) return acc;
  } catch {}
  throw httpError(404, `账号 ${ref} 不存在`);
}

/* ------------------------- 模型站点路由 + 账号池 ------------------------- */

function siteOfAccount(acc) {
  return siteIdOfAccount(acc);
}

/** 某站点目录里是否有该模型（无前缀模型用于自动选站） */
function siteHasModel(siteId, modelId) {
  try {
    const state = PRODUCT_CATALOG.get(siteId);
    return (state?.models || []).some((x) => x?.m?.id === modelId);
  } catch {
    return false;
  }
}

/**
 * 无站点前缀的模型归哪个站点：
 *   1. 当前账号站点目录里有 → 保持旧行为留在当前站点；
 *   2. 否则看其它有账号的站点谁有（下游写死 gpt-6.3-astra 这类旧 id 也能自动落到国际版）；
 *   3. 哪都没有（新模型/自定义）→ 回落当前账号站点。
 */
function resolveSiteForModel(modelId) {
  const active = PRODUCT_CATALOG.activeSiteIds();
  const current = siteOfAccount(store.current());
  if (active.includes(current) && siteHasModel(current, modelId)) return current;
  for (const id of active) {
    if (id !== current && siteHasModel(id, modelId)) return id;
  }
  if (active.includes(current)) return current;
  return active[0] || DEFAULT_SITE_ID;
}

/**
 * 解析一次请求的模型 + 账号池候选。
 *   - `<site>/<model>` → 固定站点并剥离前缀，只有该站点账号能接
 *   - 无前缀 → 自动选站（见 resolveSiteForModel），兼容旧下游写死的不带前缀模型 id
 *   - X-Account → 固定账号、不参与池化；与模型前缀站点冲突时直接 400
 */
function resolveModelRequest(req, rawModel) {
  const parsed = parseModelRef(rawModel, SITES);
  const headerRef = req?.headers?.['x-account'];
  let explicit = null;
  if (headerRef) explicit = resolveAccount(req); // 找不到账号会抛 404

  let total = 0;
  try { total = store.all().length; } catch { total = 0; }
  if (!total) throw httpError(401, '尚未添加任何账号，请先在控制台导入登录态', { code: 'NO_ACCOUNT' });

  let siteId;
  if (parsed.prefixed) {
    siteId = parsed.site;
    if (explicit && siteOfAccount(explicit) !== siteId) {
      throw httpError(400, `模型 ${parsed.raw} 属于站点 ${siteId}，但 X-Account 指定的账号「${explicit.label}」属于站点 ${siteOfAccount(explicit)}；请去掉冲突的 X-Account 或改用对应站点账号`);
    }
  } else if (explicit) {
    siteId = siteOfAccount(explicit);
  } else {
    siteId = resolveSiteForModel(parsed.model);
  }

  const plan = pool.plan({ siteId, explicitAccount: explicit });
  if (!plan.accounts.length) {
    const label = SITES[siteId]?.label || siteId;
    throw httpError(400, `模型 ${parsed.raw} 需要${label}（${siteId}）账号，但当前没有该站点的可用账号，请先在控制台登录${label}账号`, { code: 'NO_SITE_ACCOUNT' });
  }

  return {
    rawModel: parsed.raw,
    model: parsed.model,
    parsed,
    siteId,
    explicit: !!explicit,
    accounts: plan.accounts,
    pooled: plan.pooled,
    pinMode: plan.pinMode || null,
  };
}

function logPoolPick(route, account) {
  if (!route || route.explicit) return;
  if (!route.pooled && !route.pinMode) return;
  const pin = route.pinMode === 'single' ? '仅用指定账号'
    : route.pinMode === 'prefer' ? '优先消耗指定账号'
      : route.pinMode === 'sticky' ? '粘性账号' : '';
  logger.info(`账号池[${route.siteId}]${pin ? `（${pin}）` : ''} 选用「${account.label}」处理 ${route.rawModel}（候选 ${route.accounts.length} 个）`);
}

/** 失败后是否值得换池内下一个账号再试 */
function canFailover(route, err, index) {
  if (!route || route.explicit) return false;
  if (index >= route.accounts.length - 1) return false;
  return isPoolRetryable(err);
}

/**
 * 在账号池候选上执行一次业务调用：
 *   成功 → 记录成功并返回 { account, result }
 *   可切换的失败 → 记录冷却/作废余额缓存，换下一个账号；否则立即抛错
 */
async function runWithPool(route, fn) {
  let lastErr = null;
  for (let i = 0; i < route.accounts.length; i++) {
    const account = route.accounts[i];
    try {
      if (i === 0) logPoolPick(route, account);
      const result = await fn(account);
      pool.success(account.id);
      return { account, result };
    } catch (e) {
      lastErr = e;
      if (!canFailover(route, e, i)) throw e;
      pool.fail(account.id, e);
      logger.warn(`账号池[${route.siteId}]「${account.label}」调用失败，切换下一账号重试：${e.message}`);
    }
  }
  throw lastErr || httpError(401, '尚未添加任何账号，请先在控制台导入登录态', { code: 'NO_ACCOUNT' });
}

/** 把默认模型配置（可能带站点前缀）转成合并列表里的别名条目 */
function defaultAlias(cfgModel, fallbackSite) {
  const ref = parseModelRef(cfgModel, SITES);
  const site = ref.prefixed ? ref.site : (fallbackSite || PRODUCT_CATALOG.getSiteId());
  return { id: `${site}/${ref.model}`, site, baseModel: ref.model };
}

async function runGeneration(req, body, isEdit) {
  const started = Date.now();
  stats.requests++;
  stats.lastRequestAt = started;

  const rawModel = body.model || CONFIG.defaultModel;
  const parsed = parseModelRef(rawModel, SITES);
  if (CONFIG.allowedModels.length && body.model) {
    // 白名单两种写法都认：原样（含 cn/ 前缀）或剥离前缀后的真实模型 id
    const allowed = CONFIG.allowedModels.includes(rawModel) || CONFIG.allowedModels.includes(parsed.model);
    if (!allowed) throw httpError(400, `模型 ${rawModel} 不在白名单内，可用：${CONFIG.allowedModels.join(', ')}（允许写 <站点>/<模型> 前缀）`);
  }
  const model = parsed.model;
  const { size, warnings } = resolveImageSize(body);

  try {
    let result;
    if (CONFIG.provider === 'mock') {
      result = isEdit ? await mock.edit({ ...body, model, size }) : await mock.generate({ ...body, model, size });
    } else if (CONFIG.provider === 'openai') {
      result = await openaiCompat.generate({ ...body, model, size });
    } else {
      const route = resolveModelRequest(req, rawModel);
      ({ result } = await runWithPool(route, (account) =>
        auth.withAccount(account.id, (sec) =>
          isEdit ? workbuddy.edit({ ...body, model, size }, sec, model) : workbuddy.generate({ ...body, model, size }, sec, model)),
      ));
    }

    stats.ok++;
    if (typeof result.credit === 'number') stats.credits += result.credit;
    logger.info(`${isEdit ? '编辑' : '生成'}成功 model=${model} 张数=${result.images.length} 耗时=${Date.now() - started}ms${typeof result.credit === 'number' ? ` credit=${result.credit}` : ''}`);

    const payload = {
      created: Math.floor(started / 1000),
      data: result.images.map((img) => (img.b64_json
        ? { b64_json: img.b64_json }
        : { url: img.url, ...(img.width ? { width: img.width } : {}), ...(img.height ? { height: img.height } : {}) })),
    };
    if (typeof result.credit === 'number') payload.usage = { credit: result.credit };
    else if (result.usage) payload.usage = result.usage;
    if (result.requestId) payload.request_id = result.requestId;
    if (result.upstreamModel) payload.upstream_model = result.upstreamModel;
    if (result.upstreamRound !== null && result.upstreamRound !== undefined) payload.upstream_round = result.upstreamRound;
    if (result.assembledHistory) payload.assembled_history = result.assembledHistory;
    if (warnings.length) payload.warnings = warnings;
    return payload;
  } catch (e) {
    stats.failed++;
    if (e instanceof AuthExpiredError) stats.authExpired++;
    throw e;
  }
}

function normalizeBody(body) {
  let seed;
  if (body.seed !== undefined && body.seed !== null && body.seed !== '') {
    seed = Number(body.seed);
    if (!Number.isInteger(seed) || seed < 0 || seed > 2147483647) {
      // 上游 EditImageRequest.seed 是 int32
      throw httpError(400, 'seed 必须是 0～2147483647 的整数');
    }
  }
  return {
    prompt: typeof body.prompt === 'string' ? body.prompt : '',
    n: body.n ? Number(body.n) : undefined,
    size: body.size || undefined,
    aspect_ratio: typeof body.aspect_ratio === 'string' ? body.aspect_ratio.trim() : undefined,
    quality: body.quality || undefined,
    style: body.style || undefined,
    background: body.background || undefined,
    footnote: body.footnote || undefined,
    revise: body.revise,
    input_fidelity: body.input_fidelity || undefined,
    model: body.model || undefined,
    images: body.images || [],
    image_url: Array.isArray(body.image_url) ? body.image_url
      : typeof body.image_url === 'string' ? [body.image_url] : undefined,
    mask: typeof body.mask === 'string' ? body.mask : undefined,
    seed,
    use_search_tool: body.use_search_tool,
    user: body.user || undefined,
    resolution: body.resolution || undefined,
    extra_parameters: body.extra_parameters && typeof body.extra_parameters === 'object' ? body.extra_parameters : undefined,
    messages: Array.isArray(body.messages) ? body.messages : undefined,
  };
}

/**
 * aspect_ratio → 具体像素尺寸。
 * 上游图像接口只认 `size`，没有比例概念；dsh-imagegen 这类客户端只发 aspect_ratio，
 * 以前会被静默丢弃、回落 1024x1024，表现为"要竖版给方图"。
 *
 * 下面五个是常用比例的固定取值，均取自上游混元生图 3.0 的预设尺寸表
 * （3:4 → 768x1024、16:9 → 1280x720 已实测像素精确）。表外比例不再回落默认值，
 * 而是按同一约束现算，见 sizeFromRatio()。
 */
const RATIO_SIZES = {
  '1:1': '1024x1024',
  '3:4': '768x1024',
  '4:3': '1024x768',
  '9:16': '720x1280',
  '16:9': '1280x720',
};

/** 上游尺寸约束（混元生图 3.0：宽、高 ∈ [512, 2048]，宽×高 ≤ 1024×1024） */
const IMAGE_MIN_SIDE = 512;
const IMAGE_MAX_SIDE = 2048;
const IMAGE_MAX_AREA = 1024 * 1024;
/** 边长对齐步长；上游未强制，取 16 的倍数更稳妥（对编辑类模型也友好） */
const IMAGE_SIDE_STEP = 16;

/**
 * 把任意比例（"2:3" / "2x3" / "2/3"）现算成一对合法像素尺寸。
 * 策略：短边向下对齐做锚点，长边按比例回算后就近对齐，再压回面积上限。
 * 无解（比例过于极端）时返回能覆盖的最接近尺寸，并附 warning。
 * @returns {{ size: string, warnings: string[] } | null} 无法解析时返回 null
 */
function sizeFromRatio(ratio) {
  const m = /^(\d+(?:\.\d+)?)\s*[:：xX/]\s*(\d+(?:\.\d+)?)$/.exec(String(ratio).trim());
  if (!m) return null;
  const rw = Number(m[1]);
  const rh = Number(m[2]);
  if (!(rw > 0) || !(rh > 0)) return null;
  const r = rw / rh;

  let w = Math.sqrt(IMAGE_MAX_AREA * r);
  let h = Math.sqrt(IMAGE_MAX_AREA / r);
  // 长边先撞上限时按比例回算短边，尽量保住比例
  if (w > IMAGE_MAX_SIDE) { w = IMAGE_MAX_SIDE; h = w / r; }
  if (h > IMAGE_MAX_SIDE) { h = IMAGE_MAX_SIDE; w = h * r; }
  if (w < IMAGE_MIN_SIDE) { w = IMAGE_MIN_SIDE; h = w / r; }
  if (h < IMAGE_MIN_SIDE) { h = IMAGE_MIN_SIDE; w = h * r; }

  // 短边做锚点向下对齐，长边按比例回算后就近对齐——这样比例误差最小
  if (r >= 1) {
    h = Math.floor(Math.min(h, IMAGE_MAX_SIDE) / IMAGE_SIDE_STEP) * IMAGE_SIDE_STEP;
    w = Math.round((r * h) / IMAGE_SIDE_STEP) * IMAGE_SIDE_STEP;
  } else {
    w = Math.floor(Math.min(w, IMAGE_MAX_SIDE) / IMAGE_SIDE_STEP) * IMAGE_SIDE_STEP;
    h = Math.round((w / r) / IMAGE_SIDE_STEP) * IMAGE_SIDE_STEP;
  }
  w = Math.min(IMAGE_MAX_SIDE, Math.max(IMAGE_MIN_SIDE, w));
  h = Math.min(IMAGE_MAX_SIDE, Math.max(IMAGE_MIN_SIDE, h));

  // 面积封顶：缩长边，直到不超 1024×1024（两侧都在 [512,2048] 时必然收敛）
  while (w * h > IMAGE_MAX_AREA) {
    if (w >= h) w -= IMAGE_SIDE_STEP;
    else h -= IMAGE_SIDE_STEP;
  }

  const drift = Math.abs(w / h - r) / r;
  const warnings = drift > 0.02
    ? [`aspect_ratio=${ratio} 超出上游可表达范围（宽高 512-2048、面积≤1024×1024），实际按 ${w}x${h} 出图`]
    : [];
  return { size: `${w}x${h}`, warnings };
}

/** "3x4" / "3：4" / " 3 / 4 " 一律折成 "3:4"，好让固定表也能命中 */
function canonicalRatio(ratio) {
  const m = /^(\d+(?:\.\d+)?)\s*[:：xX/]\s*(\d+(?:\.\d+)?)$/.exec(String(ratio).trim());
  return m ? `${Number(m[1])}:${Number(m[2])}` : '';
}

function resolveImageSize(body) {
  const ratio = body.aspect_ratio;
  const mapped = ratio ? RATIO_SIZES[canonicalRatio(ratio)] : '';
  if (body.size) {
    // 显式 size 永远优先；只有和"按比例应得的值"不一致时才提一句
    const expected = mapped || (ratio ? sizeFromRatio(ratio)?.size : '');
    const warnings = ratio && expected && body.size !== expected
      ? [`size=${body.size} 已覆盖 aspect_ratio=${ratio}（按该比例应为 ${expected}）`]
      : [];
    return { size: body.size, warnings };
  }
  if (!ratio) return { size: undefined, warnings: [] };
  if (mapped) return { size: mapped, warnings: [] };
  const derived = sizeFromRatio(ratio);
  if (!derived) {
    return { size: undefined, warnings: [`aspect_ratio=${ratio} 无法解析（应形如 3:4），已回落默认尺寸`] };
  }
  return derived;
}

async function readMultipart(req) {
  const raw = await readBuffer(req);
  const form = await new Response(raw, { headers: { 'content-type': req.headers['content-type'] || '' } }).formData();
  const out = { images: [] };
  for (const [key, value] of form.entries()) {
    if (typeof value === 'string') { out[key] = value; continue; }
    if (key === 'mask' && !out.mask) {
      const buf = Buffer.from(await value.arrayBuffer());
      out.mask = `data:${value.type || 'image/png'};base64,${buf.toString('base64')}`;
      continue;
    }
    if (key.startsWith('image')) {
      const buf = Buffer.from(await value.arrayBuffer());
      out.images.push(`data:${value.type || 'image/png'};base64,${buf.toString('base64')}`);
    }
  }
  return out;
}

/* ------------------------------ 临时文件上传 ------------------------------ */

/**
 * 解析控制台上传的 multipart。
 * 字段名宽容：files / file / files[] 都收；文件名只取 basename，避免客户端把整条路径带进来。
 * 这里先把请求体整体读进内存（默认上限 UPLOAD_MAX_MB），再交给 FormData 解析——
 * 与图像改图那条链路一致，换来的是零依赖、错误语义可控。
 */
async function readUploadForm(req) {
  // 限制的是「整次请求」的字节数：网关要把整个 body 读进内存再解析，
  // 真正的内存风险来自总量，而不是单个文件。多留 1MB 给 multipart 边界与头。
  const maxBytes = CONFIG.uploadMaxMb * 1024 * 1024;
  const bodyLimit = maxBytes + 1024 * 1024;
  const declared = Number(req.headers['content-length'] || 0);
  if (declared && declared > bodyLimit) {
    throw httpError(413, `本次上传超过 ${CONFIG.uploadMaxMb}MB 上限（uguu 单文件允许 128MB，但网关需整体读入内存）`);
  }

  const raw = await readBuffer(req, bodyLimit);
  if (!raw.length) throw httpError(400, '上传内容为空');

  let form;
  try {
    form = await new Response(raw, {
      headers: { 'content-type': req.headers['content-type'] || '' },
    }).formData();
  } catch {
    throw httpError(400, '请求体不是合法的 multipart/form-data');
  }

  const files = [];
  for (const [key, value] of form.entries()) {
    if (typeof value === 'string') continue;
    if (!/^files?(\[\])?$/i.test(key)) continue;
    if (!value.size) throw httpError(400, `文件「${value.name || key}」是空的`);
    const name = String(value.name || key).split(/[\\/]/).pop().slice(0, 200) || 'file';
    files.push({
      name,
      type: value.type || 'application/octet-stream',
      buffer: Buffer.from(await value.arrayBuffer()),
    });
  }

  if (!files.length) throw httpError(400, '没有收到文件（字段名用 files 或 files[]）');
  if (files.length > CONFIG.uploadMaxFiles) {
    throw httpError(400, `一次最多上传 ${CONFIG.uploadMaxFiles} 个文件`);
  }
  for (const f of files) {
    if (f.buffer.length > maxBytes) {
      throw httpError(413, `文件「${f.name}」超过 ${CONFIG.uploadMaxMb}MB 上限`);
    }
  }
  return files;
}

/** 控制台上传区块的统一响应体：列表 + 上限 + 缓存统计 + 刷新节奏，前端只认这一个形状 */
function uploadsPayload(now = Date.now()) {
  const items = uploads.list(now);
  return {
    items,
    total: items.length,
    ttlSec: Math.round(uploads.ttlMs / 1000),
    refreshSec: CONFIG.uploadRefreshSec,
    maxTotalMb: CONFIG.uploadMaxMb,
    maxFiles: CONFIG.uploadMaxFiles,
    maxRecords: CONFIG.uploadMaxRecords,
    stats: stats.uploads,
    // 缓存可观测性：命中次数 / 理论碰撞次数 / 复用阈值
    cache: {
      hits: stats.uploads.cacheHits,
      collisions: uploads.collisions,
      reuseMinSec: Math.round(uploads.reuseMinMs / 1000),
      entries: uploads.size,
    },
    note: '记录只存在内存里，重启网关即清空；uguu.se 不提供删除接口，远端文件到期自然失效，「删除」只影响本地列表。',
  };
}

/** 只带缓存元信息，不带完整列表：按 hash 查询这类高频接口用它，响应体更小 */
function cacheMeta() {
  return {
    ttlSec: Math.round(uploads.ttlMs / 1000),
    refreshSec: CONFIG.uploadRefreshSec,
    cache: {
      hits: stats.uploads.cacheHits,
      collisions: uploads.collisions,
      reuseMinSec: Math.round(uploads.reuseMinMs / 1000),
      entries: uploads.size,
    },
  };
}

/**
 * 在线地址存活校验：HEAD 每个 URL，404/410 判定已失效。
 * 只有「明确失效」才剔除；超时/网络抖动记为 unknown，不误删记录。
 * 并发压到 4、总预算 30s：记录多且上游不通时宁可标 unknown，也不让请求挂几分钟。
 */
async function checkUploadUrls(items) {
  const queue = items.slice();
  const out = [];
  const deadline = Date.now() + 30_000;
  const worker = async () => {
    for (;;) {
      const it = queue.shift();
      if (!it) return;
      if (Date.now() > deadline) {
        out.push({ id: it.id, state: 'unknown', status: 0 });
        continue;
      }
      let state = 'unknown';
      let status = 0;
      try {
        // 不用 follow：万一上游 302 到内网地址，跟随就会变成一次 SSRF。
        // 3xx 同样说明文件还在，按 alive 处理即可。
        const r = await fetch(it.url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(8000) });
        status = r.status;
        if (r.status >= 200 && r.status < 400) state = 'alive';
        else if (r.status === 404 || r.status === 410) state = 'gone';
      } catch {}
      out.push({ id: it.id, state, status });
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, items.length) }, worker));
  return out;
}

/* ------------------------------- 视频生成 ------------------------------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function normalizeVideoBody(body = {}) {
  return {
    prompt: typeof body.prompt === 'string' ? body.prompt : '',
    model: body.model || undefined,
    seconds: body.seconds !== undefined && body.seconds !== null ? Number(body.seconds) : undefined,
    resolution: body.resolution || undefined,
    aspect_ratio: body.aspect_ratio || undefined,
    negative_prompt: body.negative_prompt || undefined,
    enable_audio: body.enable_audio,
    // 宽容接受两种写法：OpenAI 风格的 image_url，或我们自己的 image
    image: body.image_url || body.image || undefined,
    last_image: body.last_image_url || body.last_image || undefined,
  };
}

function videoPayload({ taskId, model, status, videos, credit, requestId, seconds, resolution, mode, warnings }) {
  const out = {
    id: taskId,
    object: 'video',
    status,
    created: Math.floor(Date.now() / 1000),
  };
  // 查询任务时上游不返回 model，宁可不写，也别把默认模型冒充成"实际用的模型"
  if (model) out.model = model;
  if (mode) out.mode = mode;
  if (seconds !== undefined) out.seconds = seconds;
  if (resolution) out.resolution = resolution;
  if (videos?.length) out.data = videos.map((v) => ({ url: v.url }));
  if (typeof credit === 'number') out.usage = { credit };
  if (requestId) out.request_id = requestId;
  if (warnings?.length) out.warnings = warnings;
  return out;
}

/** 提交视频任务（不等待），返回 taskId */
async function submitVideo(req, body) {
  const started = Date.now();
  stats.requests++;
  stats.video.requests++;
  stats.lastRequestAt = started;

  const rawModel = body.model || CONFIG.defaultVideoModel;
  const parsed = parseModelRef(rawModel, SITES);
  const model = parsed.model;
  try {
    const route = resolveModelRequest(req, rawModel);
    const caps = videoCapabilities(model, route.siteId);
    const { account, result: r } = await runWithPool(route, (acc) =>
      auth.withAccount(acc.id, (sec) => video.submit({ ...body, model }, sec, model, caps)),
    );

    // 记住任务归属，供后续不带账号的轮询回到同一账号
    rememberVideoTask(r.taskId, account.id, rawModel);

    // 受理口径：提交被上游接受即算一次成功请求，任务后续成败看 stats.video / 日志
    stats.ok++;
    stats.video.ok++;
    stats.video.tasks++;
    logger.info(`视频任务已提交 model=${model} mode=${r.mode} task=${r.taskId} 耗时=${Date.now() - started}ms`);
    return { account, model: rawModel, realModel: model, ...r };
  } catch (e) {
    stats.failed++;
    stats.video.failed++;
    if (e instanceof AuthExpiredError) stats.authExpired++;
    throw e;
  }
}

/**
 * 视频 credit 只能从任务查询结果的 usage.credit 里取（提交响应不含）。
 * 按 taskId 去重后累加到 stats.credits，即控制台的「累计 credit」。
 * @returns {number} 本次实际新增的 credit（0 表示重复或上游未给）
 */
function recordVideoCredit(taskId, credit) {
  const n = Number(credit);
  if (!taskId || !Number.isFinite(n) || n <= 0) return 0;
  if (videoCreditCounted.has(taskId)) return 0;
  videoCreditCounted.set(taskId, n);
  if (videoCreditCounted.size > VIDEO_CREDIT_MEMO_MAX) {
    videoCreditCounted.delete(videoCreditCounted.keys().next().value);
  }
  stats.credits += n;
  return n;
}

/** 轮询到 completed / failed / 超时 */
async function pollVideo(account, taskId, { timeoutMs = CONFIG.videoTimeoutMs, pollMs = CONFIG.videoPollMs } = {}) {
  const started = Date.now();
  for (;;) {
    const t = await auth.withAccount(account.id, (sec) => video.task(taskId, sec));

    if (t.status === 'completed') {
      if (!t.videos.length) throw httpError(502, `任务 ${taskId} 已完成但没有返回视频地址`);
      const added = recordVideoCredit(taskId, t.credit);
      if (added) logger.info(`视频完成 task=${taskId} credit=${added} 本进程累计=${Math.round(stats.credits * 100) / 100}`);
      return t;
    }
    if (t.status === 'failed') {
      throw httpError(502, `视频生成失败（任务 ${taskId}）`, { code: 'VIDEO_FAILED', taskId });
    }

    const spent = Date.now() - started;
    if (spent > timeoutMs) {
      throw httpError(
        504,
        `等待超时（${Math.round(spent / 1000)}s），任务 ${taskId} 可能仍在处理，可用 GET /v1/videos/${taskId} 稍后再查`,
        { code: 'VIDEO_TIMEOUT', taskId },
      );
    }
    await sleep(Math.min(pollMs, timeoutMs - spent));
  }
}

async function queryVideo(req, taskId) {
  const headerRef = req?.headers?.['x-account'];
  const owner = videoTaskOwners.get(taskId);
  let account = null;
  if (!headerRef && owner?.accountId) {
    // 提交时由账号池自动选的账号：轮询继续用同一账号（显式 X-Account 时以用户指定为准）
    account = store.get(owner.accountId) || null;
  }
  if (!account) account = resolveAccount(req);
  if (!account) throw httpError(401, '尚未添加任何账号，请先在控制台导入登录态', { code: 'NO_ACCOUNT' });
  const t = await auth.withAccount(account.id, (sec) => video.task(taskId, sec));
  // 客户端常常自己轮询（提交时 wait=0），计费只能在这里补记，重复查询由 taskId 去重
  const added = t.status === 'completed' ? recordVideoCredit(taskId, t.credit) : 0;
  if (added) logger.info(`视频完成（查询）task=${taskId} credit=${added} 本进程累计=${Math.round(stats.credits * 100) / 100}`);
  return videoPayload({
    taskId,
    model: owner?.model || t.raw?.model,
    status: t.status,
    videos: t.videos,
    credit: t.credit,
    requestId: t.requestId,
  });
}

/* ------------------------------- 文本对话 ------------------------------- */

function normalizeChatRequest(body = {}, { deep = false } = {}) {
  if (!Array.isArray(body.messages) || !body.messages.length) {
    throw httpError(400, 'messages 不能为空（需要 OpenAI 风格的 [{role, content}] 数组）');
  }
  const model = body.model || CONFIG.defaultChatModel;
  const payload = normalizeChatBody(body, model, {
    channelCompat: CONFIG.channelCompat,
    fingerprints: CONFIG.channelFingerprints.length ? CONFIG.channelFingerprints : undefined,
    rewrites: CONFIG.channelRewrites.length ? CONFIG.channelRewrites : undefined,
    depth: deep ? 2 : 1,
  });
  // 下游到底有没有把思考强度发过来，是排查「选了档位却不思考」的第一现场
  if (body.reasoning_effort !== undefined || payload.reasoning_effort !== undefined) {
    const raw = body.reasoning_effort === undefined ? '未传' : JSON.stringify(body.reasoning_effort);
    logger.info(`文本请求思考强度：下游=${raw} → 上游=${payload.reasoning_effort ?? '不传（不思考）'}`);
  }
  // 数组引用变了说明发生过渠道归一化，留一条日志便于排查「为什么提示词被改过」
  if (payload.messages !== body.messages) {
    // developer → system 是协议转写（上游硬规则），和内容指纹分开报，避免误判成「提示词被改写」
    const devFixed = body.messages.filter((m) => m && typeof m.role === 'string' && m.role === 'developer').length;
    const n = payload.messages.filter((m, i) => m !== body.messages[i]).length;
    stats.chat.channelNormalized++;
    stats.chat.roleDowngraded += devFixed;
    if (devFixed) {
      logger.info(`文本请求含 ${devFixed} 条 developer 角色，已降级为 system（上游 11128 的硬规则：只认 system/user/assistant/tool）`);
    }
    if (n - devFixed > 0) {
      logger.info(
        `文本请求命中渠道指纹，已${deep ? '深度' : ''}归一化 ${n - devFixed} 条非 user 消息（CHANNEL_COMPAT=1）`,
      );
    }
  }
  return { model, payload };
}

/**
 * 11128 兜底取证：把最后一次出站请求体写到 data/channel-blocked.json。
 * 存「完整出站 payload」（含 tools 内容、tool_choice、reasoning_effort 等顶层字段），
 * 这样 scripts/replay-chat.mjs 能逐字节复现，二分定位不用再猜缺了什么。不含任何凭据。
 */
async function dumpBlockedPayload(payload, model, err) {
  const file = join(CONFIG.dataDir, 'channel-blocked.json');
  try {
    await mkdir(CONFIG.dataDir, { recursive: true });
    await writeFile(
      file,
      JSON.stringify(
        {
          at: new Date().toISOString(),
          model,
          upstream: err?.message,
          payload,
        },
        null,
        2,
      ),
      'utf8',
    );
    logger.warn(`已把被打回的请求体写入 ${file}（WB_CHANNEL_DUMP=1）；运行 npm run replay:chat -- "${file}" 原样复现`);
  } catch (e) {
    logger.error(`写取证文件失败：${e.message}`);
  }
}

/** 打开一条上游流；非 2xx / 业务错误码在这里抛出，仍可被鉴权层重试 */
async function openChat(req, body, { signal } = {}) {
  stats.requests++;
  stats.chat.requests++;
  stats.lastRequestAt = Date.now();

  const rawModel = body.model || CONFIG.defaultChatModel;
  let route;
  let ctx;
  try {
    route = resolveModelRequest(req, rawModel);
    const sourceBody = route.parsed.prefixed ? { ...body, model: route.model } : body;
    ctx = normalizeChatRequest(sourceBody);
    route.sourceBody = sourceBody;
  } catch (e) {
    stats.chat.failed++;
    throw e;
  }
  const model = route.model;
  let lastPayload = ctx.payload;

  const openOnce = async (account, headerDeep = false) => {
    const c = headerDeep ? normalizeChatRequest(route.sourceBody, { deep: true }) : ctx;
    if (headerDeep) lastPayload = c.payload;
    return auth.withAccount(account.id, (sec) => chat.open(c.payload, sec, { signal }));
  };

  try {
    let lastErr = null;
    for (let i = 0; i < route.accounts.length; i++) {
      const account = route.accounts[i];
      try {
        if (i === 0) logPoolPick(route, account);
        try {
          const upstream = await openOnce(account, false);
          pool.success(account.id);
          return { upstream, model, account, channelRetried: false };
        } catch (e) {
          // 11128 是字面指纹驳回：内容改了就可能过，所以允许换一套归一化再试一次。
          // 其余错误（鉴权、额度、网络）重试无意义，交给外层决定是否换账号。
          if (e.code !== 'CHANNEL_BLOCKED' || !CONFIG.channelCompat || !CONFIG.channelDeepRetry) throw e;

          logger.warn('上游 11128（渠道指纹）：改用深度归一化（句界重排）重试一次');
          stats.chat.channelRetried++;
          const upstream = await openOnce(account, true);
          stats.chat.channelRetryOk++;
          logger.warn('深度归一化重试成功；建议把命中的特征串补进 CHANNEL_REWRITES 以免每轮多一次请求');
          pool.success(account.id);
          return { upstream, model, account, channelRetried: true };
        }
      } catch (e) {
        lastErr = e;
        if (!canFailover(route, e, i)) throw e;
        pool.fail(account.id, e);
        logger.warn(`账号池[${route.siteId}]「${account.label}」文本调用失败，切换下一账号重试：${e.message}`);
      }
    }
    throw lastErr || httpError(401, '尚未添加任何账号，请先在控制台导入登录态', { code: 'NO_ACCOUNT' });
  } catch (e) {
    stats.chat.failed++;
    if (e instanceof AuthExpiredError) stats.authExpired++;
    if (e.code === 'CHANNEL_BLOCKED' && CONFIG.channelDump) await dumpBlockedPayload(lastPayload, model, e);
    throw e;
  }
}

/** 把上游 SSE 读完并拼成一条非流式回复 */
async function collectChat(upstream, fallbackModel, startedAt) {
  const acc = newAccumulator();
  try {
    for await (const line of readSseLines(upstream.body)) {
      const d = sseData(line);
      if (!d) continue;
      if (d === '[DONE]') break;
      try { mergeChunk(acc, JSON.parse(d)); } catch {}
    }
  } catch (e) {
    stats.chat.failed++;
    throw httpError(502, `读取上游流失败：${e.message}`);
  }

  stats.chat.ok++;
  stats.chat.assembled++;
  const credit = Number(acc.usage?.credit);
  if (Number.isFinite(credit)) stats.credits += credit;

  const out = toCompletion({ ...acc, model: acc.model || fallbackModel });
  logger.info(`文本完成（拼接）model=${out.model} 字符=${acc.content.length} 耗时=${Date.now() - startedAt}ms${Number.isFinite(credit) ? ` credit=${credit}` : ''}`);
  return out;
}

/* --------------------------------- MCP --------------------------------- */

const MIME_BY_EXT = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

/** 本地图片 → data URI（MCP 工具传 image_path 时用） */
async function fileToDataUri(path) {
  const buf = await readFile(path);
  const ext = path.slice(path.lastIndexOf('.')).toLowerCase();
  return `data:${MIME_BY_EXT[ext] || 'image/png'};base64,${buf.toString('base64')}`;
}

const MCP_TOOLS = [
  {
    name: 'generate_image',
    description: 'Generate images from a text prompt. Use when the user asks to draw, create, or generate a picture.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Text description of the image.' },
        size: { type: 'string', description: 'e.g. 1024x1024' },
        aspect_ratio: { type: 'string', enum: ['1:1', '3:4', '4:3', '9:16', '16:9', '2:3', '3:2', '4:5', '5:4', '21:9', '9:21'], description: 'Pixel size is derived from the ratio when size is omitted; any W:H within upstream limits (512-2048 per side, area <= 1024x1024) is computed on the fly.' },
        n: { type: 'integer', minimum: 1, maximum: 4 },
        footnote: { type: 'string', description: 'Custom watermark, max 16 Unicode chars.' },
        revise: { type: 'boolean', description: 'Let upstream rewrite the prompt.' },
        use_search_tool: { type: 'boolean', description: 'Enable upstream search enhancement.' },
        quality: { type: 'string' },
        style: { type: 'string' },
        background: { type: 'string' },
        user: { type: 'string' },
        model: { type: 'string', description: 'Override the gateway default model.' },
        account: { type: 'string', description: 'Optional account id or label; defaults to the active account.' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'edit_image',
    description: 'Edit an existing image with a text instruction (image-to-image).',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        image_path: { type: 'string', description: 'Local file path of the source image.' },
        image_url: { type: 'string', description: 'HTTP(S) URL of the source image.' },
        size: { type: 'string' },
        aspect_ratio: { type: 'string', enum: ['1:1', '3:4', '4:3', '9:16', '16:9', '2:3', '3:2', '4:5', '5:4', '21:9', '9:21'], description: 'Pixel size is derived from the ratio when size is omitted; any W:H within upstream limits (512-2048 per side, area <= 1024x1024) is computed on the fly.' },
        mask_path: { type: 'string', description: 'Local file path of the mask image.' },
        mask: { type: 'string', description: 'Mask image as a data URI or public HTTP(S) URL.' },
        seed: { type: 'integer', minimum: 0, maximum: 2147483647 },
        input_fidelity: { type: 'string' },
        footnote: { type: 'string' },
        revise: { type: 'boolean' },
        use_search_tool: { type: 'boolean' },
        user: { type: 'string' },
        model: { type: 'string' },
        account: { type: 'string' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_accounts',
    description: 'List configured accounts, their status (active / expired) and token expiry time.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'credit_balance',
    description: 'Query the remaining credit balance of each account (personal packages or enterprise quota), including plan name and per-group breakdown.',
    inputSchema: {
      type: 'object',
      properties: {
        account: { type: 'string', description: 'Optional account id or label; omit for all accounts.' },
        refresh: { type: 'boolean', description: 'Bypass the 60s cache and re-query upstream.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'credit_expiring',
    description: 'List credit packages that expire within the next N days and still have unused balance, per account, so the user can spend them before they lapse. Defaults to the gateway look-ahead window (usually 3 days).',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'number', description: 'Look-ahead window in days (1-30). Defaults to the gateway config.' },
        account: { type: 'string', description: 'Optional account id or label; omit for all accounts.' },
        refresh: { type: 'boolean', description: 'Bypass the 5-minute cache and re-query upstream.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'checkin_status',
    description: 'Show the daily check-in (credit reward) state of each account: whether today was already claimed, streak days, and last claim.',
    inputSchema: {
      type: 'object',
      properties: {
        live: { type: 'boolean', description: 'Also query the upstream campaign info (slower).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'claim_checkin',
    description: 'Claim today\'s daily check-in credit reward. Idempotent: if already claimed today it reports that instead of failing.',
    inputSchema: {
      type: 'object',
      properties: {
        account: { type: 'string', description: 'Optional account id or label; omit to use the active account.' },
        all: { type: 'boolean', description: 'Claim for every configured account, one by one.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'checkin_schedule',
    description: 'Inspect or change the automatic daily check-in schedule, or run it immediately. The time is interpreted in Asia/Shanghai, matching the upstream reset timezone.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['get', 'set', 'run'],
          description: 'get = current schedule and status (default); set = save enabled/time; run = claim now for every account not yet checked in today.',
        },
        enabled: { type: 'boolean', description: 'set only: turn the automatic schedule on or off.' },
        time: { type: 'string', description: 'set only: daily time in HH:MM (Asia/Shanghai).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'generate_video',
    description: 'Generate a video from a text prompt (text-to-video) or from a reference image (image-to-video). Video generation is asynchronous and usually takes 1-3 minutes; by default this tool waits until the video is ready and returns its URL.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'What the video should show. Required for text-to-video.' },
        image_url: { type: 'string', description: 'HTTP(S) URL of the first frame; when set the mode becomes image-to-video.' },
        image_path: { type: 'string', description: 'Local file path of the first frame (will be inlined as a data URI).' },
        last_image_url: { type: 'string', description: 'Optional last frame URL; requires a first frame.' },
        seconds: { type: 'number', description: 'Duration in seconds; allowed range depends on the model (usually 3-15).' },
        resolution: { type: 'string', description: 'e.g. 720P / 1080P / 768P / 2K, depending on the model.' },
        aspect_ratio: { type: 'string', enum: ['16:9', '9:16', '1:1'], description: 'Text-to-video only; ignored when a first frame is given.' },
        enable_audio: { type: 'boolean', description: 'Whether the model should produce audio. Defaults to true.' },
        negative_prompt: { type: 'string', description: 'What to avoid in the video.' },
        model: { type: 'string', description: 'Override the gateway default video model.' },
        account: { type: 'string', description: 'Optional account id or label; defaults to the active account.' },
        wait: { type: 'boolean', description: 'Wait until the video is ready (default true). Set false to get a task id immediately.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'video_status',
    description: 'Query a video generation task by task id: status (queued / processing / completed / failed) and the video URL once completed.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'The id returned by generate_video when wait=false.' },
        account: { type: 'string', description: 'Optional account id or label; must be the account that submitted the task.' },
      },
      required: ['task_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'chat',
    description: 'Send a text conversation to the upstream model and get the reply. The upstream only supports streaming, so this tool collects the whole stream and returns the final text (plus reasoning content when the model produces it).',
    inputSchema: {
      type: 'object',
      properties: {
        messages: {
          type: 'array',
          description: 'OpenAI style messages: [{role: "user"|"system"|"assistant", content: "..."}].',
          items: {
            type: 'object',
            properties: { role: { type: 'string' }, content: { type: 'string' } },
            required: ['role', 'content'],
          },
        },
        prompt: { type: 'string', description: 'Shortcut for a single user message; ignored when messages is given.' },
        model: { type: 'string', description: 'Model id or tier alias (fast-model / balanced-model / deep-model).' },
        system: { type: 'string', description: 'Optional system prompt, prepended to messages.' },
        temperature: { type: 'number' },
        max_tokens: { type: 'integer' },
        account: { type: 'string', description: 'Optional account id or label; defaults to the active account.' },
      },
      additionalProperties: false,
    },
  },
];

async function mcpToolCall(name, args) {
  if (name === 'list_accounts') {
    const list = store.all().map((a) => ({
      label: a.label, id: a.id, status: a.status, current: a.current,
      expiresAt: a.expiresAt ? new Date(a.expiresAt).toISOString() : null,
    }));
    return { content: [{ type: 'text', text: JSON.stringify(list, null, 2) }] };
  }

  if (name === 'credit_balance') {
    const refresh = !!args?.refresh;
    if (args?.account) {
      const acc = resolveAccount({ headers: { 'x-account': args.account } });
      if (!acc) throw new Error('没有可用账号');
      const b = await credits.balance(acc.id, { force: refresh });
      const text = b.ok
        ? `${b.label}：${b.unlimited ? '不限量' : `剩余 ${b.left} / 共 ${b.total} credit`}${b.plan ? `（${b.plan}）` : ''}`
        : `${b.label}：查询失败 — ${b.error}`;
      return { content: [{ type: 'text', text }] };
    }
    const list = await credits.all({ force: refresh });
    const lines = list.map((b) => (b.ok
      ? `${b.label}: ${b.unlimited ? '不限量' : `${b.left}/${b.total}`}${b.plan ? ` · ${b.plan}` : ''}`
      : `${b.label}: 查询失败（${b.error}）`));
    const total = list.reduce((s, b) => s + (b.ok && b.left > 0 ? b.left : 0), 0);
    return { content: [{ type: 'text', text: `合计剩余 ${Math.round(total * 100) / 100} credit\n${lines.join('\n')}` }] };
  }

  if (name === 'credit_expiring') {
    const days = args?.days ? Number(args.days) : CONFIG.creditsExpiryDays;
    const r = await credits.expiring({ days, force: !!args?.refresh });
    let rows = r.accounts;
    if (args?.account) {
      const acc = resolveAccount({ headers: { 'x-account': args.account } });
      if (!acc) throw new Error('没有可用账号');
      rows = rows.filter((a) => a.id === acc.id);
    }

    const fmtAt = (ts) => new Date(ts).toLocaleString('zh-CN', {
      hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    });
    const count = rows.reduce((s, a) => s + a.count, 0);
    const totalLeft = Math.round(rows.reduce((s, a) => s + a.totalLeft, 0) * 100) / 100;
    const earliest = rows.reduce((min, a) => (!min || (a.earliestExpireAt && a.earliestExpireAt < min) ? a.earliestExpireAt : min), 0);
    const lines = count
      ? [`${r.days} 天内到期：${count} 笔，共 ${totalLeft} credit（最早 ${fmtAt(earliest)}）`]
      : [`未来 ${r.days} 天没有到期的积分。`];

    for (const a of rows) {
      if (!a.ok) { lines.push(`${a.label}：查询失败 — ${a.error}`); continue; }
      if (!a.count) continue;
      lines.push(`${a.label}：${a.totalLeft} credit`);
      for (const i of a.items) {
        const rel = i.hoursLeft < 24
          ? `${i.hoursLeft} 小时后`
          : `${Math.round((i.hoursLeft / 24) * 10) / 10} 天后`;
        lines.push(`  - ${i.source || i.packageName} · 剩余 ${i.left} · ${fmtAt(i.expireAt)}（${rel}）${i.urgent ? ' ★24 小时内' : ''}`);
      }
    }
    return { content: [{ type: 'text', text: lines.join('\n') }] };
  }

  if (name === 'checkin_status') {
    const items = store.all().map((a) => ({
      label: a.label,
      id: a.id,
      status: a.status,
      todayClaimed: a.todayClaimed,
      streakDays: a.streakDays,
      lastCheckinAt: a.lastCheckinAt ? new Date(a.lastCheckinAt).toISOString() : null,
      lastCheckinCredit: a.lastCheckinCredit,
    }));
    if (args?.live) {
      for (const it of items) {
        try {
          const s = await checkin.status(it.id);
          it.campaign = s.campaign;
        } catch (e) {
          it.campaignError = e.message;
        }
      }
    }
    return { content: [{ type: 'text', text: JSON.stringify(items, null, 2) }] };
  }

  if (name === 'claim_checkin') {
    if (args?.all) {
      const r = await checkin.claimAll();
      const lines = r.results.map((x) => {
        if (x.skipped) return `${x.label}: 跳过（${x.msg}）`;
        if (x.already) return `${x.label}: 今天已签到`;
        if (x.ok) return `${x.label}: +${x.credit} credit${x.streakDays ? `，连签 ${x.streakDays} 天` : ''}`;
        return `${x.label}: 失败 — ${x.msg}`;
      });
      return { content: [{ type: 'text', text: `共 +${r.totalCredit} credit\n${lines.join('\n')}` }] };
    }

    const acc = args?.account ? resolveAccount({ headers: { 'x-account': args.account } }) : store.current();
    if (!acc) throw new Error('没有可用账号');
    const r = await checkin.claim(acc.id);
    const text = r.already
      ? `${acc.label}: 今天已签到`
      : r.ok
        ? `${acc.label}: +${r.credit} credit${r.streakDays ? `，连签 ${r.streakDays} 天` : ''}`
        : `${acc.label}: 失败 — ${r.msg}`;
    return { content: [{ type: 'text', text }] };
  }

  if (name === 'checkin_schedule') {
    const action = args?.action || 'get';
    if (action === 'set') {
      autoCheckin.update({ enabled: args?.enabled, time: args?.time });
      // 保存即生效：已过点且今天还有账号未签时立刻补一次
      await autoCheckin.tick('config');
    } else if (action === 'run') {
      const r = await autoCheckin.runNow('mcp');
      const head = r.ran
        ? `已执行：${r.claimed} 个账号领取 +${r.credit} credit${r.already ? `，${r.already} 个今日已领` : ''}${r.failed ? `，${r.failed} 个失败` : ''}`
        : r.busy
          ? '上一次自动签到还在执行，请稍后再试'
          : r.skipped === 'done'
            ? '今天所有可用账号都已签到'
            : '没有可执行的账号';
      const status = r.status || autoCheckin.status();
      return { content: [{ type: 'text', text: `${head}\n${JSON.stringify(status, null, 2)}` }] };
    }
    return { content: [{ type: 'text', text: JSON.stringify(autoCheckin.status(), null, 2) }] };
  }

  if (name === 'generate_video') {
    const a = args || {};
    const body = normalizeVideoBody({
      prompt: a.prompt,
      model: a.model,
      seconds: a.seconds,
      resolution: a.resolution,
      aspect_ratio: a.aspect_ratio,
      negative_prompt: a.negative_prompt,
      enable_audio: a.enable_audio,
      image_url: a.image_url,
      last_image_url: a.last_image_url,
    });
    if (!body.image && a.image_path) body.image = await fileToDataUri(a.image_path);

    const fakeReq = { headers: a.account ? { 'x-account': a.account } : {} };
    const sub = await submitVideo(fakeReq, body);
    const lines = [`任务已提交：${sub.taskId}`, `模型：${sub.model} · 模式：${sub.mode}`];
    if (sub.warnings?.length) lines.push(...sub.warnings);

    if (a.wait === false) {
      lines.push('视频仍在生成中；稍后用 video_status 携带该 task_id 查询。');
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    }

    const t = await pollVideo(sub.account, sub.taskId);
    lines.push(`状态：${t.status}`);
    for (const v of t.videos) lines.push(`video: ${v.url}`);
    if (typeof t.credit === 'number') lines.push(`credits: ${t.credit}`);
    return { content: [{ type: 'text', text: lines.join('\n') }] };
  }

  if (name === 'video_status') {
    const fakeReq = { headers: args?.account ? { 'x-account': args.account } : {} };
    const p = await queryVideo(fakeReq, String(args?.task_id || ''));
    const lines = [`任务 ${p.id}`, `状态：${p.status}`];
    for (const v of p.data || []) lines.push(`video: ${v.url}`);
    if (p.usage?.credit !== undefined) lines.push(`credits: ${p.usage.credit}`);
    return { content: [{ type: 'text', text: lines.join('\n') }] };
  }

  if (name === 'chat') {
    const messages = Array.isArray(args?.messages) && args.messages.length
      ? args.messages
      : (args?.prompt ? [{ role: 'user', content: String(args.prompt) }] : null);
    if (!messages) throw new Error('需要 messages 或 prompt');

    const full = args?.system ? [{ role: 'system', content: String(args.system) }, ...messages] : messages;
    const fakeReq = { headers: args?.account ? { 'x-account': args.account } : {} };
    const started = Date.now();
    const { upstream, model } = await openChat(fakeReq, {
      messages: full,
      model: args?.model,
      temperature: args?.temperature,
      max_tokens: args?.max_tokens,
    });
    const completion = await collectChat(upstream, model, started);
    const message = completion.choices[0].message;

    const parts = [];
    if (message.reasoning_content) parts.push(`[思考过程]\n${message.reasoning_content}`);
    parts.push(message.content || '(空回复)');
    const meta = [`model: ${completion.model}`];
    if (completion.usage) {
      meta.push(`tokens: ${completion.usage.total_tokens ?? '-'}`);
      if (completion.usage.credit !== undefined) meta.push(`credits: ${completion.usage.credit}`);
    }
    parts.push(`---\n${meta.join(' · ')}`);
    return { content: [{ type: 'text', text: parts.join('\n\n') }] };
  }

  if (name === 'generate_image' || name === 'edit_image') {
    const body = normalizeBody(args);
    if (!body.prompt) throw new Error('prompt 不能为空');

    if (name === 'edit_image') {
      // MCP 的 image_url 表示源图地址，与 HTTP 接口里「额外参考图 URL 数组」同名不同义，先清掉
      body.image_url = undefined;
      if (args.image_path) {
        body.images.push(await fileToDataUri(args.image_path));
      } else if (args.image_url) {
        const r = await fetch(args.image_url);
        if (!r.ok) throw new Error(`下载源图失败 HTTP ${r.status}`);
        const mime = r.headers.get('content-type') || 'image/png';
        body.images.push(`data:${mime};base64,${Buffer.from(await r.arrayBuffer()).toString('base64')}`);
      } else throw new Error('edit_image 需要 image_path 或 image_url');
      if (args.mask_path) body.mask = await fileToDataUri(args.mask_path);
      else if (args.mask && String(args.mask).startsWith('/')) body.mask = await fileToDataUri(args.mask);
    }

    const fakeReq = { headers: args.account ? { 'x-account': args.account } : {} };
    const result = await runGeneration(fakeReq, body, name === 'edit_image');

    const content = result.data.map((d) => (d.b64_json
      ? { type: 'image', data: d.b64_json, mimeType: 'image/png' }
      : { type: 'text', text: `image: ${d.url}` }));
    const summary = [`Generated ${result.data.length} image(s).`];
    if (result.usage?.credit !== undefined) summary.push(`credits: ${result.usage.credit}`);
    if (result.request_id) summary.push(`request_id: ${result.request_id}`);
    content.push({ type: 'text', text: summary.join(' ') });
    return { content };
  }

  throw Object.assign(new Error(`未知工具: ${name}`), { rpcCode: -32602 });
}

async function handleMcp(msg) {
  const { id, method, params } = msg;
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

  switch (method) {
    case 'initialize':
      return reply({
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'wb-gateway', version: CONFIG.version },
      });
    case 'tools/list':
      return reply({ tools: MCP_TOOLS });
    case 'ping':
      return reply({});
    case 'tools/call': {
      try {
        const result = await mcpToolCall(params?.name, params?.arguments || {});
        return reply(result);
      } catch (e) {
        if (e.rpcCode) return fail(e.rpcCode, e.message);
        logger.error(`MCP 工具 ${params?.name} 失败: ${e.message}`);
        return reply({ content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true });
      }
    }
    default:
      return id === undefined ? null : fail(-32601, `未实现的方法: ${method}`);
  }
}

/* -------------------------------- 路由 -------------------------------- */

const server = http.createServer(async (req, res) => {
  // 客户端随时可能断开（关标签页、SSE 长连接被掐、上游超时后浏览器放弃）。
  // 此后向 res 写入会 emit 'error'，没有监听器就会升级成 uncaughtException 带走整个进程。
  res.on('error', () => {});
  req.on('error', () => {});

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const path = url.pathname;
  const method = req.method;

  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Account',
      'Access-Control-Max-Age': '86400',
    });
    return res.end();
  }

  try {
    /* ---------- 控制台页面 ---------- */
    if (method === 'GET' && (path === '/' || path === '/index.html')) {
      // 版本号单一来源：页面里的 __WB_VERSION__ 由服务端注入。
      // 这样「升级时只改了 CONFIG.version、忘了改 web/index.html」不会自伤成误报；
      // 而真的拿到旧页面（缓存 / 旧标签页 / 反向代理缓存）时，注入的仍是旧版本号，检查照旧生效。
      const html = (await readFile(fromRoot('web', 'index.html'), 'utf-8')).replaceAll(
        '__WB_VERSION__',
        CONFIG.version,
      );
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
    }

    /* ---------- 健康检查（不需要鉴权） ---------- */
    if (method === 'GET' && path === '/healthz') {
      return sendJson(res, 200, { ok: true, provider: PROVIDER_NAME, version: CONFIG.version, uptimeSec: Math.round((Date.now() - stats.startedAt) / 1000) });
    }

    /* ---------- 管理员会话 ---------- */
    if (method === 'POST' && path === '/api/login') {
      const body = await readJson(req);
      if (!CONFIG.gatewayKey) return sendJson(res, 200, { ok: true, note: '未设置 GATEWAY_API_KEY，无需登录' });
      if (body.key !== CONFIG.gatewayKey) return sendJson(res, 401, { error: '访问密钥不正确' });
      return sendJson(res, 200, { ok: true }, {
        'Set-Cookie': `wbimg_session=${sessionToken(CONFIG.gatewayKey)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800`,
      });
    }
    if (method === 'POST' && path === '/api/logout') {
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': 'wbimg_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0' });
    }

    /* ---------- 管理 API ---------- */
    if (path.startsWith('/api/')) {
      requireAuth(req, { allowCookie: true });

      if (method === 'GET' && path === '/api/status') return sendJson(res, 200, publicStatus());

      if (method === 'GET' && path === '/api/models') {
        // ?site=cn|intl 可按指定站点查看目录（控制台模型弹窗的站点切换用）；
        // 不传仍跟随当前账号站点，保持旧契约。
        const siteIds = PRODUCT_CATALOG.activeSiteIds();
        const rawSite = (url.searchParams.get('site') || '').trim().toLowerCase();
        if (rawSite && !siteIds.includes(rawSite)) {
          throw httpError(400, `站点 ${rawSite} 不存在或没有已登录账号，可选：${siteIds.join(' / ')}`);
        }
        const { images, videos, texts, internal, errors, catalog } = readModelCatalog(rawSite || null);
        return sendJson(res, 200, {
          active: CONFIG.defaultModel,
          activeVideo: CONFIG.defaultVideoModel,
          activeChat: CONFIG.defaultChatModel,
          allowed: CONFIG.allowedModels,
          branch: CONFIG.modelBranch,
          site: catalog.site,
          sites: siteIds,
          catalogSource: catalog,
          catalog: images, // 旧字段名保留，前端与测试都在用
          images,
          videos,
          texts,
          internal,
          errors,
        });
      }

      // 手动刷新模型目录：换账号、上游上新后不用重启网关
      if (method === 'POST' && path === '/api/catalog/refresh') {
        await PRODUCT_CATALOG.refresh({ force: true });
        const { images, videos, texts, internal, errors, catalog } = readModelCatalog();
        return sendJson(res, 200, {
          ok: catalog.source === 'upstream',
          catalogSource: catalog,
          counts: { images: images.length, videos: videos.length, texts: texts.length, internal: internal.length },
          errors,
        });
      }

      if (method === 'GET' && path === '/api/api-config') {
        return sendJson(res, 200, buildApiConfig({ reveal: url.searchParams.get('reveal') === '1' }));
      }

      if (method === 'GET' && path === '/api/mcp-config') {
        return sendJson(res, 200, buildMcpConfig());
      }
      if (method === 'GET' && path === '/api/accounts') return sendJson(res, 200, { accounts: store.all() });

      // 账号调用策略：默认同站点号池；可热切换为「优先消耗」或「仅使用」指定账号（写入 data/pool.json）
      if (method === 'GET' && path === '/api/pool') return sendJson(res, 200, { pool: pool.status() });
      if (method === 'POST' && path === '/api/pool') {
        if (!pool.isEnabled()) {
          throw httpError(400, '账号池已通过 ACCOUNT_POOL=0 关闭，无法切换调用策略；请先在 .env 中开启并重启');
        }
        const body = await readJson(req).catch(() => ({}));
        const view = await pool.updateSettings({ mode: body.mode, order: body.order, accountId: body.accountId });
        return sendJson(res, 200, { ok: true, pool: view });
      }
      if (method === 'GET' && path === '/api/logs') return sendJson(res, 200, { logs: logger.recent(120) });

      /* ---------- 临时文件上传（uguu.se） ---------- */
      // 记录只存内存；读列表时顺带按 ttl 清理，保证前端不会看到已过期地址
      if (method === 'GET' && path === '/api/uploads') {
        return sendJson(res, 200, uploadsPayload());
      }

      if (method === 'POST' && path === '/api/uploads') {
        const startedAt = Date.now();
        const files = await readUploadForm(req);
        const now = startedAt;

        // 1) 先算内容指纹：SHA-256 做主键，MD5 只做兼容查询
        const prepared = files.map((f) => ({
          ...f,
          sha256: hashBuffer(f.buffer, 'sha256'),
          md5: hashBuffer(f.buffer, 'md5'),
        }));

        const results = new Array(prepared.length).fill(null);
        const misses = [];
        const pendingSha = new Map(); // 本次请求内已排队上传的 sha256 → 首次出现的下标
        const duplicates = []; // 同一请求里重复的文件，等首个上传完成后复用它的地址
        let cacheHits = 0;

        // 2) 逐个查内存缓存；命中就直接复用，不排进上游队列
        prepared.forEach((f, i) => {
          const found = uploads.lookup(
            { sha256: f.sha256, md5: f.md5, size: f.buffer.length },
            now,
          );
          if (found.hit) {
            cacheHits++;
            results[i] = {
              ...found.record,
              cached: true,
              cacheSource: 'memory',
              requestedName: f.name,
            };
            return;
          }
          if (pendingSha.has(f.sha256)) {
            duplicates.push({ index: i, sha256: f.sha256, name: f.name });
            return;
          }
          pendingSha.set(f.sha256, i);
          misses.push({ index: i, file: f });
        });

        const errors = [];
        let upstreamMs = 0;
        let uploadedCount = 0;
        let uploadedBytes = 0;

        // 3) 只有未命中的才请求 uguu，且一次批量发完
        if (misses.length) {
          try {
            const r = await uguu.upload(
              misses.map((m) => ({ name: m.file.name, type: m.file.type, buffer: m.file.buffer })),
            );
            upstreamMs = r.elapsedMs;
            errors.push(...r.errors);

            r.files.forEach((f, k) => {
              const m = misses[k];
              if (!m) return;
              // add 内部会处理「同内容旧记录」与哈希碰撞。
              // size 必须用本地 buffer 长度，不能信 uguu 回报值——lookup 比对的是本地长度，
              // 上游若返回 0 或偏差，这条记录之后再也不会命中。
              const rec = uploads.add({
                ...f,
                sha256: m.file.sha256,
                md5: m.file.md5,
                size: m.file.buffer.length,
              });
              results[m.index] = { ...rec, cached: false, cacheSource: 'upload', requestedName: m.file.name };
            });

            // uguu 少返回了某些文件：把缺口记成错误，别让前端以为只是没显示
            for (const m of misses) {
              if (results[m.index]) {
                uploadedCount++;
                uploadedBytes += results[m.index].size;
              } else {
                errors.push({ name: m.file.name, message: 'uguu 未返回该文件的地址' });
              }
            }

            stats.uploads.files += uploadedCount;
            stats.uploads.bytes += uploadedBytes;
          } catch (e) {
            stats.uploads.failed++;
            const hits = results.filter(Boolean).length;
            // 全都没命中 → 标准错误；有命中 → 部分成功，别把已经拿到的地址一起丢掉
            if (!hits) throw e;
            errors.push({ name: '', message: e.message });
            logger.warn(`临时上传：上游失败，仅返回 ${hits} 条缓存命中（${e.message}）`);
          }
        }

        // 4) 同一请求里内容相同的文件：直接指向首个文件的记录
        for (const d of duplicates) {
          const first = results[pendingSha.get(d.sha256)];
          if (!first) {
            errors.push({ name: d.name, message: '同一请求内首个同内容文件未上传成功' });
            continue;
          }
          cacheHits++;
          results[d.index] = {
            ...first,
            cached: true,
            cacheSource: 'request',
            requestedName: d.name,
          };
        }

        stats.uploads.cacheHits += cacheHits;
        const uploaded = results.filter(Boolean);

        logger.info(
          `临时上传：提交 ${prepared.length} 个，命中缓存 ${cacheHits} 个，实传 ${uploadedCount} 个 ` +
            `${(uploadedBytes / 1024 / 1024).toFixed(2)}MB，上游 ${upstreamMs}ms，总耗时 ${Date.now() - startedAt}ms`,
        );

        return sendJson(res, 200, {
          ok: uploaded.length > 0,
          partial: errors.length > 0,
          uploaded,
          errors,
          cacheHits,
          elapsedMs: Date.now() - startedAt,
          upstreamMs,
          ...uploadsPayload(),
        });
      }

      /* ---------- 按 hash 查缓存（不触发上传） ---------- */
      // 路径形式：/api/uploads/by-hash/sha256:<hex> 或 /api/uploads/by-hash/<hex>
      if (method === 'GET' && path.startsWith('/api/uploads/by-hash/')) {
        const raw = decodeURIComponent(path.slice('/api/uploads/by-hash/'.length));
        const q = parseHashQuery(raw);
        if (!q) {
          throw httpError(400, 'hash 格式不合法：需要 64 位 SHA-256、32 位 MD5，或带 sha256:/md5: 前缀');
        }
        const found = uploads.lookup(q.algorithm === 'sha256' ? { sha256: q.value } : { md5: q.value });
        return sendJson(res, 200, {
          ok: true,
          hit: found.hit,
          reason: found.reason || '',
          algorithm: q.algorithm,
          hash: q.value,
          record: found.record || null,
          ...cacheMeta(),
        });
      }

      // 批量查缓存：{ hashes: ["<sha256>", "md5:<hex>", ...] }，最多 50 个
      if (method === 'POST' && path === '/api/uploads/lookup') {
        const body = await readJson(req).catch(() => ({}));
        const inputs = Array.isArray(body.hashes) ? body.hashes : body.hash ? [body.hash] : [];
        if (!inputs.length) throw httpError(400, 'hashes 不能为空');
        if (inputs.length > 50) throw httpError(400, '一次最多查询 50 个 hash');

        const items = inputs.map((rawHash) => {
          const q = parseHashQuery(rawHash);
          if (!q) return { query: String(rawHash ?? ''), hit: false, reason: 'invalid' };
          const found = uploads.lookup(q.algorithm === 'sha256' ? { sha256: q.value } : { md5: q.value });
          return {
            query: String(rawHash ?? ''),
            algorithm: q.algorithm,
            hash: q.value,
            hit: found.hit,
            reason: found.reason || '',
            record: found.record || null,
          };
        });
        return sendJson(res, 200, { ok: true, items, ...cacheMeta() });
      }

      // 按记录 id 查线上地址与剩余有效期
      const uploadGetMatch = path.match(/^\/api\/uploads\/([^/]+)$/);
      if (method === 'GET' && uploadGetMatch) {
        const rec = uploads.get(decodeURIComponent(uploadGetMatch[1]));
        if (!rec) throw httpError(404, '记录不存在或已过期');
        return sendJson(res, 200, { ok: true, record: rec });
      }

      // 主动校验：HEAD 每个地址，明确 404/410 的从内存库里剔除
      if (method === 'POST' && path === '/api/uploads/verify') {
        const items = uploads.list();
        if (!items.length) {
          return sendJson(res, 200, { ok: true, checked: 0, alive: 0, gone: 0, unknown: 0, removed: [], ...uploadsPayload() });
        }
        const results = await checkUploadUrls(items);
        const removed = [];
        for (const r of results) {
          if (r.state === 'gone' && uploads.remove(r.id)) removed.push(r.id);
        }
        const alive = results.filter((r) => r.state === 'alive').length;
        const unknown = results.filter((r) => r.state === 'unknown').length;
        if (removed.length) logger.warn(`临时上传：校验发现 ${removed.length} 个地址已失效，已剔除`);
        return sendJson(res, 200, {
          ok: true,
          checked: items.length,
          alive,
          gone: removed.length,
          unknown,
          removed,
          ...uploadsPayload(),
        });
      }

      // 清理：默认只清过期记录；?all=1 清空全部本地记录
      if (method === 'DELETE' && path === '/api/uploads') {
        const all = url.searchParams.get('all') === '1';
        const removed = all ? uploads.clear() : uploads.purge();
        if (removed) logger.info(`临时上传：${all ? '清空' : '清理过期'} ${removed} 条记录`);
        return sendJson(res, 200, { ok: true, removed, scope: all ? 'all' : 'expired', ...uploadsPayload() });
      }

      const uploadIdMatch = path.match(/^\/api\/uploads\/([^/]+)$/);
      if (method === 'DELETE' && uploadIdMatch) {
        const id = decodeURIComponent(uploadIdMatch[1]);
        if (!uploads.remove(id)) throw httpError(404, '记录不存在或已过期');
        logger.info(`临时上传：删除记录 ${id}（远端文件仍保留到自然过期）`);
        return sendJson(res, 200, { ok: true, ...uploadsPayload() });
      }

      /* ---------- 积分余额 ---------- */
      // 默认走 60s 缓存，避免控制台 5s 轮询把上游打爆；?refresh=1 强制刷新
      if (method === 'GET' && path === '/api/credits') {
        const force = new URL(req.url, 'http://x').searchParams.get('refresh') === '1';
        const list = await credits.all({ force });
        const totalLeft = list.reduce((s, x) => s + (x.ok && x.left > 0 ? x.left : 0), 0);
        return sendJson(res, 200, { accounts: list, totalLeft: Math.round(totalLeft * 100) / 100, ttlSec: CONFIG.creditsTtlSec });
      }

      /* ---------- 积分到期提醒 ---------- */
      // 按资源包粒度列出未来 N 天内到期且仍有剩余的积分；默认 300s 缓存
      if (method === 'GET' && path === '/api/credits/expiring') {
        const sp = new URL(req.url, 'http://x').searchParams;
        const days = Number(sp.get('days') || CONFIG.creditsExpiryDays);
        const force = sp.get('refresh') === '1';
        const expiring = await credits.expiring({ days, force });
        pool.noteExpiry(expiring);
        return sendJson(res, 200, expiring);
      }

      /* ---------- 签到领积分 ---------- */
      // 默认只返回本地记录（快）；?live=1 再顺带查一次上游活动信息
      if (method === 'GET' && path === '/api/checkin') {
        const live = new URL(req.url, 'http://x').searchParams.get('live') === '1';
        const accounts = store.all();
        const items = [];
        for (const a of accounts) {
          const item = {
            id: a.id,
            label: a.label,
            status: a.status,
            current: a.current,
            todayClaimed: a.todayClaimed,
            lastCheckinAt: a.lastCheckinAt,
            lastCheckinCredit: a.lastCheckinCredit,
            streakDays: a.streakDays,
          };
          if (live && !(a.status === 'expired' && !a.hasRefreshToken)) {
            try {
              const s = await checkin.status(a.id);
              item.campaign = s.campaign;
              item.liveOk = s.ok;
            } catch (e) {
              item.liveOk = false;
              item.liveError = e.message;
            }
          }
          items.push(item);
        }
        return sendJson(res, 200, { accounts: items });
      }

      if (method === 'POST' && path === '/api/checkin/claim') {
        const body = await readJson(req).catch(() => ({}));
        if (body.all) {
          const r = await checkin.claimAll();
          credits.invalidate(); // 积分变了，缓存作废
          logger.info(`批量签到完成：${r.claimed} 个账号领取成功，共 +${r.totalCredit} credit`);
          return sendJson(res, 200, r);
        }
        const acc = body.account ? resolveAccount({ headers: { 'x-account': body.account } }) : store.current();
        if (!acc) throw httpError(400, '没有可用账号');
        const r = await checkin.claim(acc.id);
        if (r.credit > 0) credits.invalidate(acc.id);
        if (r.ok) return sendJson(res, 200, { id: acc.id, label: acc.label, ...r });
        // 失败时同时给标准错误体，控制台才能把上游原因展示出来
        return sendJson(res, 502, {
          error: { message: r.msg || '领取失败', type: 'upstream_error', relogin: r.code === 'AUTH_EXPIRED' },
          id: acc.id,
          label: acc.label,
          ...r,
        });
      }

      /* ---------- 自动签到设置 ---------- */
      // 时间按 Asia/Shanghai 解释；保存即生效，若已过点且今天还有账号未签会立即补一次
      if (method === 'GET' && path === '/api/checkin/schedule') {
        return sendJson(res, 200, autoCheckin.status());
      }

      if (method === 'POST' && path === '/api/checkin/schedule') {
        const body = await readJson(req).catch(() => ({}));
        try {
          autoCheckin.update({ enabled: body.enabled, time: body.time });
        } catch (e) {
          throw httpError(400, e.message);
        }
        const run = await autoCheckin.tick('config');
        return sendJson(res, 200, { ...autoCheckin.status(), run });
      }

      // 手动触发：不受开关与设定时间限制，只处理今天尚未签到的账号
      if (method === 'POST' && path === '/api/checkin/schedule/run') {
        const r = await autoCheckin.runNow('manual');
        if (r.busy) {
          return sendJson(res, 409, {
            error: { message: '自动签到正在执行，请稍后再试', type: 'busy' },
            ...r,
          });
        }
        // status 已在顶层返回，run 里不再重复一份
        const run = { ...r };
        delete run.status;
        return sendJson(res, 200, { ...autoCheckin.status(), run });
      }

      if (method === 'GET' && path === '/api/logs/stream') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        res.write(': connected\n\n');
        const unsub = logger.subscribe(res);
        const timer = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 25_000);
        req.on('close', () => { clearInterval(timer); unsub(); });
        return;
      }

      if (method === 'POST' && path === '/api/oauth/start') {
        const body = await readJson(req);
        try {
          // site 可选：不传=默认国内版，与历史调用完全一致；传 intl 走国际版。
          const session = await login.start({ label: body.label || '', site: body.site || null });
          return sendJson(res, 201, { session });
        } catch (e) {
          throw httpError(502, `发起登录失败：${e.message}`);
        }
      }

      if (method === 'GET' && path === '/api/oauth/status') {
        const id = url.searchParams.get('id');
        const session = login.status(id);
        if (!session) throw httpError(404, '登录会话不存在或已清理');
        // 登录成功后顺带返回账号视图，前端可直接渲染
        const account = session.accountId ? store.all().find((a) => a.id === session.accountId) : null;
        return sendJson(res, 200, { session, account });
      }

      if (method === 'POST' && path === '/api/oauth/cancel') {
        const body = await readJson(req);
        login.cancel(body.id);
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'GET' && path === '/api/oauth/sessions') {
        return sendJson(res, 200, { sessions: login.list() });
      }

      if (method === 'POST' && path === '/api/accounts') {
        const body = await readJson(req);
        if (!body.accessToken) throw httpError(400, 'accessToken 不能为空');
        // 站点可选：给出 site 时按站点表补 baseUrl/platform，便于手工导入国际版账号。
        const manualSite = body.site ? resolveSite(body.site, SITES) : null;
        const view = store.upsert({
          label: body.label,
          site: manualSite ? manualSite.id : undefined,
          baseUrl: body.baseUrl?.trim() || (manualSite ? manualSite.baseUrl : undefined),
          platform: body.platform?.trim() || (manualSite ? manualSite.platform : undefined),
          accessToken: body.accessToken.trim(),
          refreshToken: body.refreshToken?.trim(),
          uid: body.uid?.trim(),
          domain: body.domain?.trim(),
          type: body.type,
          enterpriseId: body.enterpriseId?.trim(),
        });
        logger.info(`新增账号「${view.label}」`);
        // 立即探活，失败不阻断保存（token 可能是新的但上游暂时不可达）
        let warning = '';
        try {
          await auth.probe(view.id);
          logger.info(`账号「${view.label}」探活通过`);
        } catch (e) {
          warning = e.message;
          logger.warn(`账号「${view.label}」探活失败：${e.message}`);
        }
        return sendJson(res, 201, { account: store.all().find((a) => a.id === view.id), warning });
      }

      const idMatch = path.match(/^\/api\/accounts\/([^/]+)(?:\/(activate|verify|refresh))?$/);
      if (idMatch) {
        const id = decodeURIComponent(idMatch[1]);
        const action = idMatch[2];

        if (method === 'PATCH' && !action) {
          const body = await readJson(req);
          if (!store.get(id)) throw httpError(404, '账号不存在');
          const merged = store.upsert({
            id,
            label: body.label,
            accessToken: body.accessToken?.trim() || store.secret(id).accessToken,
            refreshToken: body.refreshToken?.trim() || store.secret(id).refreshToken,
            uid: body.uid?.trim(),
            domain: body.domain?.trim(),
            enterpriseId: body.enterpriseId?.trim(),
          });
          logger.info(`账号「${merged.label}」凭据已更新`);
          return sendJson(res, 200, { account: merged });
        }

        if (method === 'DELETE' && !action) {
          store.remove(id);
          logger.info('账号已删除');
          return sendJson(res, 200, { ok: true });
        }

        if (method === 'POST' && action === 'activate') {
          const view = store.activate(id);
          // sticky 策略下「设为当前」同时把该账号设为所属站点的粘性账号：
          // 让按钮真正改变该站点的实际调用账号，避免「当前」徽章与粘性账号不一致。
          // 其它策略或关闭池化时 setSticky 返回 false，只切换当前账号（行为不变）。
          const sticky = pool.setSticky(view.id);
          logger.info(`已切换到账号「${view.label}」${sticky ? '，并设为该站点粘性账号' : ''}`);
          // 模型目录跟随当前账号站点：切账号后立即对齐（失败不影响切换结果）。
          // 目录读取 get() 本身也会检测站点漂移，这里是主动提前拉一次。
          try { await PRODUCT_CATALOG.refresh({ force: true }); } catch (e) {
            logger.warn(`切换账号后刷新模型目录失败：${e.message}`);
          }
          return sendJson(res, 200, { account: view, sticky });
        }

        if (method === 'POST' && action === 'verify') {
          try {
            const r = await auth.probe(id);
            logger.info(`账号探活通过（上游账号数 ${r.accounts}）`);
            return sendJson(res, 200, { ok: true, ...r });
          } catch (e) {
            return sendJson(res, e instanceof AuthExpiredError ? 401 : 502, { ok: false, error: e.message, relogin: e instanceof AuthExpiredError });
          }
        }

        if (method === 'POST' && action === 'refresh') {
          try {
            const view = await auth.refresh(id, { force: true });
            return sendJson(res, 200, { ok: true, account: view });
          } catch (e) {
            return sendJson(res, e instanceof AuthExpiredError ? 401 : 502, { ok: false, error: e.message, relogin: e instanceof AuthExpiredError });
          }
        }

        throw httpError(405, '不支持的方法');
      }
    }

    /* ---------- MCP over HTTP ---------- */
    if (method === 'POST' && path === '/mcp') {
      requireAuth(req);
      const body = await readJson(req);
      const out = Array.isArray(body) ? [] : await handleMcp(body);
      if (out === null) { res.writeHead(202); return res.end(); }
      return sendJson(res, 200, out, { 'Access-Control-Allow-Origin': '*' });
    }
    if (method === 'GET' && path === '/mcp') {
      return sendJson(res, 405, { error: '请使用 POST 发送 JSON-RPC 消息（MCP streamable http）' });
    }

    /* ---------- 对外 API ---------- */
    if (method === 'GET' && path === '/v1/models') {
      requireAuth(req);
      const kind = url.searchParams.get('kind') || 'all';
      const siteFilter = (url.searchParams.get('site') || '').trim().toLowerCase();
      const siteIds = PRODUCT_CATALOG.activeSiteIds().filter((id) => !siteFilter || id === siteFilter);
      const parts = siteIds.map((id) => ({ id, ...readModelCatalog(id, { alias: true }) }));
      const images = parts.flatMap((p) => p.images);
      const videos = parts.flatMap((p) => p.videos);
      const texts = parts.flatMap((p) => p.texts);
      // 每个站点的目录拉取时刻（本地目录 fetchedAt=0 回退进程启动时刻）作为 created
      const createdBySite = new Map(parts.map((p) => [p.id, Math.floor((p.catalog?.fetchedAt || stats.startedAt) / 1000)]));

      const list = [];
      const push = (items, k) => items.forEach((item) => {
        const { input, output, modality } = modelModalities(k, item);
        list.push({
          id: item.id,
          object: 'model',
          created: createdBySite.get(item.site) ?? Math.floor(stats.startedAt / 1000),
          owned_by: PROVIDER_NAME,
          kind: k, // 网关自有扩展：控制台、MCP 与既有接入方都在读，保留
          site: item.site, // 网关扩展：该模型属于哪个账号站点（cn / intl）
          base_model: item.baseModel || item.id, // 网关扩展：剥离站点前缀后的上游真实模型 id
          architecture: { modality, input_modalities: input, output_modalities: output },
          modalities: { input, output },
          // 网关扩展：命中上游 paywall 档位时给出权限提示；普通模型不携带该字段
          ...(item.tier ? { tier: { paid_only: true, label: item.tier.label, hint: item.tier.hint, required_user_type: item.tier.requiredUserType } } : {}),
        });
      });

      // 默认模型置顶；目录里有同名条目时复用它的元数据，避免置顶把 tags 丢掉
      const defImage = defaultAlias(CONFIG.defaultModel);
      const imageById = new Map(images.map((m) => [m.id, m]));
      const defaultImage = imageById.get(defImage.id) || { ...defImage, isDefault: true };
      const imageList = [defaultImage, ...images.filter((m) => m.id !== defaultImage.id)];
      // 视频没有任何目录条目时也把默认模型列出来（带站点前缀）
      const videoList = videos.length ? videos : [defaultAlias(CONFIG.defaultVideoModel)];

      if (kind === 'all' || kind === 'image') push(imageList, 'image');
      if (kind === 'all' || kind === 'video') push(videoList, 'video');
      if (kind === 'all' || kind === 'chat') push(texts, 'chat');

      const seen = new Set();
      const data = list.filter((m) => (seen.has(`${m.kind}:${m.id}`) ? false : seen.add(`${m.kind}:${m.id}`)));
      return sendJson(res, 200, { object: 'list', data });
    }

    if (method === 'POST' && (path === '/v1/images/generations' || path === '/v1/images/edits')) {
      requireAuth(req);
      const isEdit = path.endsWith('/edits');
      // /v1/images/edits 同时接受 multipart（传文件）与 JSON（传 data URI / URL / messages）
      const isJson = String(req.headers['content-type'] || '').includes('application/json');
      const input = isEdit && !isJson ? await readMultipart(req) : await readJson(req);
      const body = normalizeBody(input);
      if (!isEdit && body.messages) throw httpError(400, 'messages 多轮编辑仅支持 /v1/images/edits');
      if (!body.prompt && !isEdit) throw httpError(400, 'prompt 不能为空');
      const payload = await runGeneration(req, body, isEdit);
      return sendJson(res, 200, payload, { 'Access-Control-Allow-Origin': '*' });
    }

    /* ---------- 视频：提交 ---------- */
    // 默认等到视频生成完成再返回；?wait=0 或 body.wait=false 则立刻返回 task id
    if (method === 'POST' && path === '/v1/videos/generations') {
      requireAuth(req);
      const raw = await readJson(req);
      const waitParam = url.searchParams.get('wait');
      const wait = raw.wait !== false && waitParam !== '0' && waitParam !== 'false';

      const body = normalizeVideoBody(raw);
      const sub = await submitVideo(req, body);

      if (!wait) {
        return sendJson(res, 200, videoPayload({
          taskId: sub.taskId,
          model: sub.model,
          status: 'queued',
          requestId: sub.requestId,
          seconds: sub.body.seconds,
          resolution: sub.body.extra_parameters.resolution,
          mode: sub.mode,
          warnings: sub.warnings,
        }), { 'Access-Control-Allow-Origin': '*' });
      }

      const t = await pollVideo(sub.account, sub.taskId);
      return sendJson(res, 200, videoPayload({
        taskId: sub.taskId,
        model: sub.model,
        status: 'completed',
        videos: t.videos,
        credit: t.credit,
        requestId: t.requestId,
        seconds: sub.body.seconds,
        resolution: sub.body.extra_parameters.resolution,
        mode: sub.mode,
        warnings: sub.warnings,
      }), { 'Access-Control-Allow-Origin': '*' });
    }

    /* ---------- 视频：查询任务 ---------- */
    // 上游同样是 POST /v2/videos/tasks，这里两种写法都收
    if (method === 'POST' && path === '/v1/videos/tasks') {
      requireAuth(req);
      const body = await readJson(req);
      const taskId = body.task_id || body.id;
      if (!taskId) throw httpError(400, 'task_id 不能为空');
      return sendJson(res, 200, await queryVideo(req, String(taskId)), { 'Access-Control-Allow-Origin': '*' });
    }
    const videoTaskMatch = path.match(/^\/v1\/videos\/([^/]+)$/);
    if (method === 'GET' && videoTaskMatch) {
      requireAuth(req);
      return sendJson(res, 200, await queryVideo(req, decodeURIComponent(videoTaskMatch[1])), { 'Access-Control-Allow-Origin': '*' });
    }

    /* ---------- 文本对话 ---------- */
    if (method === 'POST' && path === '/v1/chat/completions') {
      requireAuth(req);
      const body = await readJson(req);
      const wantStream = body.stream === true;
      const started = Date.now();

      // 客户端断开就掐掉上游流，别让对方白算 token
      const downstream = new AbortController();
      res.on('close', () => { if (!res.writableEnded) downstream.abort(new Error('客户端已断开')); });

      const { upstream, model, channelRetried } = await openChat(req, body, { signal: downstream.signal });
      // 走到深度重试说明快路径已被上游拦过一次：把这件事暴露给客户端与排查脚本
      const retryHeader = channelRetried ? { 'X-Channel-Retry': 'deep' } : {};

      if (!wantStream) {
        const completion = await collectChat(upstream, model, started);
        return sendJson(res, 200, completion, { 'Access-Control-Allow-Origin': '*', ...retryHeader });
      }

      // 流式：原样转发上游 SSE，顺带在旁路解析出 usage / 字符数用于统计
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'Access-Control-Allow-Origin': '*',
        ...retryHeader,
      });
      stats.chat.streamed++;

      const acc = newAccumulator();
      const decoder = new TextDecoder();
      let carry = '';

      try {
        for await (const chunk of upstream.body) {
          res.write(chunk);
          carry += decoder.decode(chunk, { stream: true });
          let i;
          while ((i = carry.indexOf('\n')) >= 0) {
            const line = carry.slice(0, i).replace(/\r$/, '');
            carry = carry.slice(i + 1);
            const d = sseData(line);
            if (!d || d === '[DONE]') continue;
            try { mergeChunk(acc, JSON.parse(d)); } catch {}
          }
        }
      } catch (e) {
        if (!downstream.signal.aborted) logger.warn(`文本流转发中断：${e.message}`);
      } finally {
        if (!res.writableEnded) res.end();
        stats.chat.ok++;
        const credit = Number(acc.usage?.credit);
        if (Number.isFinite(credit)) stats.credits += credit;
        logger.info(`文本完成（流式）model=${acc.model || model} 字符=${acc.content.length} 耗时=${Date.now() - started}ms${Number.isFinite(credit) ? ` credit=${credit}` : ''}`);
      }
      return;
    }

    return sendJson(res, 404, { error: { message: `未知路由 ${method} ${path}`, type: 'not_found' } });
  } catch (e) {
    const status = e.status || (e instanceof AuthExpiredError ? 401 : 502);
    if (status >= 500) logger.error(`${method} ${path} 失败: ${e.message}`);
    else logger.warn(`${method} ${path} → ${status}: ${e.message}`);
    return sendJson(res, status, {
      error: {
        message: e.message,
        type: status === 401 ? 'auth_error' : status === 400 || status === 413 ? 'invalid_request_error' : 'upstream_error',
        ...(e.code ? { code: e.code } : {}),
        ...(e.taskId ? { taskId: e.taskId } : {}),
        ...(e.upstreamCode !== undefined ? { upstream_code: e.upstreamCode } : {}),
        ...(e.code === 'AUTH_EXPIRED' || e.code === 'NO_ACCOUNT' ? { relogin: true } : {}),
      },
    }, { 'Access-Control-Allow-Origin': '*' });
  }
});

/* ------------------------------ 后台巡检 ------------------------------ */

async function healthSweep() {
  // store.all() 会走解密与视图拼装，必须放在 try 内：它一旦抛出，
  // 调用方是 setInterval（无 catch），就会变成 unhandledRejection 直接带走进程
  let accounts;
  try {
    accounts = store.all();
  } catch (e) {
    logger.error(`巡检：读取账号列表失败 ${e.message}`);
    return;
  }
  for (const acc of accounts) {
    if (acc.status === 'expired') continue;
    try {
      const secret = store.secret(acc.id);
      if (!secret?.refreshToken) continue;
      if (!acc.expiresAt || acc.expiresAt - Date.now() < 5 * 60_000) {
        await auth.refresh(acc.id);
      }
    } catch (e) {
      if (e instanceof AuthExpiredError) logger.warn(`巡检：账号「${acc.label}」已过期，需要重新登录`);
      else logger.warn(`巡检：账号「${acc.label}」续期失败 ${e.message}`);
    }
  }
}

/**
 * 积分到期巡检：默认每 2 小时一次。
 * 只在「到期的资源包集合」发生变化时打一条 warn，避免同一个窗口反复刷屏；
 * 控制台横幅与到期卡片不依赖这条日志，这里只负责让常驻窗口也能看见提醒。
 */
let lastExpirySignature = '';
async function expirySweep() {
  let hasAccounts = false;
  try { hasAccounts = store.all().length > 0; } catch { return; }
  if (!hasAccounts) return;
  try {
    const r = await credits.expiring({ days: CONFIG.creditsExpiryDays });
    pool.noteExpiry(r);
    if (!r.count) {
      lastExpirySignature = '';
      return;
    }
    const signature = r.accounts
      .flatMap((a) => a.items.map((i) => `${i.resourceId}:${i.expireAt}:${i.left}`))
      .sort()
      .join('|');
    if (signature === lastExpirySignature) return;
    lastExpirySignature = signature;
    const earliest = r.earliestExpireAt
      ? new Date(r.earliestExpireAt).toLocaleString('zh-CN', { hour12: false })
      : '未知';
    logger.warn(`积分到期提醒：${r.count} 笔共 ${r.totalLeft} credit 将在 ${r.days} 天内到期，最早 ${earliest}`);
  } catch (e) {
    logger.warn(`积分到期巡检失败：${e.message}`);
  }
}

server.on('error', (err) => {
  // S4U / 服务方式启动时没有控制台，stdout 会直接丢；这里必须走 logger 才能落盘
  if (err.code === 'EADDRINUSE') {
    // 最常见的一次性失误：上一个网关还没关（或另一个窗口已经起来了），再双击一次启动脚本
    logger.error(`端口 ${CONFIG.port} 已被占用，无法启动：${CONFIG.host}:${CONFIG.port} 上已有进程在监听。`
      + ` 先打开 http://${CONFIG.host}:${CONFIG.port} 确认；或在 .env 里把 API_PORT 改成 8788。`);
    process.exit(1);
  }
  if (err.code === 'EACCES') {
    logger.error(`没有权限监听 ${CONFIG.host}:${CONFIG.port}（1024 以下端口需要管理员权限），请换 1024 以上的端口。`);
    process.exit(1);
  }
  logger.error(`监听 ${CONFIG.host}:${CONFIG.port} 失败：${err.message}`);
  process.exit(1);
});

server.listen(CONFIG.port, CONFIG.host, () => {
  logger.info(`网关已启动 http://${CONFIG.host}:${CONFIG.port}  provider=${PROVIDER_NAME}  model=${CONFIG.defaultModel}`);
  // 把路径锚点打出来：换目录启动、换机器迁移时一眼能看出读的是哪份 data
  logger.info(`项目根 ${PROJECT_ROOT}  数据目录 ${CONFIG.dataDir}`);
  const accounts = store.all();
  if (accounts.length) {
    logger.info(`已加载 ${accounts.length} 个账号，当前：${accounts.find((a) => a.current)?.label || '无'}`);
    const expired = accounts.filter((a) => a.status === 'expired');
    if (expired.length) logger.warn(`${expired.length} 个账号已过期，请在控制台重新登录`);
    const ps = pool.status();
    if (ps.enabled && ps.effectiveMode === 'sticky') {
      const stuck = Object.values(ps.stickyAccounts || {}).map((a) => `「${a.label}」(${a.site})`).join('、');
      logger.info(`账号池策略：粘性账号（排序：${ps.orderLabel}，失败才切换）${stuck ? ` 当前：${stuck}` : ' 等待首次请求选定'}`);
      // 「当前账号」跟随实际调用账号：启动时若与粘性账号不一致就对齐，
      // 避免界面显示「当前」与实际调用/模型目录站点分裂（默认站点优先）。
      const preferred = ps.stickyAccounts?.[PRODUCT_CATALOG.getSiteId()] || Object.values(ps.stickyAccounts || {})[0];
      if (preferred && !accounts.find((a) => a.current && a.id === preferred.id)) {
        try {
          store.activate(preferred.id);
          logger.info(`当前账号已对齐粘性账号「${preferred.label}」`);
        } catch (e) {
          logger.warn(`对齐当前账号失败：${e.message}`);
        }
      }
    } else if (ps.enabled && ps.effectiveMode !== 'pool') {
      const modeText = ps.effectiveMode === 'single' ? '仅使用指定账号' : '优先消耗指定账号';
      logger.info(`账号池策略：${modeText}「${ps.accountLabel}」（站点 ${ps.accountSite}），其它站点仍用粘性账号（排序：${ps.orderLabel}）`);
    }
    if (ps.enabled && ps.order !== 'list') setTimeout(() => { pool.warm().catch(() => {}); }, 2000).unref?.();
  } else if (CONFIG.provider === 'workbuddy') {
    logger.warn('还没有任何账号，请打开控制台导入登录态');
  }
  if (!CONFIG.gatewayKey) logger.warn('未设置 GATEWAY_API_KEY：任何能访问该端口的人都能使用，请勿暴露到公网');

  healthSweep().catch(() => {});
  if (CONFIG.healthIntervalMin > 0) {
    setInterval(() => { healthSweep().catch(() => {}); }, CONFIG.healthIntervalMin * 60_000).unref?.();
  }

  // 临时上传：每 60s 扫一次过期记录。读列表时也会清，这里只保证长时间没人打开
  // 控制台时内存不会一直攥着一批已经失效的地址。
  setInterval(() => {
    if (uploads.size) uploads.purge();
  }, 60_000).unref?.();

  // 模型目录：启动后异步对齐上游，之后按 CATALOG_REFRESH_MIN 定期刷新
  PRODUCT_CATALOG.start();

  // 自动签到：启动后先做一次状态检查（已过设定时间且当天未签则立即补签），
  // 之后每 30s 轮询判定。轮询而不是长定时器，机器休眠后醒来仍能补上当天。
  autoCheckin.start();

  // 启动 45s 后首查，避免和登录态续期、控制台首屏抢上游
  if (CONFIG.creditsExpiryCheckMin > 0 && store.all().length) {
    setTimeout(() => { expirySweep().catch(() => {}); }, 45_000).unref?.();
    setInterval(() => { expirySweep().catch(() => {}); }, CONFIG.creditsExpiryCheckMin * 60_000).unref?.();
  }
});
