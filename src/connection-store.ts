/**
 * Kho kết nối: mỗi chuỗi mã hoá AES-256-GCM trong
 * `<data>/connections.json`, khoá 32 byte ở `<data>/key` (mode 600).
 *
 * Không có hàm nào trả chuỗi ra ngoài tiến trình: `view()` chỉ có server/database;
 * `resolve()` chỉ cho `sql-runner` dùng để mở kết nối.
 *
 * PUT không bao giờ ghép mật khẩu cũ với host mới: chuỗi vắng thì giữ NGUYÊN chuỗi
 * cũ (chỉ đổi tên/mode/TLS), chuỗi có thì thay hẳn. Không có luật này, ai cầm
 * quyền quản trị chỉ cần trỏ host sang máy mình là hứng được mật khẩu qua bước đăng nhập.
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { ServiceError } from './service-error.js';
import { describeServer, parseConnectionInput, type ParsedConnection } from './connection-string-parse.js';

export type ConnectionMode = 'chi-doc' | 'doc-ghi';

type StoredConnection = {
  id: string;
  name: string;
  mode: ConnectionMode;
  readString: string;
  writeString?: string;
  encrypt: boolean;
  trustServerCertificate: boolean;
  updatedAt: string;
};

export type ConnectionView = {
  id: string;
  name: string;
  mode: ConnectionMode;
  hasWriteString: boolean;
  server: string;
  database: string;
  encrypt: boolean;
  trustServerCertificate: boolean;
  updatedAt: string;
};

export type ConnectionPutInput = {
  name?: unknown;
  mode?: unknown;
  readString?: unknown;
  /** `null` = xoá chuỗi ghi riêng; vắng = giữ. */
  writeString?: unknown;
  encrypt?: unknown;
  trustServerCertificate?: unknown;
};

export type ResolvedConnection = {
  id: string;
  mode: ConnectionMode;
  encrypt: boolean;
  trustServerCertificate: boolean;
  read: ParsedConnection;
  /** Vắng thì lệnh ghi dùng chuỗi đọc. */
  write?: ParsedConnection;
};

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;

function encryptText(key: Buffer, plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map((part) => part.toString('base64')).join('.');
}

function decryptText(key: Buffer, packed: string): string {
  try {
    const [iv, tag, body] = packed.split('.').map((part) => Buffer.from(part, 'base64'));
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
  } catch {
    throw new ServiceError('Không giải mã được chuỗi kết nối: tệp key trong thư mục dữ liệu không khớp. Khôi phục tệp key hoặc nhập lại chuỗi.', 500);
  }
}

export type DraftConnection = ResolvedConnection & {
  readSource: 'typed' | 'saved';
  /** Vắng = không có chuỗi ghi riêng (lệnh ghi dùng chuỗi đọc). */
  writeSource?: 'typed' | 'saved';
};

export class ConnectionStore {
  private readonly file: string;
  private readonly keyFile: string;
  private key: Buffer;
  private items: Record<string, StoredConnection> = {};

  constructor(private readonly dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.file = path.join(dataDir, 'connections.json');
    this.keyFile = path.join(dataDir, 'key');
    this.key = this.loadKey();
    if (existsSync(this.file)) {
      this.items = (JSON.parse(readFileSync(this.file, 'utf8')) as { connections: Record<string, StoredConnection> })
        .connections;
    }
  }

  /**
   * Tạo khoá chỉ khi chưa có dữ liệu nào. Có `connections.json` mà mất `key` thì
   * dừng hẳn: lặng lẽ sinh khoá mới là biến mọi chuỗi cũ thành rác không ai biết.
   */
  private loadKey(): Buffer {
    if (existsSync(this.keyFile)) {
      const key = readFileSync(this.keyFile);
      if (key.length !== 32) throw new ServiceError('Tệp key trong thư mục dữ liệu sai độ dài (cần 32 byte).', 500);
      return key;
    }
    if (existsSync(this.file)) {
      throw new ServiceError('Có connections.json nhưng thiếu tệp key: khôi phục tệp key từ bản sao lưu.', 500);
    }
    const key = randomBytes(32);
    writeFileSync(this.keyFile, key, { mode: 0o600 });
    return key;
  }

