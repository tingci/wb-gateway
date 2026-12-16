/**
 * 临时文件上传：uguu.se + 按内容 hash 的内存缓存
 *
 * 上游只有两个动作（没有查询、没有删除）：
 *   POST https://uguu.se/upload?output=json     multipart/form-data，字段名 files[]
 *   → { success, files: [{ hash, filename, mimetype, url, size, dupe }], errors: [] }
 *   以及之后的 HEAD <url> 用来判断文件还在不在。
 *
 * 三个必须记住的事实（官方首页 + 实测）：
 *   1. 单文件上限 128 MiB，官方保留 **3 小时**，响应体里**不带**过期时间；
 *   2. 没有删除接口：本地删记录只是从列表里拿掉，远端文件仍然活到自然过期；
 *   3. 上传即公开：任何拿到 URL 的人都能访问，不能用来传敏感文件。
 *
 * 缓存设计（v2.5.12 起）：
 *   - 以 **SHA-256** 为内容主键，MD5 作为兼容索引（客户端手里可能只有 MD5）；
 *   - 同一份内容重复上传时，只要缓存记录未过期且大小一致，直接复用线上地址，
 *     **不再请求 uguu**；这正是「同一张图反复发」最常见的场景；
 *   - 记录只存内存：进程重启即清空——临时地址本来就是一次性的，落盘只会留下
 *     一批已经失效、却又显得「还在库里」的链接；
 *   - 淘汰按 LRU（lastAccessAt），而不是单纯按上传时间：刚被复用过的记录更值得留。
 */

import { createHash } from 'node:crypto';

const MINUTE = 60_000;

