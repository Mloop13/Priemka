// РАЗОВАЯ МИГРАЦИЯ: собирает уже проставленные баллы аттестата из всех листов
// специальностей в единый лист-справочник «Баллы» (ФИО -> средний балл).
// После неё балл вводится один раз в лист «Баллы», а process.js разносит его
// по всем листам специальностей автоматически.
//
// Запуск:
//   node migrate-att-to-sheet.js           — dry-run (показать что соберётся, без записи)
//   node migrate-att-to-sheet.js --write    — создать/наполнить лист «Баллы»
//
// Конфигурация — через переменные окружения (см. .env.example).

const { google } = require('googleapis');
const path = require('path');

const SPREADSHEET_ID = process.env.PRIEMKA_SPREADSHEET_ID || 'YOUR_SPREADSHEET_ID';
const KEY = process.env.GOOGLE_APPLICATION_CREDENTIALS || path.join(__dirname, '..', 'service-account.json');
const SOURCE = 'основа';
const ATT_SHEET = 'Баллы';                 // лист-справочник
const ATT_HEADER = ['ФИО', 'Средний балл'];

const WRITE = process.argv.includes('--write');

const normFio = s => (s || '').trim().replace(/\s+/g, ' ');
const fioKey = s => normFio(s).toLowerCase();

(async () => {
  const auth = new google.auth.GoogleAuth({ keyFile: KEY, scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
  const sheets = google.sheets({ version: 'v4', auth });

  const meta = await sheets.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID });
  const allProps = meta.data.sheets.map(s => s.properties);
  // листы специальностей = всё, кроме «основа» и самого «Баллы»
  const specSheets = allProps.filter(p => p.title.trim() !== SOURCE && p.title.trim() !== ATT_SHEET);
  const attProps = allProps.find(p => p.title.trim() === ATT_SHEET) || null;

  // Читаем балл аттестата (колонка C) со всех листов специальностей
  const ranges = specSheets.map(p => `'${p.title}'!A2:C1000`);
  const collected = new Map();   // fioKey -> { fio, ball }
  const conflicts = [];          // ФИО с разными баллами на разных листах
  if (ranges.length) {
    const bg = await sheets.spreadsheets.values.batchGet({ spreadsheetId: SPREADSHEET_ID, ranges });
    (bg.data.valueRanges || []).forEach((vr, i) => {
      const title = specSheets[i].title;
      for (const row of (vr.values || [])) {
        const fk = fioKey(row[0]);
        const ball = (row[2] != null ? String(row[2]).trim() : '');
        if (!fk || !ball) continue;
        if (!collected.has(fk)) {
          collected.set(fk, { fio: normFio(row[0]), ball });
        } else if (collected.get(fk).ball !== ball) {
          conflicts.push(`${normFio(row[0])}: «${collected.get(fk).ball}» vs «${ball}» (лист ${title})`);
        }
      }
    });
  }

  const entries = [...collected.values()].sort((a, b) => a.fio.localeCompare(b.fio, 'ru'));
  console.log('=== Миграция баллов аттестата -> лист «Баллы» ===');
  console.log('Листов специальностей просканировано:', specSheets.length);
  console.log('Уникальных ФИО с проставленным баллом:', entries.length);
  console.log('Лист «Баллы» уже существует:', attProps ? 'да' : 'нет (будет создан)');
  if (conflicts.length) {
    console.log('\n!!! КОНФЛИКТЫ (у одного ФИО разные баллы на разных листах — взят первый):');
    conflicts.forEach(c => console.log('   ' + c));
  }
  console.log('\nПервые 15 записей:');
  entries.slice(0, 15).forEach(e => console.log(`   ${e.fio.padEnd(40)} ${e.ball}`));

  if (!WRITE) { console.log('\n[dry-run] запись не выполнялась. Для записи добавь --write'); return; }

  // Создаём лист «Баллы», если его нет
  let attId = attProps ? attProps.sheetId : null;
  if (!attProps) {
    const resp = await sheets.spreadsheets.batchUpdate({ spreadsheetId: SPREADSHEET_ID, requestBody: { requests: [{ addSheet: { properties: { title: ATT_SHEET } } }] } });
    attId = resp.data.replies[0].addSheet.properties.sheetId;
    console.log(`\nСоздан лист «${ATT_SHEET}»`);
  }

  const values = [ATT_HEADER, ...entries.map(e => [e.fio, e.ball])];
  await sheets.spreadsheets.values.clear({ spreadsheetId: SPREADSHEET_ID, range: `'${ATT_SHEET}'!A1:B10000` });
  await sheets.spreadsheets.values.update({ spreadsheetId: SPREADSHEET_ID, range: `'${ATT_SHEET}'!A1`, valueInputOption: 'RAW', requestBody: { values } });
  console.log(`\nГОТОВО. Записано в «${ATT_SHEET}»: ${entries.length} строк (+ шапка).`);
})().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
