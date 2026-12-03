/**
 * API của trang quản trị (`/api/*`). Trang tĩnh ở `public/` gọi vào đây.
 *
 * Ba lớp chặn, theo thứ tự:
 *  1. `Host` phải là loopback (http-server kiểm trước khi tới đây) - chặn DNS rebinding;
 *  2. yêu cầu ghi (khác GET) phải có `Origin` loopback trùng `Host` - chặn trang lạ gửi form;
 *  3. ngoài `state`/`setup`/`login`, phải có cookie phiên; yêu cầu ghi kèm `X-CSRF-Token` khớp phiên.
 *
 * Không route nào trả chuỗi kết nối hay băm khoá; khoá thật chỉ trả đúng một lần lúc tạo.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import { ADMIN_ACTOR, readRecentAudit, type AuditLog } from '../audit-log.js';
import type { ConnectionStore, ConnectionView } from '../connection-store.js';
import { originAllowed, readCookie, readJson, sendJson } from '../http-helpers.js';
import type { KeyStore } from '../key-store.js';
import { ServiceError } from '../service-error.js';
import type { SqlRunner } from '../sql-runner.js';
import type { AdminPasswordStore } from './admin-password-store.js';
import { SESSION_COOKIE, SESSION_TTL_MS, type AdminSessions } from './admin-sessions.js';

export type AdminDeps = {
  dataDir: string;
  password: AdminPasswordStore;
  sessions: AdminSessions;
  store: ConnectionStore;
  keys: KeyStore;
  runner: SqlRunner;
  audit: AuditLog;
};

/**
 * Tên các trường PUT thật sự đổi - để nhật ký biết đổi gì mà không ghi chuỗi. Trang quản trị
 * luôn gửi đủ 4 trường thường, nên so với bản đang lưu; chuỗi đã mã hoá thì không so được,
 * gửi chuỗi mới là tính là đổi.
 */
function changedFields(body: Record<string, unknown>, existing: ConnectionView | undefined): string[] {
  const current: Record<string, unknown> = existing ?? {};
  const names: string[] = ['name', 'mode', 'encrypt', 'trustServerCertificate'].filter((key) => {
    if (body[key] === undefined) return false;
    const next = typeof body[key] === 'string' ? (body[key] as string).trim() : body[key];
    return next !== current[key];
  });
  if (typeof body.readString === 'string' && body.readString.trim()) names.push('readString');
  if (body.writeString === null) {
    if (existing?.hasWriteString) names.push('writeString:xoa');
  } else if (typeof body.writeString === 'string' && body.writeString.trim()) names.push('writeString');
  return names;
}

function decodeSegment(raw: string, what: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new ServiceError(`${what} không hợp lệ.`, 400);
  }
}

const sessionCookie = (token: string) =>
  `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}`;
