/**
 * 账号库：多账号 + 当前账号 + 加密落盘
 *
 * 文件：data/accounts.json
 * 结构：{ version, currentId, accounts: [ ... ] }
 * token 字段密文存储，读取时解密；对外 API 只返回掩码。
 */

import { readFileSync, writeFileSync, existsSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createCipher } from './crypto.mjs';

const EMPTY = { version: 1, currentId: null, accounts: [] };

export class AccountStore {
  constructor(dataDir) {
    mkdirSync(dataDir, { recursive: true });
    this.dir = dataDir;
    this.file = join(dataDir, 'accounts.json');
    this.cipher = createCipher(dataDir);
    this.data = this.#load();
  }

  #load() {
    if (!existsSync(this.file)) return structuredClone(EMPTY);
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf-8'));
      if (!Array.isArray(raw.accounts)) return structuredClone(EMPTY);
      return { version: 1, currentId: raw.currentId ?? null, accounts: raw.accounts };
    } catch {
      return structuredClone(EMPTY);
    }
  }

  #save() {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  /** 公开的落盘入口（内部字段被外部修改后调用） */
  save() {
    this.#save();
  }

  setUid(id, uid) {
    const acc = this.get(id);
    if (!acc || !uid || acc.uid) return;
    acc.uid = String(uid);
    this.#save();
  }

  /* ----------------------------- 签到记录 ----------------------------- */

  /** 记录一次成功领取 */
  markCheckin(id, { credit = 0, streakDays = null, date = todayStr() } = {}) {
    const acc = this.get(id);
    if (!acc) return null;
    acc.lastCheckinAt = Date.now();
    acc.lastCheckinDate = date;
    acc.lastCheckinCredit = credit;
    if (streakDays !== null && streakDays !== undefined) acc.streakDays = Number(streakDays) || 0;
    this.#save();
    return this.#checkinView(acc);
  }

  /** 上游说"今天已签到"：只标记日期，不改积分 */
  markCheckinAlready(id, date = todayStr()) {
    const acc = this.get(id);
    if (!acc) return null;
    if (acc.lastCheckinDate !== date) {
      acc.lastCheckinDate = date;
      acc.lastCheckinCredit = acc.lastCheckinCredit ?? 0;
    }
    this.#save();
    return this.#checkinView(acc);
  }

  #checkinView(a) {
    return {
      lastCheckinAt: a.lastCheckinAt ?? null,
      lastCheckinDate: a.lastCheckinDate || '',
      lastCheckinCredit: a.lastCheckinCredit ?? 0,
      streakDays: a.streakDays ?? 0,
      todayClaimed: a.lastCheckinDate === todayStr(),
    };
  }

  /* ----------------------------- 读取 ----------------------------- */

  all() {
    return this.data.accounts.map((a) => this.#view(a));
  }

  get(id) {
    return this.data.accounts.find((a) => a.id === id);
  }

  /** 按 id 或 label 找账号，用于 X-Account 头 */
  resolve(ref) {
    if (!ref) return this.current();
    return this.data.accounts.find((a) => a.id === ref || a.label === ref) || null;
  }

  /**
   * 按站点 + uid 找账号，用于 OAuth 登录去重：同一账号重复登录应更新而非新增。
   * 只在 uid 非空时匹配（空 uid 不可作为身份，避免误并不同账号）；
   * 站点缺省按 cn 处理，与视图的 site 回落保持一致——国内/国际账号体系隔离，
   * 即使 uid 相同也不跨站合并。
   */
  findByUid(uid, site = 'cn') {
    if (!uid) return null;
    const wantUid = String(uid);
    const wantSite = String(site || 'cn').trim().toLowerCase() || 'cn';
    return this.data.accounts.find(
      (a) => String(a.uid || '') === wantUid && (String(a.site || 'cn').trim().toLowerCase() || 'cn') === wantSite,
    ) || null;
  }

  current() {
    return this.get(this.data.currentId) || this.data.accounts[0] || null;
  }

  /** 含明文 token 的内部视图，仅服务内部使用 */
  secret(id) {
    const a = this.get(id);
    if (!a) return null;
    return {
      ...a,
      accessToken: this.cipher.decrypt(a.accessTokenEnc),
      refreshToken: this.cipher.decrypt(a.refreshTokenEnc),
    };
  }

  #view(a) {
    const access = this.cipher.decrypt(a.accessTokenEnc);
    const refresh = this.cipher.decrypt(a.refreshTokenEnc);
    return {
      id: a.id,
      label: a.label,
      site: a.site || 'cn', // 老账号无该字段，按国内版处理，保持历史行为
      baseUrl: a.baseUrl || '',
      platform: a.platform || '',
      uid: a.uid || '',
      domain: a.domain || '',
      type: a.type || 'personal',
      enterpriseId: a.enterpriseId || '',
      status: a.status || 'unknown',
      expiresAt: a.expiresAt ?? null,
      refreshExpiresAt: a.refreshExpiresAt ?? null,
      lastOkAt: a.lastOkAt ?? null,
      lastError: a.lastError ?? '',
      createdAt: a.createdAt,
      current: a.id === this.data.currentId,
      hasRefreshToken: !!refresh,
      tokenTail: access ? access.slice(-6) : '',
      ...this.#checkinView(a),
    };
  }

  /* ----------------------------- 写入 ----------------------------- */

  upsert({ id, label, accessToken, refreshToken, uid, domain, type, enterpriseId, authMethod, idSource, site, baseUrl, platform }) {
    if (!accessToken) throw new Error('accessToken 不能为空');
    const now = Date.now();
    let acc = id ? this.get(id) : null;

    if (!acc) {
      acc = {
        id: randomUUID(),
        label: (label || '').trim() || `账号 ${this.data.accounts.length + 1}`,
        createdAt: now,
        status: 'unknown',
      };
      this.data.accounts.push(acc);
    }
    if (label) acc.label = label.trim();
    if (uid !== undefined) acc.uid = uid;
    if (domain !== undefined) acc.domain = domain;
    if (type !== undefined) acc.type = type;
    if (enterpriseId !== undefined) acc.enterpriseId = enterpriseId;
    if (authMethod !== undefined) acc.authMethod = authMethod;
    if (idSource !== undefined) acc.idSource = idSource;
    // 站点信息只写不覆盖默认值：老账号没有 site 时视图仍回落 'cn'。
    if (site !== undefined) acc.site = site;
    if (baseUrl !== undefined) acc.baseUrl = baseUrl;
    if (platform !== undefined) acc.platform = platform;

    acc.accessTokenEnc = this.cipher.encrypt(accessToken);
    if (refreshToken) acc.refreshTokenEnc = this.cipher.encrypt(refreshToken);
    acc.updatedAt = now;
    acc.status = 'unknown';
    acc.lastError = '';

    const exp = jwtExp(accessToken);
    if (exp) acc.expiresAt = exp;
    else acc.expiresAt = null;

    if (!this.data.currentId) this.data.currentId = acc.id;
    this.#save();
    return this.#view(acc);
  }

  /** 用刷新接口返回的 auth 对象更新 token */
  applyAuth(id, auth) {
    const acc = this.get(id);
    if (!acc) throw new Error('账号不存在');
    if (auth.accessToken) acc.accessTokenEnc = this.cipher.encrypt(auth.accessToken);
    if (auth.refreshToken) acc.refreshTokenEnc = this.cipher.encrypt(auth.refreshToken);
    const now = Date.now();
    if (auth.expiresAt) acc.expiresAt = auth.expiresAt;
    else if (auth.expiresIn) acc.expiresAt = now + auth.expiresIn * 1000;
    else {
      const exp = jwtExp(auth.accessToken || '');
      if (exp) acc.expiresAt = exp;
    }
    if (auth.refreshExpiresAt) acc.refreshExpiresAt = auth.refreshExpiresAt;
    else if (auth.refreshExpiresIn) acc.refreshExpiresAt = now + auth.refreshExpiresIn * 1000;
    if (auth.domain) acc.domain = auth.domain;
    if (auth.type) acc.type = auth.type;
    if (auth.enterpriseId) acc.enterpriseId = auth.enterpriseId;
    acc.status = 'active';
    acc.lastError = '';
    acc.lastRefreshAt = now;
    this.#save();
    return this.#view(acc);
  }

  markOk(id) {
    const acc = this.get(id);
    if (!acc) return;
    acc.status = 'active';
    acc.lastOkAt = Date.now();
    acc.lastError = '';
    this.#save();
  }

  markExpired(id, reason) {
    const acc = this.get(id);
    if (!acc) return;
    acc.status = 'expired';
    acc.lastError = reason || '登录态已失效';
    this.#save();
  }

  markError(id, reason) {
    const acc = this.get(id);
    if (!acc) return;
    acc.lastError = reason || '调用失败';
    this.#save();
  }

  activate(id) {
    if (!this.get(id)) throw new Error('账号不存在');
    this.data.currentId = id;
    this.#save();
    return this.#view(this.get(id));
  }

  remove(id) {
    const i = this.data.accounts.findIndex((a) => a.id === id);
    if (i < 0) throw new Error('账号不存在');
    this.data.accounts.splice(i, 1);
    if (this.data.currentId === id) this.data.currentId = this.data.accounts[0]?.id ?? null;
    this.#save();
  }
}

/** 尽力从 JWT 里解析 exp（很多 access token 就是 JWT） */
export function jwtExp(token) {
  try {
    const parts = String(token).split('.');
    if (parts.length !== 3) return null;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8'));
    return typeof payload.exp === 'number' ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

/**
 * 今天的日期字符串 YYYY-MM-DD，固定按北京时间算。
 * 上游签到按服务端时区重置，机器跑在 UTC 容器里时用本地日期会错一天。
 */
export function todayStr() {
  return new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
}