/** 上传相关的可预期错误：带上 HTTP 状态，服务端 catch 里直接透出 */
export class UploadError extends Error {
  constructor(message, { status = 502, code = '' } = {}) {
    super(message);
    this.name = 'UploadError';
    this.status = status;
    if (code) this.code = code;
  }
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/** 只保留同站点地址：响应体里的 url 必须和配置的接口同域，避免被上游牵着去访问内网 */
function sameSite(host, apiHost) {
  if (!host || !apiHost) return false;
  if (host === apiHost) return true;
  return host.endsWith(`.${apiHost}`) || apiHost.endsWith(`.${host}`);
}

export function hashBuffer(buffer, algorithm = 'sha256') {
  return createHash(algorithm).update(buffer).digest('hex');
}

/**
 * 归一化 hash 查询串。
 * 接受：sha256:<64hex> / md5:<32hex> / 裸 64hex（按 SHA-256 解释）/ 裸 32hex（按 MD5 解释）。
 * 返回 null 表示格式不合法。
 */
export function parseHashQuery(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  const m = s.match(/^(sha256|md5):([0-9a-f]+)$/);
  // 前缀必须配对应长度，否则 sha256:abc 会被当成「格式合法但查不到」，掩盖参数错误
  if (m && m[2].length === (m[1] === 'sha256' ? 64 : 32)) return { algorithm: m[1], value: m[2] };
  if (/^[0-9a-f]{64}$/.test(s)) return { algorithm: 'sha256', value: s };
  if (/^[0-9a-f]{32}$/.test(s)) return { algorithm: 'md5', value: s };
  return null;
}

/* ------------------------------ 内存记录库 ------------------------------ */

/**
 * @param {object} opts
 * @param {number} opts.ttlMs        记录存活时长（默认 3 小时，与 uguu 官方一致）
 * @param {number} opts.maxRecords   最多保留多少条；超出按 LRU 淘汰
 * @param {number} opts.reuseMinMs   命中缓存要求的最小剩余有效期：只剩几秒的地址不值得复用，
 *                                   小于该值时按未命中处理并重新上传（0 = 关闭）
 * @param {object} [opts.logger]
 */
export function createUploadStore({
  ttlMs = 180 * MINUTE,
  maxRecords = 200,
  reuseMinMs = 60_000,
  logger = null,
} = {}) {
  /** @type {Map<string, object>} 记录 id → 原始记录 */
  const byId = new Map();
  /** @type {Map<string, string>} SHA-256 → 记录 id（内容主键） */
  const bySha256 = new Map();
  /** @type {Map<string, string>} MD5 → 记录 id（兼容索引） */
  const byMd5 = new Map();
  let collisions = 0;
  /**
   * 访问序号：LRU 的排序键。
   * 不用墙上时钟——同一毫秒内连续上传/命中时时间戳会打平，排序退化成插入顺序，
   * 淘汰结果不可预测。单调递增的序号既稳定又不受系统时间调整影响。
   */
  let accessSeq = 0;

  const view = (r, now) => ({
    ...r,
    expiresInSec: Math.max(0, Math.round((r.expiresAt - now) / 1000)),
    expired: r.expiresAt <= now,
  });

  function unindex(r) {
    if (r.sha256 && bySha256.get(r.sha256) === r.id) bySha256.delete(r.sha256);
    if (r.md5 && byMd5.get(r.md5) === r.id) byMd5.delete(r.md5);
  }

  /** 唯一的删除入口：保证 byId / bySha256 / byMd5 三张表一起动 */
  function drop(id) {
    const r = byId.get(id);
    if (!r) return false;
    byId.delete(id);
    unindex(r);
    return true;
  }

  const purge = (now = Date.now()) => {
    let removed = 0;
    for (const [id, r] of byId) {
      if (r.expiresAt <= now) {
        drop(id);
        removed++;
      }
    }
    if (removed && logger) logger.info(`临时上传：清理 ${removed} 条过期记录（剩余 ${byId.size} 条）`);
    return removed;
  };

  /** LRU 淘汰：最近没被复用的先走 */
  function evict(now = Date.now()) {
    if (byId.size <= maxRecords) return 0;
    const oldest = [...byId.values()].sort((a, b) => (a.accessSeq || 0) - (b.accessSeq || 0));
    let removed = 0;
    while (byId.size > maxRecords && oldest.length) {
      drop(oldest.shift().id);
      removed++;
    }
    if (removed && logger) {
      logger.warn(`临时上传：记录超过 ${maxRecords} 条，按 LRU 淘汰 ${removed} 条（当前 ${byId.size} 条）`);
    }
    return removed;
  }

  return {
    ttlMs,
    maxRecords,
    reuseMinMs,
    get size() {
      return byId.size;
    },
    /** 理论上的 SHA-256 碰撞次数；正常永远是 0 */
    get collisions() {
      return collisions;
    },

    purge,

    /**
     * 新增一条上传记录。
     * 同 hash + 同 size 视为「同内容重传」：旧记录被新记录取代（旧 URL 通常即将过期）。
     * 同 hash + 不同 size 属于哈希碰撞：旧记录保留在列表里，哈希索引让给新记录，
     * 并记一次 collisions —— 这样既不破坏旧链接，也不会让新内容命中错误地址。
     */
    add({ url, name, sha256, md5, size, mimetype, storedName, uguuHash, dupe } = {}, now = Date.now()) {
      purge(now);
      if (!sha256) throw new Error('uploads.add: sha256 不能为空');

      const prevId = bySha256.get(sha256);
      const prev = prevId ? byId.get(prevId) : null;
      if (prev) {
        if (prev.size === Number(size)) {
          drop(prev.id);
        } else {
          collisions++;
          bySha256.delete(sha256);
          logger?.warn(
            `临时上传：SHA-256 相同但大小不同（旧 ${prev.size} B / 新 ${size} B），按哈希碰撞处理，哈希索引指向新记录`,
          );
        }
      }

      const record = {
        id: `up_${now.toString(36)}${Math.random().toString(36).slice(2, 8)}`,
        // 内容指纹：sha256 是主键，md5 只做兼容查询
        sha256,
        md5: String(md5 || ''),
        url: String(url || ''),
        // 原始文件名只用于展示；uguu 会把落盘名换成随机串
        name: String(name || storedName || 'file').slice(0, 200),
        storedName: String(storedName || '').slice(0, 200),
        size: Number(size) || 0,
        mimetype: String(mimetype || ''),
        // uguu 自己算的 hash，和内容 SHA-256 不是一回事，单独存放避免混淆
        uguuHash: String(uguuHash || ''),
        dupe: !!dupe,
        uploadedAt: now,
        expiresAt: now + ttlMs,
        // 缓存观测：被复用几次、最后一次被谁用
        hits: 0,
        lastAccessAt: now,
        accessSeq: ++accessSeq,
      };
      byId.set(record.id, record);
      bySha256.set(sha256, record.id);
      if (record.md5) byMd5.set(record.md5, record.id);

      evict(now);
      return view(record, now);
    },

    /**
     * 缓存查询。返回 { hit, record?, reason }。
     * reason：miss（没记录）| expired（已过期，顺手清掉）| collision（hash 同但大小不同）
     *        | expiring（未过期但剩余不足 reuseMinMs，建议重新上传）
     *
     * 命中会更新 hits / lastAccessAt，供 LRU 与观测使用。
     */
    lookup({ sha256, md5, size, touch = true } = {}, now = Date.now()) {
      let id = null;
      if (sha256 && bySha256.has(sha256)) id = bySha256.get(sha256);
      else if (md5 && byMd5.has(md5)) id = byMd5.get(md5);
      if (!id) return { hit: false, reason: 'miss' };

      const r = byId.get(id);
      if (!r) {
        // 索引与主表不一致时的兜底：把脏索引擦掉
        if (sha256) bySha256.delete(sha256);
        if (md5) byMd5.delete(md5);
        return { hit: false, reason: 'miss' };
      }

      if (r.expiresAt <= now) {
        drop(id);
        return { hit: false, reason: 'expired' };
      }
      // 已知大小就核对：SHA-256 相同而大小不同 = 碰撞（实际上不可能，但不能盲信）
      if (Number.isFinite(size) && size >= 0 && r.size !== size) {
        return { hit: false, reason: 'collision' };
      }
      if (reuseMinMs > 0 && r.expiresAt - now < reuseMinMs) {
        return { hit: false, reason: 'expiring', record: view(r, now) };
      }

      if (touch) {
        r.hits += 1;
        r.lastAccessAt = now;
        r.accessSeq = ++accessSeq;
      }
      return { hit: true, record: view(r, now) };
    },

    /** 列表：先清过期，再按上传时间倒序 */
    list(now = Date.now()) {
      purge(now);
      return [...byId.values()].sort((a, b) => b.uploadedAt - a.uploadedAt).map((r) => view(r, now));
    },

    get(id, now = Date.now()) {
      purge(now);
      const r = byId.get(id);
      return r ? view(r, now) : null;
    },

    remove(id) {
      return drop(id);
    },

    clear() {
      const n = byId.size;
      byId.clear();
      bySha256.clear();
      byMd5.clear();
      return n;
    },
  };
}

/* ------------------------------ uguu 客户端 ------------------------------ */

/**
 * @param {object} opts
 * @param {string} [opts.apiUrl]   默认 https://uguu.se/upload
 * @param {number} [opts.timeoutMs]
 * @param {object} [opts.logger]
 * @param {Function} [opts.fetchImpl] 便于测试注入
 */
export function createUguuClient({
  apiUrl = 'https://uguu.se/upload',
  timeoutMs = 120_000,
  logger = null,
  fetchImpl = fetch,
} = {}) {
  const endpoint = `${apiUrl}${apiUrl.includes('?') ? '&' : '?'}output=json`;
  const apiHost = (() => {
    try {
      return new URL(endpoint).hostname;
    } catch {
      return '';
    }
  })();

  /** 单次请求：把入参转成 multipart，交回原始响应供上层判定 */
  async function postOnce(files, signal) {
    const form = new FormData();
    for (const f of files) {
      const blob = new Blob([f.buffer], { type: f.type || 'application/octet-stream' });
      form.append('files[]', blob, f.name || 'file');
    }
    const res = await fetchImpl(endpoint, { method: 'POST', body: form, signal });
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      // 反代/维护页可能返回 HTML，保持 data=null 由上层报错
    }
    return { res, data, text };
  }

