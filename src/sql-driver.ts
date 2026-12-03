/**
 * Lớp mỏng giữa `sql-runner` và thư viện `mssql`. Tách ra để test thay được
 * driver giả (CI không có SQL Server thật) mà không đụng logic ROLLBACK/COMMIT.
 */

import sql from 'mssql';

import type { ParsedConnection } from './connection-string-parse.js';

export type DriverConfig = {
  conn: ParsedConnection;
  encrypt: boolean;
  trustServerCertificate: boolean;
  readOnlyIntent: boolean;
  requestTimeoutMs: number;
};

export type DriverResult = { columns: string[]; rows: unknown[][]; rowsAffected: number; truncated?: boolean };

/** `maxRows`: đọc tối đa ngần ấy dòng của tập kết quả đầu, quá thì huỷ yêu cầu và báo `truncated`. */
export type QueryOptions = { maxRows?: number };

export interface DriverTx {
  query(text: string, params?: Record<string, string>, options?: QueryOptions): Promise<DriverResult>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

export interface DriverPool {
  begin(): Promise<DriverTx>;
  close(): Promise<void>;
}

export interface SqlDriver {
  connect(config: DriverConfig): Promise<DriverPool>;
}

const CONNECT_TIMEOUT_MS = 15_000;

/**
 * Đọc theo dòng (stream) và huỷ yêu cầu ngay khi tập kết quả đầu vượt `maxRows`, để máy chủ
 * thôi gửi thay vì đọc hết vào bộ nhớ rồi mới cắt. Giữ đúng `maxRows` dòng; `truncated` chỉ
 * bật khi thật sự còn dòng sau trần. Huỷ gửi tín hiệu ATTENTION cho câu đang chạy, giao dịch
 * bọc ngoài vẫn còn để runner ROLLBACK như thường.
 */
export function streamCapped(request: sql.Request, text: string, maxRows: number): Promise<DriverResult> {
  return new Promise((resolve, reject) => {
    let recordsets = 0;
    let columns: string[] = [];
    const rows: unknown[][] = [];
    let rowsAffected = 0;
    let truncated = false;
    let settled = false;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve({ columns, rows, rowsAffected, truncated });
    };
    request.stream = true;
    request.on('recordset', (meta: unknown) => {
      recordsets += 1;
      if (recordsets === 1) {
        const list = Array.isArray(meta) ? meta : Object.values(meta as Record<string, { name: string }>);
        columns = (list as Array<{ name: string }>).map((column) => column.name);
      }
    });
    request.on('row', (row: unknown[]) => {
      if (recordsets !== 1 || truncated) return;
      if (rows.length < maxRows) {
        rows.push(row);
        return;
      }
      truncated = true;
      request.cancel();
    });
    request.on('rowsaffected', (count: number) => {
      rowsAffected += count;
    });
    request.on('error', (error: { code?: string }) => {
      // Lỗi ECANCEL là do chính ta huỷ khi chạm trần: không phải lỗi của câu lệnh.
      finish(truncated && error?.code === 'ECANCEL' ? undefined : error);
    });
    request.on('done', () => finish());
    // Ở chế độ stream kết quả đi qua sự kiện; lời hứa (nếu có) chỉ lặp lại lỗi đã báo ở trên.
    Promise.resolve(request.query(text) as unknown).catch(() => undefined);
  });
}

export const mssqlDriver: SqlDriver = {
  async connect(config) {
    const { conn } = config;
    const pool = new sql.ConnectionPool({
      server: conn.server,
      port: conn.port,
      database: conn.database || undefined,
      user: conn.user,
      password: conn.password,
      connectionTimeout: CONNECT_TIMEOUT_MS,
      requestTimeout: config.requestTimeoutMs,
      arrayRowMode: true,
      pool: { max: 4, min: 0, idleTimeoutMillis: 60_000 },
      options: {
        instanceName: conn.instance,
        encrypt: config.encrypt,
        trustServerCertificate: config.trustServerCertificate,
        readOnlyIntent: config.readOnlyIntent,
      },
    });
    await pool.connect();
    return {
      async begin() {
        const transaction = new sql.Transaction(pool);
        await transaction.begin();
        return {
          async query(text, params, options) {
            const request = new sql.Request(transaction);
            request.arrayRowMode = true;
            for (const [name, value] of Object.entries(params ?? {})) request.input(name, value);
            if (options?.maxRows) return streamCapped(request, text, options.maxRows);
            const result = await request.query(text);
            // Kiểu của `mssql` không khai `columns` dù chế độ mảng có trả: cột đứng riêng
            // từng tập kết quả, ta chỉ lấy tập đầu.
            const meta = (result as unknown as { columns?: Array<Array<{ name: string }>> }).columns?.[0] ?? [];
            return {
              columns: meta.map((column) => column.name),
              rows: (result.recordset as unknown as unknown[][] | undefined) ?? [],
              rowsAffected: (result.rowsAffected ?? []).reduce((sum, n) => sum + n, 0),
            };
          },
          commit: () => transaction.commit(),
          rollback: () => transaction.rollback(),
        };
      },
      close: () => pool.close(),
    };
  },
};