  private persist(): void {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, connections: this.items }), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  private parseStored(packed: string): ParsedConnection {
    return JSON.parse(decryptText(this.key, packed)) as ParsedConnection;
  }

  private toView(item: StoredConnection): ConnectionView {
    return {
      id: item.id,
      name: item.name,
      mode: item.mode,
      hasWriteString: Boolean(item.writeString),
      ...describeServer(this.parseStored(item.readString)),
      encrypt: item.encrypt,
      trustServerCertificate: item.trustServerCertificate,
      updatedAt: item.updatedAt,
    };
  }

  list(): ConnectionView[] {
    return Object.values(this.items)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((item) => this.toView(item));
  }

  view(id: string): ConnectionView | undefined {
    const item = this.items[id];
    return item ? this.toView(item) : undefined;
  }

  /** Chỉ cho `sql-runner`. */
  resolve(id: string): ResolvedConnection | undefined {
    const item = this.items[id];
    if (!item) return undefined;
    return {
      id,
      mode: item.mode,
      encrypt: item.encrypt,
      trustServerCertificate: item.trustServerCertificate,
      read: this.parseStored(item.readString),
      write: item.writeString ? this.parseStored(item.writeString) : undefined,
    };
  }

  /** Tên máy chủ, instance, database của cả chuỗi đọc lẫn ghi: những thứ phải che trong câu lỗi trả cho AI. */
  identifyingNames(id: string): string[] {
    const conn = this.resolve(id);
    if (!conn) return [];
    const names = [conn.read, conn.write].flatMap((part) => (part ? [part.server, part.instance, part.database] : []));
    return [...new Set(names.filter((name): name is string => Boolean(name)))];
  }

  /**
   * Dựng kết nối tạm để THỬ mà không lưu gì, từ ĐÚNG những gì đang hiện trên màn hình: chuỗi mới
   * nếu có gõ (không thì chuỗi đã lưu của `id`), cờ mã hoá/chứng chỉ và chế độ đọc/ghi. Chuỗi
   * đưa vào luôn là chuỗi nguyên nên không ghép được mật khẩu đã lưu với host mới; gõ chuỗi đọc
   * mới thì không mượn chuỗi ghi đã lưu (có thể trỏ host cũ). `readSource`/`writeSource` cho
   * màn hình biết thử bằng chuỗi nào.
   */
  resolveDraft(input: ConnectionPutInput & { id?: unknown }): DraftConnection {
    for (const flag of ['encrypt', 'trustServerCertificate'] as const) {
      if (input[flag] !== undefined && typeof input[flag] !== 'boolean') {
        throw new ServiceError(`'${flag}' phải là true/false.`, 400);
      }
    }
    if (input.mode !== undefined && input.mode !== 'chi-doc' && input.mode !== 'doc-ghi') {
      throw new ServiceError("'mode' phải là chi-doc hoặc doc-ghi.", 400);
    }
    const saved = typeof input.id === 'string' ? this.resolve(input.id) : undefined;
    const readRaw = typeof input.readString === 'string' && input.readString.trim() ? input.readString : undefined;
    const writeRaw = typeof input.writeString === 'string' && input.writeString.trim() ? input.writeString : undefined;
    if (!readRaw && !saved) throw new ServiceError('Cần nhập chuỗi kết nối đọc, hoặc chọn kết nối đã lưu.', 400);
    const parse = (raw: string) => {
      try {
        return parseConnectionInput(raw);
      } catch (error) {
        throw new ServiceError(error instanceof Error ? error.message : 'Chuỗi kết nối không hợp lệ.', 400);
      }
    };
    const savedWrite = !readRaw ? saved?.write : undefined;
    return {
      id: saved?.id ?? '(chưa lưu)',
      mode: (input.mode as ConnectionMode | undefined) ?? saved?.mode ?? 'chi-doc',
      encrypt: (input.encrypt as boolean | undefined) ?? saved?.encrypt ?? true,
      trustServerCertificate: (input.trustServerCertificate as boolean | undefined) ?? saved?.trustServerCertificate ?? true,
      read: readRaw ? parse(readRaw) : (saved as ResolvedConnection).read,
      write: writeRaw ? parse(writeRaw) : savedWrite,
      readSource: readRaw ? 'typed' : 'saved',
      writeSource: writeRaw ? 'typed' : savedWrite ? 'saved' : undefined,
    };
  }

  put(id: string, input: ConnectionPutInput): ConnectionView {
    if (!ID_PATTERN.test(id)) {
      throw new ServiceError('Mã kết nối chỉ gồm chữ thường, số, "-" và "_" (tối đa 48 ký tự).', 400);
    }
    const existing = this.items[id];
    const name = typeof input.name === 'string' ? input.name.trim() : (existing?.name ?? '');
    if (!name || name.length > 80) throw new ServiceError('Tên kết nối phải có 1-80 ký tự.', 400);
    const mode = input.mode === undefined ? (existing?.mode ?? 'chi-doc') : input.mode;
    if (mode !== 'chi-doc' && mode !== 'doc-ghi') throw new ServiceError("'mode' phải là chi-doc hoặc doc-ghi.", 400);
    for (const flag of ['encrypt', 'trustServerCertificate'] as const) {
      if (input[flag] !== undefined && typeof input[flag] !== 'boolean') {
        throw new ServiceError(`'${flag}' phải là true/false.`, 400);
      }
    }

    const readRaw = typeof input.readString === 'string' && input.readString.trim() ? input.readString : undefined;
    if (input.readString !== undefined && input.readString !== null && typeof input.readString !== 'string') {
      throw new ServiceError("'readString' phải là chuỗi.", 400);
    }
    if (!readRaw && !existing) throw new ServiceError('Kết nối mới phải có chuỗi đọc.', 400);

    let writeString = existing?.writeString;
    if (input.writeString === null) {
      writeString = undefined;
    } else if (typeof input.writeString === 'string' && input.writeString.trim()) {
      writeString = this.sealInput(input.writeString);
    }

    const next: StoredConnection = {
      id,
      name,
      mode,
      readString: readRaw ? this.sealInput(readRaw) : (existing as StoredConnection).readString,
      writeString,
      encrypt: (input.encrypt as boolean | undefined) ?? existing?.encrypt ?? true,
      trustServerCertificate: (input.trustServerCertificate as boolean | undefined) ?? existing?.trustServerCertificate ?? true,
      updatedAt: new Date().toISOString(),
    };
    this.items[id] = next;
    this.persist();
    return this.toView(next);
  }

  /** Parse trước khi mã hoá: chuỗi hỏng bị từ chối ở cửa, không nằm chờ nổ lúc chạy. */
  private sealInput(raw: string): string {
    try {
      return encryptText(this.key, JSON.stringify(parseConnectionInput(raw)));
    } catch (error) {
      throw new ServiceError(error instanceof Error ? error.message : 'Chuỗi kết nối không hợp lệ.', 400);
    }
  }

  has(id: string): boolean {
    return Boolean(this.items[id]);
  }

  /**
   * Chỉ cho `import-gateway`: nhận kết nối đã tách sẵn (giải từ kho cổng cũ), mã hoá bằng
   * khoá của kho này. Không ghi đè: mã đã có thì người gọi tự bỏ qua trước.
   */
  importParsed(item: {
    id: string;
    name: string;
    mode: ConnectionMode;
    read: ParsedConnection;
    write?: ParsedConnection;
    encrypt: boolean;
    trustServerCertificate: boolean;
    updatedAt?: string;
  }): void {
    if (!ID_PATTERN.test(item.id)) throw new ServiceError(`Mã kết nối không hợp lệ.`, 400);
    if (this.items[item.id]) throw new ServiceError('Mã kết nối đã có.', 409);
    this.items[item.id] = {
      id: item.id,
      name: item.name,
      mode: item.mode,
      readString: encryptText(this.key, JSON.stringify(item.read)),
      writeString: item.write ? encryptText(this.key, JSON.stringify(item.write)) : undefined,
      encrypt: item.encrypt,
      trustServerCertificate: item.trustServerCertificate,
      updatedAt: item.updatedAt ?? new Date().toISOString(),
    };
    this.persist();
  }

  remove(id: string): boolean {
    if (!this.items[id]) return false;
    delete this.items[id];
    this.persist();
    return true;
  }
}
