// Tách chuỗi kết nối và kho kết nối mã hoá.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { parseConnectionInput } from '../src/connection-string-parse.js';
import { ConnectionStore } from '../src/connection-store.js';
import { ADO, PASSWORD } from './helpers/fake-sql-driver.js';

describe('connection-string-parse', () => {
  it('chuỗi ADO: host, instance, cổng, mật khẩu bọc nháy chứa dấu ;', () => {
    assert.deepEqual(parseConnectionInput(ADO), {
      server: 'db.vi-du.test',
      port: 1444,
      instance: 'SQL16',
      database: 'KT',
      user: 'sa_doc',
      password: PASSWORD,
    });
  });

  it('dạng JSON', () => {
    const parsed = parseConnectionInput(JSON.stringify({ server: '10.0.0.5', port: 1433, database: 'D', user: 'u', password: 'p' }));
    assert.equal(parsed.server, '10.0.0.5');
    assert.equal(parsed.port, 1433);
    assert.equal(parsed.password, 'p');
  });

  it('thiếu mật khẩu hoặc server thì từ chối', () => {
    assert.throws(() => parseConnectionInput('Server=a;Database=b;User Id=c'), /thiếu user hoặc mật khẩu/);
    assert.throws(() => parseConnectionInput('Database=b;User Id=c;Password=d'), /thiếu server/);
    assert.throws(() => parseConnectionInput('  '), /trống/);
  });

  it('chuỗi base64 kiểu đã mã hoá không còn được giải: bị coi là chuỗi ADO hỏng', () => {
    assert.throws(() => parseConnectionInput('QUJDREVGR0hJSktMTU5PUA=='), /thiếu server/);
  });
});

describe('connection-store', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlmcp-store-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('mã hoá vòng tròn và file trên đĩa không chứa mật khẩu', () => {
    const store = new ConnectionStore(dir);
    store.put('kt1', { name: 'Kết nối 1', readString: ADO });
    const raw = fs.readFileSync(path.join(dir, 'connections.json'), 'utf8');
    assert.ok(!raw.includes(PASSWORD));
    assert.ok(!raw.includes('sa_doc'));
    assert.equal(new ConnectionStore(dir).resolve('kt1')?.read.password, PASSWORD);
  });

  it('view chỉ có server/database, không user/mật khẩu', () => {
    const view = new ConnectionStore(dir).put('kt1', { name: 'K', readString: ADO });
    const text = JSON.stringify(view);
    assert.ok(!text.includes(PASSWORD) && !text.includes('sa_doc'));
    assert.equal(view.server, 'db.vi-du.test\\SQL16,1444');
    assert.equal(view.mode, 'chi-doc');
  });

  it('PUT không kèm chuỗi giữ chuỗi cũ; kết nối mới bắt buộc có chuỗi', () => {
    const store = new ConnectionStore(dir);
    assert.throws(() => store.put('moi', { name: 'M' }), /phải có chuỗi đọc/);
    store.put('kt1', { name: 'K', readString: ADO });
    store.put('kt1', { name: 'K2', mode: 'doc-ghi', encrypt: false });
    const resolved = store.resolve('kt1');
    assert.equal(resolved?.read.server, 'db.vi-du.test');
    assert.equal(resolved?.read.password, PASSWORD);
    assert.equal(resolved?.mode, 'doc-ghi');
    assert.equal(resolved?.encrypt, false);
  });

  it('PUT kèm trường lạ (server) không đổi host, mật khẩu cũ không đi theo host mới', () => {
    const store = new ConnectionStore(dir);
    store.put('kt1', { name: 'K', readString: ADO });
    const view = store.put('kt1', { name: 'K', server: 'may-la.example' } as never);
    assert.equal(view.server, 'db.vi-du.test\\SQL16,1444');
  });

  it('writeString: null xoá chuỗi ghi riêng', () => {
    const store = new ConnectionStore(dir);
    store.put('kt1', { name: 'K', readString: ADO, writeString: ADO.replace('sa_doc', 'sa_ghi') });
    assert.equal(store.view('kt1')?.hasWriteString, true);
    assert.equal(store.resolve('kt1')?.write?.user, 'sa_ghi');
    store.put('kt1', { writeString: null });
    assert.equal(store.view('kt1')?.hasWriteString, false);
  });

  it('khoá sai thì báo lỗi rõ; mất khoá khi còn dữ liệu thì không tự sinh khoá mới', () => {
    new ConnectionStore(dir).put('kt1', { name: 'K', readString: ADO });
    fs.writeFileSync(path.join(dir, 'key'), Buffer.alloc(32, 7));
    assert.throws(() => new ConnectionStore(dir).list(), /tệp key trong thư mục dữ liệu không khớp/);
    fs.rmSync(path.join(dir, 'key'));
    assert.throws(() => new ConnectionStore(dir), /thiếu tệp key/);
  });

  it('mã kết nối sai định dạng, chuỗi hỏng bị từ chối', () => {
    const store = new ConnectionStore(dir);
    assert.throws(() => store.put('../x', { name: 'K', readString: ADO }), /Mã kết nối/);
    assert.throws(() => store.put('moi', { name: 'M', readString: 'rác' }), (error: { status?: number }) => error.status === 400);
  });
});
