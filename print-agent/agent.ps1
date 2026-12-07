# Pizza Room - pechat zakazov na kuhnyu. Rabotaet nezametno, zapuskaetsya vmeste s Windows.
$ErrorActionPreference = 'Stop'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$log = Join-Path $dir 'log.txt'
function Log($m) {
  try {
    if ((Test-Path $log) -and (Get-Item $log).Length -gt 1MB) { Move-Item $log ($log + '.old') -Force }
    Add-Content -Path $log -Value ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '  ' + $m) -Encoding UTF8
  } catch {}
}

$created = $false
$mutex = New-Object System.Threading.Mutex($true, 'Global\PizzaRoomKitchenPrint', [ref]$created)
if (-not $created) { exit }

[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
Add-Type -TypeDefinition ([IO.File]::ReadAllText((Join-Path $dir 'printer.cs'))) -ReferencedAssemblies System.Drawing
$cfg = [IO.File]::ReadAllText((Join-Path $dir 'config.json')) | ConvertFrom-Json
$servers = @($cfg.servers)
$font = if ($cfg.font) { $cfg.font } else { 'Sylfaen' }
$width = if ($cfg.width) { [int]$cfg.width } else { 576 }
$script:srv = $servers[0]
$AGV = 2 # версия программы печати; новые версии ставятся сами (см. CheckUpdate)
$script:lastUpd = [DateTime]::MinValue

function Call($method, $path) {
  $last = $null
  foreach ($s in (@($script:srv) + ($servers | Where-Object { $_ -ne $script:srv }))) {
    try {
      $wc = New-Object Net.WebClient
      $wc.Encoding = [Text.Encoding]::UTF8
      $wc.Headers.Add('x-print-key', $cfg.key)
      $wc.Headers.Add('x-agent-v', [string]$AGV)
      $wc.Headers.Add('content-type', 'application/json')
      if ($method -eq 'GET') { $r = $wc.DownloadString($s + $path) } else { $r = $wc.UploadString($s + $path, 'POST', $script:body) }
      $script:srv = $s
      return $r
    } catch {
      $last = $_
      if ($_.Exception.InnerException -and $_.Exception.InnerException.Response -and [int]$_.Exception.InnerException.Response.StatusCode -eq 401) { throw 'KEY' }
    }
  }
  throw $last
}

# картинка (логотип) — скачиваем один раз, храним рядом с программой; обновляем раз в сутки
function GetImg($name) {
  $f = Join-Path $dir ('img-' + $name + '.png')
  if ((Test-Path $f) -and ((Get-Date) - (Get-Item $f).LastWriteTime).TotalHours -lt 24) { return $f }
  try { $wc = New-Object Net.WebClient; $tmp = $f + '.tmp'; $wc.DownloadFile($script:srv + '/print/' + $name + '.png', $tmp); if ((Get-Item $tmp).Length -gt 100) { Move-Item $tmp $f -Force } } catch { Log ('img ' + $name + ': ' + $_) }
  if (Test-Path $f) { return $f } else { return $null }
}

# самообновление: раз в 30 минут смотрим /print/agent/version.txt; новая версия проверяется (компиляция) и ставится сама
function CheckUpdate {
  if (((Get-Date) - $script:lastUpd).TotalMinutes -lt 30) { return }
  $script:lastUpd = Get-Date
  try {
    $wc = New-Object Net.WebClient; $wc.Encoding = [Text.Encoding]::UTF8
    $v = [int]($wc.DownloadString($script:srv + '/print/agent/version.txt').Trim())
    if ($v -le $AGV) { return }
    $tmp = Join-Path $dir 'upd'; New-Item -ItemType Directory -Force -Path $tmp | Out-Null
    foreach ($f in 'agent.ps1', 'printer.cs', 'start.vbs') { $wc.DownloadFile($script:srv + '/print/agent/' + $f, (Join-Path $tmp $f)) }
    $chk = 'Add-Type -TypeDefinition ([IO.File]::ReadAllText(''' + (Join-Path $tmp 'printer.cs') + ''')) -ReferencedAssemblies System.Drawing; $null = [ScriptBlock]::Create([IO.File]::ReadAllText(''' + (Join-Path $tmp 'agent.ps1') + '''))'
    $p = Start-Process powershell.exe -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', $chk -WindowStyle Hidden -Wait -PassThru
    if ($p.ExitCode -ne 0) { Log ('update v' + $v + ' failed check'); return }
    foreach ($f in 'agent.ps1', 'printer.cs', 'start.vbs') { Copy-Item (Join-Path $tmp $f) (Join-Path $dir $f) -Force }
    Get-ChildItem $dir | Unblock-File -ErrorAction SilentlyContinue
    Log ('updated to v' + $v + ', restart')
    $mutex.ReleaseMutex(); $mutex.Dispose()
    Start-Process wscript.exe -ArgumentList ('"' + (Join-Path $dir 'start.vbs') + '"')
    exit
  } catch { Log ('update: ' + $_) }
}

function PrintJob($j) {
  $L = @($j.lines)
  $t = New-Object 'string[]' $L.Count; $s = New-Object 'single[]' $L.Count; $b = New-Object 'bool[]' $L.Count
  $a = New-Object 'string[]' $L.Count; $ln = New-Object 'bool[]' $L.Count; $iv = New-Object 'bool[]' $L.Count; $im = New-Object 'string[]' $L.Count
  for ($i = 0; $i -lt $L.Count; $i++) {
    $x = $L[$i]
    $t[$i] = [string]$x.t
    $s[$i] = if ($x.s) { [single]$x.s } else { [single]12 }
    $b[$i] = [bool]$x.b; $a[$i] = [string]$x.a; $ln[$i] = [bool]$x.line; $iv[$i] = [bool]$x.inv
    if ($x.img -and ([string]$x.img -match '^[a-z0-9-]{1,40}$')) { $im[$i] = GetImg ([string]$x.img) }
  }
  $copies = if ($cfg.copies) { [int]$cfg.copies } else { 1 }
  $pr = $cfg.printer
  if ($cfg.printer2 -and ($j.kind -eq 'cashier' -or $j.kind -eq 'client')) { $pr = $cfg.printer2 }
  for ($c = 0; $c -lt $copies; $c++) { [PRPrint]::Ticket2($pr, $t, $s, $b, $a, $ln, $iv, $im, $font, $width, $true, 'Pizza Room ' + $j.no) }
}

Log ('start v' + $AGV + ', kitchen: ' + $cfg.printer + ' | cashier: ' + $cfg.printer2)
$fails = 0
while ($true) {
  try {
    $script:body = '{}'
    $jobs = ConvertFrom-Json (Call 'GET' '/api/print/kitchen')
    foreach ($j in $jobs) {
      if ($null -eq $j) { continue }
      PrintJob $j
      Call 'POST' ('/api/print/kitchen/' + $j.id + '/done') | Out-Null
      Log ('printed ' + $j.no + ' (id ' + $j.id + ')')
    }
    $fails = 0
    CheckUpdate
    Start-Sleep -Seconds 3
  } catch {
    $msg = [string]$_
    if ($msg -eq 'KEY') { Log 'wrong key - create a new key in admin settings'; Start-Sleep -Seconds 60; continue }
    $fails++
    Log ('error: ' + $msg)
    if ($fails -eq 3 -or ($fails % 100) -eq 0) {
      try { $script:body = (@{ msg = ($msg.Substring(0, [Math]::Min(180, $msg.Length))) } | ConvertTo-Json -Compress); Call 'POST' '/api/print/error' | Out-Null } catch {}
    }
    Start-Sleep -Seconds ([Math]::Min(30, 3 * $fails))
  }
}
