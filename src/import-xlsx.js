// Импорт сырой выгрузки .xlsx в лист "основа" по принципу белого списка:
// берёт ТОЛЬКО 7 нужных колонок по их заголовкам, все прочие столбцы
// (персональные/чувствительные данные) игнорируются и в таблицу не попадают.
//
// Запуск:
//   node import-xlsx.js            — dry-run (показать что нашёл, без записи)
//   node import-xlsx.js --write    — залить в "основа" и заархивировать файл
//
// Берёт самый свежий .xlsx из папки INCOMING. Если нужной колонки нет —
// останавливается и показывает заголовки файла (ничего не пишет).
//
// Конфигурация — через переменные окружения (см. .env.example):
//   PRIEMKA_SPREADSHEET_ID  — id Google-таблицы
//   GOOGLE_APPLICATION_CREDENTIALS — путь к JSON-ключу service-account
//   PRIEMKA_INCOMING / PRIEMKA_ARCHIVE — папки входа/архива (по умолчанию рядом с репо)

const XLSX = require('xlsx');
const { google } = require('googleapis');
const fs = require('fs');
const path = require('path');

const SPREADSHEET_ID = process.env.PRIEMKA_SPREADSHEET_ID || 'YOUR_SPREADSHEET_ID';
const KEY = process.env.GOOGLE_APPLICATION_CREDENTIALS || path.join(__dirname, '..', 'service-account.json');
const INCOMING = process.env.PRIEMKA_INCOMING || path.join(__dirname, '..', 'incoming');
const ARCHIVE = process.env.PRIEMKA_ARCHIVE || path.join(__dirname, '..', 'archive');
const SOURCE = 'основа';
const WRITE = process.argv.includes('--write');

// Канонические заголовки листа "основа" (что записываем) и что ищем в файле
const CANON = ['ФИО', 'Заявленные льготы', 'Заявленные ИД', 'Специальность/профессия', 'Форма оплаты', 'Оригинал (очная подача)', 'Необходимость в общежитии'];
const norm = s => (s == null ? '' : String(s)).trim().toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ');

(async () => {
  // 1. Свежий .xlsx
  if (!fs.existsSync(INCOMING)) throw new Error('Нет папки входа: ' + INCOMING);
  const files = fs.readdirSync(INCOMING).filter(f => /\.xlsx$/i.test(f) && !f.startsWith('~$'))
    .map(f => ({ f, t: fs.statSync(path.join(INCOMING, f)).mtimeMs })).sort((a, b) => b.t - a.t);
  if (!files.length) throw new Error('В папке входа нет .xlsx: ' + INCOMING);
  const file = path.join(INCOMING, files[0].f);
  console.log('Файл:', files[0].f);
  if (files.length > 1) console.log(`(в папке ещё ${files.length - 1} файл(ов), взят самый свежий)`);

  // 2. Первый лист -> массив массивов
  const wb = XLSX.readFile(file);
  const wsName = wb.SheetNames[0];
  if (wb.SheetNames.length > 1) console.log('Листов в книге:', wb.SheetNames.length, '— взят первый:', wsName);
  const aoa = XLSX.utils.sheet_to_json(wb.Sheets[wsName], { header: 1, raw: false, defval: '' });
  if (!aoa.length) throw new Error('Лист пустой');
  const header = aoa[0];

  // 3. Сопоставление 7 колонок
  const idx = {};
  const notFound = [];
  for (const c of CANON) {
    const i = header.findIndex(h => norm(h) === norm(c));
    if (i === -1) notFound.push(c); else idx[c] = i;
  }
  if (notFound.length) {
    console.log('\n!!! НЕ НАЙДЕНЫ колонки:', notFound.join(' | '));
    console.log('Заголовки в файле:');
    header.forEach((h, i) => console.log(`  [${i}] ${h}`));
    throw new Error('Не все нужные колонки найдены — запись отменена. Проверь заголовки.');
  }

  // 4. Извлекаем только 7 колонок (строки с непустым ФИО)
  const rows = [];
  for (let r = 1; r < aoa.length; r++) {
    const row = aoa[r];
    const fio = (row[idx['ФИО']] || '').toString().trim();
    if (!fio) continue;
    rows.push(CANON.map(c => (row[idx[c]] == null ? '' : String(row[idx[c]]).trim())));
  }

  console.log(`\nНайдены все ${CANON.length} колонок. Индексы:`, CANON.map(c => `${c}=${idx[c]}`).join(', '));
  console.log('Строк с данными:', rows.length, '| прочих столбцов в файле отброшено:', header.length - CANON.length);
  console.log('\nПервые строки (что попадёт в «основа»):');
  for (const r of rows.slice(0, 3)) console.log('  ', r.map(v => v.length > 30 ? v.slice(0, 30) + '…' : v).join(' | '));

  if (!WRITE) { console.log('\n[dry-run] в «основа» не записывалось. Для записи добавь --write'); return; }

  // 5. Заливаем в "основа": чистим A:G и пишем заголовок + данные
  const auth = new google.auth.GoogleAuth({ keyFile: KEY, scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
  const sheets = google.sheets({ version: 'v4', auth });
  await sheets.spreadsheets.values.clear({ spreadsheetId: SPREADSHEET_ID, range: `${SOURCE}!A1:G2000` });
  await sheets.spreadsheets.values.update({
    spreadsheetId: SPREADSHEET_ID, range: `${SOURCE}!A1`, valueInputOption: 'RAW',
    requestBody: { values: [CANON, ...rows] }
  });
  console.log(`\nЗаписано в «${SOURCE}»: ${rows.length} строк + заголовок`);

  // 6. Архивируем обработанный файл (он чувствительный — убираем из папки входа)
  if (!fs.existsSync(ARCHIVE)) fs.mkdirSync(ARCHIVE, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  const dest = path.join(ARCHIVE, `${stamp}__${files[0].f}`);
  fs.renameSync(file, dest);
  console.log('Файл перемещён в архив:', path.basename(dest));
})().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
