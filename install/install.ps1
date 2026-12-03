# sql-server-mcp - cai dat / cap nhat tren Windows.
#
#   irm https://github.com/__REPO__/releases/latest/download/install.ps1 | iex
#
# Chay lai = cap nhat; du lieu (ket noi, khoa, nhat ky, mat khau quan tri) giu nguyen.
# Tep nay chi dung ky tu ASCII: PowerShell 5.1 doc tep khong BOM theo bang ma ANSI.
#
# Tham so (hoac bien moi truong cung ten khi chay qua "irm | iex"):
#   -ArchivePath / SQL_SERVER_MCP_ARCHIVE  cai tu tep zip co san, khong tai (may khong co mang).

param(
  [string]$ArchivePath = $env:SQL_SERVER_MCP_ARCHIVE
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Version = '__VERSION__'
$Repo = '__REPO__'
$Port = 47201
$TaskName = 'sql-server-mcp'
$ZipName = "sql-server-mcp-$Version-win-x64.zip"
$BaseUrl = "https://github.com/$Repo/releases/download/v$Version"
$Root = Join-Path $env:ProgramData 'sql-server-mcp'
$AppDir = Join-Path $Root 'app'
$DataDir = Join-Path $Root 'data'
$NodeExe = Join-Path $AppDir 'node.exe'

function Say([string]$Text) { Write-Host "[sql-server-mcp] $Text" }
# throw thay vi exit: chay qua "irm | iex" thi exit dong luon cua so PowerShell cua nguoi dung.
function Fail([string]$Text) { throw "[sql-server-mcp] LOI: $Text" }

# --- Quyen admin: thieu thi tu mo lai cua so co quyen ---------------------------------------
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Say 'Can quyen admin, dang mo cua so moi (bam Yes o hop thoai UAC)...'
  $self = $PSCommandPath
  if (-not $self) {
    # Dang chay qua "irm | iex": khong co tep de mo lai, tai ban sao vao TEMP.
    if ($Repo -like '*<owner>*') { Fail 'Ban nay chua gan repo GitHub: chay "powershell -File install.ps1" trong cua so admin.' }
    $self = Join-Path $env:TEMP 'sql-server-mcp-install.ps1'
    Invoke-WebRequest -UseBasicParsing "$BaseUrl/install.ps1" -OutFile $self
  }
  $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-NoExit', '-File', "`"$self`"")
  if ($ArchivePath) { $argList += @('-ArchivePath', "`"$((Resolve-Path $ArchivePath).Path)`"") }
  Start-Process powershell.exe -Verb RunAs -ArgumentList $argList
  return
}

Say "Cai ban $Version vao $Root"

# --- Lay goi zip, kiem sha256 ---------------------------------------------------------------
$work = Join-Path $env:TEMP "sql-server-mcp-$([guid]::NewGuid().ToString('N'))"
New-Item -ItemType Directory -Force $work | Out-Null
try {
  if ($ArchivePath) {
    $zip = (Resolve-Path $ArchivePath).Path
    $sumFile = "$zip.sha256"
    Say "Dung goi co san: $zip"
  } else {
    if ($Repo -like '*<owner>*') { Fail 'Ban nay chua gan repo GitHub: dat SQL_SERVER_MCP_ARCHIVE tro toi tep zip.' }
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $zip = Join-Path $work $ZipName
    $sumFile = "$zip.sha256"
    Say "Tai $ZipName"
    Invoke-WebRequest -UseBasicParsing "$BaseUrl/$ZipName" -OutFile $zip
    Invoke-WebRequest -UseBasicParsing "$BaseUrl/$ZipName.sha256" -OutFile $sumFile
  }
  if (Test-Path $sumFile) {
    $expected = ((Get-Content $sumFile -Raw).Trim() -split '\s+')[0].ToLower()
    $actual = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
    if ($expected -ne $actual) { Fail "Tep zip sai sha256 (cho $expected, nhan $actual). Tai lai." }
    Say 'sha256 khop.'
  } elseif (-not $ArchivePath) {
    Fail 'Khong tai duoc tep sha256.'
  } else {
    Say 'Khong co tep .sha256 canh goi: bo qua buoc kiem.'
  }

  # --- Dung ban dang chay (theo duong dan node.exe cua thu muc cai, khong giet theo ten) -----
  $hadTask = $null -ne (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)
  if ($hadTask) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  }
  function Stop-OurNode {
    Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='cmd.exe'" |
      Where-Object { $_.ExecutablePath -eq $NodeExe -or ($_.Name -eq 'cmd.exe' -and $_.CommandLine -like "*$AppDir\run-service.cmd*") } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  }
  Stop-OurNode
  Start-Sleep -Seconds 1

  # --- Cong 47201 bi chuong trinh khac chiem: bao ro, khong tu doi cong --------------------
  $listener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($listener) {
    $owner = Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)"
    if ($hadTask) { Start-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue }
    Fail "Cong $Port dang bi chiem boi PID $($listener.OwningProcess) ($($owner.ExecutablePath)). Tat chuong trinh do roi chay lai."
  }

  # --- Giai nen: thu muc moi roi doi ten, cai hong giua chung khong mat ban cu --------------
  $unpack = Join-Path $work 'unpack'
  Expand-Archive -Path $zip -DestinationPath $unpack -Force
  $inner = Get-ChildItem $unpack -Directory | Select-Object -First 1
  if (-not $inner -or -not (Test-Path (Join-Path $inner.FullName 'node.exe'))) { Fail 'Goi zip khong dung khuon (thieu node.exe).' }
  New-Item -ItemType Directory -Force $Root | Out-Null
  if (Test-Path $AppDir) { Remove-Item -Recurse -Force $AppDir }
  Move-Item $inner.FullName $AppDir

  # --- Thu muc du lieu: chi Administrators + SYSTEM -------------------------------------------
  New-Item -ItemType Directory -Force $DataDir | Out-Null
  # SID thay vi ten nhom: ten nhom doi theo ngon ngu Windows.
  # Chi dat quyen cho THU MUC (khong /T): /T ap /inheritance:r len tung tep co san, ma quyen (OI)(CI)
  # khong ap duoc len tep, nen tep bi xoa sach quyen - ca SYSTEM cung khong doc duoc (cai lai lan 2).
  & icacls.exe $DataDir /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' /Q | Out-Null
  if ($LASTEXITCODE -ne 0) { Fail "icacls khong dat duoc quyen cho $DataDir" }
  if (Get-ChildItem $DataDir -Force | Select-Object -First 1) {
    # Tep co san: nhan lai chu so huu (sua ca tep da bi ban cu xoa quyen), roi cho ke thua quyen thu muc.
    & takeown.exe /F $DataDir /R /A /D Y | Out-Null
    & icacls.exe "$DataDir\*" /reset /T /C /Q | Out-Null
    if ($LASTEXITCODE -ne 0) { Fail "icacls khong dat lai duoc quyen cac tep trong $DataDir" }
  }
  # Ban go cai nam ngoai app\ de con dung duoc sau khi xoa app\.
  Copy-Item (Join-Path $AppDir 'uninstall.ps1') (Join-Path $Root 'uninstall.ps1') -Force -ErrorAction SilentlyContinue

  # --- Tac vu he thong: SYSTEM, luc bat may, khong gioi han thoi gian ------------------------
  $action = New-ScheduledTaskAction -Execute (Join-Path $AppDir 'run-service.cmd') -WorkingDirectory $AppDir
  $trigger = New-ScheduledTaskTrigger -AtStartup
  $taskPrincipal = New-ScheduledTaskPrincipal -UserId 'S-1-5-18' -LogonType ServiceAccount -RunLevel Highest
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew -StartWhenAvailable
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $taskPrincipal `
    -Settings $settings -Description 'sql-server-mcp: MCP server cho SQL Server (127.0.0.1:47201)' -Force | Out-Null
  Start-ScheduledTask -TaskName $TaskName

  # --- Cho /health ------------------------------------------------------------------------
  $ok = $false
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Seconds 1
    try {
      $health = Invoke-RestMethod -UseBasicParsing "http://127.0.0.1:$Port/health" -TimeoutSec 2
      if ($health.ok) { $ok = $true; break }
    } catch { }
  }
  if (-not $ok) { Fail "Da cai nhung /health chua tra loi sau 30 giay. Xem tac vu '$TaskName' trong Task Scheduler." }

  Say "Dang chay ban $($health.version) tai http://127.0.0.1:$Port/"
  Write-Host ''
  Write-Host 'Buoc tiep theo:'
  Write-Host "  1. Mo http://127.0.0.1:$Port/ tren chinh may nay, tao mat khau quan tri (lan dau)."
  Write-Host '  2. Tab Ket noi: them ket noi SQL Server. Tab Khoa truy cap: tao khoa, chep khoa.'
  Write-Host '  3. Trong app: Import MCP voi cau hinh o tab Cai dat, them header Authorization: Bearer <khoa>.'
  Write-Host ''
  Write-Host "Quen mat khau quan tri: `"$NodeExe`" `"$AppDir\out\index.js`" reset-admin (cua so admin)."
  Write-Host "Go cai: powershell -ExecutionPolicy Bypass -File `"$Root\uninstall.ps1`""
  Start-Process "http://127.0.0.1:$Port/"
} finally {
  Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}
