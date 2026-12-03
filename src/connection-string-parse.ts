/**
 * Tách chuỗi kết nối MSSQL do quản trị viên dán vào. Nhận hai dạng:
 *  - chuỗi ADO: `Server=host,1433;Database=db;User Id=u;Password=p`
 *  - JSON: `{"server","port","database","user","password"}`
 *
 * Kho lưu dạng đã tách (`ParsedConnection`) chứ không lưu chuỗi gốc, nên
 * mọi nơi dùng chung một cấu trúc và việc so "có đổi host/user không" là so
 * trường chứ không so chuỗi.
 */

export type ParsedConnection = {
  server: string;
  port?: number;
  instance?: string;
  database: string;
  user: string;
  password: string;
};

const SERVER_KEYS = ['server', 'data source', 'address', 'addr', 'network address'];
const DATABASE_KEYS = ['database', 'initial catalog'];
const USER_KEYS = ['user id', 'uid', 'user', 'username'];
const PASSWORD_KEYS = ['password', 'pwd'];

export class ConnectionStringError extends Error {}

/** Tách `key=value;key=value`; giá trị được bọc nháy thì được chứa dấu `;`. */
function splitAdoPairs(raw: string): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  let index = 0;
  while (index < raw.length) {
    const eq = raw.indexOf('=', index);
    if (eq === -1) break;
    const key = raw.slice(index, eq).trim().toLowerCase();
    let cursor = eq + 1;
    while (raw[cursor] === ' ') cursor += 1;
    let value = '';
    const quote = raw[cursor];
    if (quote === '"' || quote === "'") {
      cursor += 1;
      // Hai nháy liền nhau trong giá trị là một nháy thật (quy ước ADO).
      while (cursor < raw.length) {
        if (raw[cursor] === quote) {
          if (raw[cursor + 1] === quote) {
            value += quote;
            cursor += 2;
            continue;
          }
          cursor += 1;
          break;
        }
        value += raw[cursor];
        cursor += 1;
      }
      const semi = raw.indexOf(';', cursor);
      index = semi === -1 ? raw.length : semi + 1;
    } else {
      const semi = raw.indexOf(';', cursor);
      const end = semi === -1 ? raw.length : semi;
      value = raw.slice(cursor, end).trim();
      index = end + 1;
    }
    if (key) pairs.push([key, value]);
  }
  return pairs;
}

function pick(pairs: Array<[string, string]>, keys: string[]): string {
  return pairs.find(([key]) => keys.includes(key))?.[1] ?? '';
}

/** `tcp:host\INST,1433` -> host / instance / port. */
function splitServer(rawServer: string): Pick<ParsedConnection, 'server' | 'port' | 'instance'> {
  let text = rawServer.trim().replace(/^tcp:/i, '');
  let port: number | undefined;
  const comma = text.lastIndexOf(',');
  if (comma !== -1) {
    port = Number(text.slice(comma + 1).trim());
    text = text.slice(0, comma);
  }
  let instance: string | undefined;
  const slash = text.indexOf('\\');
  if (slash !== -1) {
    instance = text.slice(slash + 1);
    text = text.slice(0, slash);
  }
  return { server: text.trim(), port, instance };
}

function finalize(parsed: ParsedConnection): ParsedConnection {
  if (!parsed.server) throw new ConnectionStringError('Chuỗi kết nối thiếu server.');
  if (!parsed.user || !parsed.password) {
    throw new ConnectionStringError('Chuỗi kết nối thiếu user hoặc mật khẩu (chỉ hỗ trợ đăng nhập SQL).');
  }
  if (parsed.port !== undefined && (!Number.isInteger(parsed.port) || parsed.port < 1 || parsed.port > 65535)) {
    throw new ConnectionStringError('Cổng trong chuỗi kết nối không hợp lệ.');
  }
  return parsed;
}

function parseJsonForm(raw: string): ParsedConnection {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new ConnectionStringError('JSON kết nối không đọc được.');
  }
  const text = (key: string) => (typeof data[key] === 'string' ? (data[key] as string).trim() : '');
  const split = splitServer(text('server') || text('host'));
  const portValue = data.port === undefined || data.port === '' ? split.port : Number(data.port);
  return finalize({
    server: split.server,
    port: portValue,
    instance: split.instance,
    database: text('database'),
    user: text('user') || text('username'),
    password: typeof data.password === 'string' ? data.password : '',
  });
}

function parseAdoForm(text: string): ParsedConnection {
  const pairs = splitAdoPairs(text);
  const split = splitServer(pick(pairs, SERVER_KEYS));
  return finalize({
    ...split,
    database: pick(pairs, DATABASE_KEYS),
    user: pick(pairs, USER_KEYS),
    password: pick(pairs, PASSWORD_KEYS),
  });
}

export function parseConnectionInput(raw: string): ParsedConnection {
  const text = raw.trim();
  if (!text) throw new ConnectionStringError('Chuỗi kết nối trống.');
  if (text.startsWith('{')) return parseJsonForm(text);
  return parseAdoForm(text);
}

/** Phần được phép hiện ra ngoài: không user, không mật khẩu. */
export function describeServer(parsed: ParsedConnection): { server: string; database: string } {
  const host = parsed.instance ? `${parsed.server}\\${parsed.instance}` : parsed.server;
  return { server: parsed.port ? `${host},${parsed.port}` : host, database: parsed.database };
}
