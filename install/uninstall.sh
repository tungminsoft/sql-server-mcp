#!/usr/bin/env bash
# sql-server-mcp - go cai tren Linux.
#
#   curl -fsSL https://github.com/__REPO__/releases/latest/download/uninstall.sh | sudo bash
#
# Dung + go dich vu, xoa /opt/sql-server-mcp. Hoi truoc khi xoa /var/lib/sql-server-mcp.
# Khong hoi (chay tu dong): SQL_SERVER_MCP_REMOVE_DATA=yes hoac =no.
set -euo pipefail

NAME=sql-server-mcp
APP_DIR=/opt/sql-server-mcp
DATA_DIR=/var/lib/sql-server-mcp
UNIT=/etc/systemd/system/sql-server-mcp.service

say() { echo "[sql-server-mcp] $*"; }
[ "$(id -u)" -eq 0 ] || { echo "[sql-server-mcp] LOI: can chay bang root (sudo)." >&2; exit 1; }

if command -v systemctl >/dev/null 2>&1; then
  systemctl disable --now "$NAME" >/dev/null 2>&1 || true
fi
if [ -f "$UNIT" ]; then
  rm -f "$UNIT"
  systemctl daemon-reload || true
  say "da go dich vu $NAME."
fi
if [ -d "$APP_DIR" ]; then
  rm -rf "$APP_DIR"
  say "da xoa $APP_DIR."
fi

if [ -d "$DATA_DIR" ]; then
  ANSWER="${SQL_SERVER_MCP_REMOVE_DATA:-}"
  if [ -z "$ANSWER" ]; then
    # Chay qua "curl | bash" thi stdin la script: hoi qua /dev/tty.
    if [ -r /dev/tty ]; then
      printf "Xoa luon du lieu o %s (ket noi, khoa, nhat ky)? Khong hoan tac duoc. Go 'xoa' de xoa, Enter de giu: " "$DATA_DIR" > /dev/tty
      read -r ANSWER < /dev/tty || ANSWER=''
    fi
  fi
  if [ "$ANSWER" = "xoa" ] || [ "$ANSWER" = "yes" ]; then
    rm -rf "$DATA_DIR"
    say "da xoa $DATA_DIR."
    if id "$NAME" >/dev/null 2>&1; then userdel "$NAME" || true; fi
  else
    say "giu du lieu o $DATA_DIR (cai lai se dung tiep)."
  fi
fi
say "go cai xong."
