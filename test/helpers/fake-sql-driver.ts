// Driver giả ghi lại mọi lời gọi để kiểm ROLLBACK/COMMIT (CI không có SQL Server thật).
import type { DriverConfig, DriverResult, QueryOptions, SqlDriver } from '../../src/sql-driver.js';

export const PASSWORD = 'MatKhau-Bi-Mat;123';
export const ADO = `Server=tcp:db.vi-du.test\\SQL16,1444;Database=KT;User Id=sa_doc;Password='${PASSWORD}';`;

export function makeFakeDriver() {
  const log: string[] = [];
  const configs: DriverConfig[] = [];
  /** Tuỳ chọn của từng câu người dùng, và số dòng driver giả đã "đọc" cho câu đó. */
  const queryOptions: QueryOptions[] = [];
  const streamedRows: number[] = [];
  let failNext = false;
  let trancount = 1;
  let failRollback = false;
  let fail266Next = false;
  let connectHook: (() => Promise<void>) | null = null;
  /** Kết quả trả cho câu của người dùng; mặc định 3 dòng có ngày và bigint. */
  let result: DriverResult = { columns: ['a'], rows: [[1], [new Date('2026-01-02T03:04:05Z')], [10n]], rowsAffected: 3 };
  const driver: SqlDriver = {
    async connect(config) {
      configs.push(config);
      if (connectHook) await connectHook();
      return {
        async begin() {
          log.push('begin');
          return {
            async query(text, _params, options) {
              log.push(`query:${text}`);
              if (text.includes('@@TRANCOUNT')) return { columns: ['n'], rows: [[trancount]], rowsAffected: 0 };
              if (text.startsWith('USE [') || text.startsWith('SET NOCOUNT')) return { columns: [], rows: [], rowsAffected: 0 };
              if (failNext) {
                failNext = false;
                throw new Error(`Login failed for user 'x' Password=${PASSWORD}`);
              }
              if (fail266Next) {
                fail266Next = false;
                // Đúng hình dạng lỗi `mssql` khi SQL Server thật gặp COMMIT trong giao dịch bọc ngoài.
                throw Object.assign(
                  new Error('Transaction count after EXECUTE indicates a mismatching number of BEGIN and COMMIT statements. Previous count = 1, current count = 0.'),
                  { number: 266 },
                );
              }
              const cap = options?.maxRows;
              queryOptions.push(options ?? {});
              if (cap && result.rows.length > cap) {
                // Giống driver thật: đọc tới dòng thứ cap+1 thì huỷ, không đọc tiếp.
                streamedRows.push(cap + 1);
                return { ...result, rows: result.rows.slice(0, cap), truncated: true };
              }
              streamedRows.push(result.rows.length);
              return result;
            },
            async commit() {
              log.push('commit');
            },
            async rollback() {
              log.push('rollback');
              if (failRollback) throw new Error('rollback boom');
            },
          };
        },
        async close() {
          log.push('close');
        },
      };
    },
  };
  return {
    driver,
    log,
    configs,
    queryOptions,
    streamedRows,
    failOnce: () => (failNext = true),
    setTrancount: (n: number) => (trancount = n),
    failRollbackOnce: () => (failRollback = true),
    fail266Once: () => (fail266Next = true),
    setConnectHook: (hook: (() => Promise<void>) | null) => (connectHook = hook),
    setResult: (next: DriverResult) => (result = next),
    /** Lời gọi của người dùng, bỏ phần dọn phiên và kiểm TRANCOUNT do runner thêm. */
    userLog: () => log.filter((line) => !/^query:(USE \[|SET NOCOUNT|SELECT @@TRANCOUNT)/.test(line)),
  };
}
