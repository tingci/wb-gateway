/**
 * 账号积分余额（credit）与到期提醒
 *
 * 上游接口（均挂在业务主机根路径，无 /v2、无 /plugin）：
 *   汇总      POST /billing/meter/get-user-resource-summary
 *             → { code:0, data:{ Packages:[{PackageCode, CycleTotalCapacity,
 *                  CycleRemainCapacity, CycleUsedCapacity, CapacityUnit}],
 *                  TotalCredits, SubscriptionPackageName, IsPaidUser, CreditGroups } }
 *   免费明细  POST /billing/meter/get-user-resource-free-packages
 *   付费明细  POST /billing/meter/get-user-resource-paid-packages
 *             body { PageNumber, PageSize, PackageCodes[], Status[0,3],
 *                    SlicePeriodStartTime, SlicePeriodEndTime, NeedRenewInfo }
 *             → { code:0, data:{ Accounts:[ 每个资源包 ], TotalCount } }
 *   企业账号  POST /billing/meter/get-enterprise-user-usage   （额外头 X-Enterprise-Id）
 *             → { code:0, data:{ limit_num, used_num } }，limit_num === -1 表示不限量
 *
 * 两个明细接口**必须**带 PackageCodes，传空数组会返回
 * `10001:GetUserResourcePaidPackages PackageCodes required`。
 * 因此先用 summary 里的 Packages 反推 code 集合（天然跟随上游新增包），
 * 再用 KNOWN_PACKAGE_CODES 兜底 summary 拿不到的情况。
 *
 * 明细里的关键字段（2026-11-03 实测，与客户端「套餐与积分」页一致）：
 *   ResourceId / PackageCode / PackageName
 *   CycleCapacitySize|Precise、CycleCapacityRemain|Precise、CycleCapacityUsed|Precise
 *   DeductionEndTime  毫秒时间戳，**消费有效期截止**，即客户端展示的「到期时间」
 *   ExpiredTime       多为空串，兜底用
 *   CycleEndTime      "2026-11-20 14:22:35"，周期刷新时间，最后兜底
 *   Status            0 有效 / 1 退款 / 2 过期 / 3 用完
 *   AccountAttributes [{Key,Value}]，grantReason 是「Buddy 加油站签到」这类可读来源
 *
 * 容量字段是**字符串**（如 "3521.31"），直接相加会变成字符串拼接，必须先转数字。
 * 口径与客户端一致：合计 = Σ 各资源包；TotalCredits 也等于剩余合计，可互为校验。
 */

/** 与客户端 toCount 等价：非有限数或 <=0 一律按 0 */
const toCount = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/** 保留两位小数，避免浮点尾巴 */
const round2 = (n) => Math.round(n * 100) / 100;

const DAY_MS = 86_400_000;

/**
 * 客户端常量表里出现过的资源包 code（app.asar `$` 枚举快照）。
 * 只作兜底：正常路径用 summary 返回的 code，新增包类型无需改这里。
 */
const KNOWN_PACKAGE_CODES = [
  'TCACA_code_001_PqouKr6QWV', 'TCACA_code_002_AkiJS3ZHF5', 'TCACA_code_003_FAnt7lcmRT',
  'TCACA_code_005_maRGyrHhw1', 'TCACA_code_006_DbXS0lrypC', 'TCACA_code_007_nzdH5h4Nl0',
  'TCACA_code_008_cfWoLwvjU4', 'TCACA_code_009_0XmEQc2xOf', 'TCACA_code_023_4xbGhMrE6q',
  'TCACA_code_026_BaESVICNoi', 'TCACA_code_027_0FCGVA6vSa', 'TCACA_code_028_NtpWi0jzXs',
  'TCACA_code_029_6wCGEWquYy', 'TCACA_code_030_BjSt89qTvr', 'TCACA_code_035_ArVxJcGDsm',
  'TCACA_code_036_lupO5WgNdG', 'TCACA_code_037_WxOD3MpI2o', 'TCACA_code_038_OhvqZtiPKr',
  'TCACA_code_039_KRcQj7wUat', 'TCACA_code_040_mi9rCYg46x', 'TCACA_code_043_6oIkxT7Z0S',
];

const FREE_PATH = '/billing/meter/get-user-resource-free-packages';
const PAID_PATH = '/billing/meter/get-user-resource-paid-packages';

