# sql-server-mcp - go cai tren Windows.
#
#   powershell -ExecutionPolicy Bypass -File "%ProgramData%\sql-server-mcp\uninstall.ps1"
#   (hoac) irm https://github.com/__REPO__/releases/latest/download/uninstall.ps1 | iex
#
# Go tac vu, dung tien trinh, xoa app\. Hoi truoc khi xoa data\ (ket noi, khoa, nhat ky).
#   -RemoveData  xoa ca data\ khong hoi      -KeepData  giu data\ khong hoi

param(
  [switch]$RemoveData,
  [switch]$KeepData
)

$ErrorActionPreference = 'Stop'
$TaskName = 'sql-server-mcp'
$Root = Join-Path $env:ProgramData 'sql-server-mcp'
$AppDir = Join-Path $Root 'app'
$DataDir = Join-Path $Root 'data'
$NodeExe = Join-Path $AppDir 'node.exe'

function Say([string]$Text) { Write-Host "[sql-server-mcp] $Text" }

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  if (-not $PSCommandPath) { throw '[sql-server-mcp] LOI: mo PowerShell bang "Run as administrator" roi chay lai.' }
  Say 'Can quyen admin, dang mo cua so moi...'
  $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-NoExit', '-File', "`"$PSCommandPath`"")
  if ($RemoveData) { $argList += '-RemoveData' }
  if ($KeepData) { $argList += '-KeepData' }
  Start-Process powershell.exe -Verb RunAs -ArgumentList $argList
  return
}

if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Say "Da go tac vu $TaskName."
}

# Dung theo duong dan cua thu muc cai, khong giet node theo ten.
Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='cmd.exe'" |
  Where-Object { $_.ExecutablePath -eq $NodeExe -or ($_.Name -eq 'cmd.exe' -and $_.CommandLine -like "*$AppDir\run-service.cmd*") } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 1

if (Test-Path $AppDir) {
  Remove-Item -Recurse -Force $AppDir
  Say "Da xoa $AppDir."
}

if (Test-Path $DataDir) {
  $remove = $RemoveData
  if (-not $RemoveData -and -not $KeepData) {
    $answer = Read-Host "Xoa luon du lieu o $DataDir (ket noi, khoa, nhat ky)? Khong hoan tac duoc. Go 'xoa' de xoa, Enter de giu"
    $remove = $answer -eq 'xoa'
  }
  if ($remove) {
    Remove-Item -Recurse -Force $DataDir
    Say "Da xoa $DataDir."
  } else {
    Say "Giu du lieu o $DataDir (cai lai se dung tiep)."
  }
}

if (-not (Test-Path $DataDir)) {
  Remove-Item -Force (Join-Path $Root 'uninstall.ps1') -ErrorAction SilentlyContinue
  Remove-Item -Force $Root -ErrorAction SilentlyContinue
}
Say 'Go cai xong.'
