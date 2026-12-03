/**
 * Cấu hình qua biến môi trường `SQL_SERVER_MCP_*`.
 *
 * Mặc định chỉ nghe `127.0.0.1`. Trên Windows từ chối nghe địa chỉ khác: trang quản trị
 * chỉ được mở trên chính máy chủ, và mở cổng ra LAN là để lộ nó. Docker (Linux) mới cần
 * `0.0.0.0` để container app gọi được, kèm `SQL_SERVER_MCP_ALLOWED_HOSTS`.
 */

import path from 'node:path';

export type Config = {
  host: string;
  port: number;
  dataDir: string;
  queryTimeoutMs: number;
  /** Tên máy (không cổng) được phép trong header `Host`, ngoài localhost. */
  allowedHosts: string[];
};

export const DEFAULT_PORT = 47201;

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

function defaultDataDir(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string {
  // Cạnh thư mục `app` của bản cài (`%ProgramData%\sql-server-mcp\app`): cài lại chỉ thay `app`.
  if (platform === 'win32') return path.join(env.ProgramData || 'C:\\ProgramData', 'sql-server-mcp', 'data');
  return '/var/lib/sql-server-mcp';
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Config {
  const host = env.SQL_SERVER_MCP_HOST?.trim() || '127.0.0.1';
  if (platform === 'win32' && !LOOPBACK.has(host)) {
    throw new Error(`Trên Windows chỉ được nghe 127.0.0.1 (đang đặt SQL_SERVER_MCP_HOST=${host}).`);
  }
  const port = env.SQL_SERVER_MCP_PORT ? Number(env.SQL_SERVER_MCP_PORT) : DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SQL_SERVER_MCP_PORT không hợp lệ.');
  const timeout = env.SQL_SERVER_MCP_QUERY_TIMEOUT_MS ? Number(env.SQL_SERVER_MCP_QUERY_TIMEOUT_MS) : 300_000;
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error('SQL_SERVER_MCP_QUERY_TIMEOUT_MS không hợp lệ.');
  return {
    host,
    port,
    dataDir: env.SQL_SERVER_MCP_DATA?.trim() || defaultDataDir(platform, env),
    queryTimeoutMs: timeout,
    allowedHosts: (env.SQL_SERVER_MCP_ALLOWED_HOSTS ?? '')
      .split(',')
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean),
  };
}
