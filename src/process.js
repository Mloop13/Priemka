// Пересбор таблицы "Рейтинг приёмки": разносит абитуриентов из листа
// "основа" по листам специальностей. Идемпотентно — листы переписываются
// заново, можно запускать ежедневно.
//
// Запуск:
//   node process.js                      — dry-run (только отчёт, без записи)
//   node process.js --write              — записать в существующие листы
//   node process.js --write --create-missing  — + создать листы для новых специальностей
//
// Правила маппинга (согласованы с заказчиком, не менять без спроса):
//   ФИО            -> ФИО (как в основе; дубли по специальности схлопываются в 1 строку)
//   Балл достижений-> "+" если есть "Заявленные ИД", иначе "-"
//   Балл аттестата -> из листа-справочника "Баллы" (ФИО -> средний балл).
//                     Вносится ОДИН раз туда, скрипт разносит по всем листам.
//   оригинал       -> "+" только если статус "Подан"; "Отозван"/прочее/пусто -> "-"
//   бюджет/платное -> "+"/"-" по "Форма оплаты"; подал на обе формы -> оба "+"
//   договор        -> пусто
//   Льготы         -> полный текст "Заявленные льготы" (несколько разных -> через "; ")
//   Общежитие      -> "+" если "Необходимость в общежитии" = true, иначе "-"
//
// Военные льготники (СВО/военнослужащие/боевые действия/силовые ведомства):
//   сортируются В НАЧАЛО листа и выделяются красной заливкой.
//
// Конфигурация — через переменные окружения (см. .env.example).

const { google } = require('googleapis');
const path = require('path');

const SPREADSHEET_ID = process.env.PRIEMKA_SPREADSHEET_ID || 'YOUR_SPREADSHEET_ID';
const KEY = process.env.GOOGLE_APPLICATION_CREDENTIALS || path.join(__dirname, '..', 'service-account.json');
const SOURCE = 'основа';
const ATT_SHEET = 'Баллы';               // лист-справочник баллов аттестата (ФИО -> средний балл)
const HEADER = ['ФИО', 'Балл достижений', 'Балл аттестата', 'оригинал', 'бюджет', 'платное', 'договор', 'Льготы', 'Общежитие'];
const MIL = /военнослуж|боевых действ|силовых ведомств|(?<![а-яёa-z])сво(?![а-яёa-z])/i;     // признак "военной" льготы; СВО — как отдельное слово/аббревиатура (не ловит "свобода"/"освоение", \b с кириллицей в JS не работает)
const RED = { red: 0.918, green: 0.6, blue: 0.6 };                    // светло-красный (#EA9999)
const WHITE = { red: 1, green: 1, blue: 1 };

const WRITE = process.argv.includes('--write');
const CREATE = process.argv.includes('--create-missing');

const normFio = s => (s || '').trim().replace(/\s+/g, ' ');
const fioKey = s => normFio(s).toLowerCase();
const specCode = s => (s || '').trim().split(/\s+/)[0] || '';

