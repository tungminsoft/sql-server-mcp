@echo off
rem Chay boi tac vu "sql-server-mcp" (tai khoan SYSTEM, luc bat may).
rem Task Scheduler khong tu chay lai khi chuong trinh thoat voi ma loi, nen vong lap nam o day:
rem node chet thi doi 5 giay roi chay lai. Go cai thi dung tac vu truoc, roi dung node.exe
rem theo duong dan cua thu muc nay (khong giet node theo ten).
cd /d "%~dp0"
:loop
"%~dp0node.exe" "%~dp0out\index.js"
rem Khong dung "timeout": no thoat ngay khi khong co ban phim (chay ngam), thanh vong lap quay tit.
ping -n 6 127.0.0.1 >nul
goto loop