/**
 * 上游时间字段有两种形态：毫秒时间戳（number 或纯数字字符串）和
 * "2026-11-20 14:22:35"（无时区标记，按网关本机时区理解）。
 */
function parseTime(v) {
  if (v === null || v === undefined || v === '') return 0;
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v <= 0) return 0;
    return v < 1e12 ? Math.round(v * 1000) : Math.round(v);
  }
  const s = String(v).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return parseTime(Number(s));
  const t = new Date(s.replace(/-/g, '/')).getTime();
  return Number.isFinite(t) ? t : 0;
}

/** 北京时间当天 00:00:00 / 23:59:59，供 free 接口的 SlicePeriod 使用 */
function shanghaiDayRange(now = new Date()) {
  const day = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
  return { start: `${day} 00:00:00`, end: `${day} 23:59:59` };
}

/** 明细字段 → 统一结构 */
function normalizePackage(p) {
  const attrs = Object.fromEntries(
    (p.AccountAttributes || []).map((a) => [a.Key, a.Value]).filter(([k]) => k),
  );
  const size = toCount(p.CycleCapacitySizePrecise) || toCount(p.CycleCapacitySize);
  const left = toCount(p.CycleCapacityRemainPrecise) || toCount(p.CycleCapacityRemain);
  const used = toCount(p.CycleCapacityUsedPrecise) || toCount(p.CycleCapacityUsed);
  // 与客户端一致：优先消费截止时间；ExpiredTime 多为空；CycleEndTime 是周期刷新点
  const expireAt = parseTime(p.DeductionEndTime) || parseTime(p.ExpiredTime) || parseTime(p.CycleEndTime);
  return {
    resourceId: String(p.ResourceId || ''),
    packageCode: p.PackageCode || '',
    packageName: p.PackageName || '',
    source: attrs.grantReason || attrs.grantSource || p.PackageName || p.PackageCode || '',
    unit: p.CapacityUnit || 'credits',
    total: round2(size),
    left: round2(left),
    used: round2(used),
    status: Number(p.Status) || 0,
    startAt: parseTime(p.DeductionStartTime) || parseTime(p.CycleStartTime),
    expireAt,
  };
}

export class CreditsService {
  constructor({ store, billing, logger, ttlMs = 60_000, errorTtlMs = 15_000, expiryTtlMs = 300_000 }) {
    this.store = store;
    this.billing = billing;
    this.logger = logger;
    this.ttlMs = ttlMs;
    this.errorTtlMs = errorTtlMs;
    this.expiryTtlMs = expiryTtlMs;
    this.cache = new Map(); // id -> { value, expiresAt }
    this.inflight = new Map(); // id -> Promise
    this.expiryCache = new Map(); // 天数 -> { value, expiresAt }
    this.expiryInflight = new Map(); // 天数 -> Promise
  }

  invalidate(id) {
    if (id) this.cache.delete(id);
    else this.cache.clear();
    this.expiryCache.clear();
  }

  /**
   * 只读内存中尚未过期的余额缓存，不发任何上游请求。
   * 给账号池挑选账号用（避免为挑账号而阻塞请求去查计费接口）。
   */
  peek(id) {
    const hit = this.cache.get(id);
    if (!hit || hit.expiresAt <= Date.now()) return null;
    return hit.value || null;
  }

  /**
   * 查一个账号的余额。默认走缓存，force 强制刷新。
   * 失败不抛错，返回 { ok:false, error }，并短暂缓存以免反复打上游。
   */
  async balance(id, { force = false } = {}) {
    const acc = this.store.get(id);
    if (!acc) return { id, ok: false, error: '账号不存在' };

    const hit = this.cache.get(id);
    if (!force && hit && hit.expiresAt > Date.now()) {
      return { ...hit.value, cached: true };
    }
    if (this.inflight.has(id)) return this.inflight.get(id);

    const task = this.#fetch(acc)
      .then((value) => {
        this.cache.set(id, { value, expiresAt: Date.now() + (value.ok ? this.ttlMs : this.errorTtlMs) });
        return value;
      })
      .finally(() => this.inflight.delete(id));

    this.inflight.set(id, task);
    return task;
  }

