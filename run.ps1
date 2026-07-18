# Ручной пересбор таблицы приёмки двойным кликом (через run.cmd) или напрямую:
#   powershell -ExecutionPolicy Bypass -File run.ps1
#
# Повторяет полный цикл: импорт .xlsx в лист «основа» -> разнос по листам
# специальностей. На каждом шаге показывает предпросмотр (dry-run) и спрашивает
# подтверждение (y/n), чтобы ничего не затереть вслепую.

$ErrorActionPreference = 'Stop'
# node печатает в UTF-8 — читаем его вывод как UTF-8, иначе кириллица кракозябрит
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$src = Join-Path $root 'src'

# Подхватываем .env (простые KEY=VALUE), если есть
$envFile = Join-Path $root '.env'
if (Test-Path $envFile) {
  Get-Content $envFile | Where-Object { $_ -match '^\s*[^#].*=' } | ForEach-Object {
    $pair = $_ -split '=', 2
    [Environment]::SetEnvironmentVariable($pair[0].Trim(), $pair[1].Trim(), 'Process')
  }
}

function Confirm($msg) {
  $a = Read-Host "$msg (y/n)"
  return ($a -eq 'y' -or $a -eq 'Y' -or $a -eq 'д' -or $a -eq 'Д')
}

Write-Host "=== Пересбор приёмки (ручной режим) ===" -ForegroundColor Cyan
Write-Host "Баллы аттестата вносятся в лист «Баллы» (ФИО | Средний балл) — оттуда разнесутся автоматически.`n" -ForegroundColor DarkGray

# ---- Этап 1: импорт выгрузки .xlsx -> «основа» ----
Write-Host "--- Этап 1. Импорт выгрузки (.xlsx из incoming -> лист «основа»). Предпросмотр: ---" -ForegroundColor Yellow
node "$src\import-xlsx.js"
if ($LASTEXITCODE -ne 0) { Write-Host "Ошибка импорта (dry-run). Останавливаюсь." -ForegroundColor Red; Read-Host "Enter для выхода"; exit 1 }

if (Confirm "`nЗалить выгрузку в лист «основа»?") {
  node "$src\import-xlsx.js" --write
  if ($LASTEXITCODE -ne 0) { Write-Host "Ошибка записи импорта. Останавливаюсь." -ForegroundColor Red; Read-Host "Enter для выхода"; exit 1 }
  Write-Host "Импорт выполнен." -ForegroundColor Green
} else {
  Write-Host "Импорт пропущен (работаю с тем, что уже в «основе»)." -ForegroundColor DarkGray
}

# ---- Этап 2: разнос по специальностям ----
Write-Host "`n--- Этап 2. Разнос по листам специальностей. Предпросмотр: ---" -ForegroundColor Yellow
$dryout = (node "$src\process.js" | Out-String)
Write-Host $dryout
if ($LASTEXITCODE -ne 0) { Write-Host "Ошибка разноса (dry-run). Останавливаюсь." -ForegroundColor Red; Read-Host "Enter для выхода"; exit 1 }

$createFlag = $false
if ($dryout -match 'Специальности без листа') {
  Write-Host "!! Есть специальности БЕЗ листа (см. предпросмотр выше)." -ForegroundColor Magenta
  Write-Host "   Обычно это опечатка кода ИЛИ реально новая специальность." -ForegroundColor DarkGray
  $createFlag = Confirm "   Создать для них новые листы?"
}

if (Confirm "`nЗаписать разнос по специальностям?") {
  if ($createFlag) { node "$src\process.js" --write --create-missing }
  else             { node "$src\process.js" --write }
  if ($LASTEXITCODE -ne 0) { Write-Host "Ошибка записи разноса." -ForegroundColor Red }
  else { Write-Host "`nГОТОВО. Разнос записан." -ForegroundColor Green }
} else {
  Write-Host "Разнос пропущен." -ForegroundColor DarkGray
}

Read-Host "`nНажми Enter для выхода"
