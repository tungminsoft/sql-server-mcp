/**
 * Định dạng kết quả truy vấn cho trợ lý: bảng chữ `| a | b |`, tối đa `PAGE_SIZE` dòng
 * mỗi lần. Kết quả dài hơn thì trợ lý gọi lại cùng câu với `offset` để lấy trang kế.
 *
 * Mỗi trang là một lần chạy lại câu SQL (máy chủ không giữ kết quả giữa hai lời gọi),
 * nên câu không có ORDER BY có thể trả thứ tự khác giữa hai trang. Mô tả công cụ dặn
 * trợ lý thêm ORDER BY khi lấy nhiều trang.
 */

export const PAGE_SIZE = 200;
const MAX_CELL_CHARS = 1000;

export type Table = { columns: string[]; rows: unknown[][]; truncated?: boolean };

function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

export function formatTable(columns: string[], rows: unknown[][]): string {
  const clean = (value: unknown) => {
    const text = cellText(value).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
    return text.length > MAX_CELL_CHARS ? `${text.slice(0, MAX_CELL_CHARS)}…` : text;
  };
  return [
    `| ${columns.join(' | ')} |`,
    `| ${columns.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${row.map(clean).join(' | ')} |`),
  ].join('\n');
}

/** Cắt một trang và ghi rõ tổng số dòng cùng lời gọi lấy trang kế. */
export function renderPage(table: Table, offset: number, toolName: string): string {
  const total = table.rows.length;
  const cut = table.truncated
    ? `Kết quả bị cắt ở ${total.toLocaleString('vi-VN')} dòng (còn dòng chưa đọc): thêm WHERE/TOP để thu hẹp.\n`
    : '';
  return cut + renderRows(table, offset, toolName);
}

function renderRows(table: Table, offset: number, toolName: string): string {
  const total = table.rows.length;
  if (total === 0) return `0 dòng.\n${formatTable(table.columns, [])}`;
  if (offset >= total) return `offset=${offset} vượt quá tổng ${total} dòng: không còn dòng nào.`;
  const end = Math.min(offset + PAGE_SIZE, total);
  const lines = [
    end - offset === total ? `${total} dòng.` : `Tổng ${total} dòng, đang hiện dòng ${offset + 1}-${end}.`,
    formatTable(table.columns, table.rows.slice(offset, end)),
  ];
  if (end < total) {
    lines.push(`Còn ${total - end} dòng: gọi lại ${toolName} với cùng tham số và offset=${end} để lấy trang kế.`);
  }
  return lines.join('\n');
}
