// Kho khoá: chỉ lưu băm, khoá thật trả một lần, xác thực, xoá, kiểm đầu vào.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { KEY_PREFIX, KeyStore } from '../src/key-store.js';

describe('key-store', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlmcp-keys-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('tạo khoá: có tiền tố, tệp trên đĩa không chứa khoá thật, view không có băm', () => {
    const { key, secret } = new KeyStore(dir).create({ name: 'Kế toán', connections: ['kt1'], canWrite: false });
    assert.ok(secret.startsWith(KEY_PREFIX));
    assert.ok(secret.length > KEY_PREFIX.length + 40);
    assert.ok(!fs.readFileSync(path.join(dir, 'keys.json'), 'utf8').includes(secret));
    assert.ok(!('hash' in key));
    assert.deepEqual(key.connections, ['kt1']);
  });

  it('xác thực đúng khoá (kể cả sau khi đọc lại từ đĩa); sai/thiếu tiền tố/rỗng thì không', () => {
    const { key, secret } = new KeyStore(dir).create({ name: 'A', connections: [] });
    const reopened = new KeyStore(dir);
    assert.equal(reopened.authenticate(secret)?.id, key.id);
    assert.equal(reopened.authenticate(`${secret}x`), undefined);
    assert.equal(reopened.authenticate(secret.slice(KEY_PREFIX.length)), undefined);
    assert.equal(reopened.authenticate(''), undefined);
    assert.ok(reopened.get(key.id)?.lastUsedAt);
  });

  it('hai khoá khác nhau trả đúng khoá của mình', () => {
    const store = new KeyStore(dir);
    const a = store.create({ name: 'A' });
    const b = store.create({ name: 'B' });
    assert.equal(store.authenticate(a.secret)?.name, 'A');
    assert.equal(store.authenticate(b.secret)?.name, 'B');
  });

  it('xoá khoá thì xác thực thất bại; sửa khoá giữ băm', () => {
    const store = new KeyStore(dir);
    const { key, secret } = store.create({ name: 'A', connections: ['kt1'] });
    store.update(key.id, { canWrite: true, connections: ['kt1', 'kt2', 'kt2'] });
    assert.deepEqual(store.authenticate(secret)?.connections, ['kt1', 'kt2']);
    assert.equal(store.remove(key.id), true);
    assert.equal(store.authenticate(secret), undefined);
    assert.equal(store.remove(key.id), false);
  });

  it('forgetConnection bỏ kết nối khỏi mọi khoá', () => {
    const store = new KeyStore(dir);
    const { key } = store.create({ name: 'A', connections: ['kt1', 'kt2'] });
    store.forgetConnection('kt1');
    assert.deepEqual(new KeyStore(dir).get(key.id)?.connections, ['kt2']);
  });

  it('đầu vào sai -> 400; sửa khoá không có -> 404', () => {
    const store = new KeyStore(dir);
    const bad = (error: { status?: number }) => error.status === 400;
    assert.throws(() => store.create({ name: '' }), bad);
    assert.throws(() => store.create({ name: 'x'.repeat(81) }), bad);
    assert.throws(() => store.create({ name: 'A', connections: ['../x'] }), bad);
    assert.throws(() => store.create({ name: 'A', connections: 'kt1' }), bad);
    assert.throws(() => store.create({ name: 'A', canWrite: 'có' }), bad);
    assert.throws(() => store.update('khong-co', { name: 'A' }), (error: { status?: number }) => error.status === 404);
  });
});
