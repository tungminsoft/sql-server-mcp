// Hàm đọc có trần của driver mssql thật, chạy trên một yêu cầu giả phát sự kiện như `mssql` ở chế độ stream.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';

import { streamCapped } from '../src/sql-driver.js';

/** Yêu cầu giả: `query` phát dần từng dòng; `cancel` dừng phát và báo ECANCEL như tedious. */
function fakeRequest(totalRows: number, extraRecordset = false) {
  const request = new EventEmitter() as EventEmitter & { stream: boolean; cancel(): void; query(text: string): void };
  let cancelled = false;
  let emitted = 0;
  request.stream = false;
  request.cancel = () => {
    cancelled = true;
    queueMicrotask(() => {
      request.emit('error', Object.assign(new Error('Canceled.'), { code: 'ECANCEL' }));
      request.emit('done');
    });
  };
  request.query = () => {
    assert.equal(request.stream, true);
    queueMicrotask(() => {
      request.emit('recordset', [{ name: 'n' }]);
      for (let i = 0; i < totalRows && !cancelled; i += 1) {
        emitted += 1;
        request.emit('row', [i]);
      }
      if (cancelled) return;
      if (extraRecordset) {
        request.emit('recordset', [{ name: 'khac' }]);
        request.emit('row', ['bo-qua']);
      }
      request.emit('rowsaffected', totalRows);
      request.emit('done');
    });
  };
  return { request, emitted: () => emitted, cancelled: () => cancelled };
}

const run = (request: unknown, maxRows: number) => streamCapped(request as Parameters<typeof streamCapped>[0], 'SELECT n FROM t', maxRows);

describe('streamCapped', () => {
  it('vượt trần: giữ đúng maxRows dòng, huỷ ngay ở dòng maxRows+1, không đọc tiếp', async () => {
    const fake = fakeRequest(100_000);
    const result = await run(fake.request, 10);
    assert.equal(result.truncated, true);
    assert.deepEqual(result.rows, Array.from({ length: 10 }, (_, i) => [i]));
    assert.deepEqual(result.columns, ['n']);
    assert.equal(fake.cancelled(), true);
    assert.equal(fake.emitted(), 11);
  });

  it('đúng bằng trần hoặc ít hơn: không cắt, không huỷ', async () => {
    for (const total of [10, 3]) {
      const fake = fakeRequest(total);
      const result = await run(fake.request, 10);
      assert.equal(result.truncated, false);
      assert.equal(result.rows.length, total);
      assert.equal(fake.cancelled(), false);
    }
  });

  it('chỉ lấy tập kết quả đầu; lỗi thật (không phải ECANCEL do mình huỷ) được ném ra', async () => {
    const fake = fakeRequest(2, true);
    assert.deepEqual((await run(fake.request, 10)).rows, [[0], [1]]);
    const broken = new EventEmitter() as EventEmitter & { stream: boolean; cancel(): void; query(): void };
    broken.cancel = () => undefined;
    broken.query = () => queueMicrotask(() => broken.emit('error', Object.assign(new Error('Invalid object name'), { code: 'EREQUEST' })));
    await assert.rejects(run(broken, 10), /Invalid object name/);
  });
});
