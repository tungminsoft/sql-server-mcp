/**
 * Nhật ký kiểm tra: mỗi lần chạy SQL ghi một dòng JSON vào
 * `<data>/audit-YYYY-MM.jsonl`, kèm câu SQL đầy đủ và khoá đã ra lệnh.
 *
 * Người ra lệnh là KHOÁ chứ không phải người: app gọi tới không gửi tên người/phiên,
 * cấp khoá theo người hay theo nhóm là việc của quản trị viên.
 *
 * Ghi hỏng chỉ in ra stderr, không làm hỏng lệnh đã chạy xong: lệnh ghi đã COMMIT
 * rồi mà báo lỗi vì không ghi được nhật ký sẽ khiến trợ lý chạy lại lần hai.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import path from 'node:path';

/** `key` = lời gọi MCP bằng một khoá; `admin` = thao tác ở trang quản trị. */
export type Actor = { kind: 'key'; keyId: string; keyName: string } | { kind: 'admin' };

export const ADMIN_ACTOR: Actor = { kind: 'admin' };

export type AuditEntry = {
  connection: string;
  tool: 'query' | 'execute' | 'schema' | 'test' | 'put' | 'delete';
  actor: Actor;
  sql?: string;
  /** Chỉ ở put/delete: TÊN các trường đã đổi, TUYỆT ĐỐI không ghi chuỗi kết nối. */
  changed?: string[];
  rows?: number;
  rowsAffected?: number;
  ms: number;
  error?: string;
  /** Câu lệnh tự đóng giao dịch nên ROLLBACK không huỷ được: thay đổi có thể đã ghi. */
  escaped?: boolean;
  /** ROLLBACK cuối lệnh thất bại (không nuốt im). */
  rollbackError?: string;
};

export type AuditLog = { write(entry: AuditEntry): Promise<void> };

export type AuditFilter = { connection?: string; keyId?: string };

export const AUDIT_PAGE_LIMIT = 200;

/**
 * Các dòng nhật ký mới nhất (mới trước), lọc theo kết nối và/hoặc khoá. Đọc lùi từ tệp tháng
 * mới nhất; dòng hỏng (ghi dở lúc tắt máy) bị bỏ qua.
 */
export function readRecentAudit(dataDir: string, filter: AuditFilter = {}, limit = AUDIT_PAGE_LIMIT): Array<AuditEntry & { at: string }> {
  const files = existsSync(dataDir)
    ? readdirSync(dataDir).filter((name) => /^audit-\d{4}-\d{2}\.jsonl$/.test(name)).sort().reverse()
    : [];
  const found: Array<AuditEntry & { at: string }> = [];
  for (const name of files) {
    const lines = readFileSync(path.join(dataDir, name), 'utf8').split('\n');
    for (let i = lines.length - 1; i >= 0 && found.length < limit; i -= 1) {
      if (!lines[i].trim()) continue;
      let entry: AuditEntry & { at: string };
      try {
        entry = JSON.parse(lines[i]) as AuditEntry & { at: string };
      } catch {
        continue;
      }
      if (filter.connection && entry.connection !== filter.connection) continue;
      if (filter.keyId && (entry.actor?.kind !== 'key' || entry.actor.keyId !== filter.keyId)) continue;
      found.push(entry);
    }
    if (found.length >= limit) break;
  }
  return found;
}

export function createAuditLog(dataDir: string): AuditLog {
  return {
    async write(entry) {
      const now = new Date();
      const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
      try {
        await appendFile(
          path.join(dataDir, `audit-${month}.jsonl`),
          `${JSON.stringify({ at: now.toISOString(), ...entry })}\n`,
          { mode: 0o600 },
        );
      } catch (error) {
        console.error('[sql-server-mcp] không ghi được nhật ký kiểm tra:', error instanceof Error ? error.message : error);
      }
    },
  };
}
