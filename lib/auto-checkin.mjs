/**
 * 自动签到调度
 *
 * 目标：用户设定每天的签到时间后，网关在该时间为所有账号领取签到积分；
 * 服务启动时若已过设定时间且当天仍有账号未签，立即补签。
 *
 * 三条设计约束（都来自现有实现的实测结论）：
 *
 *   1. 「今天是否已签」以本地记录 lastCheckinDate 为准，不查上游 checkin-status。
 *      lib/checkin.mjs 已实测该接口的 today_checked_in / streak_days 不反映当日领取
 *      （领完再查仍是 false / 0），拿它判断会每天重复打一次领取接口。本地记录缺失时
 *      直接领一次即可——上游对重复领取返回 10001，claim() 已翻译成 already=true，
 *      整个动作天然幂等。
 *
 *   2. 不用长 setTimeout 定到具体时刻。机器休眠、系统改时间、容器暂停都会让长定时器
 *      漂移或直接错过；而签到是「按天」语义，只要醒来后补上就等价。因此用固定间隔
 *      轮询 + 「已过点且今天仍有未签账号」的幂等判定。启动补签不是另一套逻辑，
 *      只是这个判定的第一次执行。
 *
 *   3. 日期按 Asia/Shanghai 计算，与 store.todayStr()、上游重置时区保持一致。
 *      进程跑在 UTC 容器里时用本地时区会整体错一天，补签会补到错误的日子上。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** 与 store.todayStr() 保持同一时区：上游签到按北京时间重置 */
const TZ = 'Asia/Shanghai';

const TRIGGER_TEXT = {
  startup: '启动补签',
  schedule: '定时签到',
  config: '配置生效',
  manual: '手动执行',
  mcp: 'MCP 调用',
};

/* ------------------------------ 时区工具 ------------------------------ */

const formatterCache = new Map();

/** 把某个时间点拆成指定时区的年月日时分秒 */
function partsIn(tz, epoch) {
  let fmt = formatterCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatterCache.set(tz, fmt);
  }
  const out = {};
  for (const p of fmt.formatToParts(new Date(epoch))) {
    if (p.type !== 'literal') out[p.type] = p.value;
  }
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    hour: Number(out.hour),
    minute: Number(out.minute),
    second: Number(out.second),
  };
}

/** 该时间点所在时区相对 UTC 的偏移（毫秒，东为正） */
function tzOffsetMs(tz, epoch) {
  const p = partsIn(tz, epoch);
  const whole = Math.floor(epoch / 1000) * 1000;
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - whole;
}

/** `YYYY-MM-DD` + 时:分 → 该时区下的 Unix 毫秒。两轮修正覆盖 DST（本时区无 DST，仍保留通用写法） */
function zonedEpoch(tz, dateStr, hour, minute) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d, hour, minute, 0);
  const first = tzOffsetMs(tz, guess);
  let epoch = guess - first;
  const second = tzOffsetMs(tz, epoch);
  if (second !== first) epoch = guess - second;
  return epoch;
}

const pad2 = (n) => String(n).padStart(2, '0');

/** 可参与自动签到的账号：已失效且无 refreshToken 的账号签也签不动，直接排除 */
const isEligible = (a) => !(a.status === 'expired' && !a.hasRefreshToken);

/** 某个时间点在指定时区的日期戳 */
function dateStrIn(tz, epoch) {
  const p = partsIn(tz, epoch);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
}

/** 日期戳整体平移若干天（按 UTC 日历算，不受本地时区影响） */
function shiftDate(dateStr, days) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return `${t.getUTCFullYear()}-${pad2(t.getUTCMonth() + 1)}-${pad2(t.getUTCDate())}`;
}

/** `9:5` / `09:05` → `09:05`；非法返回空串 */
export function normalizeTime(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim());
  if (!m) return '';
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return '';
  return `${pad2(h)}:${pad2(min)}`;
}

function parseTime(time) {
  const [h, m] = normalizeTime(time).split(':').map(Number);
  return { hour: Number.isFinite(h) ? h : 9, minute: Number.isFinite(m) ? m : 0 };
}

function clockText(epoch) {
  const p = partsIn(TZ, epoch);
  return `${pad2(p.hour)}:${pad2(p.minute)}`;
}

