// Trang quản trị qua HTTP thật: rào Host/Origin/CSRF, tạo mật khẩu lần đầu, đăng nhập và khoá
// khi sai nhiều lần, phiên hết hạn, quản lý kết nối/khoá, nhật ký, đổi mật khẩu, reset-admin.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { AdminPasswordStore } from '../src/admin/admin-password-store.js';
import { createAdminApi } from '../src/admin/admin-routes.js';
import { AdminSessions, LOCKOUT_MS, MAX_FAILED_LOGINS, SESSION_TTL_MS } from '../src/admin/admin-sessions.js';
import { createAuditLog, readRecentAudit } from '../src/audit-log.js';
import { ConnectionStore } from '../src/connection-store.js';
import { createHttpHandler } from '../src/http-server.js';
import { KeyStore } from '../src/key-store.js';
import { createSqlRunner } from '../src/sql-runner.js';
import { ADO, PASSWORD, makeFakeDriver } from './helpers/fake-sql-driver.js';

type Reply = { status: number; headers: http.IncomingHttpHeaders; text: string; json: any };

const PASS = 'mat-khau-thu-1';

describe('trang quản trị', () => {
  let dir: string;
  let now: number;
  let store: ConnectionStore;
  let keys: KeyStore;
  let server: http.Server;
  let port: number;
  let cookie = '';
  let csrf = '';

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlmcp-admin-'));
    now = Date.parse('2026-12-03T00:00:00Z');
    store = new ConnectionStore(dir);
    keys = new KeyStore(dir);
    const audit = createAuditLog(dir);
    const runner = createSqlRunner({ store, audit, driver: makeFakeDriver().driver, queryTimeoutMs: 1000 });
    const admin = createAdminApi({
      dataDir: dir,
      password: new AdminPasswordStore(dir),
      sessions: new AdminSessions(() => now),
      store,
      keys,
      runner,
      audit,
    });
    const mcp = async () => {
      throw new Error('không gọi /mcp ở đây');
    };
    server = http.createServer(createHttpHandler({ version: '0.0.0-test', allowedHosts: ['sql-server-mcp'], mcp, admin }));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    cookie = '';
    csrf = '';
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Gửi như trình duyệt trên chính máy chủ: Host/Origin loopback, cookie + CSRF đang có. */
  function call(method: string, urlPath: string, body?: unknown, headers: Record<string, string | undefined> = {}): Promise<Reply> {
    const base: Record<string, string | undefined> = {
      Host: `127.0.0.1:${port}`,
      ...(method !== 'GET' ? { Origin: `http://127.0.0.1:${port}`, 'X-CSRF-Token': csrf } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      // Content-Length bắt buộc ở đây: với DELETE, client http của Node không tự dùng chunked nên
      // thân không có độ dài sẽ bị máy chủ đọc thành đầu yêu cầu kế tiếp (trình duyệt luôn gửi).
      ...(body !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(JSON.stringify(body))) } : {}),
      ...headers,
    };
    const finalHeaders = Object.fromEntries(Object.entries(base).filter(([, value]) => value !== undefined)) as Record<string, string>;
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers: finalHeaders }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => {
          let json: unknown;
          try {
            json = JSON.parse(text);
          } catch {
            json = undefined;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
        });
      });
      req.on('error', reject);
      req.end(body !== undefined ? JSON.stringify(body) : undefined);
    });
  }

  /** Nhận cookie phiên + CSRF từ câu trả lời setup/login/đổi mật khẩu. */
  function adopt(reply: Reply): void {
    const set = ([] as string[]).concat(reply.headers['set-cookie'] ?? []);
    const session = set.find((line) => line.startsWith('ssm_session='));
    if (session) cookie = session.split(';')[0];
    if (reply.json?.csrf) csrf = reply.json.csrf;
  }

  async function setupAndLogin(): Promise<void> {
    const reply = await call('POST', '/api/setup', { password: PASS });
    assert.equal(reply.status, 200, reply.text);
    adopt(reply);
  }

  it('gốc / là trang quản trị kèm CSP; chưa đặt mật khẩu thì state báo passwordSet=false', async () => {
    const page = await call('GET', '/');
    assert.equal(page.status, 200);
    assert.match(String(page.headers['content-type']), /text\/html/);
    assert.match(String(page.headers['content-security-policy']), /default-src 'self'/);
    assert.equal(page.headers['x-frame-options'], 'DENY');
    assert.match(page.text, /sql-server-mcp/);
    assert.equal((await call('GET', '/app.js')).status, 200);
    assert.equal((await call('GET', '/admin')).status, 404);
    assert.deepEqual((await call('GET', '/api/state')).json, { passwordSet: false, loggedIn: false });
  });

  it('Host lạ (DNS rebinding) -> 403 ở trang, API và cả tên chỉ dành cho /mcp', async () => {
    for (const host of ['evil.example', `evil.example:${port}`, `sql-server-mcp:${port}`, `127.0.0.1.evil.example:${port}`]) {
      assert.equal((await call('GET', '/', undefined, { Host: host })).status, 403, host);
      assert.equal((await call('GET', '/api/state', undefined, { Host: host })).status, 403, host);
    }
    assert.equal((await call('GET', '/api/state', undefined, { Host: `localhost:${port}` })).status, 200);
  });

  it('tạo mật khẩu lần đầu: cookie HttpOnly + SameSite=Strict + 8 giờ; lần hai 409; mật khẩu ngắn 400', async () => {
    assert.equal((await call('POST', '/api/setup', { password: 'ngan' })).status, 400);
    const reply = await call('POST', '/api/setup', { password: PASS });
    assert.equal(reply.status, 200);
    const line = ([] as string[]).concat(reply.headers['set-cookie'] ?? [])[0];
    assert.match(line, /HttpOnly/);
    assert.match(line, /SameSite=Strict/);
    assert.match(line, new RegExp(`Max-Age=${SESSION_TTL_MS / 1000}`));
    assert.equal(typeof reply.json.csrf, 'string');
    assert.equal((await call('POST', '/api/setup', { password: 'mat-khau-khac' })).status, 409);
    assert.ok(new AdminPasswordStore(dir).isSet());
    assert.doesNotMatch(fs.readFileSync(path.join(dir, 'admin.json'), 'utf8'), new RegExp(PASS));
  });

  it('chưa đăng nhập -> 401 ở mọi route quản lý', async () => {
    await call('POST', '/api/setup', { password: PASS });
    cookie = '';
    for (const [method, url] of [['GET', '/api/connections'], ['GET', '/api/keys'], ['GET', '/api/logs'], ['POST', '/api/keys'], ['DELETE', '/api/connections/x']]) {
      const reply = await call(method, url, method === 'GET' ? undefined : {});
      assert.equal(reply.status, 401, `${method} ${url} ${reply.text}`);
    }
  });

  it('POST thiếu Origin, Origin lạ, thiếu hoặc sai CSRF -> 403; đúng cả hai -> 200', async () => {
    await setupAndLogin();
    const body = { name: 'K', connections: [] };
    assert.equal((await call('POST', '/api/keys', body, { Origin: undefined })).status, 403);
    assert.equal((await call('POST', '/api/keys', body, { Origin: 'http://evil.example' })).status, 403);
    assert.equal((await call('POST', '/api/keys', body, { Origin: `http://localhost:${port}` })).status, 403, 'Origin khác Host');
    assert.equal((await call('POST', '/api/keys', body, { 'X-CSRF-Token': undefined })).status, 403);
    assert.equal((await call('POST', '/api/keys', body, { 'X-CSRF-Token': 'sai' })).status, 403);
    assert.equal(keys.list().length, 0);
    assert.equal((await call('POST', '/api/keys', body)).status, 200);
    // Đăng nhập/tạo mật khẩu cũng cần Origin: trang lạ không đăng nhập hộ được.
    assert.equal((await call('POST', '/api/login', { password: PASS }, { Origin: undefined })).status, 403);
  });

  it(`sai mật khẩu ${MAX_FAILED_LOGINS} lần -> khoá ${LOCKOUT_MS / 60_000} phút, kể cả mật khẩu đúng; hết hạn khoá thì vào được`, async () => {
    await setupAndLogin();
    cookie = '';
    for (let i = 0; i < MAX_FAILED_LOGINS; i += 1) {
      assert.equal((await call('POST', '/api/login', { password: 'sai' })).status, 401);
    }
    const locked = await call('POST', '/api/login', { password: PASS });
    assert.equal(locked.status, 429);
    assert.match(locked.json.error, /quá nhiều lần/);
    now += LOCKOUT_MS + 1;
    const ok = await call('POST', '/api/login', { password: PASS });
    assert.equal(ok.status, 200);
    adopt(ok);
    assert.equal((await call('GET', '/api/state')).json.loggedIn, true);
  });

  it('phiên hết hạn sau 8 giờ; đăng xuất xoá phiên', async () => {
    await setupAndLogin();
    assert.equal((await call('GET', '/api/keys')).status, 200);
    now += SESSION_TTL_MS + 1;
    assert.equal((await call('GET', '/api/keys')).status, 401);
    const again = await call('POST', '/api/login', { password: PASS });
    adopt(again);
    assert.equal((await call('POST', '/api/logout')).status, 200);
    assert.equal((await call('GET', '/api/keys')).status, 401);
  });

  it('PUT ?create=1 (Thêm kết nối, mã tự sinh): mã đã có thì 409, kết nối cũ giữ nguyên', async () => {
    await setupAndLogin();
    assert.equal((await call('PUT', '/api/connections/kt-a?create=1', { name: 'Kho A', readString: ADO })).status, 200);
    assert.equal((await call('PUT', '/api/connections/kt-a?create=1', { name: 'Kho khác', readString: ADO })).status, 409);
    const list = JSON.parse((await call('GET', '/api/connections')).text);
    assert.deepEqual(list.map((conn: { id: string; name: string }) => [conn.id, conn.name]), [['kt-a', 'Kho A']]);
  });

  it('PUT kết nối: nhật ký ghi TÊN trường đổi với người làm là quản trị, không bao giờ ghi/trả chuỗi', async () => {
    await setupAndLogin();
    const created = await call('PUT', '/api/connections/kt-a', { name: 'Kho A', readString: ADO, mode: 'chi-doc' });
    assert.equal(created.status, 200);
    assert.doesNotMatch(created.text, new RegExp(PASSWORD));
    assert.equal((await call('PUT', '/api/connections/kt-a', { mode: 'doc-ghi' })).status, 200);
    assert.equal((await call('PUT', '/api/connections/moi', { name: 'M' })).status, 400);
    const puts = readRecentAudit(dir).filter((entry) => entry.tool === 'put').reverse();
    assert.deepEqual(puts.map((entry) => entry.changed), [['name', 'mode', 'readString'], ['mode'], ['name']]);
    assert.ok(puts.every((entry) => entry.actor.kind === 'admin'));
    assert.ok(puts[2].error);
    // Trang quản trị gửi lại đủ trường cũ khi chỉ đổi tên: nhật ký chỉ ghi trường đổi thật.
    await call('PUT', '/api/connections/kt-a', { name: ' Kho B ', mode: 'doc-ghi', encrypt: true, trustServerCertificate: true, writeString: null });
    assert.deepEqual(readRecentAudit(dir)[0].changed, ['name']);
    assert.doesNotMatch(fs.readFileSync(path.join(dir, fs.readdirSync(dir).find((name) => name.startsWith('audit-'))!), 'utf8'), new RegExp(PASSWORD));
    const list = await call('GET', '/api/connections');
    assert.equal(list.json[0].mode, 'doc-ghi');
    assert.doesNotMatch(list.text, new RegExp(PASSWORD));
  });

  it('mã kết nối/khoá trên URL hỏng (%E0) -> 400, không làm sập server', async () => {
    await setupAndLogin();
    assert.equal((await call('PUT', '/api/connections/%E0', { name: 'x' })).status, 400);
    assert.equal((await call('DELETE', '/api/keys/%E0')).status, 400);
    assert.equal((await call('GET', '/api/state')).status, 200);
  });

  it('xoá kết nối gỡ nó khỏi mọi khoá; tạo lại cùng mã không tự mở lại quyền cũ', async () => {
    await setupAndLogin();
    await call('PUT', '/api/connections/kt-a', { name: 'Kho A', readString: ADO });
    const created = await call('POST', '/api/keys', { name: 'K', connections: ['kt-a'] });
    assert.equal((await call('DELETE', '/api/connections/kt-a')).status, 200);
    assert.deepEqual(keys.get(created.json.key.id)?.connections, []);
    assert.equal((await call('DELETE', '/api/connections/kt-a')).status, 404);
  });

  it('khoá: tạo trả khoá thật đúng một lần, danh sách chỉ có 4 ký tự cuối; kết nối lạ 400; sửa, xoá', async () => {
    await setupAndLogin();
    await call('PUT', '/api/connections/kt-a', { name: 'Kho A', readString: ADO });
    assert.equal((await call('POST', '/api/keys', { name: 'K', connections: ['khong-co'] })).status, 400);
    const created = await call('POST', '/api/keys', { name: 'Kế toán', connections: ['kt-a'], canWrite: false });
    assert.equal(created.status, 200);
    const { secret, key } = created.json;
    assert.match(secret, /^sqlsrvmcp_/);
    assert.equal(key.last4, secret.slice(-4));
    const list = await call('GET', '/api/keys');
    assert.equal(list.json.length, 1);
    assert.ok(!list.text.includes(secret), 'danh sách không chứa khoá thật');
    assert.ok(!('hash' in list.json[0]));
    const patched = await call('PATCH', `/api/keys/${key.id}`, { name: 'Kế toán 2', canWrite: true });
    assert.equal(patched.json.name, 'Kế toán 2');
    assert.equal(patched.json.canWrite, true);
    assert.equal((await call('PATCH', `/api/keys/${key.id}`, { connections: ['khong-co'] })).status, 400);
    assert.equal((await call('DELETE', `/api/keys/${key.id}`)).status, 200);
    assert.equal(keys.authenticate(secret), undefined, 'xoá là thu hồi ngay');
    assert.equal((await call('DELETE', `/api/keys/${key.id}`)).status, 404);
  });

  it('nhật ký: mới trước, lọc theo kết nối và theo khoá, tối đa 200 dòng', async () => {
    await setupAndLogin();
    const audit = createAuditLog(dir);
    const actorA = { kind: 'key' as const, keyId: 'id-a', keyName: 'A' };
    const actorB = { kind: 'key' as const, keyId: 'id-b', keyName: 'B' };
    for (let i = 0; i < 205; i += 1) await audit.write({ connection: 'kt-a', tool: 'query', actor: actorA, sql: `SELECT ${i}`, ms: 1 });
    await audit.write({ connection: 'kt-b', tool: 'query', actor: actorB, sql: 'SELECT b', ms: 1 });
    fs.appendFileSync(path.join(dir, fs.readdirSync(dir).find((name) => name.startsWith('audit-'))!), '{dòng hỏng\n');
    const all = await call('GET', '/api/logs');
    assert.equal(all.json.length, 200);
    assert.equal(all.json[0].sql, 'SELECT b');
    const byKey = await call('GET', '/api/logs?key=id-b');
    assert.deepEqual(byKey.json.map((entry: { sql: string }) => entry.sql), ['SELECT b']);
    const byConn = await call('GET', '/api/logs?connection=kt-a');
    assert.equal(byConn.json[0].sql, 'SELECT 204');
    assert.ok(byConn.json.every((entry: { connection: string }) => entry.connection === 'kt-a'));
  });

  it('đổi mật khẩu: sai mật khẩu cũ 400; đổi xong mọi phiên cũ mất hiệu lực, phiên mới dùng được', async () => {
    await setupAndLogin();
    const oldCookie = cookie;
    assert.equal((await call('POST', '/api/password', { current: 'sai', next: 'mat-khau-moi-2' })).status, 400);
    const changed = await call('POST', '/api/password', { current: PASS, next: 'mat-khau-moi-2' });
    assert.equal(changed.status, 200);
    adopt(changed);
    assert.notEqual(cookie, oldCookie);
    assert.equal((await call('GET', '/api/keys')).status, 200);
    assert.equal((await call('GET', '/api/keys', undefined, { Cookie: oldCookie })).status, 401);
    cookie = '';
    assert.equal((await call('POST', '/api/login', { password: PASS })).status, 401);
    assert.equal((await call('POST', '/api/login', { password: 'mat-khau-moi-2' })).status, 200);
  });

  it('reset-admin xoá mật khẩu: trang quay về màn tạo mật khẩu, kết nối và khoá giữ nguyên', async () => {
    await setupAndLogin();
    await call('PUT', '/api/connections/kt-a', { name: 'Kho A', readString: ADO });
    await call('POST', '/api/keys', { name: 'K', connections: ['kt-a'] });
    assert.equal(new AdminPasswordStore(dir).reset(), true);
    assert.equal(new AdminPasswordStore(dir).reset(), false);
    assert.equal((await call('GET', '/api/state')).json.passwordSet, false);
    assert.equal(new ConnectionStore(dir).list().length, 1);
    assert.equal(new KeyStore(dir).list().length, 1);
  });
});
