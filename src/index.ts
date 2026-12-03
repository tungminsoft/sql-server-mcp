/**
 * Điểm khởi động `sql-server-mcp`: đọc cấu hình, mở kho, nghe HTTP.
 *
 * `sql-server-mcp reset-admin`: xoá mật khẩu quản trị (quên mật khẩu). Lần mở trang kế tiếp
 * sẽ hỏi tạo mật khẩu mới; kết nối và khoá giữ nguyên.
 *
 * `sql-server-mcp import-gateway <thư mục>`: chuyển kết nối từ cổng SQL cũ (xem `import-gateway.ts`).
 */

import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';

import { AdminPasswordStore } from './admin/admin-password-store.js';
import { createAdminApi } from './admin/admin-routes.js';
import { AdminSessions } from './admin/admin-sessions.js';
import { createAuditLog } from './audit-log.js';
import { loadConfig } from './config.js';
import { ConnectionStore } from './connection-store.js';
import { createHttpHandler } from './http-server.js';
import { formatImportReport, importGateway } from './import-gateway.js';
import { KeyStore } from './key-store.js';
import { createMcpRequestHandler } from './mcp-endpoint.js';
import { mssqlDriver } from './sql-driver.js';
import { createSqlRunner } from './sql-runner.js';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };

let config;
try {
  config = loadConfig();
} catch (error) {
  console.error(`[sql-server-mcp] ${error instanceof Error ? error.message : error}`);
  process.exit(1);
}

const password = new AdminPasswordStore(config.dataDir);

if (process.argv[2] === 'reset-admin') {
  console.log(
    password.reset()
      ? '[sql-server-mcp] Đã xoá mật khẩu quản trị. Mở trang quản trị để đặt mật khẩu mới (nếu dịch vụ đang chạy thì khởi động lại để đăng xuất mọi phiên).'
      : '[sql-server-mcp] Chưa có mật khẩu quản trị nào để xoá.',
  );
  process.exit(0);
}

if (process.argv[2] === 'import-gateway') {
  const oldDir = process.argv[3];
  if (!oldDir) {
    console.error('[sql-server-mcp] Cách dùng: sql-server-mcp import-gateway <thư mục dữ liệu cổng SQL cũ>');
    process.exit(2);
  }
  try {
    const report = importGateway(path.resolve(oldDir), config.dataDir, new ConnectionStore(config.dataDir));
    console.log(formatImportReport(report));
    if (report.imported.length) console.log('[sql-server-mcp] Nếu dịch vụ đang chạy, khởi động lại để nạp kết nối mới.');
    process.exit(report.failed.length ? 1 : 0);
  } catch (error) {
    console.error(`[sql-server-mcp] ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}

const store = new ConnectionStore(config.dataDir);
const keys = new KeyStore(config.dataDir);
const audit = createAuditLog(config.dataDir);
const runner = createSqlRunner({ store, audit, driver: mssqlDriver, queryTimeoutMs: config.queryTimeoutMs });
const admin = createAdminApi({ dataDir: config.dataDir, password, sessions: new AdminSessions(), store, keys, runner, audit });

const server = createServer(
  createHttpHandler({
    version,
    allowedHosts: config.allowedHosts,
    mcp: createMcpRequestHandler({ keys, store, runner, version }),
    admin,
  }),
);
// Truy vấn dài tới `queryTimeoutMs`; mặc định của Node (5 phút) sẽ cắt ngang.
server.requestTimeout = 0;
server.listen(config.port, config.host, () => {
  console.log(`[sql-server-mcp] ${version} nghe ${config.host}:${config.port}, dữ liệu ${config.dataDir}`);
  console.log(`[sql-server-mcp] trang quản trị: http://127.0.0.1:${config.port}/`);
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    server.close();
    void runner.closeAll().finally(() => process.exit(0));
  });
}
