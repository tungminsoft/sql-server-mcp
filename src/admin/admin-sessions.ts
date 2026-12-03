/**
 * Phiên đăng nhập trang quản trị (trong bộ nhớ: khởi động lại là đăng nhập lại) và bộ đếm
 * sai mật khẩu.
 *
 * Mỗi phiên có mã chống CSRF riêng, trang gửi kèm ở header `X-CSRF-Token` cho mọi yêu cầu ghi.
 * Bộ đếm sai mật khẩu tính chung cả máy: trang chỉ mở từ chính máy chủ nên mọi yêu cầu cùng
 * một địa chỉ, đếm theo IP không có nghĩa.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';

export const SESSION_COOKIE = 'ssm_session';
export const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
export const MAX_FAILED_LOGINS = 5;
export const LOCKOUT_MS = 5 * 60 * 1000;

type Session = { csrf: string; expiresAt: number };

export class AdminSessions {
  private readonly sessions = new Map<string, Session>();
  private failures = 0;
  private lockedUntil = 0;

  constructor(private readonly now: () => number = Date.now) {}

  create(): { token: string; csrf: string } {
    const token = randomBytes(32).toString('base64url');
    const csrf = randomBytes(32).toString('base64url');
    this.sessions.set(token, { csrf, expiresAt: this.now() + SESSION_TTL_MS });
    return { token, csrf };
  }

  get(token: string | undefined): Session | undefined {
    if (!token) return undefined;
    const session = this.sessions.get(token);
    if (!session) return undefined;
    if (session.expiresAt <= this.now()) {
      this.sessions.delete(token);
      return undefined;
    }
    return session;
  }

  csrfMatches(session: Session, given: string | undefined): boolean {
    const a = Buffer.from(given ?? '');
    const b = Buffer.from(session.csrf);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  destroy(token: string | undefined): void {
    if (token) this.sessions.delete(token);
  }

  /** Đổi mật khẩu thì mọi phiên khác mất hiệu lực. */
  destroyAll(): void {
    this.sessions.clear();
  }

  /** Còn bị khoá bao nhiêu ms (0 = không khoá). */
  lockRemainingMs(): number {
    return Math.max(0, this.lockedUntil - this.now());
  }

  recordFailure(): void {
    this.failures += 1;
    if (this.failures >= MAX_FAILED_LOGINS) {
      this.failures = 0;
      this.lockedUntil = this.now() + LOCKOUT_MS;
    }
  }

  recordSuccess(): void {
    this.failures = 0;
  }
}
