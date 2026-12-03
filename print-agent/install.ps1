$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}
$src = Split-Path -Parent $MyInvocation.MyCommand.Path
$dst = Join-Path $env:LOCALAPPDATA 'PizzaRoomPrint'
$servers = @('https://pizzaroom.ge', 'https://pizzaroom.vbatumi1.workers.dev')

Write-Host ''
Write-Host '  PIZZA ROOM — печать заказов на кухню' -ForegroundColor Yellow
Write-Host '  ------------------------------------'
Write-Host ''

# 1. Ключ
Write-Host '1) Ключ принтера: админка → Настройки → «Печать на кухню» → «Создать ключ».'
$key = ''
$old = Join-Path $dst 'config.json'
if (Test-Path $old) { try { $oc = Get-Content $old -Raw -Encoding UTF8 | ConvertFrom-Json; if ($oc.key -match '^PR-[0-9A-F]{24}$') { $v = Read-Host ('   Программа уже установлена. Enter = оставить прежний ключ, или вставьте новый'); if ($v.Trim() -eq '') { $key = $oc.key } else { $key = $v.Trim().ToUpper() } } } catch {} }
while ($key -notmatch '^PR-[0-9A-F]{24}$') {
  $key = (Read-Host '   Вставьте ключ (правая кнопка мыши = вставить) и нажмите Enter').Trim().ToUpper()
  if ($key -notmatch '^PR-[0-9A-F]{24}$') { Write-Host '   Ключ должен выглядеть так: PR-ABC123... (27 знаков). Попробуйте ещё раз.' -ForegroundColor Red; continue }
  $ok = $false
  foreach ($s in $servers) {
    try { $wc = New-Object Net.WebClient; $wc.Headers.Add('x-print-key', $key); $null = $wc.DownloadString($s + '/api/print/kitchen'); $ok = $true; break }
    catch { if ($_.Exception.InnerException -and $_.Exception.InnerException.Response -and [int]$_.Exception.InnerException.Response.StatusCode -eq 401) { break } }
  }
  if (-not $ok) { Write-Host '   Ключ не подошёл (или нет интернета). Создайте новый ключ в админке и вставьте его.' -ForegroundColor Red; $key = '' }
}
Write-Host '   [OK] Ключ подошёл' -ForegroundColor Green

# 2. Принтеры: кухня и касса
$printers = @(Get-CimInstance Win32_Printer | Select-Object -ExpandProperty Name)
if ($printers.Count -eq 0) { Write-Host '   В Windows нет ни одного принтера. Установите драйвер Xprinter и запустите снова.' -ForegroundColor Red; Read-Host 'Enter — выход'; exit 1 }
function Pick($title, $def) {
  Write-Host ''
  Write-Host $title -ForegroundColor Yellow
  for ($i = 0; $i -lt $printers.Count; $i++) { Write-Host ('   ' + ($i + 1) + ') ' + $printers[$i]) }
  $n = 0
  while ($n -lt 1 -or $n -gt $printers.Count) {
    $q = if ($def) { "   Номер принтера (Enter = $def)" } else { '   Номер принтера' }
    $v = Read-Host $q
    if ($v -eq '' -and $def) { $n = $def } else { [int]::TryParse($v, [ref]$n) | Out-Null }
  }
  Write-Host ('   [OK] ' + $printers[$n - 1]) -ForegroundColor Green
  return $n
}
$def = 0; for ($i = 0; $i -lt $printers.Count; $i++) { if ($printers[$i] -match 'XP|Xprinter|80|POS|Receipt') { if ($def -eq 0) { $def = $i + 1 } } }
$nk = Pick '2) КУХОННЫЙ принтер (туда идёт бланк только с пиццами):' $def
$def2 = 0; for ($i = 0; $i -lt $printers.Count; $i++) { if ($i -ne ($nk - 1) -and $printers[$i] -match 'XP|Xprinter|80|POS|Receipt') { if ($def2 -eq 0) { $def2 = $i + 1 } } }
if ($def2 -eq 0) { $def2 = $nk }
$nc = Pick '3) Принтер КАССЫ (чек кассира и чек клиента). Если принтер один — выберите тот же номер:' $def2
$printer = $printers[$nk - 1]; $printer2 = $printers[$nc - 1]

# 3. Копируем программу
New-Item -ItemType Directory -Force -Path $dst | Out-Null
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -like '*PizzaRoomPrint*agent.ps1*' } | ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force } catch {} }
Start-Sleep -Milliseconds 500
foreach ($f in 'agent.ps1', 'printer.cs', 'start.vbs') { Copy-Item (Join-Path $src $f) (Join-Path $dst $f) -Force }
Get-ChildItem $dst | Unblock-File -ErrorAction SilentlyContinue
$cfg = @{ servers = $servers; key = $key; printer = $printer; printer2 = $printer2; font = 'Sylfaen'; width = 576; copies = 1 }
[IO.File]::WriteAllText((Join-Path $dst 'config.json'), ($cfg | ConvertTo-Json), (New-Object Text.UTF8Encoding($false)))

# 4. Пробная печать
Write-Host ''
Write-Host '4) Пробная печать…'
try {
  Add-Type -TypeDefinition ([IO.File]::ReadAllText((Join-Path $dst 'printer.cs'))) -ReferencedAssemblies System.Drawing
  $t = [string[]]@('PIZZA ROOM', 'სამზარეულოს პრინტერი ჩართულია', 'Принтер кухни подключён', '', (Get-Date -Format 'dd.MM.yyyy HH:mm'))
  $s = [single[]]@(22, 13, 13, 8, 10); $b = [bool[]]@($true, $true, $false, $false, $false); $a = [string[]]@('c', 'c', 'c', 'c', 'c')
  $l = [bool[]]@($false, $false, $false, $true, $false); $iv = [bool[]]@($false, $false, $false, $false, $false)
  [PRPrint]::Ticket($printer, $t, $s, $b, $a, $l, $iv, 'Sylfaen', 576, $true, 'Pizza Room test')
  Write-Host '   [OK] Кухня: должен выйти бланк «Принтер кухни подключён».' -ForegroundColor Green
  if ($printer2 -ne $printer) {
    $t2 = [string[]]@('PIZZA ROOM', 'სალაროს პრინტერი ჩართულია', 'Принтер КАССЫ подключён', '', (Get-Date -Format 'dd.MM.yyyy HH:mm'))
    [PRPrint]::Ticket($printer2, $t2, $s, $b, $a, $l, $iv, 'Sylfaen', 576, $true, 'Pizza Room test')
    Write-Host '   [OK] Касса: должен выйти бланк «Принтер КАССЫ подключён».' -ForegroundColor Green
  }
  Write-Host '   Если бланки вышли не там (перепутаны) — запустите USTANOVIT.bat ещё раз и поменяйте номера.' -ForegroundColor Yellow
} catch { Write-Host ('   Не получилось напечатать: ' + $_) -ForegroundColor Red }

# 5. Автозапуск
$startup = [Environment]::GetFolderPath('Startup')
Copy-Item (Join-Path $dst 'start.vbs') (Join-Path $startup 'PizzaRoom-Pechat-Kuhnya.vbs') -Force
Start-Process wscript.exe -ArgumentList ('"' + (Join-Path $dst 'start.vbs') + '"')
Write-Host ''
Write-Host '   [OK] Готово. Программа работает и будет запускаться сама при включении компьютера.' -ForegroundColor Green
Write-Host '     Оплаченные заказы теперь печатаются на кухне автоматически.'
Write-Host ''
Read-Host 'Нажмите Enter, чтобы закрыть'
