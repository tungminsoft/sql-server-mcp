@echo off
rem sql-server-mcp - cai tu CMD:
rem   curl -fsSL https://github.com/__REPO__/releases/latest/download/install.cmd -o install.cmd && install.cmd && del install.cmd
rem Tai install.ps1 cung ban ve TEMP roi chay bang -File (de no tu xin quyen admin duoc).
setlocal
set "PS1=%TEMP%\sql-server-mcp-install.ps1"
curl -fsSL "https://github.com/__REPO__/releases/download/v__VERSION__/install.ps1" -o "%PS1%"
if errorlevel 1 (
  echo [sql-server-mcp] LOI: khong tai duoc install.ps1
  exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%PS1%"
exit /b %errorlevel%
