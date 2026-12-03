#!/usr/bin/env node
/**
 * Dựng bản phát hành vào `release/`:
 *   - `sql-server-mcp-<v>-win-x64.zip`: `node.exe` + `out/` + `public/` + `node_modules` bản chạy;
 *   - `sql-server-mcp-<v>-linux-x64.tar.gz`: như trên, không kèm node (dùng Node của máy);
 *   - `<tệp>.sha256` cạnh từng gói;
 *   - `install.ps1`, `install.cmd`, `install.sh`, `uninstall.*` đã điền sẵn phiên bản + repo.
 *
 * Mỗi gói được giải nén lại ra thư mục tạm, nạp thử mọi thư viện và chạy `/health` trước khi
 * coi là xong: gói thiếu thư viện thì hỏng ngay ở đây, không phải trên máy khách.
 *
 * Biến môi trường:
 *   GITHUB_REPOSITORY  `chủ/repo` điền vào lệnh cài (GitHub Actions tự đặt). Vắng thì dùng
 *                      `tungminsoft/sql-server-mcp`.
 *   NODE_WIN_VERSION   phiên bản node.exe kèm gói Windows (mặc định: bản Node đang chạy script).
 *
 * Chỉ dùng thư viện có sẵn của Node + `npm`, `tar` (Windows 10+ có sẵn `tar.exe`), `zip` trên Linux.
 */

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'release');
const CACHE = path.join(OUT, '.cache');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = pkg.version;
const REPO = process.env.GITHUB_REPOSITORY || 'tungminsoft/sql-server-mcp';
const NODE_MIN = Number(/(\d+)/.exec(pkg.engines.node)[1]);
const NODE_WIN_VERSION = process.env.NODE_WIN_VERSION || process.version;
/** Những gì vào gói, ngoài `node_modules` (cài lại bản chạy) và `node.exe`. */
const PAYLOAD = ['out', 'public', 'package.json', 'package-lock.json', 'LICENSE', 'README.md'];

function log(message) {
  console.log(`[release] ${message}`);
}

function run(command, args, cwd = ROOT) {
  // npm trên Windows là tệp .cmd: đi qua cmd.exe thay vì `shell: true`.
  const viaCmd = process.platform === 'win32' && command === 'npm';
  const result = spawnSync(viaCmd ? 'cmd.exe' : command, viaCmd ? ['/d', '/s', '/c', command, ...args] : args, {
    cwd,
    stdio: 'inherit',
  });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} thoát mã ${result.status ?? result.error}`);
}

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

async function download(url, dest) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Tải ${url} lỗi HTTP ${response.status}`);
  fs.writeFileSync(dest, Buffer.from(await response.arrayBuffer()));
}

/** node.exe chính thức, kiểm theo SHASUMS256.txt của nodejs.org; giữ trong `.cache`. */
async function windowsNode() {
  const dest = path.join(CACHE, `node-${NODE_WIN_VERSION}-win-x64.exe`);
  const base = `https://nodejs.org/dist/${NODE_WIN_VERSION}`;
  const sums = await (await fetch(`${base}/SHASUMS256.txt`)).text();
  const line = sums.split('\n').find((row) => row.trim().endsWith(' win-x64/node.exe'));
  if (!line) throw new Error(`SHASUMS256.txt của ${NODE_WIN_VERSION} không có win-x64/node.exe`);
  const expected = line.split(/\s+/)[0];
  if (!fs.existsSync(dest) || sha256(dest) !== expected) {
    log(`tải node.exe ${NODE_WIN_VERSION}`);
    await download(`${base}/win-x64/node.exe`, dest);
  }
  if (sha256(dest) !== expected) throw new Error('node.exe tải về sai sha256');
  return dest;
}

/** Thư mục gói: payload + `npm ci --omit=dev` (chỉ thư viện chạy, không chạy script cài). */
function stage(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  for (const entry of PAYLOAD) {
    const from = path.join(ROOT, entry);
    if (!fs.existsSync(from)) throw new Error(`Thiếu ${entry} (đã chạy npm run compile chưa?)`);
    fs.cpSync(from, path.join(dir, entry), { recursive: true, filter: (src) => !src.endsWith('.map') });
  }
  run('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], dir);
  // Tệp rác của npm không cần ở máy chạy.
  fs.rmSync(path.join(dir, 'node_modules', '.package-lock.json'), { force: true });
}

function archive(dir, file) {
  fs.rmSync(file, { force: true });
  const name = path.basename(dir);
  if (file.endsWith('.tar.gz')) {
    run('tar', ['-czf', file, '-C', path.dirname(dir), name]);
  } else if (process.platform === 'win32') {
    // tar.exe của Windows (bsdtar) ghi được zip với `-a`.
    run('tar', ['-a', '-cf', file, '-C', path.dirname(dir), name]);
  } else {
    run('zip', ['-qr', file, name], path.dirname(dir));
  }
  fs.writeFileSync(`${file}.sha256`, `${sha256(file)}  ${path.basename(file)}\n`);
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });

/**
 * Giải nén gói ra thư mục tạm rồi chạy thật: nạp từng thư viện khai trong package.json và
 * gọi `/health`. `nodeBin` = node.exe trong gói (Windows) hoặc Node đang chạy script (Linux).
 */
async function verify(file, nodeRelative) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sql-server-mcp-verify-'));
  try {
    // tar của GNU (Linux) không đọc zip; bsdtar của Windows thì đọc được.
    if (file.endsWith('.zip') && process.platform !== 'win32') run('unzip', ['-q', file, '-d', tmp]);
    else run('tar', ['-xf', file, '-C', tmp]);
    const appDir = path.join(tmp, path.basename(file).replace(/\.(zip|tar\.gz)$/, ''));
    const nodeBin = nodeRelative ? path.join(appDir, nodeRelative) : process.execPath;
    if (!fs.existsSync(nodeBin)) throw new Error(`Gói thiếu ${nodeRelative}`);
    // Không chạy được node.exe trên máy không phải Windows: chỉ kiểm thư viện bằng Node máy dựng.
    const runnable = !nodeRelative || process.platform === 'win32' ? nodeBin : process.execPath;

    const imports = Object.keys(pkg.dependencies).map((name) => `await import(${JSON.stringify(name)});`).join('');
    const loaded = spawnSync(runnable, ['--input-type=module', '-e', imports], { cwd: appDir, encoding: 'utf8' });
    if (loaded.status !== 0) throw new Error(`Gói ${path.basename(file)} không nạp được thư viện:\n${loaded.stderr}`);

    const port = await freePort();
    const child = spawn(runnable, ['out/index.js'], {
      cwd: appDir,
      env: { ...process.env, SQL_SERVER_MCP_PORT: String(port), SQL_SERVER_MCP_DATA: path.join(tmp, 'data'), SQL_SERVER_MCP_HOST: '127.0.0.1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
          if (health.version !== VERSION) throw new Error(`/health trả phiên bản ${health.version}, chờ ${VERSION}`);
          break;
        } catch (error) {
          if (attempt >= 50 || child.exitCode !== null) throw new Error(`Gói ${path.basename(file)} không chạy được /health: ${error.message}\n${output}`);
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
      }
    } finally {
      child.kill();
    }
    log(`đã kiểm ${path.basename(file)}: nạp ${Object.keys(pkg.dependencies).length} thư viện, /health ${VERSION}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/** Script cài: điền phiên bản, repo, Node tối thiểu. Giữ nguyên xuống dòng của tệp nguồn. */
function writeInstallers() {
  for (const name of ['install.ps1', 'install.cmd', 'uninstall.ps1', 'uninstall.cmd', 'install.sh', 'uninstall.sh']) {
    const text = fs
      .readFileSync(path.join(ROOT, 'install', name), 'utf8')
      .replaceAll('__VERSION__', VERSION)
      .replaceAll('__REPO__', REPO)
      .replaceAll('__NODE_MIN__', String(NODE_MIN));
    if (/[^\x00-\x7F]/.test(text)) throw new Error(`install/${name} có ký tự ngoài ASCII`);
    fs.writeFileSync(path.join(OUT, name), text);
  }
}

async function main() {
  fs.mkdirSync(CACHE, { recursive: true });
  run('npm', ['run', 'compile']);
  writeInstallers();
  const stageRoot = path.join(OUT, '.stage');

  const linuxName = `sql-server-mcp-${VERSION}-linux-x64`;
  const linuxDir = path.join(stageRoot, linuxName);
  stage(linuxDir);
  archive(linuxDir, path.join(OUT, `${linuxName}.tar.gz`));

  const winName = `sql-server-mcp-${VERSION}-win-x64`;
  const winDir = path.join(stageRoot, winName);
  stage(winDir);
  fs.copyFileSync(await windowsNode(), path.join(winDir, 'node.exe'));
  fs.copyFileSync(path.join(ROOT, 'install', 'run-service.cmd'), path.join(winDir, 'run-service.cmd'));
  // install.ps1 chép bản này ra %ProgramData%\sql-server-mcp\ để gỡ được cả khi đã xoá app\.
  fs.copyFileSync(path.join(OUT, 'uninstall.ps1'), path.join(winDir, 'uninstall.ps1'));
  archive(winDir, path.join(OUT, `${winName}.zip`));

  await verify(path.join(OUT, `${linuxName}.tar.gz`), null);
  await verify(path.join(OUT, `${winName}.zip`), 'node.exe');
  fs.rmSync(stageRoot, { recursive: true, force: true });

  log(`xong, repo trong lệnh cài: ${REPO}`);
  for (const name of fs.readdirSync(OUT).filter((entry) => !entry.startsWith('.'))) {
    log(`  ${name} (${Math.round(fs.statSync(path.join(OUT, name)).size / 1024)} KB)`);
  }
}

main().catch((error) => {
  console.error(`[release] ${error.message}`);
  process.exit(1);
});