(async () => {
  const auth = new google.auth.GoogleAuth({ keyFile: KEY, scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
  const sheets = google.sheets({ version: 'v4', auth });

  // 1. Реальные листы (всё кроме "основа") -> код->имя, имя->sheetId
  let meta = await sheets.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID });
  const specSheets = meta.data.sheets.map(s => s.properties).filter(p => p.title.trim() !== SOURCE && p.title.trim() !== ATT_SHEET);
  const codeToTitle = {}, titleToId = {};
  for (const p of specSheets) { codeToTitle[p.title.trim()] = p.title; titleToId[p.title] = p.sheetId; }

  // 2. Читаем единый справочник баллов аттестата — лист «Баллы» (A: ФИО, B: балл).
  //    Балл вносится ОДИН раз здесь, а разносится по всем листам специальностей,
  //    где есть этот абитуриент. Если листа нет — пустой справочник (не падаем).
  const attMap = new Map(); // fioKey -> балл
  try {
    const ar = await sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `'${ATT_SHEET}'!A2:B10000` });
    for (const row of (ar.data.values || [])) {
      const fk = fioKey(row[0]);
      const ball = (row[1] != null ? String(row[1]).trim() : '');
      if (fk && ball) attMap.set(fk, ball);
    }
    console.log(`Справочник «${ATT_SHEET}»: баллов проставлено — ${attMap.size}`);
  } catch (e) {
    console.log(`(лист «${ATT_SHEET}» не найден — баллы аттестата не проставляются; создай его или запусти migrate-att-to-sheet.js)`);
  }

  // 3. Читаем основу и группируем по (код специальности, ФИО)
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${SOURCE}!A2:G1000` });
  const rows = (res.data.values || []).filter(r => r && r[0] && r[0].trim());
  const byCode = {};
  const origStatuses = new Set();
  for (const r of rows) {
    const [fio, lgota, id, spec, pay, orig, hostel] = [r[0], (r[1] || '').trim(), (r[2] || '').trim(), (r[3] || '').trim(), (r[4] || '').trim(), (r[5] || '').trim(), (r[6] || '').trim()];
    const code = specCode(spec);
    if (!code) continue;
    if (orig) origStatuses.add(orig.split(/\s+/)[0]);
    if (!byCode[code]) byCode[code] = new Map();
    const m = byCode[code];
    const fk = fioKey(fio);
    if (!m.has(fk)) m.set(fk, { fio: normFio(fio), lgotaSet: new Set(), hasID: false, hasPodan: false, budget: false, paid: false, hostel: false });
    const rec = m.get(fk);
    if (lgota) rec.lgotaSet.add(lgota);
    if (id) rec.hasID = true;
    if (/^Подан/i.test(orig)) rec.hasPodan = true;
    if (/Бюджет/i.test(pay)) rec.budget = true;
    if (/Платн/i.test(pay)) rec.paid = true;
    if (/^(true|да|1|yes)$/i.test(hostel)) rec.hostel = true;
  }

  const isMil = rec => [...rec.lgotaSet].some(l => MIL.test(l));
  const buildRow = rec => [
    rec.fio,
    rec.hasID ? '+' : '-',
    attMap.get(fioKey(rec.fio)) || '',   // балл аттестата — из единого справочника «Баллы»
    rec.hasPodan ? '+' : '-',
    rec.budget ? '+' : '-',
    rec.paid ? '+' : '-',
    '',
    [...rec.lgotaSet].join('; '),
    rec.hostel ? '+' : '-'
  ];
  // Военные сначала (в порядке появления), затем остальные
  const ordered = m => { const a = [...m.values()]; return [...a.filter(isMil), ...a.filter(r => !isMil(r))]; };

  // 4. Отчёт
  const codes = Object.keys(byCode).sort();
  const missing = codes.filter(c => !codeToTitle[c]);
  let totalMil = 0;
  console.log('=== Пересбор приёмки ===');
  console.log('Заявок в основе:', rows.length);
  console.log('Статусы оригинала:', [...origStatuses].join(', ') || '(нет)');
  console.log('\nАбитуриентов по специальностям (в т.ч. военных льготников):');
  let total = 0;
  for (const c of codes) {
    const mil = [...byCode[c].values()].filter(isMil).length;
    totalMil += mil;
    total += byCode[c].size;
    console.log(`  ${c.padEnd(12)} : ${byCode[c].size}${mil ? `  (военных: ${mil})` : ''}${codeToTitle[c] ? '' : '   <-- ЛИСТА НЕТ'}`);
  }
  console.log('  ИТОГО:', total, '| военных льготников:', totalMil);
  if (missing.length) {
    console.log('\n!!! Специальности без листа:', missing.join(', '));
    if (!CREATE) console.log('    (для переноса добавь --create-missing; иначе пропускаются)');
  }

  if (!WRITE) { console.log('\n[dry-run] запись не выполнялась. Для записи добавь --write'); return; }

  // 5. Создаём отсутствующие листы (только с --create-missing)
  if (missing.length && CREATE) {
    for (const c of missing) {
      const resp = await sheets.spreadsheets.batchUpdate({ spreadsheetId: SPREADSHEET_ID, requestBody: { requests: [{ addSheet: { properties: { title: c } } }] } });
      const props = resp.data.replies[0].addSheet.properties;
      await sheets.spreadsheets.values.update({ spreadsheetId: SPREADSHEET_ID, range: `'${c}'!A1`, valueInputOption: 'RAW', requestBody: { values: [HEADER] } });
      codeToTitle[c] = c; titleToId[c] = props.sheetId;
      console.log(`Создан лист '${c}'`);
    }
  }

  // 6. Чистим все листы специальностей (значения) и пишем заново
  for (const t of Object.values(codeToTitle)) {
    await sheets.spreadsheets.values.clear({ spreadsheetId: SPREADSHEET_ID, range: `'${t}'!A2:I1000` });
  }
  const fmt = [];
  let written = 0;
  for (const c of codes) {
    const title = codeToTitle[c];
    if (!title) continue;
    const recs = ordered(byCode[c]);
    const vals = recs.map(r => buildRow(r));
    // Шапку (A1) переписываем при каждом пересборе — гарантирует актуальность заголовков
    // на уже существующих листах (иначе новые столбцы, напр. «Общежитие», не попадут в шапку).
    await sheets.spreadsheets.values.update({ spreadsheetId: SPREADSHEET_ID, range: `'${title}'!A1`, valueInputOption: 'RAW', requestBody: { values: [HEADER] } });
    await sheets.spreadsheets.values.update({ spreadsheetId: SPREADSHEET_ID, range: `'${title}'!A2`, valueInputOption: 'RAW', requestBody: { values: vals } });
    written += vals.length;
    const milCount = recs.filter(isMil).length;
    const sid = titleToId[title];
    // сброс фона на весь диапазон данных
    fmt.push({ repeatCell: { range: { sheetId: sid, startRowIndex: 1, endRowIndex: 1000, startColumnIndex: 0, endColumnIndex: 9 }, cell: { userEnteredFormat: { backgroundColor: WHITE } }, fields: 'userEnteredFormat.backgroundColor' } });
    // красная заливка верхних строк (военные)
    if (milCount) fmt.push({ repeatCell: { range: { sheetId: sid, startRowIndex: 1, endRowIndex: 1 + milCount, startColumnIndex: 0, endColumnIndex: 9 }, cell: { userEnteredFormat: { backgroundColor: RED } }, fields: 'userEnteredFormat.backgroundColor' } });
    console.log(`Записано в '${title}': ${vals.length}${milCount ? ` (военных вверху: ${milCount})` : ''}`);
  }
  if (fmt.length) await sheets.spreadsheets.batchUpdate({ spreadsheetId: SPREADSHEET_ID, requestBody: { requests: fmt } });
  console.log(`\nГОТОВО. Записано строк: ${written}` + (missing.length && !CREATE ? ` (пропущено без листа: ${missing.join(', ')})` : ''));
})().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
