/**
 * Định tuyến HTTP (node:http thuần):
 *  - `GET /health`: không cần khoá, cho lệnh cài và giám sát;
 *  - `/mcp`: đầu MCP, đòi khoá (xem `mcp-endpoint.ts`); `Host` loopback hoặc tên khai trong
 *    `SQL_SERVER_MCP_ALLOWED_HOSTS` (Docker);
 *  - `/api/*`: API trang quản trị (xem `admin/admin-routes.ts`);
 *  - còn lại: tệp tĩnh của trang quản trị trong `public/`, gốc `/` là `index.html`.
 *
 * Trang quản trị và API chỉ nhận `Host` loopback, kể cả khi `/mcp` nhận thêm tên khác: chặn
 * DNS rebinding, và trong Docker không ai ngoài máy chủ mở được trang quản trị qua tên dịch vụ.
 */

import { readFile } from 'node:fs/promises';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { hostAllowed, LOOPBACK_HOSTNAMES, sendJson } from './http-helpers.js';
import { ServiceError } from './service-error.js';

export const API_VERSION = 1;

/** `public/` nằm cạnh `src/` và `out/`, nên tính từ thư mục của tệp đang chạy là như nhau. */
const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));

const STATIC_FILES: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
};

const PAGE_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

type Deps = {
  version: string;
  allowedHosts: string[];
  mcp: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  admin: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
};

async function serveStatic(pathname: string, res: ServerResponse): Promise<boolean> {
  const entry = STATIC_FILES[pathname];
  if (!entry) return false;
  const body = await readFile(path.join(PUBLIC_DIR, entry.file));
  res.writeHead(200, { 'Content-Type': entry.type, 'Content-Length': String(body.length), ...PAGE_HEADERS });
  res.end(body);
  return true;
}

export function createHttpHandler({ version, allowedHosts, mcp, admin }: Deps): RequestListener {
  const mcpHosts = [...LOOPBACK_HOSTNAMES, ...allowedHosts];

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (pathname === '/health' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, name: 'sql-server-mcp', version, apiVersion: API_VERSION });
    }
    if (pathname === '/mcp') {
      if (!hostAllowed(req, mcpHosts)) throw new ServiceError('Host không được phép.', 403);
      return mcp(req, res);
    }
    if (!hostAllowed(req, LOOPBACK_HOSTNAMES)) {
      throw new ServiceError('Trang quản trị chỉ mở được trên chính máy chủ, qua http://127.0.0.1 hoặc http://localhost.', 403);
    }
    if (pathname.startsWith('/api/')) return admin(req, res);
    if (req.method === 'GET' && (await serveStatic(pathname, res))) return;
    throw new ServiceError('Không có đường dẫn này.', 404);
  }

  return (req, res) => {
    route(req, res).catch((error: unknown) => {
      if (res.headersSent) return void res.end();
      const known = error instanceof ServiceError;
      if (!known) console.error('[sql-server-mcp] lỗi không lường trước:', error instanceof Error ? error.message : error);
      sendJson(res, known ? error.status : 500, { error: known ? error.message : 'Lỗi nội bộ.' });
    });
  };
}
