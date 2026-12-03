/** Lỗi có mã HTTP kèm câu người dùng đọc được; mọi lỗi khác thành 500 chung chung. */
export class ServiceError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}