/** 「今天 09:00」「明天 09:00」「2026-11-29 09:00」，用于状态文案 */
function whenText(epoch, now) {
  if (!epoch) return '';
  const day = dateStrIn(TZ, epoch);
  const today = dateStrIn(TZ, now);
  if (day === today) return `今天 ${clockText(epoch)}`;
  if (day === shiftDate(today, 1)) return `明天 ${clockText(epoch)}`;
  return `${day} ${clockText(epoch)}`;
}

/* ------------------------------ 调度服务 ------------------------------ */

export class AutoCheckinService {
  /**
   * @param {object} opts
   * @param {object} opts.store      账号库（需要 all() 与 lastCheckinDate 字段）
   * @param {object} opts.checkin    CheckinService（需要 claim(id)）
   * @param {object} opts.logger     日志器
   * @param {string} opts.file       状态文件绝对路径（data/auto-checkin.json）
   * @param {boolean} [opts.enabled] 首次运行（状态文件不存在）时的默认开关
   * @param {string} [opts.time]     首次运行时的默认时间 HH:MM
   * @param {number} [opts.retryMin] 失败重试间隔（分钟）
   * @param {number} [opts.maxAttempts] 每天最多尝试次数
   * @param {number} [opts.tickMs]   轮询间隔
   * @param {number} [opts.startupDelayMs] 启动后延迟多久做首次检查
   * @param {() => number} [opts.now] 时钟注入（测试用）
   * @param {(id: string) => void} [opts.onClaimed] 领取成功回调（用于作废积分缓存）
   */
  constructor({
    store,
    checkin,
    logger,
    file,
    enabled = false,
    time = '09:00',
    retryMin = 15,
    maxAttempts = 5,
    tickMs = 30_000,
    startupDelayMs = 3_000,
    now = Date.now,
    onClaimed = null,
  }) {
    if (!file) throw new Error('AutoCheckinService 需要状态文件路径');
    this.store = store;
    this.checkin = checkin;
    this.logger = logger;
    this.file = file;
    this.retryMs = Math.max(0, Number(retryMin) || 0) * 60_000;
    this.maxAttempts = Math.max(1, Math.floor(Number(maxAttempts) || 1));
    this.tickMs = Math.max(1000, Number(tickMs) || 30_000);
    this.startupDelayMs = Math.max(0, Number(startupDelayMs) || 0);
    this.now = now;
    this.onClaimed = onClaimed;

    this.running = false;
    this.timer = null;
    this.startupTimer = null;
    // 状态文件存在 = 用户配置过；控制台据此决定首次打开时开关是否默认勾选
    this.configured = existsSync(file);
    this.state = this.#load({ enabled, time });
  }

  /* ------------------------------ 持久化 ------------------------------ */

