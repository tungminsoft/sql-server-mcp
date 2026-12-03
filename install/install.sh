#!/usr/bin/env bash
# sql-server-mcp - cai dat / cap nhat tren Linux (systemd).
#
#   curl -fsSL https://github.com/__REPO__/releases/latest/download/install.sh | sudo bash
#
# Chay lai = cap nhat; du lieu o /var/lib/sql-server-mcp giu nguyen.
# SQL_SERVER_MCP_ARCHIVE=/duong/dan/goi.tar.gz: cai tu goi co san, khong tai.
set -euo pipefail

VERSION='__VERSION__'
REPO='__REPO__'
NODE_MIN=__NODE_MIN__
PORT=47201
NAME=sql-server-mcp
APP_DIR=/opt/sql-server-mcp
DATA_DIR=/var/lib/sql-server-mcp
UNIT=/etc/systemd/system/sql-server-mcp.service
TARBALL="sql-server-mcp-${VERSION}-linux-x64.tar.gz"
BASE_URL="https://github.com/${REPO}/releases/download/v${VERSION}"

say() { echo "[sql-server-mcp] $*"; }
fail() { echo "[sql-server-mcp] LOI: $*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || fail "can chay bang root: curl -fsSL .../install.sh | sudo bash"
command -v systemctl >/dev/null 2>&1 || fail "may nay khong co systemd. Dung ban Docker (xem README)."
command -v tar >/dev/null 2>&1 || fail "thieu tar."

# --- Node: kiem phien ban, thieu thi bao lenh cai, khong tu cai -----------------------------
NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  fail "chua co Node.js (can ban ${NODE_MIN} tro len). Cai vi du:
  curl -fsSL https://deb.nodesource.com/setup_${NODE_MIN}.x | sudo bash - && sudo apt-get install -y nodejs
roi chay lai lenh cai."
fi
NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge "$NODE_MIN" ] || fail "Node $("$NODE_BIN" -v) qua cu, can ban ${NODE_MIN} tro len."
# systemd can duong dan that (nvm de node trong /root, user he thong khong doc duoc).
NODE_BIN="$(readlink -f "$NODE_BIN")"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# --- Lay goi, kiem sha256 ---------------------------------------------------------------------
if [ -n "${SQL_SERVER_MCP_ARCHIVE:-}" ]; then
  ARCHIVE="$(readlink -f "$SQL_SERVER_MCP_ARCHIVE")"
  say "dung goi co san: $ARCHIVE"
  if [ -f "${ARCHIVE}.sha256" ]; then
    (cd "$(dirname "$ARCHIVE")" && sha256sum -c --quiet "$(basename "$ARCHIVE").sha256") || fail "goi sai sha256."
    say "sha256 khop."
  fi
else
  case "$REPO" in *"<owner>"*) fail "ban nay chua gan repo GitHub: dat SQL_SERVER_MCP_ARCHIVE tro toi goi tar.gz." ;; esac
  command -v curl >/dev/null 2>&1 || fail "thieu curl."
  say "tai $TARBALL"
  curl -fsSL "$BASE_URL/$TARBALL" -o "$WORK/$TARBALL"
  curl -fsSL "$BASE_URL/$TARBALL.sha256" -o "$WORK/$TARBALL.sha256"
  (cd "$WORK" && sha256sum -c --quiet "$TARBALL.sha256") || fail "goi tai ve sai sha256, tai lai."
  say "sha256 khop."
  ARCHIVE="$WORK/$TARBALL"
fi

# --- User he thong + thu muc du lieu 700 --------------------------------------------------
if ! id "$NAME" >/dev/null 2>&1; then
  useradd --system --no-create-home --home-dir "$DATA_DIR" --shell /usr/sbin/nologin "$NAME"
  say "da tao user he thong $NAME."
fi
mkdir -p "$DATA_DIR"
chown "$NAME:$NAME" "$DATA_DIR"
chmod 700 "$DATA_DIR"

# --- Dung ban dang chay, kiem cong -------------------------------------------------------
if systemctl is-active --quiet "$NAME"; then
  systemctl stop "$NAME"
fi
if command -v ss >/dev/null 2>&1 && ss -Hltn "sport = :$PORT" | grep -q .; then
  fail "cong $PORT dang bi chuong trinh khac chiem ($(ss -Hltnp "sport = :$PORT" | sed -n 's/.*users:((\(.*\)))/\1/p')). Tat no roi chay lai."
fi

# --- Giai nen: thu muc moi roi doi cho --------------------------------------------------
tar -xzf "$ARCHIVE" -C "$WORK"
INNER="$(find "$WORK" -mindepth 1 -maxdepth 1 -type d -name 'sql-server-mcp-*' | head -n 1)"
[ -n "$INNER" ] && [ -f "$INNER/out/index.js" ] || fail "goi khong dung khuon (thieu out/index.js)."
rm -rf "${APP_DIR}.new"
mv "$INNER" "${APP_DIR}.new"
chown -R root:root "${APP_DIR}.new"
chmod -R u=rwX,go=rX "${APP_DIR}.new"
rm -rf "$APP_DIR"
mv "${APP_DIR}.new" "$APP_DIR"

# --- Dich vu systemd -----------------------------------------------------------------------
cat > "$UNIT" <<EOF
[Unit]
Description=sql-server-mcp (MCP server cho SQL Server, 127.0.0.1:${PORT})
After=network-online.target
Wants=network-online.target

[Service]
User=${NAME}
Group=${NAME}
Environment=SQL_SERVER_MCP_DATA=${DATA_DIR}
Environment=SQL_SERVER_MCP_HOST=127.0.0.1
Environment=SQL_SERVER_MCP_PORT=${PORT}
WorkingDirectory=${APP_DIR}
ExecStart=${NODE_BIN} ${APP_DIR}/out/index.js
Restart=always
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=${DATA_DIR}
UMask=0077

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --quiet "$NAME"
systemctl restart "$NAME"

# --- Cho /health -------------------------------------------------------------------------
OK=0
for _ in $(seq 1 30); do
  sleep 1
  if "$NODE_BIN" -e "fetch('http://127.0.0.1:${PORT}/health').then(r=>r.json()).then(h=>process.exit(h.ok?0:1),()=>process.exit(1))"; then
    OK=1
    break
  fi
done
[ "$OK" -eq 1 ] || fail "da cai nhung /health chua tra loi sau 30 giay. Xem: journalctl -u $NAME -n 50"

say "dang chay ban $VERSION tai http://127.0.0.1:${PORT}/"
cat <<EOF

Buoc tiep theo:
  1. Mo http://127.0.0.1:${PORT}/ tren chinh may nay. May khong co trinh duyet thi tu may cua ban:
       ssh -L ${PORT}:127.0.0.1:${PORT} <user>@<may-chu>
     roi mo http://127.0.0.1:${PORT}/ tren may cua ban. Lan dau: tao mat khau quan tri.
  2. Tab Ket noi: them ket noi SQL Server. Tab Khoa truy cap: tao khoa, chep khoa.
  3. Trong app: Import MCP voi cau hinh o tab Cai dat, them header Authorization: Bearer <khoa>.

Quen mat khau quan tri:
  sudo -u ${NAME} SQL_SERVER_MCP_DATA=${DATA_DIR} ${NODE_BIN} ${APP_DIR}/out/index.js reset-admin && sudo systemctl restart ${NAME}
Go cai:
  curl -fsSL https://github.com/${REPO}/releases/latest/download/uninstall.sh | sudo bash
EOF