  /** 所有账号的余额，串行以免同时打上游风控 */
  async all({ force = false } = {}) {
    const out = [];
    for (const a of this.store.all()) {
      try {
        out.push({ id: a.id, label: a.label, ...(await this.balance(a.id, { force })) });
      } catch (e) {
        out.push({ id: a.id, label: a.label, ok: false, error: e.message });
      }
    }
    return out;
  }

  /**
   * 即将到期的积分明细：按资源包粒度列出 N 天内到期且仍有剩余的积分。
   *
   * @param {object} opts
   * @param {number} [opts.days=3]   提醒窗口（天），1-30
   * @param {boolean} [opts.force]   跳过缓存
   * @returns {Promise<object>} {
   *   days, at, windowEnd, count, totalLeft, earliestExpireAt, cached?,
   *   accounts: [{ id, label, ok, error?, count, totalLeft, earliestExpireAt, items: [...] }]
   * }
   * items[]: { resourceId, packageCode, packageName, source, left, total, used,
   *            unit, status, startAt, expireAt, hoursLeft, urgent }
   */
  async expiring({ days = 3, force = false } = {}) {
    const span = Math.min(30, Math.max(1, Math.round(Number(days) || 3)));
    const hit = this.expiryCache.get(span);
    if (!force && hit && hit.expiresAt > Date.now()) {
      return { ...hit.value, cached: true };
    }
    if (this.expiryInflight.has(span)) return this.expiryInflight.get(span);

    const task = this.#collectExpiring(span)
      .then((value) => {
        this.expiryCache.set(span, { value, expiresAt: Date.now() + this.expiryTtlMs });
        return value;
      })
      .finally(() => this.expiryInflight.delete(span));

    this.expiryInflight.set(span, task);
    return task;
  }

  async #collectExpiring(span) {
    const now = Date.now();
    const deadline = now + span * DAY_MS;
    const accounts = [];

    for (const a of this.store.all()) {
      try {
        // 复用余额缓存：既拿到汇总，也拿到当前有效的 PackageCode 集合
        const b = await this.balance(a.id);
        const codes = [...new Set([...(b.codes || []), ...KNOWN_PACKAGE_CODES])];
        const list = await this.#packages(a, codes);
        const items = list
          .filter((p) => p.left > 0 && p.expireAt > now && p.expireAt <= deadline)
          .sort((x, y) => x.expireAt - y.expireAt)
          .map((p) => ({
            ...p,
            hoursLeft: Math.round(((p.expireAt - now) / 3_600_000) * 10) / 10,
            urgent: p.expireAt - now <= DAY_MS,
          }));
        accounts.push({
          id: a.id,
          label: a.label,
          ok: true,
          summaryError: b.ok ? '' : b.error || '',
          count: items.length,
          totalLeft: round2(items.reduce((s, x) => s + x.left, 0)),
          earliestExpireAt: items[0]?.expireAt || 0,
          items,
        });
      } catch (e) {
        if (e.code !== 'AUTH_EXPIRED') this.logger.warn(`账号「${a.label}」积分到期查询失败：${e.message}`);
        accounts.push({
          id: a.id, label: a.label, ok: false, error: e.message,
          relogin: e.code === 'AUTH_EXPIRED',
          count: 0, totalLeft: 0, earliestExpireAt: 0, items: [],
        });
      }
    }