  #load(defaults) {
    const base = {
      version: 1,
      enabled: !!defaults.enabled,
      time: normalizeTime(defaults.time) || '09:00',
      lastSuccessDate: '',
      lastAttemptAt: 0,
      attemptsDate: '',
      attempts: 0,
      lastRunAt: 0,
      lastRunDate: '',
      lastTrigger: '',
      lastError: '',
      lastResult: null,
      updatedAt: 0,
    };
    if (!existsSync(this.file)) return base;

    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf-8'));
      if (typeof raw.enabled === 'boolean') base.enabled = raw.enabled;
      const t = normalizeTime(raw.time);
      if (t) base.time = t;
      for (const k of ['lastSuccessDate', 'attemptsDate', 'lastRunDate', 'lastTrigger', 'lastError']) {
        if (typeof raw[k] === 'string') base[k] = raw[k];
      }
      for (const k of ['lastAttemptAt', 'attempts', 'lastRunAt', 'updatedAt']) {
        if (Number.isFinite(raw[k])) base[k] = Number(raw[k]);
      }
      if (raw.lastResult && typeof raw.lastResult === 'object') base.lastResult = raw.lastResult;
    } catch {
      // 文件损坏按默认值继续：宁可丢一次历史记录，也不能让网关起不来
    }
    return base;
  }

  #save() {
    const dir = dirname(this.file);
    mkdirSync(dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ ...this.state, updatedAt: Date.now() }, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  /* ------------------------------ 账号筛选 ------------------------------ */

  #pending(accounts, today) {
    return accounts.filter((a) => a.lastCheckinDate !== today);
  }

  /* ------------------------------ 状态视图 ------------------------------ */

  /** 给控制台 / MCP / /api/status 的只读快照 */
  status() {
    const now = this.now();
    const today = dateStrIn(TZ, now);
    const accounts = this.store.all();
    const eligible = accounts.filter(isEligible);
    const pending = this.#pending(eligible, today);
    const { hour, minute } = parseTime(this.state.time);
    const scheduledToday = zonedEpoch(TZ, today, hour, minute);
    const attempts = this.state.attemptsDate === today ? Number(this.state.attempts) || 0 : 0;
    const retryAt = this.state.lastAttemptAt ? this.state.lastAttemptAt + this.retryMs : 0;

    let state;
    let stateText;
    if (!this.state.enabled) {
      state = 'disabled';
      stateText = this.configured
        ? '未启用。勾选并保存后，系统会在每天设定时间自动为所有账号领取签到积分。'
        : '尚未配置。选择时间并保存后，系统会每天自动签到；服务重启也会补上当天的签到。';
    } else if (!accounts.length) {
      state = 'no-accounts';
      stateText = '还没有账号，自动签到不会执行。';
    } else if (!eligible.length) {
      state = 'no-eligible';
      stateText = '没有可用账号：都已失效且没有 refreshToken。';
    } else if (!pending.length) {
      state = 'done';
      stateText = `今日已完成：${eligible.length} 个可签账号均已签到。`;
    } else if (now < scheduledToday) {
      state = 'waiting';
      stateText = `等待今天 ${this.state.time} 自动签到（${pending.length} 个账号未签）。`;
    } else if (attempts >= this.maxAttempts) {
      state = 'exhausted';
      stateText = `今天已尝试 ${this.maxAttempts} 次仍未全部成功；明天 ${this.state.time} 再试。`;
    } else if (retryAt && now < retryAt) {
      state = 'retrying';
      stateText = `上次执行未全部成功，${whenText(retryAt, now)} 重试（第 ${attempts + 1}/${this.maxAttempts} 次）。`;
    } else {
      state = 'due';
      stateText = `已过设定时间 ${this.state.time}，${pending.length} 个账号未签，等待执行。`;
    }

    let nextRunAt = null;
    if (this.state.enabled && eligible.length) {
      if (!pending.length) {
        nextRunAt = zonedEpoch(TZ, shiftDate(today, 1), hour, minute);
      } else if (now < scheduledToday) {
        nextRunAt = scheduledToday;
      } else if (attempts >= this.maxAttempts) {
        nextRunAt = zonedEpoch(TZ, shiftDate(today, 1), hour, minute);
      } else if (retryAt && now < retryAt) {
        // 重试点跨过午夜时，实际生效的是次日的设定时间，不是凌晨那个重试点
        const retryDay = dateStrIn(TZ, retryAt);
        const retryDayScheduled = zonedEpoch(TZ, retryDay, hour, minute);
        nextRunAt = retryAt < retryDayScheduled ? retryDayScheduled : retryAt;
      } else {
        nextRunAt = now;
      }
    }

    return {
      configured: this.configured,
      enabled: this.state.enabled,
      time: this.state.time,
      timezone: TZ,
      today,
      scheduledToday,
      nextRunAt,
      state,
      stateText,
      running: this.running,
      attempts: {
        date: this.state.attemptsDate,
        count: attempts,
        max: this.maxAttempts,
        retryMin: Math.round(this.retryMs / 60_000),
      },
      lastSuccessDate: this.state.lastSuccessDate,
      lastRunAt: this.state.lastRunAt || null,
      lastRunDate: this.state.lastRunDate || '',
      lastTrigger: this.state.lastTrigger || '',
      lastTriggerText: TRIGGER_TEXT[this.state.lastTrigger] || '',
      lastError: this.state.lastError || '',
      lastResult: this.state.lastResult,
      accounts: {
        total: accounts.length,
        eligible: eligible.length,
        pending: pending.length,
        pendingLabels: pending.map((a) => a.label),
      },
    };
  }

  /* ------------------------------ 配置 ------------------------------ */

  /**
   * 保存用户设置。只接受 HH:MM 与布尔开关；时间按 Asia/Shanghai 解释。
   * 显式改配置时重置当日尝试计数——否则早上失败 5 次后，用户把时间改到下午也不会再执行。
   */
  update({ enabled, time } = {}) {
    const next = { ...this.state };
    if (time !== undefined && time !== null && String(time).trim() !== '') {
      const t = normalizeTime(time);
      if (!t) throw new Error('签到时间格式应为 HH:MM（00:00 - 23:59）');
      next.time = t;
    }
    if (enabled !== undefined) next.enabled = !!enabled;

    const changed = next.enabled !== this.state.enabled || next.time !== this.state.time;
    if (changed) {
      next.attemptsDate = '';
      next.attempts = 0;
      // 允许「改完时间立刻补一次」，不被上一轮失败的等待间隔挡住
      next.lastAttemptAt = 0;
      next.lastError = '';
    }
    this.state = next;
    this.configured = true;
    this.#save();
    if (changed) {
      this.logger.info(
        `自动签到设置已更新：${next.enabled ? `启用，每天 ${next.time}（${TZ}）` : '已关闭'}`,
      );
    }
    return this.status();
  }

  /* ------------------------------ 执行 ------------------------------ */

  #summary(result) {
    const parts = [];
    if (result.claimed) parts.push(`${result.claimed} 个账号领取成功 +${result.credit} credit`);
    if (result.already) parts.push(`${result.already} 个今日已领`);
    if (result.failed) parts.push(`${result.failed} 个失败`);
    return parts.join('，') || '没有可执行的账号';
  }

  async #run(trigger, today, pending) {
    this.running = true;
    try {
      const startedAt = this.now();
      const attempts = (this.state.attemptsDate === today ? Number(this.state.attempts) || 0 : 0) + 1;
      this.state.lastAttemptAt = startedAt;
      this.state.attemptsDate = today;
      this.state.attempts = attempts;
      this.#save();

      const items = [];
      let claimed = 0;
      let already = 0;
      let failed = 0;
      let credit = 0;

      try {
        for (const a of pending) {
          let item;
          try {
            const r = await this.checkin.claim(a.id);
            item = {
              id: a.id,
              label: a.label,
              ok: !!r.ok,
              already: !!r.already,
              credit: Number(r.credit) || 0,
              msg: r.msg || '',
              relogin: r.code === 'AUTH_EXPIRED',
            };
          } catch (e) {
            item = {
              id: a.id,
              label: a.label,
              ok: false,
              already: false,
              credit: 0,
              msg: e.message || '领取失败',
              relogin: e.code === 'AUTH_EXPIRED',
            };
          }
          if (item.ok && item.already) already += 1;
          else if (item.ok) {
            claimed += 1;
            credit += item.credit;
            this.onClaimed?.(item.id);
          } else failed += 1;
          items.push(item);
        }
      } catch (e) {
        // 理论上到不了：单个账号的异常已在循环里吞掉。这里兜底，保证调度器不会因
        // 一次意外异常永久停摆，同时把没走到的账号记成失败，账目保持完整。
        this.logger.error(`自动签到执行异常：${e.stack || e.message}`);
        for (const a of pending.slice(items.length)) {
          items.push({ id: a.id, label: a.label, ok: false, already: false, credit: 0, msg: e.message || '执行异常' });
        }
        failed = items.filter((x) => !x.ok).length;
      }

      const finishedAt = this.now();
      const ok = failed === 0;
      const result = {
        at: finishedAt,
        date: today,
        trigger,
        ok,
        total: pending.length,
        claimed,
        already,
        failed,
        credit: Math.round(credit * 100) / 100,
        items,
      };

      this.state.lastRunAt = finishedAt;
      this.state.lastRunDate = today;
      this.state.lastTrigger = trigger;
      this.state.lastResult = result;
      if (ok) {
        this.state.lastSuccessDate = today;
        this.state.lastError = '';
      } else {
        this.state.lastError = items
          .filter((x) => !x.ok)
          .map((x) => `${x.label}：${x.msg || '失败'}`)
          .join('；')
          .slice(0, 300);
      }
      this.#save();

      const label = TRIGGER_TEXT[trigger] || trigger;
      if (ok) {
        this.logger.info(`自动签到完成（${label}）：${this.#summary(result)}`);
      } else {
        this.logger.warn(`自动签到未全部成功（${label}）：${this.#summary(result)} — ${this.state.lastError}`);
      }
      return result;
    } finally {
      // 落盘失败等意外异常也必须释放，否则后续所有轮询都会以 busy 跳过
      this.running = false;
    }
  }

  /**
   * 调度判定：唯一入口，启动检查 / 定时轮询都走它。
   * @param {'startup'|'schedule'} [trigger]
   */
  async tick(trigger = 'schedule') {
    if (this.running) return { ran: false, skipped: 'busy' };

    const now = this.now();
    const today = dateStrIn(TZ, now);
    if (!this.state.enabled) return { ran: false, skipped: 'disabled', today };

    const accounts = this.store.all();
    if (!accounts.length) return { ran: false, skipped: 'no-accounts', today };
    const eligible = accounts.filter(isEligible);
    if (!eligible.length) return { ran: false, skipped: 'no-eligible', today };

    const pending = this.#pending(eligible, today);
    if (!pending.length) return { ran: false, skipped: 'done', today };

    const { hour, minute } = parseTime(this.state.time);
    const scheduled = zonedEpoch(TZ, today, hour, minute);
    if (now < scheduled) return { ran: false, skipped: 'not-due', today, scheduled };

    const attempts = this.state.attemptsDate === today ? Number(this.state.attempts) || 0 : 0;
    if (attempts >= this.maxAttempts) {
      return { ran: false, skipped: 'exhausted', today, pending: pending.length };
    }
    // 启动检查不受重试间隔约束：上一次进程可能是在领取途中被杀的，
    // 本地记录未必写完，此时应当立刻按幂等语义补一次，而不是再等 15 分钟。
    if (trigger !== 'startup' && this.state.lastAttemptAt && now - this.state.lastAttemptAt < this.retryMs) {
      return {
        ran: false,
        skipped: 'retry-wait',
        today,
        pending: pending.length,
        retryAt: this.state.lastAttemptAt + this.retryMs,
      };
    }

    const result = await this.#run(trigger, today, pending);
    return { ran: true, ...result, today };
  }

  /**
   * 立即执行一次（控制台「立即执行」/ MCP）。不受开关与设定时间限制，
   * 因为这是用户的显式动作；但仍只处理今天未签到的账号，已签的不会重复请求。
   */
  async runNow(trigger = 'manual') {
    if (this.running) return { ran: false, skipped: 'busy', busy: true, status: this.status() };
    const now = this.now();
    const today = dateStrIn(TZ, now);
    const accounts = this.store.all();
    if (!accounts.length) {
      return { ran: false, skipped: 'no-accounts', today, status: this.status() };
    }
    const eligible = accounts.filter(isEligible);
    if (!eligible.length) {
      return { ran: false, skipped: 'no-eligible', today, status: this.status() };
    }
    const pending = this.#pending(eligible, today);
    if (!pending.length) {
      return { ran: false, skipped: 'done', today, status: this.status() };
    }
    const result = await this.#run(trigger, today, pending);
    return { ran: true, ...result, today, status: this.status() };
  }

  /* ------------------------------ 启停 ------------------------------ */

  /** 启动定时轮询，并做一次启动检查（含当天补签） */
  start() {
    if (this.timer || this.startupTimer) return this;

    this.timer = setInterval(() => {
      this.tick('schedule').catch((e) => this.logger.error(`自动签到调度异常：${e.message}`));
    }, this.tickMs);
    this.timer.unref?.();

    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      this.tick('startup')
        .then((r) => this.#logStartup(r))
        .catch((e) => this.logger.error(`自动签到启动检查失败：${e.message}`));
    }, this.startupDelayMs);
    this.startupTimer.unref?.();
    return this;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.startupTimer) clearTimeout(this.startupTimer);
    this.timer = null;
    this.startupTimer = null;
  }

  /** 启动检查只在有结论时打一行，避免轮询期把日志刷满 */
  #logStartup(r) {
    switch (r.skipped) {
      case 'disabled':
        this.logger.info('自动签到未启用（控制台「签到」里可设置每日时间）');
        break;
      case 'no-accounts':
        this.logger.warn('自动签到：还没有账号，跳过');
        break;
      case 'no-eligible':
        this.logger.warn('自动签到：没有可用账号（均已失效且无 refreshToken），跳过');
        break;
      case 'done':
        this.logger.info('自动签到：今日所有可签账号均已签到');
        break;
      case 'not-due':
        this.logger.info(`自动签到：设定 ${this.state.time}（${TZ}），今天尚未到点`);
        break;
      case 'exhausted':
        this.logger.warn(`自动签到：今日已尝试 ${this.maxAttempts} 次，明天再试`);
        break;
      case 'retry-wait':
        this.logger.info(`自动签到：等待重试（${clockText(r.retryAt)}）`);
        break;
      case 'busy':
        break;
      default:
        break;
    }
  }
}
