/**
 * `sql-server-mcp import-gateway <thư mục cổng cũ>`: chuyển kết nối từ cổng SQL cũ
 * (`sql-gateway`, cùng định dạng `connections.json` + `key` AES-256-GCM) sang kho này.
 *
 * - Thư mục cũ chỉ được ĐỌC, không ghi gì vào đó.
 * - Cổng cũ lưu chuỗi đã tách (và đã giải mọi dạng mã hoá riêng lúc nhập), nên ở đây chỉ
 *   giải AES bằng khoá cũ rồi mã hoá lại bằng khoá mới.
 * - Mã đã có trong kho mới thì bỏ qua: chạy lại lệnh an toàn, không ghi đè chỉnh sửa mới.
 * - Không in chuỗi, mật khẩu hay khoá: kết quả chỉ có mã kết nối và số lượng.
 */

import { createDecipheriv } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

import type { ParsedConnection } from './connection-string-parse.js';
import type { ConnectionMode, ConnectionStore } from './connection-store.js';

export type ImportReport = {
  total: number;
  imported: string[];
  /** Mã đã có trong kho mới. */
  skipped: string[];
  /** Không giải/đọc được: phải nhập lại chuỗi ở trang quản trị. */
  failed: string[];
};

type OldConnection = {
  id?: unknown;
  name?: unknown;
  mode?: unknown;
  readString?: unknown;
  writeString?: unknown;
  encrypt?: unknown;
  trustServerCertificate?: unknown;
  updatedAt?: unknown;
};

function decryptOld(key: Buffer, packed: string): ParsedConnection {
  const [iv, tag, body] = packed.split('.').map((part) => Buffer.from(part, 'base64'));
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const value = JSON.parse(Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8')) as Record<string, unknown>;
  const isText = (field: string) => typeof value[field] === 'string';
  if (!value || !isText('server') || !value.server || !isText('database') || !isText('user') || !isText('password')) {
    throw new Error('sai cấu trúc');
  }
  if (value.port !== undefined && typeof value.port !== 'number') throw new Error('sai cấu trúc');
  if (value.instance !== undefined && !isText('instance')) throw new Error('sai cấu trúc');
  return {
    server: value.server as string,
    ...(value.port !== undefined ? { port: value.port as number } : {}),
    ...(value.instance !== undefined ? { instance: value.instance as string } : {}),
    database: value.database as string,
    user: value.user as string,
    password: value.password as string,
  };
}

export function importGateway(oldDir: string, newDataDir: string, store: ConnectionStore): ImportReport {
  const keyFile = path.join(oldDir, 'key');
  const file = path.join(oldDir, 'connections.json');
  if (!existsSync(file) || !existsSync(keyFile)) {
    throw new Error('Thư mục cổng cũ phải có cả connections.json và key.');
  }
  if (existsSync(newDataDir) && realpathSync(oldDir) === realpathSync(newDataDir)) {
    throw new Error('Thư mục cổng cũ trùng thư mục dữ liệu của sql-server-mcp.');
  }
  const key = readFileSync(keyFile);
  if (key.length !== 32) throw new Error('Tệp key của cổng cũ sai độ dài (cần 32 byte).');
  let connections: Record<string, OldConnection>;
  try {
    connections = (JSON.parse(readFileSync(file, 'utf8')) as { connections: Record<string, OldConnection> }).connections ?? {};
  } catch {
    throw new Error('connections.json của cổng cũ không đọc được.');
  }

  const report: ImportReport = { total: 0, imported: [], skipped: [], failed: [] };
  for (const [mapId, item] of Object.entries(connections)) {
    report.total += 1;
    const id = typeof item.id === 'string' ? item.id : mapId;
    if (store.has(id)) {
      report.skipped.push(id);
      continue;
    }
    try {
      if (typeof item.readString !== 'string') throw new Error('thiếu chuỗi đọc');
      const mode: ConnectionMode = item.mode === 'doc-ghi' ? 'doc-ghi' : 'chi-doc';
      store.importParsed({
        id,
        name: typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 80) : id,
        mode,
        read: decryptOld(key, item.readString),
        write: typeof item.writeString === 'string' && item.writeString ? decryptOld(key, item.writeString) : undefined,
        encrypt: typeof item.encrypt === 'boolean' ? item.encrypt : true,
        trustServerCertificate: typeof item.trustServerCertificate === 'boolean' ? item.trustServerCertificate : true,
        updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : undefined,
      });
      report.imported.push(id);
    } catch {
      // Câu lỗi gốc có thể chứa mảnh dữ liệu đã giải: chỉ giữ mã kết nối.
      report.failed.push(id);
    }
  }
  return report;
}

export function formatImportReport(report: ImportReport): string {
  const list = (ids: string[]) => (ids.length ? `: ${ids.join(', ')}` : '');
  return [
    `[sql-server-mcp] Kết nối trong cổng cũ: ${report.total}`,
    `  Đã nhập: ${report.imported.length}${list(report.imported)}`,
    `  Bỏ qua vì mã đã có: ${report.skipped.length}${list(report.skipped)}`,
    `  Không đọc được (nhập lại chuỗi ở trang quản trị): ${report.failed.length}${list(report.failed)}`,
  ].join('\n');
}
