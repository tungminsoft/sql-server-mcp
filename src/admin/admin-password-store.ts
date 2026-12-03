/**
 * Mật khẩu quản trị: băm scrypt trong `<data>/admin.json`. Chưa có tệp = chưa đặt mật khẩu,
 * trang quản trị hiện màn tạo mật khẩu. `reset-admin` chỉ xoá tệp này.
 */

import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import { ServiceError } from '../service-error.js';

const scryptAsync = promisify(scrypt) as (password: string, salt: Buffer, keylen: number, options: { N: number; r: number; p: number }) => Promise<Buffer>;

const PARAMS = { N: 16384, r: 8, p: 1 };
const KEY_LENGTH = 64;
export const MIN_PASSWORD_LENGTH = 8;

type Stored = { version: 1; salt: string; hash: string; N: number; r: number; p: number };

export class AdminPasswordStore {
  private readonly file: string;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'admin.json');
  }

  isSet(): boolean {
    return existsSync(this.file);
  }

  async set(password: unknown): Promise<void> {
    if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH || password.length > 200) {
      throw new ServiceError(`Mật khẩu phải có ${MIN_PASSWORD_LENGTH}-200 ký tự.`, 400);
    }
    const salt = randomBytes(16);
    const hash = await scryptAsync(password, salt, KEY_LENGTH, PARAMS);
    const stored: Stored = { version: 1, salt: salt.toString('hex'), hash: hash.toString('hex'), ...PARAMS };
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(stored), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  async verify(password: unknown): Promise<boolean> {
    if (typeof password !== 'string' || !this.isSet()) return false;
    const stored = JSON.parse(readFileSync(this.file, 'utf8')) as Stored;
    const want = Buffer.from(stored.hash, 'hex');
    const got = await scryptAsync(password.slice(0, 200), Buffer.from(stored.salt, 'hex'), want.length, {
      N: stored.N,
      r: stored.r,
      p: stored.p,
    });
    return timingSafeEqual(got, want);
  }

  /** Lệnh `reset-admin`: lần mở trang kế tiếp sẽ tạo mật khẩu mới. */
  reset(): boolean {
    if (!this.isSet()) return false;
    rmSync(this.file);
    return true;
  }
}
