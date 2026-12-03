/**
 * Đầu MCP `/mcp` (Streamable HTTP, không giữ phiên). Mỗi yêu cầu HTTP:
 *  1. kiểm `Authorization: Bearer <khoá>` với kho khoá - sai/thiếu thì 401, chưa dựng gì;
 *  2. dựng một McpServer mới chỉ có các công cụ khoá đó được dùng.
 *
 * Vì tra khoá ở MỖI yêu cầu, xoá khoá hay bớt kết nối có tác dụng ngay lời gọi kế tiếp.
 * Kết nối khoá không được dùng thì báo y như không tồn tại, để khoá này không dò được
 * kết nối của khoá khác.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import type { Actor } from './audit-log.js';
import type { ConnectionStore, ConnectionView } from './connection-store.js';
import type { KeyStore, KeyView } from './key-store.js';
import { ServiceError } from './service-error.js';
import type { SqlRunner } from './sql-runner.js';
import { renderPage } from './result-format.js';

export type McpDeps = { keys: KeyStore; store: ConnectionStore; runner: SqlRunner; version: string };

const TABLE_NAME = /^[\w$#@ -]+(\.[\w$#@ -]+)?$/;

/** Giấu giữa chuỗi: đủ để người đọc nhận ra máy nào, không đủ để dò địa chỉ. */
export function maskText(value: string): string {
  return value.length <= 4 ? '***' : `${value.slice(0, 2)}***${value.slice(-2)}`;
}

/**
 * Thay mọi lần xuất hiện của tên máy chủ/instance/database (không phân biệt hoa thường) bằng
 * bản đã che, tên dài trước để `db.vi-du.test` không bị che dở thành `db***st.vi-du.test`.
 * Tên quá ngắn (dưới 3 ký tự) bỏ qua: che nó là nát cả câu lỗi mà không giấu được gì.
 */
export function maskNames(message: string, names: string[]): string {
  let text = message;
  for (const name of [...names].filter((n) => n.length >= 3).sort((a, b) => b.length - a.length)) {
    text = text.replace(new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), maskText(name));
  }
  return text;
}

const canExecuteOn = (key: KeyView, connection: ConnectionView) => key.canWrite && connection.mode === 'doc-ghi';

export function visibleConnections(key: KeyView, store: ConnectionStore): ConnectionView[] {
  return key.connections.flatMap((id) => store.view(id) ?? []).sort((a, b) => a.name.localeCompare(b.name));
}

const text = (value: string, isError = false) => ({ content: [{ type: 'text' as const, text: value }], ...(isError ? { isError } : {}) });

/** Lỗi trả thành chữ để model đọc được lý do, không ném ra thành lỗi giao thức. */
async function guarded(action: string, work: () => Promise<string>) {
  try {
    return text(await work());
  } catch (error) {
    return text(`Không ${action} được: ${error instanceof Error ? error.message : String(error)}`, true);
  }
}

