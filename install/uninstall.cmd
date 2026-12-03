@echo off
rem sql-server-mcp - go cai tu CMD. Goi uninstall.ps1 nam canh tep nay, hoac ban da cai trong ProgramData.
setlocal
set "PS1=%~dp0uninstall.ps1"
if not exist "%PS1%" set "PS1=%ProgramData%\sql-server-mcp\uninstall.ps1"
if not exist "%PS1%" (
  echo [sql-server-mcp] Khong thay uninstall.ps1: co le chua cai.
  exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%PS1%" %*
exit /b %errorlevel%