  const toUploadError = (e) => {
    if (e instanceof UploadError) return e;
    const name = e?.name || '';
    if (name === 'TimeoutError' || name === 'AbortError') {
      return new UploadError(`连接 uguu 超时（${Math.round(timeoutMs / 1000)} 秒）`, { status: 504, code: 'TIMEOUT' });
    }
    const netCode = e?.cause?.code || e?.cause?.errors?.[0]?.code || e?.code || '';
    if (netCode) {
      return new UploadError(`无法连接 uguu（${netCode}）：请确认本机可以直连外网，或检查代理设置`, {
        status: 502,
        code: 'NETWORK',
      });
    }
    return new UploadError(`上传到 uguu 失败：${e?.message || e}`, { status: 502, code: 'NETWORK' });
  };

  return {
    endpoint,
    apiHost,

    /**
     * 批量上传。返回 { files:[{name,url,...}], errors:[{name,message}], elapsedMs }
     * 文件名按请求顺序回填：uguu 的响应 files[] 与请求 files[] 一一对应。
     *
     * @param {Array<{name:string,type:string,buffer:Buffer}>} files
     */
    async upload(files) {
      if (!files?.length) throw new UploadError('没有收到文件', { status: 400, code: 'NO_FILE' });
      const started = Date.now();
      let lastError = null;

      // uguu 偶发 500（"Failed to move file to destination"）实测会连续命中两次，
      // 因此给到 3 次机会，退避 800ms → 1600ms；4xx 一律不重试。
      const MAX_ATTEMPTS = 3;

      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        try {
          const { res, data, text } = await postOnce(files, AbortSignal.timeout(timeoutMs));

          if (!data) {
            const snippet = String(text || '').replace(/\s+/g, ' ').slice(0, 120);
            throw new UploadError(`uguu 返回了非 JSON 响应（HTTP ${res.status}）${snippet ? `：${snippet}` : ''}`, {
              status: 502,
              code: 'BAD_RESPONSE',
            });
          }

          if (!res.ok || data.success === false) {
            const code = Number(data.errorcode) || res.status;
            const message = data.description || `HTTP ${res.status}`;
            const err = new UploadError(`uguu 上传失败（${code}）：${message}`, {
              status: res.status === 413 || code === 413 ? 413 : 502,
              code: String(code),
            });
            // 5xx 多为上游临时故障（实测偶发 "Failed to move file to destination"）
            if (attempt < MAX_ATTEMPTS && (res.status >= 500 || code >= 500)) {
              lastError = err;
              logger?.warn(`uguu 第 ${attempt} 次上传失败（${code}），准备第 ${attempt + 1} 次`);
              await delay(800 * attempt);
              continue;
            }
            throw err;
          }

          const raw = Array.isArray(data.files) ? data.files : [];
          const errors = [];
          const mapped = [];

          raw.forEach((f, i) => {
            const url = String(f.url || '');
            const host = (() => {
              try {
                return new URL(url).hostname;
              } catch {
                return '';
              }
            })();
            // 只接受 http(s) 且与接口同域的地址；否则宁可不记，也不把可疑地址回给前端
            const protoOk = /^https?:\/\//i.test(url);
            if (!protoOk || !sameSite(host, apiHost)) {
              errors.push({ name: files[i]?.name || f.filename || '文件', message: 'uguu 返回的地址不合法' });
              return;
            }
            mapped.push({
              name: files[i]?.name || String(f.filename || 'file'),
              url,
              storedName: String(f.filename || ''),
              size: Number(f.size) || files[i]?.buffer?.length || 0,
              mimetype: String(f.mimetype || files[i]?.type || ''),
              // uguu 自己的 hash，不等于内容 SHA-256
              uguuHash: String(f.hash || ''),
              dupe: !!f.dupe,
            });
          });

          if (!mapped.length) throw new UploadError('uguu 没有返回可用的文件地址', { status: 502, code: 'EMPTY_RESULT' });

          if (Array.isArray(data.errors)) {
            for (const e of data.errors) {
              if (typeof e === 'string') errors.push({ name: '', message: e });
              else if (e && typeof e === 'object') {
                errors.push({
                  name: e.name || e.filename || '',
                  message: e.message || e.description || JSON.stringify(e),
                });
              }
            }
          }

          return { files: mapped, errors, elapsedMs: Date.now() - started };
        } catch (e) {
          const err = toUploadError(e);
          const transient = err.code === 'TIMEOUT' || err.code === 'NETWORK';
          if (attempt < MAX_ATTEMPTS && transient) {
            lastError = err;
            logger?.warn(`uguu 第 ${attempt} 次上传失败（${err.code}），准备第 ${attempt + 1} 次`);
            await delay(800 * attempt);
            continue;
          }
          throw err;
        }
      }

      throw lastError || new UploadError('上传失败');
    },
  };
}