/** Dựng server chỉ có công cụ của khoá này. Kho khoá đã được tra ngay trước đó. */
export function buildMcpServer(key: KeyView, { store, runner, version }: McpDeps): McpServer {
  const server = new McpServer({ name: 'sql-server-mcp', version });
  const actor: Actor = { kind: 'key', keyId: key.id, keyName: key.name };
  const visible = () => visibleConnections(key, store);

  function pick(reference: string): ConnectionView {
    const wanted = reference.trim().toLowerCase();
    const found = visible().find((c) => c.id.toLowerCase() === wanted || c.name.toLowerCase() === wanted);
    if (!found) throw new ServiceError(`Không có kết nối "${reference}" hoặc khoá này không được dùng. Gọi sql_list_connections để xem.`, 404);
    return found;
  }

  /** Nhật ký đã ghi câu gốc trong runner; chỉ bản trả cho AI bị che. */
  async function masked<T>(target: ConnectionView, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      const message = maskNames(error instanceof Error ? error.message : String(error), store.identifyingNames(target.id));
      throw new ServiceError(message, error instanceof ServiceError ? error.status : 502);
    }
  }

  const connection = z.string().min(1).describe('Mã hoặc tên kết nối, lấy từ sql_list_connections.');
  const offset = z.number().int().min(0).optional().describe('Bỏ qua bao nhiêu dòng đầu; dùng khi kết quả trước báo còn dòng.');
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

  server.registerTool(
    'sql_list_connections',
    {
      description: 'Liệt kê các kết nối SQL Server khoá này được dùng: mã, tên, chế độ (chi-doc / doc-ghi), có chạy được lệnh ghi không. Gọi trước khi truy vấn.',
      annotations: readOnly,
    },
    async () =>
      guarded('liệt kê kết nối', async () =>
        JSON.stringify(
          visible().map((c) => ({
            id: c.id,
            name: c.name,
            mode: c.mode,
            canWrite: canExecuteOn(key, c),
            server: maskText(c.server),
            database: maskText(c.database),
          })),
        ),
      ),
  );

  server.registerTool(
    'sql_schema',
    {
      description:
        'Xem cấu trúc: không truyền table thì liệt kê bảng/view; truyền table (tên hoặc schema.tên) thì liệt kê cột. ' +
        'Tối đa 200 dòng mỗi lần, dùng offset để xem tiếp.',
      inputSchema: z.object({ connection, table: z.string().optional().describe('Tên bảng, tuỳ chọn.'), offset }),
      annotations: readOnly,
    },
    async (args) =>
      guarded('đọc cấu trúc', async () => {
        const target = pick(args.connection);
        const table = args.table?.trim() || undefined;
        if (table && !TABLE_NAME.test(table)) throw new ServiceError('Tên bảng không hợp lệ.', 400);
        return renderPage(await masked(target, () => runner.schema(target.id, table, actor)), args.offset ?? 0, 'sql_schema');
      }),
  );

  server.registerTool(
    'sql_query',
    {
      description: [
        'Chạy truy vấn để ĐỌC (SELECT) trên một kết nối. Công cụ chạy câu trong giao dịch rồi ROLLBACK, nhưng đây chỉ là ' +
          'nỗ lực tốt nhất, KHÔNG phải bảo đảm chỉ-đọc: câu tự COMMIT/DDL thì giao dịch bọc ngoài không giữ được ' +
          '(công cụ sẽ báo "đã tự COMMIT" nếu phát hiện), và tác dụng ngoài giao dịch (xp_cmdshell, linked server, ' +
          'sp_send_dbmail) không lùi lại được. Chỉ login db_datareader ở phía máy chủ SQL mới chặn ghi thật. Chỉ gửi SELECT; ' +
          'muốn sửa dữ liệu thì dùng sql_execute (nếu được cấp).',
        'Mỗi lần trả tối đa 200 dòng kèm tổng số dòng; còn dòng thì gọi lại với cùng sql và offset được báo. ' +
          'Mỗi lần chạy chỉ đọc tối đa 10.000 dòng; quá thì kết quả bị cắt, hãy thu hẹp bằng WHERE/TOP. ' +
          'Mỗi trang chạy lại câu SQL, nên khi cần nhiều trang hãy có ORDER BY để thứ tự ổn định.',
      ].join('\n'),
      inputSchema: z.object({ connection, sql: z.string().min(1).describe('Câu T-SQL.'), offset }),
      annotations: { ...readOnly, idempotentHint: false },
    },
    async (args) =>
      guarded('chạy truy vấn', async () => {
        const target = pick(args.connection);
        return renderPage(await masked(target, () => runner.query(target.id, args.sql, actor)), args.offset ?? 0, 'sql_query');
      }),
  );

  if (visible().some((c) => canExecuteOn(key, c))) {
    server.registerTool(
      'sql_execute',
      {
        description: [
          'Chạy lệnh GHI (INSERT/UPDATE/DELETE/EXEC...) trên kết nối có chế độ doc-ghi; xong thì COMMIT, lỗi thì ROLLBACK.',
          'Không có bước hỏi lại và không có giới hạn câu lệnh: chỉ chạy khi người dùng đã yêu cầu rõ, nên chạy ' +
            'SELECT xem trước các dòng sẽ bị ảnh hưởng bằng sql_query, và luôn có WHERE cụ thể.',
        ].join('\n'),
        inputSchema: z.object({ connection, sql: z.string().min(1).describe('Câu T-SQL ghi dữ liệu.') }),
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      },
      async (args) =>
        guarded('chạy lệnh ghi', async () => {
          const target = pick(args.connection);
          if (!canExecuteOn(key, target)) throw new ServiceError('Khoá này hoặc kết nối này chỉ được đọc.', 403);
          const result = await masked(target, () => runner.execute(target.id, args.sql, actor));
          return `Đã chạy xong, ảnh hưởng ${result.rowsAffected} dòng (đã COMMIT).`;
        }),
    );
  }

  return server;
}

function bearer(header: string | undefined): string {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '');
  return match ? match[1] : '';
}

/** Trả hàm xử lý cho `/mcp`. Khoá được truyền qua `authInfo.clientId` (mã khoá, không phải khoá thật). */
export function createMcpRequestHandler(deps: McpDeps) {
  const handler = createMcpHandler((ctx) => {
    const key = ctx.authInfo ? deps.keys.get(ctx.authInfo.clientId) : undefined;
    // Khoá bị xoá đúng giữa lúc kiểm và lúc dựng: server rỗng, không công cụ nào.
    return key ? buildMcpServer(key, deps) : new McpServer({ name: 'sql-server-mcp', version: deps.version });
  });
  const node = toNodeHandler(handler, {
    onerror: (error) => console.error('[sql-server-mcp] lỗi MCP:', error.message),
  });

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const key = deps.keys.authenticate(bearer(req.headers.authorization));
    if (!key) {
      const body = JSON.stringify({ error: 'Sai hoặc thiếu khoá (Authorization: Bearer <khoá>).' });
      res.writeHead(401, {
        'Content-Type': 'application/json; charset=utf-8',
        'WWW-Authenticate': 'Bearer realm="sql-server-mcp"',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
      return;
    }
    // Không đưa khoá thật vào authInfo: nó đi tiếp vào mọi handler của SDK.
    await node(Object.assign(req, { auth: { token: '', clientId: key.id, scopes: [] } }), res);
  };
}