const clearCookie = `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;

export function createAdminApi(deps: AdminDeps) {
  const { dataDir, password, sessions, store, keys, runner, audit } = deps;

  /** Đăng nhập xong (hoặc vừa tạo mật khẩu): phiên mới, cookie mới. */
  function startSession(res: ServerResponse): void {
    const { token, csrf } = sessions.create();
    sendJson(res, 200, { ok: true, csrf }, { 'Set-Cookie': sessionCookie(token) });
  }

  async function login(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const wait = sessions.lockRemainingMs();
    if (wait > 0) {
      throw new ServiceError(`Sai mật khẩu quá nhiều lần. Thử lại sau ${Math.ceil(wait / 60_000)} phút.`, 429);
    }
    const body = await readJson(req);
    if (!(await password.verify(body.password))) {
      sessions.recordFailure();
      throw new ServiceError('Sai mật khẩu.', 401);
    }
    sessions.recordSuccess();
    startSession(res);
  }

  /**
   * `PUT` vừa tạo vừa sửa. `?create=1` (trang quản trị gửi khi Thêm kết nối, mã tự sinh từ tên)
   * thì mã đã có là 409, không ghi đè: danh sách trên trang có thể cũ (tab khác, import-gateway)
   * và ghi đè sẽ làm các khoá đang dùng kết nối cũ trỏ sang máy chủ mới mà không ai hay.
   */
  async function putConnection(id: string, createOnly: boolean, req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (createOnly && store.view(id)) throw new ServiceError('Mã kết nối đã có.', 409);
    const body = await readJson(req);
    const changed = changedFields(body, store.view(id));
    const started = Date.now();
    let view;
    try {
      view = store.put(id, body);
    } catch (error) {
      await audit.write({ connection: id, tool: 'put', actor: ADMIN_ACTOR, changed, ms: Date.now() - started, error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
    await audit.write({ connection: id, tool: 'put', actor: ADMIN_ACTOR, changed, ms: Date.now() - started });
    // Chuỗi đổi thì kết nối đang mở trỏ vào chuỗi cũ: đóng để lần sau mở lại.
    runner.invalidate(id);
    sendJson(res, 200, view);
  }

  async function deleteConnection(id: string, res: ServerResponse): Promise<void> {
    const removed = store.remove(id);
    await audit.write({ connection: id, tool: 'delete', actor: ADMIN_ACTOR, ms: 0, ...(removed ? {} : { error: 'không tồn tại' }) });
    if (!removed) throw new ServiceError(`Không có kết nối "${id}".`, 404);
    runner.invalidate(id);
    // Tạo lại kết nối cùng mã không được tự mở lại quyền của khoá cũ.
    keys.forgetConnection(id);
    sendJson(res, 200, { ok: true });
  }

  /** Các route cần đăng nhập. */
  async function authed(method: string, pathname: string, url: URL, req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (method === 'POST' && pathname === '/api/logout') {
      sessions.destroy(readCookie(req, SESSION_COOKIE));
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearCookie });
    }
    if (method === 'POST' && pathname === '/api/password') {
      const body = await readJson(req);
      if (!(await password.verify(body.current))) throw new ServiceError('Mật khẩu hiện tại không đúng.', 400);
      await password.set(body.next);
      sessions.destroyAll();
      return startSession(res);
    }

    if (method === 'GET' && pathname === '/api/connections') return sendJson(res, 200, store.list());
    // Thử kết nối chưa lưu: đứng trước regex bên dưới, không thì "test" bị hiểu là mã kết nối.
    if (method === 'POST' && pathname === '/api/connections/test') {
      const draft = store.resolveDraft(await readJson(req));
      return sendJson(res, 200, await runner.testDraft(draft, ADMIN_ACTOR));
    }
    const conn = /^\/api\/connections\/([^/]+)(\/test)?$/.exec(pathname);
    if (conn) {
      const id = decodeSegment(conn[1], 'Mã kết nối');
      if (method === 'PUT' && !conn[2]) return putConnection(id, url.searchParams.get('create') === '1', req, res);
      if (method === 'DELETE' && !conn[2]) return deleteConnection(id, res);
      if (method === 'POST' && conn[2]) {
        try {
          return sendJson(res, 200, { ok: true, ...(await runner.test(id, ADMIN_ACTOR)) });
        } catch (error) {
          if (error instanceof ServiceError && error.status === 404) throw error;
          return sendJson(res, 200, { ok: false, error: error instanceof Error ? error.message : String(error) });
        }
      }
    }

    if (method === 'GET' && pathname === '/api/keys') return sendJson(res, 200, keys.list());
    if (method === 'POST' && pathname === '/api/keys') {
      const body = await readJson(req);
      assertKnownConnections(body.connections);
      return sendJson(res, 200, keys.create(body));
    }
    const key = /^\/api\/keys\/([^/]+)$/.exec(pathname);
    if (key) {
      const id = decodeSegment(key[1], 'Mã khoá');
      if (method === 'PATCH') {
        const body = await readJson(req);
        if (body.connections !== undefined) assertKnownConnections(body.connections);
        return sendJson(res, 200, keys.update(id, body));
      }
      if (method === 'DELETE') {
        if (!keys.remove(id)) throw new ServiceError('Không có khoá này.', 404);
        return sendJson(res, 200, { ok: true });
      }
    }

    if (method === 'GET' && pathname === '/api/logs') {
      const connection = url.searchParams.get('connection') || undefined;
      const keyId = url.searchParams.get('key') || undefined;
      return sendJson(res, 200, readRecentAudit(dataDir, { connection, keyId }));
    }

    throw new ServiceError('Không có đường dẫn này.', 404);
  }

  /** Khoá chỉ được gắn kết nối đang có: gõ nhầm mã thì báo ngay, không nằm im thành quyền ma. */
  function assertKnownConnections(ids: unknown): void {
    if (!Array.isArray(ids)) return; // KeyStore tự báo lỗi kiểu dữ liệu.
    const unknown = ids.filter((id) => typeof id === 'string' && !store.view(id));
    if (unknown.length) throw new ServiceError(`Không có kết nối: ${unknown.join(', ')}.`, 400);
  }

  return async function handleAdminApi(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';
    const pathname = url.pathname;

    if (method !== 'GET' && !originAllowed(req)) throw new ServiceError('Yêu cầu không đến từ trang quản trị.', 403);

    const token = readCookie(req, SESSION_COOKIE);
    const session = sessions.get(token);

    if (method === 'GET' && pathname === '/api/state') {
      return sendJson(res, 200, { passwordSet: password.isSet(), loggedIn: Boolean(session), csrf: session?.csrf });
    }
    if (method === 'POST' && pathname === '/api/setup') {
      // Chỉ lần đầu. Ai mở được trang trên chính máy chủ là người cài, nên không cần gì thêm.
      if (password.isSet()) throw new ServiceError('Mật khẩu quản trị đã được đặt.', 409);
      await password.set((await readJson(req)).password);
      return startSession(res);
    }
    if (method === 'POST' && pathname === '/api/login') return login(req, res);

    if (!session) throw new ServiceError('Chưa đăng nhập.', 401);
    if (method !== 'GET' && !sessions.csrfMatches(session, req.headers['x-csrf-token'] as string | undefined)) {
      throw new ServiceError('Thiếu hoặc sai mã chống giả mạo (CSRF). Tải lại trang.', 403);
    }
    return authed(method, pathname, url, req, res);
  };
}
