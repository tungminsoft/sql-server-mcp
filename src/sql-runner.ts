/**
 * Chạy SQL thay trợ lý. Hai đường:
 *  - `query`/`schema`/`test`: dùng chuỗi đọc, ý định ReadOnly, bọc giao dịch và
 *    ROLLBACK ở cuối (cả khi lỗi). Đây là ngữ nghĩa của công cụ chứ KHÔNG phải rào
 *    chắn: câu tự `COMMIT`, DDL ngầm commit, hay tác dụng ngoài giao dịch (xp_cmdshell,
 *    linked server, sp_send_dbmail) thì ROLLBACK không lùi được. Cái duy nhất chặn
 *    ghi thật là login chỉ có quyền đọc (`db_datareader`) ở phía khách. Sau mỗi câu có
 *    kiểm `@@TRANCOUNT`: về 0 nghĩa là câu đã tự đóng giao dịch -> báo `escaped`.
 *  - `execute`: chỉ kết nối `doc-ghi`; dùng chuỗi ghi nếu có. Lỗi thì ROLLBACK,
 *    xong thì COMMIT.
 * Không lọc câu lệnh, không trần dòng ở tầng này (phân trang làm ở công cụ MCP). Mọi lần chạy ghi nhật ký.
 */

import type { Actor, AuditLog } from './audit-log.js';
import type { ConnectionStore, DraftConnection, ResolvedConnection } from './connection-store.js';
import { ServiceError } from './service-error.js';
import type { DriverPool, DriverResult, DriverTx, QueryOptions, SqlDriver } from './sql-driver.js';

const MAX_SQL_LENGTH = 1_000_000;

/**
 * `mssql` không reset phiên khi trả kết nối về pool, nên USE/SET của lệnh trước
 * sẽ dính sang lệnh sau (và sang người dùng khác). Đầu mỗi lệnh đặt lại về mặc định
 * những thứ hay bị đổi; SET khác (DATEFORMAT, LANGUAGE...) chưa reset - ít gặp, ghi nhận.
 */
const SESSION_RESET_SQL =
  'SET NOCOUNT OFF; SET XACT_ABORT OFF; SET IMPLICIT_TRANSACTIONS OFF; SET ROWCOUNT 0; ' +
  'SET LOCK_TIMEOUT -1; SET TRANSACTION ISOLATION LEVEL READ COMMITTED;';

export const ESCAPED_MESSAGE =
  'Câu lệnh đã tự COMMIT/đóng giao dịch nên không huỷ được: thay đổi có thể đã ghi vào cơ sở dữ liệu. ' +
  'Kiểm tra dữ liệu và báo người dùng.';

/** Trần số dòng đọc mỗi lần chạy `query`/`schema`; quá thì cắt và báo `truncated`. */
export const DEFAULT_MAX_ROWS = 10_000;

export type QueryResult = { columns: string[]; rows: unknown[][]; truncated?: boolean };

type RunnerDeps = {
  store: ConnectionStore;
  audit: AuditLog;
  driver: SqlDriver;
  queryTimeoutMs: number;
  /** Mặc định `DEFAULT_MAX_ROWS`. */
  maxRows?: number;
};

/** Lỗi kèm kết quả dọn giao dịch, để nhật ký ghi lại thay vì nuốt. */
class RunFailure extends ServiceError {
  constructor(
    message: string,
    status: number,
    readonly detail: { escaped?: boolean; rollbackError?: string } = {},
  ) {
    super(message, status);
  }
}

/** Giá trị cột -> JSON được (Date, Buffer, bigint không đi qua JSON.stringify). */
function jsonSafe(value: unknown): unknown {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (Buffer.isBuffer(value)) return `0x${value.toString('hex')}`;
  if (typeof value === 'bigint') return value.toString();
  return value;
}

/** Lỗi đăng nhập có thể kèm mật khẩu nếu server lặp lại chuỗi: cắt trước khi trả đi. */
function scrub(message: string, conn: ResolvedConnection): string {
  let text = message.replace(/(password|pwd)\s*=\s*[^;\s]*/gi, '$1=***');
  for (const secret of [conn.read.password, conn.write?.password]) {
    if (secret) text = text.split(secret).join('***');
  }
  return text;
}

