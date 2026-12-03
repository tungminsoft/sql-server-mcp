// Đầu cuối qua HTTP thật với client MCP chính thức và driver SQL giả:
// khoá sai/thiếu, lọc công cụ và kết nối theo khoá, xoá khoá, phân trang, nhật ký theo khoá.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

import type { AuditEntry } from '../src/audit-log.js';
import { loadConfig } from '../src/config.js';
import { ConnectionStore } from '../src/connection-store.js';
import { createHttpHandler } from '../src/http-server.js';
import { KeyStore } from '../src/key-store.js';
import { createMcpRequestHandler, maskNames } from '../src/mcp-endpoint.js';
import { createSqlRunner } from '../src/sql-runner.js';
import { ADO, PASSWORD, makeFakeDriver } from './helpers/fake-sql-driver.js';

type ToolResult = { content: Array<{ type: string; text?: string }>; isError?: boolean };
const textOf = (result: unknown) => ((result as ToolResult).content[0]?.text ?? '');

describe('đầu MCP /mcp', () => {
  let dir: string;
  let fake: ReturnType<typeof makeFakeDriver>;
  let keys: KeyStore;
  let store: ConnectionStore;
  let audits: AuditEntry[];
  let server: http.Server;
  let base: string;
  const clients: Client[] = [];

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlmcp-mcp-'));
    fake = makeFakeDriver();
    audits = [];
    store = new ConnectionStore(dir);
    store.put('kt-a', { name: 'Kho A', readString: ADO, mode: 'doc-ghi' });
    store.put('kt-b', { name: 'Kho B', readString: ADO, mode: 'doc-ghi' });
    store.put('kt-c', { name: 'Kho C', readString: ADO });
    keys = new KeyStore(dir);
    const runner = createSqlRunner({ store, audit: { write: async (entry) => void audits.push(entry) }, driver: fake.driver, queryTimeoutMs: 1000 });
    const mcp = createMcpRequestHandler({ keys, store, runner, version: '0.0.0-test' });
    const admin = async () => {
      throw new Error('không gọi API quản trị trong tệp test này');
    };
    server = http.createServer(createHttpHandler({ version: '0.0.0-test', allowedHosts: ['sql-server-mcp'], mcp, admin }));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close().catch(() => undefined)));
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function connect(secret: string): Promise<Client> {
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${secret}` } } }),
    );
    clients.push(client);
    return client;
  }

  const toolNames = async (client: Client) => (await client.listTools()).tools.map((tool) => tool.name).sort();

  it('/health không cần khoá và báo tên, phiên bản, apiVersion', async () => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, name: 'sql-server-mcp', version: '0.0.0-test', apiVersion: 1 });
  });

  it('thiếu hoặc sai khoá -> 401 có WWW-Authenticate; client không kết nối được', async () => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    for (const auth of [undefined, 'Bearer sai', 'Bearer sqlsrvmcp_sai', 'sqlsrvmcp_khong-co-bearer']) {
      const res = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(auth ? { Authorization: auth } : {}) },
        body,
      });
      assert.equal(res.status, 401, String(auth));
      assert.match(res.headers.get('www-authenticate') ?? '', /^Bearer/);
    }
    await assert.rejects(connect('sqlsrvmcp_sai'));
  });

  it('đường lạ -> 404', async () => {
    assert.equal((await fetch(`${base}/khong-co`)).status, 404);
  });

  it('/mcp chỉ nhận Host loopback hoặc tên khai trong SQL_SERVER_MCP_ALLOWED_HOSTS', async () => {
    const { secret } = keys.create({ name: 'K', connections: ['kt-a'] });
    const port = new URL(base).port;
    const call = (host: string) =>
      new Promise<number>((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { Host: host, Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' } },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
      });
    assert.equal(await call('evil.example:80'), 403);
    assert.notEqual(await call(`sql-server-mcp:${port}`), 403);
    assert.notEqual(await call(`localhost:${port}`), 403);
  });

  it('khoá chỉ đọc: không có sql_execute, chỉ thấy kết nối của mình, máy chủ/DB bị che', async () => {
    const { secret } = keys.create({ name: 'Chỉ đọc A', connections: ['kt-a'], canWrite: false });
    const client = await connect(secret);
    assert.deepEqual(await toolNames(client), ['sql_list_connections', 'sql_query', 'sql_schema']);
    const listed = JSON.parse(textOf(await client.callTool({ name: 'sql_list_connections', arguments: {} })));
    assert.deepEqual(listed, [{ id: 'kt-a', name: 'Kho A', mode: 'doc-ghi', canWrite: false, server: 'db***44', database: '***' }]);
  });

  it('khoá đọc-ghi có kết nối doc-ghi: có sql_execute, COMMIT; kết nối chi-doc vẫn bị từ chối', async () => {
    const { secret } = keys.create({ name: 'Ghi A+C', connections: ['kt-a', 'kt-c'], canWrite: true });
    const client = await connect(secret);
    const tools = (await client.listTools()).tools;
    const execute = tools.find((tool) => tool.name === 'sql_execute');
    assert.ok(execute);
    assert.equal(execute.annotations?.destructiveHint, true);
    assert.equal(tools.find((tool) => tool.name === 'sql_query')?.annotations?.readOnlyHint, true);
    const ok = await client.callTool({ name: 'sql_execute', arguments: { connection: 'kt-a', sql: 'DELETE FROM t WHERE id=1' } });
    assert.match(textOf(ok), /ảnh hưởng 3 dòng/);
    assert.ok(fake.log.includes('commit'));
    const denied = (await client.callTool({ name: 'sql_execute', arguments: { connection: 'Kho C', sql: 'DELETE FROM t' } })) as ToolResult;
    assert.equal(denied.isError, true);
    assert.match(textOf(denied), /chỉ được đọc/);
  });

  it('khoá đọc-ghi nhưng chỉ có kết nối chi-doc: không có sql_execute', async () => {
    const { secret } = keys.create({ name: 'Ghi C', connections: ['kt-c'], canWrite: true });
    assert.ok(!(await toolNames(await connect(secret))).includes('sql_execute'));
  });

  it('kết nối ngoài khoá: báo như không tồn tại, không chạy gì', async () => {
    const { secret } = keys.create({ name: 'A', connections: ['kt-a'] });
    const client = await connect(secret);
    for (const ref of ['kt-b', 'Kho B', 'khong-co']) {
      const result = (await client.callTool({ name: 'sql_query', arguments: { connection: ref, sql: 'SELECT 1' } })) as ToolResult;
      assert.equal(result.isError, true);
      assert.match(textOf(result), new RegExp(`Không có kết nối "${ref}" hoặc khoá này không được dùng`));
    }
    assert.deepEqual(fake.configs, []);
  });

  it('xoá khoá: lời gọi kế tiếp của cùng client bị 401', async () => {
    const { key, secret } = keys.create({ name: 'A', connections: ['kt-a'] });
    const client = await connect(secret);
    await client.callTool({ name: 'sql_query', arguments: { connection: 'kt-a', sql: 'SELECT 1' } });
    keys.remove(key.id);
    await assert.rejects(client.callTool({ name: 'sql_query', arguments: { connection: 'kt-a', sql: 'SELECT 1' } }));
  });

  it('bớt kết nối khỏi khoá có tác dụng ngay lời gọi kế tiếp', async () => {
    const { key, secret } = keys.create({ name: 'A', connections: ['kt-a', 'kt-b'] });
    const client = await connect(secret);
    keys.update(key.id, { connections: ['kt-b'] });
    const result = (await client.callTool({ name: 'sql_query', arguments: { connection: 'kt-a', sql: 'SELECT 1' } })) as ToolResult;
    assert.equal(result.isError, true);
  });

  it('phân trang: 450 dòng qua offset 0/200/400 đủ và không trùng; trang cuối không gợi ý trang kế', async () => {
    fake.setResult({ columns: ['n'], rows: Array.from({ length: 450 }, (_, i) => [i]), rowsAffected: 0 });
    const { secret } = keys.create({ name: 'A', connections: ['kt-a'] });
    const client = await connect(secret);
    const seen: number[] = [];
    let offset: number | undefined = 0;
    const pages: string[] = [];
    while (offset !== undefined) {
      const page = textOf(await client.callTool({ name: 'sql_query', arguments: { connection: 'kt-a', sql: 'SELECT n FROM t ORDER BY n', offset } }));
      pages.push(page);
      for (const match of page.matchAll(/^\| (\d+) \|$/gm)) seen.push(Number(match[1]));
      const next = /offset=(\d+) để lấy trang kế/.exec(page);
      offset = next ? Number(next[1]) : undefined;
    }
    assert.equal(pages.length, 3);
    assert.match(pages[0], /^Tổng 450 dòng, đang hiện dòng 1-200\./);
    assert.match(pages[2], /dòng 401-450\./);
    assert.deepEqual(seen, Array.from({ length: 450 }, (_, i) => i));
    const past = textOf(await client.callTool({ name: 'sql_query', arguments: { connection: 'kt-a', sql: 'SELECT 1', offset: 999 } }));
    assert.match(past, /vượt quá tổng 450 dòng/);
  });

  it('nhật ký ghi tên khoá cho từng lệnh; lỗi không lộ mật khẩu', async () => {
    const { secret } = keys.create({ name: 'Nhóm kế toán', connections: ['kt-a'] });
    const client = await connect(secret);
    await client.callTool({ name: 'sql_query', arguments: { connection: 'kt-a', sql: 'SELECT 1' } });
    fake.failOnce();
    const failed = await client.callTool({ name: 'sql_query', arguments: { connection: 'kt-a', sql: 'SELECT 2' } });
    assert.ok(!textOf(failed).includes(PASSWORD));
    assert.deepEqual(audits.map((entry) => entry.actor), [
      { kind: 'key', keyId: audits[0].actor.kind === 'key' ? audits[0].actor.keyId : '', keyName: 'Nhóm kế toán' },
      { kind: 'key', keyId: audits[0].actor.kind === 'key' ? audits[0].actor.keyId : '', keyName: 'Nhóm kế toán' },
    ]);
  });

  it('quá 10.000 dòng: driver được dặn trần, câu trả lời báo bị cắt, phân trang trong phạm vi trần', async () => {
    fake.setResult({ columns: ['n'], rows: Array.from({ length: 10_050 }, (_, i) => [i]), rowsAffected: 0 });
    const { secret } = keys.create({ name: 'A', connections: ['kt-a'] });
    const client = await connect(secret);
    const first = textOf(await client.callTool({ name: 'sql_query', arguments: { connection: 'kt-a', sql: 'SELECT n FROM t' } }));
    assert.match(first, /^Kết quả bị cắt ở 10\.000 dòng \(còn dòng chưa đọc\): thêm WHERE\/TOP để thu hẹp\.\nTổng 10000 dòng, đang hiện dòng 1-200\./);
    assert.deepEqual(fake.queryOptions.at(-1), { maxRows: 10_000 });
    assert.equal(fake.streamedRows.at(-1), 10_001);
    const last = textOf(await client.callTool({ name: 'sql_query', arguments: { connection: 'kt-a', sql: 'SELECT n FROM t', offset: 9_800 } }));
    assert.match(last, /dòng 9801-10000\./);
    assert.doesNotMatch(last, /trang kế/);
    assert.match(last, /bị cắt ở 10\.000 dòng/);
  });

  it('câu lỗi trả cho AI che máy chủ, instance, database; nhật ký giữ câu gốc', async () => {
    store.put('kt-dai', { name: 'Kho dài', readString: ADO.replace('Database=KT', 'Database=KeToanChinh') });
    const { secret } = keys.create({ name: 'A', connections: ['kt-dai'] });
    const client = await connect(secret);
    fake.setConnectHook(async () => {
      throw new Error("Failed to connect to DB.vi-du.test\\SQL16:1444 - cannot open database 'KeToanChinh'");
    });
    const result = (await client.callTool({ name: 'sql_query', arguments: { connection: 'kt-dai', sql: 'SELECT 1' } })) as ToolResult;
    assert.equal(result.isError, true);
    const text = textOf(result);
    assert.match(text, /db\*\*\*st\\SQ\*\*\*16:1444/);
    assert.match(text, /'Ke\*\*\*nh'/);
    assert.ok(!/vi-du|KeToanChinh|SQL16/i.test(text), text);
    assert.match(audits.at(-1)?.error ?? '', /DB\.vi-du\.test\\SQL16.*KeToanChinh/);
  });

  it('sql_schema: tên bảng lạ bị từ chối, tên hợp lệ chạy truy vấn có tham số', async () => {
    const { secret } = keys.create({ name: 'A', connections: ['kt-a'] });
    const client = await connect(secret);
    const bad = (await client.callTool({ name: 'sql_schema', arguments: { connection: 'kt-a', table: "x'; DROP TABLE t--" } })) as ToolResult;
    assert.equal(bad.isError, true);
    const good = await client.callTool({ name: 'sql_schema', arguments: { connection: 'kt-a', table: 'dbo.HoaDon' } });
    assert.match(textOf(good), /3 dòng/);
    assert.ok(fake.log.some((line) => line.includes('INFORMATION_SCHEMA.COLUMNS')));
  });
});

describe('maskNames', () => {
  it('tên dài trước, không phân biệt hoa thường, bỏ tên dưới 3 ký tự', () => {
    assert.equal(maskNames('to DB.vi-du.test and db.vi-du.test.x KT', ['vi-du', 'db.vi-du.test', 'KT']), 'to db***st and db***st.x KT');
    assert.equal(maskNames('không có gì', ['may-chu']), 'không có gì');
    assert.equal(maskNames('a+b(c) lỗi', ['a+b(c)']), 'a+***c) lỗi');
  });
});

describe('config', () => {
  it('mặc định 127.0.0.1:47201; Windows từ chối host khác loopback', () => {
    const config = loadConfig({}, 'linux');
    assert.equal(config.host, '127.0.0.1');
    assert.equal(config.port, 47201);
    assert.equal(config.dataDir, '/var/lib/sql-server-mcp');
    assert.throws(() => loadConfig({ SQL_SERVER_MCP_HOST: '0.0.0.0' }, 'win32'), /chỉ được nghe 127.0.0.1/);
    assert.equal(loadConfig({ SQL_SERVER_MCP_HOST: '0.0.0.0' }, 'linux').host, '0.0.0.0');
    assert.match(loadConfig({ ProgramData: 'C:\\PD' }, 'win32').dataDir, /PD.sql-server-mcp.data$/);
    assert.deepEqual(loadConfig({ SQL_SERVER_MCP_ALLOWED_HOSTS: ' sql-server-mcp , Other ' }, 'linux').allowedHosts, ['sql-server-mcp', 'other']);
    assert.throws(() => loadConfig({ SQL_SERVER_MCP_PORT: 'abc' }, 'linux'), /PORT/);
  });
});
