/**
 * Kho khoá truy cập: `<data>/keys.json`. Mỗi khoá gắn một danh sách mã kết nối và cờ
 * `canWrite`; quyền và nhật ký đều tính theo khoá.
 *
 * Chỉ lưu băm SHA-256 của khoá. Khoá thật chỉ trả về MỘT lần lúc tạo: mất thì tạo khoá mới.
 * Khoá có 32 byte ngẫu nhiên nên băm thẳng là đủ, không cần hàm băm chậm kiểu mật khẩu.
 *
 * Mỗi lời gọi MCP tra khoá lại từ kho trong bộ nhớ, nên xoá hay sửa khoá có tác dụng
 * ngay từ lời gọi kế tiếp.
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { ServiceError } from './service-error.js';

export const KEY_PREFIX = 'sqlsrvmcp_';

const CONNECTION_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;
/** Ghi `lastUsedAt` xuống đĩa thưa thôi: mỗi lời gọi một lần ghi tệp là thừa. */
const LAST_USED_PERSIST_MS = 60_000;

type StoredKey = {
  id: string;
  name: string;
  /** SHA-256 của khoá, dạng hex. */
  hash: string;
  connections: string[];
  canWrite: boolean;
  /** 4 ký tự cuối của khoá, để quản trị viên nhận ra khoá nào là khoá nào. */
  last4: string;
  createdAt: string;
  lastUsedAt?: string;
};

export type KeyView = Omit<StoredKey, 'hash'>;

export type KeyInput = { name?: unknown; connections?: unknown; canWrite?: unknown };

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest();

export class KeyStore {
  private readonly file: string;
  private items: Record<string, StoredKey> = {};
  private lastPersistAt = 0;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.file = path.join(dataDir, 'keys.json');
    if (existsSync(this.file)) {
      this.items = (JSON.parse(readFileSync(this.file, 'utf8')) as { keys: Record<string, StoredKey> }).keys;
    }
  }

  private persist(): void {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, keys: this.items }), { mode: 0o600 });
    renameSync(tmp, this.file);
    this.lastPersistAt = Date.now();
  }

  private toView({ hash: _hash, ...view }: StoredKey): KeyView {
    return { ...view, connections: [...view.connections] };
  }

  private validate(input: KeyInput, existing?: StoredKey): Pick<StoredKey, 'name' | 'connections' | 'canWrite'> {
    const name = input.name === undefined ? existing?.name : typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > 80) throw new ServiceError('Tên khoá phải có 1-80 ký tự.', 400);
    const connections = input.connections === undefined ? existing?.connections ?? [] : input.connections;
    if (!Array.isArray(connections) || !connections.every((id) => typeof id === 'string' && CONNECTION_ID_PATTERN.test(id))) {
      throw new ServiceError("'connections' phải là danh sách mã kết nối.", 400);
    }
    const canWrite = input.canWrite === undefined ? existing?.canWrite ?? false : input.canWrite;
    if (typeof canWrite !== 'boolean') throw new ServiceError("'canWrite' phải là true/false.", 400);
    return { name, connections: [...new Set(connections as string[])], canWrite };
  }

  list(): KeyView[] {
    return Object.values(this.items)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((item) => this.toView(item));
  }

  get(id: string): KeyView | undefined {
    const item = this.items[id];
    return item ? this.toView(item) : undefined;
  }

  /** Trả khoá thật đúng một lần; sau đó chỉ còn băm. */
  create(input: KeyInput): { key: KeyView; secret: string } {
    const fields = this.validate(input);
    const secret = `${KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
    const item: StoredKey = {
      id: randomUUID(),
      ...fields,
      hash: sha256(secret).toString('hex'),
      last4: secret.slice(-4),
      createdAt: new Date().toISOString(),
    };
    this.items[item.id] = item;
    this.persist();
    return { key: this.toView(item), secret };
  }

  update(id: string, input: KeyInput): KeyView {
    const existing = this.items[id];
    if (!existing) throw new ServiceError('Không có khoá này.', 404);
    this.items[id] = { ...existing, ...this.validate(input, existing) };
    this.persist();
    return this.toView(this.items[id]);
  }

  remove(id: string): boolean {
    if (!this.items[id]) return false;
    delete this.items[id];
    this.persist();
    return true;
  }

  /** Bỏ một kết nối khỏi mọi khoá (khi xoá kết nối), để tạo lại cùng mã không tự mở lại quyền cũ. */
  forgetConnection(connectionId: string): void {
    let changed = false;
    for (const item of Object.values(this.items)) {
      if (item.connections.includes(connectionId)) {
        item.connections = item.connections.filter((id) => id !== connectionId);
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  /**
   * Tra khoá từ chuỗi người gọi gửi lên. So băm bằng `timingSafeEqual` và đi hết danh
   * sách dù đã thấy, để thời gian trả lời không lộ khoá nào khớp.
   */
  authenticate(secret: string): KeyView | undefined {
    if (!secret.startsWith(KEY_PREFIX)) return undefined;
    const given = sha256(secret);
    let found: StoredKey | undefined;
    for (const item of Object.values(this.items)) {
      if (timingSafeEqual(given, Buffer.from(item.hash, 'hex'))) found = item;
    }
    if (!found) return undefined;
    const now = new Date();
    found.lastUsedAt = now.toISOString();
    if (now.getTime() - this.lastPersistAt > LAST_USED_PERSIST_MS) this.persist();
    return this.toView(found);
  }
}
