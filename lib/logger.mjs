/**
 * 环形日志 + SSE 广播 + 文件落盘，供控制台实时查看与事后排查
 *
 * 级别过滤（默认由 server.mjs 传入 WB_LOG_LEVEL）只作用于**进程 stdout / stderr**：
 * 环形缓冲与 SSE 始终收全部级别，否则调低级别会把控制台的「运行日志」面板一起变哑。
 *
 * 为什么要落盘：环形缓冲只在内存，进程被宿主连带回收（Job Object）时现场全丢，
 * 表现为「服务莫名中断、查不到任何报错」。落盘后即使进程被强杀也能看到最后一条日志。
 */

import { appendFileSync, mkdirSync, readdirSync, unlinkSync, statSync } from 'node:fs';
import { join } from 'node:path';

const MAX = 300;

/** 支持的级别，从低到高；silent 表示控制台不输出任何日志 */
export const LOG_LEVELS = ['info', 'warn', 'error', 'silent'];

const RANK = { info: 10, warn: 20, error: 30, silent: 100 };

/** 宽松别名：大小写、syslog 习惯写法都认，配错名字不会让日志整段消失 */
const ALIASES = {
  debug: 'info', trace: 'info', log: 'info', verbose: 'info',
  warning: 'warn',
  err: 'error', fatal: 'error', critical: 'error', severe: 'error',
  off: 'silent', none: 'silent', quiet: 'silent', mute: 'silent', muted: 'silent',
};

/**
 * 解析级别字符串。
 * @param {string} raw 原始值（可为空）
 * @param {string} fallback 未设置时的回落级别
 * @returns {{ level: string, valid: boolean, given: boolean }}
 *   level 归一化后的级别；raw 非法时回落 fallback 且 valid=false，由调用方决定怎么提示
 */
export function resolveLogLevel(raw, fallback = 'info') {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return { level: fallback, valid: true, given: false };
  const hit = LOG_LEVELS.includes(s) ? s : ALIASES[s];
  return hit ? { level: hit, valid: true, given: true } : { level: fallback, valid: false, given: true };
}

/** 本地时间戳 `YYYY-MM-DD HH:mm:ss.SSS`，排查时比 ISO 的 UTC 时间直观 */
function stamp(ms) {
  const d = new Date(ms);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} `
    + `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

/** 日期戳 `YYYY-MM-DD`，用于按天切分文件名 */
function dayKey(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 删掉超过保留期的 gateway-YYYY-MM-DD.log；任何异常都不影响启动 */
function prune(dir, keepDays) {
  if (!keepDays || keepDays <= 0) return;
  try {
    const cutoff = Date.now() - keepDays * 86_400_000;
    for (const name of readdirSync(dir)) {
      if (!/^gateway-\d{4}-\d{2}-\d{2}\.log$/.test(name)) continue;
      const p = join(dir, name);
      try { if (statSync(p).mtimeMs < cutoff) unlinkSync(p); } catch {}
    }
  } catch {}
}

/**
 * @param {{ level?: string, logDir?: string, keepDays?: number }} [options]
 *   level 缺省 info，与加级别之前的行为一致（不传等于不过滤）；
 *   logDir 非空时把每条日志追加到 `<logDir>/gateway-YYYY-MM-DD.log`，留空则纯内存（测试用）
 *   keepDays 文件保留天数，默认 7；0 表示不清理
 */
export function createLogger({ level = 'info', logDir = '', keepDays = 7 } = {}) {
  const buffer = [];
  const clients = new Set();
  let current = resolveLogLevel(level).level;

  // 文件落盘：目录建好、旧文件清一次，之后只在跨天时换文件名
  let filePath = '';
  let fileDay = '';
  let fileWarned = false;
  if (logDir) {
    try {
      mkdirSync(logDir, { recursive: true });
      prune(logDir, keepDays);
    } catch (e) {
      // 落盘不可用不能拦住服务；只提示一次，之后静默降级为纯内存
      fileWarned = true;
      process.stderr.write(`[WARN ] 日志目录不可用（${logDir}）：${e.message}，本次仅内存保留\n`);
    }
  }

  /** 追加一行到当天文件；失败一次后不再尝试，避免每条日志都抛 */
  function toFile(entry) {
    if (!logDir || fileWarned) return;
    try {
      const day = dayKey(entry.t);
      if (day !== fileDay) {
        fileDay = day;
        filePath = join(logDir, `gateway-${day}.log`);
      }
      appendFileSync(filePath, `${stamp(entry.t)} [${entry.level.toUpperCase().padEnd(5)}] ${entry.message}\n`);
    } catch (e) {
      fileWarned = true;
      process.stderr.write(`[WARN ] 日志写入失败：${e.message}，本次仅内存保留\n`);
    }
  }

  function push(level, message) {
    const entry = { t: Date.now(), level, message };
    buffer.push(entry);
    if (buffer.length > MAX) buffer.shift();
    // 先落盘再广播：SSE 客户端写失败不该影响文件留痕
    toFile(entry);
    const line = `data: ${JSON.stringify(entry)}\n\n`;
    for (const res of clients) {
      try { res.write(line); } catch { clients.delete(res); }
    }
    // 缓冲与 SSE 已写完，下面只决定要不要落到控制台
    if (RANK[level] < RANK[current]) return;
    const tag = { info: 'INFO ', warn: 'WARN ', error: 'ERROR' }[level] || 'INFO ';
    // stdout 可能已随宿主关闭（EPIPE）：写控制台失败绝不能反过来拖垮进程
    try {
      (level === 'error' ? process.stderr : process.stdout).write(`[${tag}] ${message}\n`);
    } catch {}
  }

  return {
    info: (m) => push('info', m),
    warn: (m) => push('warn', m),
    error: (m) => push('error', m),
    recent: (n = 100) => buffer.slice(-n),
    subscribe(res) {
      clients.add(res);
      for (const e of buffer.slice(-50)) res.write(`data: ${JSON.stringify(e)}\n\n`);
      return () => clients.delete(res);
    },
    get size() { return buffer.length; },
    /** 当前控制台输出级别（不影响缓冲 / SSE） */
    get level() { return current; },
  };
}
