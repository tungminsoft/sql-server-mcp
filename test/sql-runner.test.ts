// Runner với driver giả: ROLLBACK/COMMIT, lọc mật khẩu, câu tự COMMIT, pool, thử kết nối chưa lưu.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createAuditLog, type Actor, type AuditEntry } from '../src/audit-log.js';
import { ConnectionStore } from '../src/connection-store.js';
import { createSqlRunner } from '../src/sql-runner.js';
import { ADO, PASSWORD, makeFakeDriver } from './helpers/fake-sql-driver.js';

const ACTOR: Actor = { kind: 'key', keyId: 'k1', keyName: 'Kế toán' };
const hasStatus = (status: number) => (error: { status?: number }) => error.status === status;

describe('sql-runner', () => {
  let dir: string;
  let fake: ReturnType<typeof makeFakeDriver>;
  let audits: AuditEntry[];
  let store: ConnectionStore;
  let runner: ReturnType<typeof createSqlRunner>;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlmcp-run-'));
    fake = makeFakeDriver();
    audits = [];
    store = new ConnectionStore(dir);
    store.put('doc', { name: 'Chỉ đọc', readString: ADO });
    store.put('ghi', { name: 'Đọc ghi', mode: 'doc-ghi', readString: ADO });
    store.put('la-db', { name: 'Tên lạ', readString: ADO.replace('Database=KT', 'Database=a]b') });
    runner = createSqlRunner({ store, audit: { write: async (entry) => void audits.push(entry) }, driver: fake.driver, queryTimeoutMs: 1000 });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('query luôn ROLLBACK, dùng ý định ReadOnly, không COMMIT; ngày/bigint ra JSON được; nhật ký ghi tên khoá', async () => {
    const result = await runner.query('ghi', 'UPDATE t SET a=1', ACTOR);
    assert.deepEqual(result, { columns: ['a'], rows: [[1], ['2026-01-02T03:04:05.000Z'], ['10']] });
    assert.deepEqual(fake.userLog(), ['begin', 'query:UPDATE t SET a=1', 'rollback']);
    assert.equal(fake.configs[0].readOnlyIntent, true);
    assert.equal(audits[0].sql, 'UPDATE t SET a=1');
    assert.deepEqual(audits[0].actor, ACTOR);
  });

  it('query lỗi vẫn ROLLBACK; thông báo lỗi và nhật ký không chứa mật khẩu', async () => {
    fake.failOnce();
    await assert.rejects(runner.query('doc', 'SELECT 1', ACTOR), (error: Error & { status?: number }) => {
      assert.equal(error.status, 502);
      assert.ok(!error.message.includes(PASSWORD));
      return true;
    });
    assert.ok(fake.log.includes('rollback'));
    assert.ok(!JSON.stringify(audits).includes(PASSWORD));
    assert.match(audits[0].error ?? '', /Login failed/);
  });

  it('execute trên chi-doc -> 403 và không mở kết nối', async () => {
    await assert.rejects(runner.execute('doc', 'DELETE FROM t', ACTOR), hasStatus(403));
    assert.deepEqual(fake.userLog(), []);
    assert.match(audits[0].error ?? '', /chỉ đọc/);
  });

  it('execute trên doc-ghi: COMMIT khi xong, ROLLBACK khi lỗi', async () => {
    assert.deepEqual(await runner.execute('ghi', 'DELETE FROM t', ACTOR), { rowsAffected: 3 });
    assert.deepEqual(fake.userLog(), ['begin', 'query:DELETE FROM t', 'commit']);
    assert.equal(fake.configs[0].readOnlyIntent, false);
    fake.log.length = 0;
    fake.failOnce();
    await assert.rejects(runner.execute('ghi', 'DELETE FROM t', ACTOR), hasStatus(502));
    assert.deepEqual(fake.userLog(), ['begin', 'query:DELETE FROM t', 'rollback']);
  });

  it('trần dòng: query/schema dặn driver đọc tối đa maxRows, quá thì truncated; execute và câu dò nội bộ không bị dặn', async () => {
    const capped = createSqlRunner({ store, audit: { write: async () => undefined }, driver: fake.driver, queryTimeoutMs: 1000, maxRows: 5 });
    fake.setResult({ columns: ['n'], rows: Array.from({ length: 12 }, (_, i) => [i]), rowsAffected: 0 });
    const result = await capped.query('doc', 'SELECT n FROM t', ACTOR);
    assert.equal(result.truncated, true);
    assert.equal(result.rows.length, 5);
    assert.equal(fake.streamedRows.at(-1), 6);
    assert.equal((await capped.schema('doc', undefined, ACTOR)).truncated, true);
    fake.setResult({ columns: ['n'], rows: [[1], [2]], rowsAffected: 0 });
    assert.equal((await capped.query('doc', 'SELECT 1', ACTOR)).truncated, undefined);
    await capped.execute('ghi', 'DELETE FROM t', ACTOR);
    await capped.test('doc', ACTOR);
    assert.deepEqual(fake.queryOptions, [{ maxRows: 5 }, { maxRows: 5 }, { maxRows: 5 }, {}, {}, {}]);
  });

  it('kết nối không tồn tại -> 404; câu trống -> 400', async () => {
    await assert.rejects(runner.query('khong-co', 'SELECT 1', ACTOR), hasStatus(404));
    await assert.rejects(runner.query('doc', '  ', ACTOR), hasStatus(400));
  });

  it('test(): lỗi kết nối ném 502, báo login đọc có quyền INSERT (readCanWrite)', async () => {
    assert.equal((await runner.test('doc', ACTOR)).readCanWrite, true);
    fake.failOnce();
    await assert.rejects(runner.test('doc', ACTOR), hasStatus(502));
  });

  it('invalidate đóng pool đang mở', async () => {
    await runner.query('doc', 'SELECT 1', ACTOR);
    runner.invalidate('doc');
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(fake.log.includes('close'));
  });

  it('câu tự COMMIT (TRANCOUNT về 0): báo lỗi rõ cho AI và nhật ký đánh dấu escaped', async () => {
    fake.setTrancount(0);
    await assert.rejects(runner.query('doc', 'COMMIT; DELETE FROM t', ACTOR), (error: Error & { status?: number }) => {
      assert.equal(error.status, 409);
      assert.match(error.message, /tự COMMIT/);
      return true;
    });
    assert.equal(audits.at(-1)?.escaped, true);
    assert.equal(audits.at(-1)?.sql, 'COMMIT; DELETE FROM t');
  });

  it('lỗi 266 của SQL Server thật (COMMIT trong câu) cũng là thoát, không phải lỗi thường', async () => {
    fake.fail266Once();
    await assert.rejects(runner.query('doc', 'COMMIT; DELETE FROM t', ACTOR), hasStatus(409));
    assert.equal(audits.at(-1)?.escaped, true);
  });

  it('ROLLBACK cuối lệnh hỏng: ghi vào nhật ký chứ không nuốt im, kết quả vẫn trả', async () => {
    fake.failRollbackOnce();
    await runner.query('doc', 'SELECT 1', ACTOR);
    assert.equal(audits.at(-1)?.rollbackError, 'rollback boom');
  });

  it('mỗi lệnh bắt đầu bằng USE [db] có thoát dấu ] và đặt lại SET mặc định', async () => {
    await runner.query('la-db', 'SELECT 1', ACTOR);
    const prefix = fake.log.find((line) => line.startsWith('query:USE'));
    assert.ok(prefix?.startsWith('query:USE [a]]b]; SET NOCOUNT OFF;'), prefix);
    assert.ok(prefix?.includes('SET TRANSACTION ISOLATION LEVEL READ COMMITTED'));
  });

  it('kết nối hỏng không để lại ô nhớ hỏng: lần sau thử mở lại', async () => {
    fake.setConnectHook(async () => {
      fake.setConnectHook(null);
      throw new Error('mất mạng');
    });
    await assert.rejects(runner.query('doc', 'SELECT 1', ACTOR), hasStatus(502));
    await runner.query('doc', 'SELECT 1', ACTOR);
    assert.equal(fake.configs.length, 2);
  });

  it('lời hứa kết nối cũ thất bại muộn không xoá nhầm pool mới sau invalidate', async () => {
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const connecting = new Promise<void>((resolve) => (started = resolve));
    fake.setConnectHook(async () => {
      fake.setConnectHook(null);
      started();
      await gate;
      throw new Error('hỏng muộn');
    });
    const first = runner.query('doc', 'SELECT 1', ACTOR);
    await connecting;
    runner.invalidate('doc');
    await runner.query('doc', 'SELECT 1', ACTOR);
    release();
    await assert.rejects(first, hasStatus(502));
    await runner.query('doc', 'SELECT 1', ACTOR);
    // Hai lần mở: lời hứa cũ (hỏng) và pool mới; lần thứ ba dùng lại pool mới, không mở thêm.
    assert.equal(fake.configs.length, 2);
  });

  describe('testDraft (kết nối chưa lưu)', () => {
    const NEW_HOST = ADO.replace('db.vi-du.test', 'may-moi.example').replace('sa_doc', 'user_moi');
    type DraftReply = { ok: boolean; readCanWrite?: boolean; writeOk?: boolean; readSource?: string; writeSource?: string };
    const probe = async (body: Record<string, unknown>): Promise<DraftReply> => runner.testDraft(store.resolveDraft(body), { kind: 'admin' });

    it('có chuỗi đọc: thử đúng chuỗi đó, không lưu gì, pool tạm được đóng', async () => {
      const before = fs.readFileSync(path.join(dir, 'connections.json'), 'utf8');
      const reply = await probe({ readString: NEW_HOST, encrypt: false });
      assert.equal(reply.ok, true);
      assert.equal(reply.readCanWrite, true);
      assert.equal(fake.configs[0].conn.server, 'may-moi.example');
      assert.equal(fake.configs[0].conn.user, 'user_moi');
      assert.equal(fake.configs[0].encrypt, false);
      assert.equal(fs.readFileSync(path.join(dir, 'connections.json'), 'utf8'), before);
      assert.ok(fake.log.includes('close'));
      assert.equal(audits.at(-1)?.tool, 'test');
      assert.ok(!JSON.stringify(audits).includes(PASSWORD) && !JSON.stringify(audits).includes('may-moi'));
    });

    it('chỉ có id: dùng chuỗi đã lưu, lấy cờ TLS từ nội dung gửi', async () => {
      assert.equal((await probe({ id: 'doc', encrypt: false, trustServerCertificate: false })).ok, true);
      assert.equal(fake.configs[0].conn.password, PASSWORD);
      assert.equal(fake.configs[0].encrypt, false);
      assert.equal(fake.configs[0].trustServerCertificate, false);
      assert.equal(store.resolve('doc')?.encrypt, true);
    });

    it('chuỗi đọc mới + id: không mượn chuỗi ghi đã lưu (có thể trỏ host cũ)', async () => {
      store.put('hai', { name: 'Hai', readString: ADO, writeString: ADO.replace('sa_doc', 'sa_ghi') });
      const reply = await probe({ id: 'hai', readString: NEW_HOST });
      assert.equal(reply.writeOk, undefined);
      assert.equal(fake.configs.length, 1);
      fake.configs.length = 0;
      assert.equal((await probe({ id: 'hai', mode: 'doc-ghi' })).writeOk, true);
      assert.equal(fake.configs[1].conn.user, 'sa_ghi');
      assert.equal(fake.configs[1].readOnlyIntent, false);
    });

    it('chuỗi ghi hỏng thì writeOk=false và lỗi không lộ mật khẩu', async () => {
      let connects = 0;
      fake.setConnectHook(async () => {
        if (++connects === 2) throw new Error(`Login failed Password=${PASSWORD}`);
      });
      const reply = await probe({ readString: ADO, writeString: ADO.replace('sa_doc', 'sa_ghi'), mode: 'doc-ghi' });
      assert.equal(reply.ok, true);
      assert.equal(reply.writeOk, false);
      assert.ok(!JSON.stringify(reply).includes(PASSWORD));
    });

    it('đọc không kết nối được: ok:false, lỗi đã lọc mật khẩu, nhật ký có lỗi', async () => {
      fake.setConnectHook(async () => {
        throw new Error(`Login failed for user 'x' Password=${PASSWORD}`);
      });
      const reply = await probe({ readString: ADO });
      assert.equal(reply.ok, false);
      assert.ok(!JSON.stringify(reply).includes(PASSWORD));
      assert.match(audits.at(-1)?.error ?? '', /Login failed/);
    });

    it('chế độ lấy từ màn hình: doc-ghi thử đường ghi, chi-doc thì không; báo nguồn chuỗi', async () => {
      const writeMode = await probe({ id: 'doc', mode: 'doc-ghi' });
      assert.equal(writeMode.writeOk, true);
      assert.equal(writeMode.writeSource, 'read');
      assert.equal(writeMode.readSource, 'saved');
      store.put('doc', { mode: 'doc-ghi' });
      fake.configs.length = 0;
      const readMode = await probe({ id: 'doc', mode: 'chi-doc', writeString: NEW_HOST });
      assert.equal(readMode.writeOk, undefined);
      assert.equal(fake.configs.length, 1);
      const typed = await probe({ readString: NEW_HOST, writeString: ADO, mode: 'doc-ghi' });
      assert.equal(typed.readSource, 'typed');
      assert.equal(typed.writeSource, 'typed');
    });

    it('thiếu chuỗi và id, id lạ, chuỗi hỏng, cờ/mode lạ -> 400', () => {
      for (const body of [{}, { id: 'khong-co' }, { readString: 'rác' }, { readString: ADO, encrypt: 'có' }, { readString: ADO, mode: 'xoá-hết' }]) {
        assert.throws(() => store.resolveDraft(body), hasStatus(400), JSON.stringify(body));
      }
    });
  });
});

describe('audit-log', () => {
  it('ghi một dòng JSON có SQL đầy đủ và tên khoá', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlmcp-audit-'));
    try {
      await createAuditLog(dir).write({ connection: 'c', tool: 'query', actor: ACTOR, sql: 'SELECT 1', ms: 5 });
      const file = fs.readdirSync(dir).find((name) => name.startsWith('audit-'));
      assert.ok(file);
      const line = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      assert.equal(line.sql, 'SELECT 1');
      assert.equal(line.actor.keyName, 'Kế toán');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
