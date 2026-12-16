/**
 * 本地凭据加密：AES-256-GCM，密钥落在 data/secret.key（权限 0600）
 *
 * 说明：这是"防误读/防误传"级别的保护，不是防本机攻破——密钥与密文同机，
 * 管理员权限者仍可解密。若需要更强隔离，应改用系统凭据库（DPAPI/Keychain）。
 */

import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

const PREFIX = 'v1';

export function createCipher(dataDir) {
  const keyPath = join(dataDir, 'secret.key');
  mkdirSync(dataDir, { recursive: true });

  let key;
  if (existsSync(keyPath)) {
    key = readFileSync(keyPath);
  } else {
    key = randomBytes(32);
    writeFileSync(keyPath, key, { mode: 0o600 });
    try { chmodSync(keyPath, 0o600); } catch {}
  }
  if (key.length !== 32) throw new Error(`${keyPath} 不是 32 字节密钥，请删除后重启以重新生成`);

  return {
    encrypt(plain) {
      if (plain === undefined || plain === null || plain === '') return '';
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const ct = Buffer.concat([cipher.update(String(plain), 'utf-8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return [PREFIX, iv.toString('base64'), tag.toString('base64'), ct.toString('base64')].join(':');
    },
    decrypt(blob) {
      if (!blob) return '';
      const parts = String(blob).split(':');
      if (parts.length !== 4 || parts[0] !== PREFIX) return '';
      try {
        const [, ivB64, tagB64, ctB64] = parts;
        const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
        decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
        return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()]).toString('utf-8');
      } catch {
        return '';
      }
    },
  };
}
