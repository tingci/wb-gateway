/**
 * 路径归一：全项目统一以「项目根」为锚点，不再依赖进程的工作目录。
 *
 * 为什么需要这个模块：
 *   `node server.mjs` 从哪个目录执行，`process.cwd()` 就是哪个目录。
 *   一旦把 `./data`、`.env`、`web/index.html` 这类路径交给 cwd 解析，
 *   换个目录启动就会变成"另一个空账号库"或"读不到配置"，迁移时极难排查。
 *   这里把锚点固定为模块自身的位置（lib/ 的上一级），与启动方式无关。
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

/** 项目根目录（绝对路径）。等价于 lib/ 的上一级。 */
export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 相对项目根拼路径：fromRoot('web', 'index.html') */
export function fromRoot(...parts) {
  return join(PROJECT_ROOT, ...parts);
}

/** 展开开头的 `~`；其余原样返回 */
export function expandHome(p) {
  const s = String(p ?? '');
  if (s === '~') return homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) return join(homedir(), s.slice(2));
  return s;
}

/**
 * 把用户给的路径转成绝对路径。
 *   - 绝对路径：原样（只做规范化）
 *   - `~/...`  ：展开到家目录
 *   - 相对路径：按 base 解析，默认项目根而不是 cwd
 */
export function resolveUserPath(p, base = PROJECT_ROOT) {
  const s = expandHome(p);
  return isAbsolute(s) ? resolve(s) : resolve(base, s);
}

/**
 * 极简 .env 解析：KEY=VALUE、`#` 注释、可选 `export ` 前缀、
 * 单/双引号包裹（双引号内解析 \n \r \t \\ \"）。
 * 不实现变量插值——配置项之间本就没有引用关系。
 */
function parseDotenv(text) {
  const out = {};
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).replace(/^export\s+/, '').trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();

    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.endsWith(quote) && value.length >= 2) {
      value = value.slice(1, -1);
      if (quote === '"') {
        value = value.replace(/\\([nrt"\\])/g, (_, c) => ({ n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\' }[c]));
      }
    } else {
      // 行内注释：`KEY=value  # 说明`（`#` 前必须有空白，避免截断含 # 的值）
      const hash = value.search(/\s#/);
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    out[key] = value;
  }
  return out;
}

/**
 * 加载 .env。默认读项目根的 .env，而不是 cwd 下的 .env。
 * 已存在的环境变量优先（override=false），与 `node --env-file` 的语义一致，
 * 这样命令行/PATH/进程管理器显式传入的值不会被文件覆盖。
 *
 * @returns {boolean} 文件存在并已加载为 true
 */
export function loadDotenv(file = fromRoot('.env'), { override = false } = {}) {
  const target = resolveUserPath(file);
  if (!existsSync(target)) return false;
  const vars = parseDotenv(readFileSync(target, 'utf-8'));
  for (const [k, v] of Object.entries(vars)) {
    if (!override && process.env[k] !== undefined) continue;
    process.env[k] = v;
  }
  return true;
}