    return {
      ok: true,
      days: span,
      at: now,
      windowEnd: deadline,
      count: accounts.reduce((s, a) => s + a.count, 0),
      totalLeft: round2(accounts.reduce((s, a) => s + a.totalLeft, 0)),
      earliestExpireAt: accounts.reduce((min, a) => (!min || (a.earliestExpireAt && a.earliestExpireAt < min) ? a.earliestExpireAt : min), 0),
      accounts,
    };
  }

  /**
   * 拉取一个账号的全部资源包明细（free + paid，自动翻页）。
   * 单个来源失败不致命，只要有一边成功就返回；两边都失败才抛错。
   */
  async #packages(acc, codes) {
    const out = new Map();
    const errors = [];
    const { start, end } = shanghaiDayRange();

    for (const kind of ['free', 'paid']) {
      const path = kind === 'free' ? FREE_PATH : PAID_PATH;
      try {
        for (let page = 1; page <= 10; page++) {
          const reqBody = { PageNumber: page, PageSize: 200, PackageCodes: codes, Status: [0, 3] };
          if (kind === 'free') {
            reqBody.SlicePeriodStartTime = start;
            reqBody.SlicePeriodEndTime = end;
          } else {
            reqBody.NeedRenewInfo = true;
          }

          const { httpStatus, body: res, text } = await this.billing.post(acc.id, path, { body: reqBody });
          const d = res?.data;
          if (res?.code !== 0 || !d) {
            errors.push(`${kind}: ${res?.msg || text.slice(0, 120) || `HTTP ${httpStatus}`}`);
            break;
          }

          const list = d.Accounts || [];
          for (const p of list) {
            const item = normalizePackage(p);
            out.set(item.resourceId || `${item.packageCode}@${item.expireAt}`, item);
          }
          const totalCount = Number(d.TotalCount) || 0;
          if (list.length < 200 || out.size >= totalCount) break;
        }
      } catch (e) {
        errors.push(`${kind}: ${e.message}`);
      }
    }

    if (!out.size && errors.length) throw new Error(errors[0]);
    return [...out.values()];
  }

  async #fetch(acc) {
    const base = { id: acc.id, label: acc.label, at: Date.now() };

    try {
      if (acc.enterpriseId) {
        const { httpStatus, body, text } = await this.billing.post(
          acc.id,
          '/billing/meter/get-enterprise-user-usage',
          { headers: { 'X-Enterprise-Id': acc.enterpriseId } },
        );
        const d = body?.data;
        if (body?.code !== 0 || !d) {
          return { ...base, ok: false, httpStatus, error: body?.msg || text.slice(0, 160) || `HTTP ${httpStatus}` };
        }
        const unlimited = Number(d.limit_num) === -1;
        const total = unlimited ? -1 : toCount(d.limit_num);
        const used = toCount(d.used_num);
        return {
          ...base,
          ok: true,
          kind: 'enterprise',
          plan: '企业版',
          unlimited,
          total: unlimited ? -1 : round2(total),
          used: round2(used),
          left: unlimited ? -1 : round2(Math.max(0, total - used)),
          groups: [],
          codes: [],
        };
      }

      const { httpStatus, body, text } = await this.billing.post(acc.id, '/billing/meter/get-user-resource-summary');
      const d = body?.data;
      if (body?.code !== 0 || !d) {
        return { ...base, ok: false, httpStatus, error: body?.msg || text.slice(0, 160) || `HTTP ${httpStatus}` };
      }

      const packages = (d.Packages || []).map((p) => ({
        code: p.PackageCode || '',
        total: toCount(p.CycleTotalCapacity),
        left: toCount(p.CycleRemainCapacity),
        used: toCount(p.CycleUsedCapacity),
        unit: p.CapacityUnit || 'credits',
      }));

      let total = 0;
      let left = 0;
      let used = 0;
      for (const p of packages) { total += p.total; left += p.left; used += p.used; }

      // 上游另给了 TotalCredits（实测等于剩余合计），包为空时用它兜底
      const totalCreditsField = Number(d.TotalCredits);
      if (left === 0 && Number.isFinite(totalCreditsField) && totalCreditsField > 0) {
        left = totalCreditsField;
      }

      const groups = (d.CreditGroups || [])
        .filter((g) => toCount(g.CycleTotalCapacity) > 0 || toCount(g.CycleRemainCapacity) > 0)
        .map((g) => ({
          kind: g.Kind || '',
          name: g.Name || '',
          total: round2(toCount(g.CycleTotalCapacity)),
          left: round2(toCount(g.CycleRemainCapacity)),
          used: round2(toCount(g.CycleUsedCapacity)),
        }));

      return {
        ...base,
        ok: true,
        kind: 'personal',
        plan: d.SubscriptionPackageName || '',
        isPaidUser: !!d.IsPaidUser,
        unlimited: false,
        total: round2(total),
        left: round2(left),
        used: round2(used),
        unit: packages[0]?.unit || 'credits',
        packages: packages.length,
        // 明细分页接口要求传 PackageCodes，这里把当前有效的 code 集合带出去
        codes: [...new Set(packages.map((p) => p.code).filter(Boolean))],
        groups,
      };
    } catch (e) {
      const relogin = e.code === 'AUTH_EXPIRED';
      if (!relogin) this.logger.warn(`账号「${acc.label}」余额查询失败：${e.message}`);
      return { ...base, ok: false, error: e.message, relogin };
    }
  }
}
