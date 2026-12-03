// Lệnh import-gateway: chuyển kho cổng SQL cũ sang kho mới, không ghi vào thư mục cũ.
import assert from 'node:assert/strict';
import { createCipheriv, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { ConnectionStore } from '../src/connection-store.js';
import { formatImportReport, importGateway } from '../src/import-gateway.js';

const PASSWORD = 'MatKhau;Bi"Mat_123';

function seal(key: Buffer, value: unknown): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(typeof value === 'string' ? value : JSON.stringify(value), 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map((part) => part.toString('base64')).join('.');
}

const READ = { server: 'db.vi-du.test', port: 1444, instance: 'SQL16', database: 'KT', user: 'doc', password: PASSWORD };
const WRITE = { server: 'db.vi-du.test', database: 'KT', user: 'ghi', password: `${PASSWORD}-ghi` };

let root: string;
let oldDir: string;
let newDir: string;
let oldKey: Buffer;

function writeOld(connections: Record<string, unknown>): void {
  fs.writeFileSync(path.join(oldDir, 'key'), oldKey);
  fs.writeFileSync(path.join(oldDir, 'connections.json'), JSON.stringify({ version: 1, connections }));
}

function snapshot(dir: string): Record<string, string> {
  return Object.fromEntries(fs.readdirSync(dir).map((name) => [name, fs.readFileSync(path.join(dir, name)).toString('base64')]));
}

describe('import-gateway', () => {
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ssm-import-'));
    oldDir = path.join(root, 'old');
    newDir = path.join(root, 'new');
    fs.mkdirSync(oldDir);
    oldKey = randomBytes(32);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('nhập chuỗi đọc + ghi, mã hoá lại bằng khoá mới, không đụng thư mục cũ', () => {
    writeOld({
      ke: { id: 'ke', name: 'Kế toán', mode: 'doc-ghi', readString: seal(oldKey, READ), writeString: seal(oldKey, WRITE), encrypt: false, trustServerCertificate: true, updatedAt: '2026-10-01T00:00:00.000Z' },
      kho: { id: 'kho', name: 'Kho', mode: 'chi-doc', readString: seal(oldKey, WRITE), encrypt: true, trustServerCertificate: false, updatedAt: '2026-10-02T00:00:00.000Z' },
    });
    const before = snapshot(oldDir);
    const store = new ConnectionStore(newDir);
    const report = importGateway(oldDir, newDir, store);

    assert.deepEqual(report, { total: 2, imported: ['ke', 'kho'], skipped: [], failed: [] });
    assert.deepEqual(snapshot(oldDir), before);
    assert.notDeepEqual(fs.readFileSync(path.join(newDir, 'key')), oldKey);

    const reopened = new ConnectionStore(newDir);
    const ke = reopened.resolve('ke');
    assert.deepEqual(ke?.read, READ);
    assert.deepEqual(ke?.write, WRITE);
    assert.equal(ke?.mode, 'doc-ghi');
    assert.equal(ke?.encrypt, false);
    assert.equal(reopened.view('kho')?.trustServerCertificate, false);
    assert.equal(reopened.view('kho')?.name, 'Kho');
    assert.equal(reopened.resolve('kho')?.write, undefined);
    // Kho mới không chứa bản rõ.
    assert.ok(!fs.readFileSync(path.join(newDir, 'connections.json'), 'utf8').includes(PASSWORD));
  });

  it('chạy lại thì bỏ qua mã đã có, không ghi đè chỉnh sửa trong kho mới', () => {
    writeOld({ ke: { id: 'ke', name: 'Kế toán', mode: 'chi-doc', readString: seal(oldKey, READ), encrypt: true, trustServerCertificate: true } });
    importGateway(oldDir, newDir, new ConnectionStore(newDir));
    const store = new ConnectionStore(newDir);
    store.put('ke', { name: 'Đã sửa' });
    const report = importGateway(oldDir, newDir, store);
    assert.deepEqual(report, { total: 1, imported: [], skipped: ['ke'], failed: [] });
    assert.equal(new ConnectionStore(newDir).view('ke')?.name, 'Đã sửa');
  });

  it('mục không giải được hoặc sai cấu trúc vào danh sách hỏng, mục khác vẫn nhập; báo cáo không lộ bí mật', () => {
    writeOld({
      tot: { id: 'tot', name: 'Tốt', mode: 'chi-doc', readString: seal(oldKey, READ), encrypt: true, trustServerCertificate: true },
      saikhoa: { id: 'saikhoa', name: 'Sai khoá', mode: 'chi-doc', readString: seal(randomBytes(32), READ), encrypt: true, trustServerCertificate: true },
      chuoitho: { id: 'chuoitho', name: 'Chuỗi thô', mode: 'chi-doc', readString: seal(oldKey, `Server=x;Password=${PASSWORD}`), encrypt: true, trustServerCertificate: true },
      thieu: { id: 'thieu', name: 'Thiếu mật khẩu', mode: 'chi-doc', readString: seal(oldKey, { server: 'x', database: 'd', user: 'u' }), encrypt: true, trustServerCertificate: true },
      macsai: { id: 'Mã Sai', name: 'Mã sai', mode: 'chi-doc', readString: seal(oldKey, READ), encrypt: true, trustServerCertificate: true },
    });
    const report = importGateway(oldDir, newDir, new ConnectionStore(newDir));
    assert.deepEqual(report.imported, ['tot']);
    assert.deepEqual(report.failed.sort(), ['Mã Sai', 'chuoitho', 'saikhoa', 'thieu']);
    const text = formatImportReport(report);
    assert.ok(!text.includes(PASSWORD));
    assert.ok(!text.includes('db.vi-du.test'));
    assert.match(text, /Không đọc được.*: 4/);
  });

  it('từ chối thư mục thiếu key, khoá sai độ dài, hoặc trùng thư mục dữ liệu mới', () => {
    fs.writeFileSync(path.join(oldDir, 'connections.json'), JSON.stringify({ version: 1, connections: {} }));
    assert.throws(() => importGateway(oldDir, newDir, new ConnectionStore(newDir)), /connections\.json và key/);
    fs.writeFileSync(path.join(oldDir, 'key'), randomBytes(16));
    assert.throws(() => importGateway(oldDir, newDir, new ConnectionStore(newDir)), /sai độ dài/);
    writeOld({});
    assert.throws(() => importGateway(oldDir, oldDir, new ConnectionStore(newDir)), /trùng/);
  });
});
