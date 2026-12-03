/**
 * Mảnh HTTP dùng chung: đọc JSON, trả JSON, và rào chặn truy cập lạ.
 *
 * Rào `Host` chặn DNS rebinding: trang web độc trỏ tên miền của nó về 127.0.0.1 rồi gọi vào
 * máy chủ này; trình duyệt khi đó gửi `Host` là tên miền độc, nên chỉ nhận tên loopback (và
 * tên khai trong `SQL_SERVER_MCP_ALLOWED_HOSTS` cho `/mcp` trong Docker).
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import { ServiceError } from './service-error.js';

const MAX_BODY_BYTES = 1_000_000;
export const LOOPBACK_HOSTNAMES = ['127.0.0.1', 'localhost', '[::1]'];

/** Tên máy (không cổng, chữ thường) trong header `Host`; hỏng thì rỗng. */
export function hostnameOf(hostHeader: string | undefined): string {
  if (!hostHeader) return '';
  try {
    return new URL(`http://${hostHeader}`).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function hostAllowed(req: IncomingMessage, allowed: string[]): boolean {
  const name = hostnameOf(req.headers.host);
  return name !== '' && allowed.includes(name);
}

/**
 * Yêu cầu ghi từ trình duyệt phải có `Origin` trùng đúng máy:cổng trong `Host` và là loopback.
 * Thiếu `Origin` cũng chặn: trang quản trị là trang trình duyệt, luôn gửi `Origin` khi POST.
 */
export function originAllowed(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin || !req.headers.host) return false;
  try {
    const url = new URL(origin);
    return url.protocol === 'http:' && url.host === req.headers.host.toLowerCase() && LOOPBACK_HOSTNAMES.includes(url.hostname);
  } catch {
    return false;
  }
}

export async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new ServiceError('Nội dung gửi lên quá lớn.', 413);
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // rơi xuống lỗi chung bên dưới
  }
  throw new ServiceError('Nội dung gửi lên phải là JSON object.', 400);
}

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(text)),
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(text);
}

export function readCookie(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return undefined;
}