/** Lỗi 266 của SQL Server: số BEGIN/COMMIT lệch sau khi chạy câu lệnh. */
function isTranCountMismatch(error: unknown): boolean {
  const number = (error as { number?: unknown; originalError?: { info?: { number?: unknown } } } | null)?.number
    ?? (error as { originalError?: { info?: { number?: unknown } } } | null)?.originalError?.info?.number;
  return number === 266 || /Transaction count after EXECUTE/i.test(errorText(error));
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** `USE [db]` an toàn với `]` trong tên; để trống thì giữ database mặc định của login. */
const useDatabaseSql = (database: string) => (database ? `USE [${database.replace(/]/g, ']]')}]; ` : '');

async function rollbackQuietly(tx: DriverTx): Promise<string | undefined> {
  try {
    await tx.rollback();
    return undefined;
  } catch (error) {
    return errorText(error);
  }
}

export function createSqlRunner({ store, audit, driver, queryTimeoutMs, maxRows = DEFAULT_MAX_ROWS }: RunnerDeps) {
  const pools = new Map<string, Promise<DriverPool>>();

  function poolFor(conn: ResolvedConnection, kind: 'read' | 'write'): Promise<DriverPool> {
    const key = `${conn.id}|${kind}`;
    let pool = pools.get(key);
    if (!pool) {
      const created = driver.connect({
        conn: kind === 'write' ? (conn.write ?? conn.read) : conn.read,
        encrypt: conn.encrypt,
        trustServerCertificate: conn.trustServerCertificate,
        readOnlyIntent: kind === 'read',
        requestTimeoutMs: queryTimeoutMs,
      });
      pool = created;
      // Kết nối hỏng thì bỏ khỏi bộ nhớ đệm để lần sau thử lại - nhưng chỉ khi ô nhớ vẫn là
      // chính lời hứa này: `invalidate` rồi mở lại giữa chừng thì không được xoá nhầm pool mới.
      created.catch(() => {
        if (pools.get(key) === created) pools.delete(key);
      });
      pools.set(key, created);
    }
    return pool;
  }

  function invalidate(id: string): void {
    for (const key of [`${id}|read`, `${id}|write`]) {
      const pool = pools.get(key);
      pools.delete(key);
      // Không chờ: kết nối còn đang mở dở có thể treo tới hạn kết nối, không được giữ chân lệnh sửa/xoá.
      void pool?.then((p) => p.close()).catch(() => undefined);
    }
  }

  /** Lúc tắt tiến trình: chờ đóng thật (có hạn của caller), khác `invalidate` không chờ. */
  async function closeAll(): Promise<void> {
    const open = [...pools.values()];
    pools.clear();
    await Promise.all(open.map((pool) => pool.then((p) => p.close()).catch(() => undefined)));
  }

  /** Khung chung: tra kết nối, đo giờ, ghi nhật ký, lọc thông báo lỗi. */
  async function run<T>(
    tool: 'query' | 'execute' | 'schema' | 'test',
    id: string,
    sql: string,
    actor: Actor,
    work: (conn: ResolvedConnection) => Promise<{ payload: T; rows?: number; rowsAffected?: number; rollbackError?: string }>,
  ): Promise<T> {
    const started = Date.now();
    const conn = store.resolve(id);
    if (!conn) throw new ServiceError(`Không có kết nối "${id}".`, 404);
    if (!sql.trim() || sql.length > MAX_SQL_LENGTH) throw new ServiceError('Câu SQL trống hoặc quá dài.', 400);
    try {
      const { payload, rows, rowsAffected, rollbackError } = await work(conn);
      await audit.write({
        connection: id, tool, actor, sql, rows, rowsAffected, ms: Date.now() - started,
        ...(rollbackError ? { rollbackError: scrub(rollbackError, conn) } : {}),
      });
      return payload;
    } catch (error) {
      const message = scrub(errorText(error), conn);
      const detail = error instanceof RunFailure ? error.detail : {};
      await audit.write({
        connection: id, tool, actor, sql, ms: Date.now() - started, error: message,
        ...(detail.escaped ? { escaped: true } : {}),
        ...(detail.rollbackError ? { rollbackError: scrub(detail.rollbackError, conn) } : {}),
      });
      throw error instanceof ServiceError ? new ServiceError(message, error.status) : new ServiceError(message, 502);
    }
  }

  /** Mở giao dịch và đặt phiên về trạng thái sạch, đúng database của kết nối. */
  async function begin(conn: ResolvedConnection, kind: 'read' | 'write'): Promise<DriverTx> {
    const tx = await (await poolFor(conn, kind)).begin();
    const database = (kind === 'write' ? (conn.write ?? conn.read) : conn.read).database;
    try {
      await tx.query(`${useDatabaseSql(database)}${SESSION_RESET_SQL}`);
    } catch (error) {
      const rollbackError = await rollbackQuietly(tx);
      throw new RunFailure(errorText(error), 502, { rollbackError });
    }
    return tx;
  }

  async function readOnly(
    conn: ResolvedConnection,
    sql: string,
    params?: Record<string, string>,
    options?: QueryOptions,
  ): Promise<{ result: DriverResult; rollbackError?: string }> {
    const tx = await begin(conn, 'read');
    let result: DriverResult | undefined;
    let failure: unknown;
    let escaped = false;
    try {
      result = await tx.query(sql, params, options);
      // @@TRANCOUNT về 0 = câu đã tự COMMIT/ROLLBACK, giao dịch bọc ngoài không còn. Không đọc
      // được con số cũng coi như thoát: không chứng minh được là an toàn.
      try {
        escaped = Number((await tx.query('SELECT @@TRANCOUNT')).rows[0]?.[0]) === 0;
      } catch {
        escaped = true;
      }
    } catch (error) {
      // SQL Server thật tự ném lỗi 266 ngay khi câu kết thúc với số giao dịch lệch, trước
      // khi kịp kiểm @@TRANCOUNT ở trên. Lệnh đứng sau COMMIT trong câu đã chạy và đã ghi,
      // nên đây cũng là thoát chứ không phải "lỗi, không có gì xảy ra".
      if (isTranCountMismatch(error)) escaped = true;
      else failure = error;
    }
    const rollbackError = await rollbackQuietly(tx);
    if (failure) throw new RunFailure(errorText(failure), 502, { rollbackError });
    if (escaped) throw new RunFailure(ESCAPED_MESSAGE, 409, { escaped: true, rollbackError });
    return { result: result as DriverResult, rollbackError };
  }

  const asQuery = (result: DriverResult) => ({
    columns: result.columns,
    rows: result.rows.map((row) => row.map(jsonSafe)),
    ...(result.truncated ? { truncated: true } : {}),
  });

  return {
    invalidate,
    closeAll,

    query: (id: string, sql: string, actor: Actor) =>
      run<QueryResult>('query', id, sql, actor, async (conn) => {
        const { result, rollbackError } = await readOnly(conn, sql, undefined, { maxRows });
        const payload = asQuery(result);
        return { payload, rows: payload.rows.length, rollbackError };
      }),

    execute: (id: string, sql: string, actor: Actor) =>
      run('execute', id, sql, actor, async (conn) => {
        if (conn.mode !== 'doc-ghi') {
          throw new ServiceError('Kết nối này ở chế độ chỉ đọc: không chạy được lệnh ghi.', 403);
        }
        const tx = await begin(conn, 'write');
        try {
          const result = await tx.query(sql);
          await tx.commit();
          return { payload: { rowsAffected: result.rowsAffected }, rowsAffected: result.rowsAffected };
        } catch (error) {
          throw new RunFailure(errorText(error), 502, { rollbackError: await rollbackQuietly(tx) });
        }
      }),

    /** Danh sách bảng, hoặc cột của một bảng (`schema.table` hoặc `table`). */
    schema: (id: string, table: string | undefined, actor: Actor) => {
      const [first, second] = (table ?? '').split('.');
      const params: Record<string, string> =
        second === undefined ? { name: first ?? '' } : { schema: first ?? '', name: second };
      const text = !table
        ? 'SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE FROM INFORMATION_SCHEMA.TABLES ORDER BY TABLE_SCHEMA, TABLE_NAME'
        : `SELECT COLUMN_NAME, DATA_TYPE, CHARACTER_MAXIMUM_LENGTH, IS_NULLABLE FROM INFORMATION_SCHEMA.COLUMNS
           WHERE TABLE_NAME = @name ${second === undefined ? '' : 'AND TABLE_SCHEMA = @schema'} ORDER BY ORDINAL_POSITION`;
      return run<QueryResult>('schema', id, text, actor, async (conn) => {
        const { result, rollbackError } = await readOnly(conn, text, table ? params : undefined, { maxRows });
        const payload = asQuery(result);
        return { payload, rows: payload.rows.length, rollbackError };
      });
    },

    /**
     * Thử một kết nối CHƯA LƯU (hoặc chuỗi đã lưu kèm cờ TLS mới): mở pool tạm, hỏi phiên bản,
     * thử luôn chuỗi ghi nếu có, rồi đóng hết. Không động tới bộ nhớ đệm pool, không lưu gì.
     * Lỗi trả thành `ok:false` chứ không ném - màn hình cần hiện lý do.
     */
    testDraft: async (draft: DraftConnection, actor: Actor) => {
      const started = Date.now();
      const opened: DriverPool[] = [];
      const open = async (parsed: ResolvedConnection['read'], readOnlyIntent: boolean) => {
        const pool = await driver.connect({
          conn: parsed,
          encrypt: draft.encrypt,
          trustServerCertificate: draft.trustServerCertificate,
          readOnlyIntent,
          requestTimeoutMs: queryTimeoutMs,
        });
        opened.push(pool);
        return pool;
      };
      const probe = async (pool: DriverPool, database: string, sql: string) => {
        const tx = await pool.begin();
        try {
          await tx.query(`${useDatabaseSql(database)}${SESSION_RESET_SQL}`);
          return await tx.query(sql);
        } finally {
          await rollbackQuietly(tx);
        }
      };
      const insertPermissionSql = "SELECT HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'INSERT')";
      const sources = {
        readSource: draft.readSource,
        // Chế độ đọc-ghi mà không có chuỗi ghi riêng thì lệnh ghi dùng chuỗi đọc.
        writeSource: draft.mode === 'doc-ghi' ? (draft.writeSource ?? 'read') : undefined,
      };
      try {
        const readPool = await open(draft.read, true);
        const version = await probe(readPool, draft.read.database, 'SELECT @@VERSION');
        let readCanWrite: boolean | undefined;
        try {
          const perm = await probe(readPool, draft.read.database, insertPermissionSql);
          readCanWrite = Number(perm.rows[0]?.[0]) === 1;
        } catch {
          // Không hỏi được quyền thì thôi.
        }
        // Chỉ thử đường ghi khi chế độ trên màn hình là đọc-ghi: đó là đường execute sẽ đi.
        let writeOk: boolean | undefined;
        let writeCanWrite: boolean | undefined;
        let writeError: string | undefined;
        if (draft.mode === 'doc-ghi') {
          const writeConn = draft.write ?? draft.read;
          try {
            const perm = await probe(await open(writeConn, false), writeConn.database, insertPermissionSql);
            writeOk = true;
            writeCanWrite = Number(perm.rows[0]?.[0]) === 1;
          } catch (error) {
            writeOk = false;
            writeError = scrub(errorText(error), draft);
          }
        }
        await audit.write({ connection: draft.id, tool: 'test', actor, sql: 'SELECT @@VERSION', ms: Date.now() - started });
        return {
          ok: true,
          version: String(version.rows[0]?.[0] ?? '').split('\n')[0],
          readCanWrite,
          writeOk,
          writeCanWrite,
          writeError,
          ...sources,
        };
      } catch (error) {
        const message = scrub(errorText(error), draft);
        await audit.write({ connection: draft.id, tool: 'test', actor, sql: 'SELECT @@VERSION', ms: Date.now() - started, error: message });
        return { ok: false, error: message, ...sources };
      } finally {
        await Promise.all(opened.map((pool) => pool.close().catch(() => undefined)));
      }
    },

    /** `readCanWrite`: login đọc có quyền INSERT trong database - nghĩa là chưa phải login chỉ-đọc thật. */
    test: (id: string, actor: Actor) =>
      run('test', id, 'SELECT @@VERSION', actor, async (conn) => {
        const { result, rollbackError } = await readOnly(conn, 'SELECT @@VERSION');
        let readCanWrite: boolean | undefined;
        try {
          const perm = await readOnly(conn, "SELECT HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'INSERT')");
          readCanWrite = Number(perm.result.rows[0]?.[0]) === 1;
        } catch {
          // Không hỏi được quyền thì thôi, không làm hỏng việc thử kết nối.
        }
        return {
          payload: { version: String(result.rows[0]?.[0] ?? '').split('\n')[0], readCanWrite },
          rollbackError,
        };
      }),
  };
}

export type SqlRunner = ReturnType<typeof createSqlRunner>;
