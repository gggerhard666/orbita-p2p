// Своя проверка чеков (без внешнего сервиса). Смотрит сам файл чека:
//  • PDF: кем создан (банк или редактор), не дописывали ли файл после создания, совпадают ли сумма и дата с заявкой;
//  • фото: автоматически не проверяется (только следы фоторедактора).
// Ответ: { status: 'ok' | 'warn' | 'bad', info: 'коротко почему', details: {...} }.
// Это не замена банковской проверке: подделку, сделанную «с нуля» без следов, по файлу не поймать.
'use strict';
const zlib = require('zlib');

// Программы-редакторы: если PDF создан или пересохранён ими, это не оригинал из банка
const EDITORS = [
  ['ilovepdf', 'iLovePDF'], ['smallpdf', 'Smallpdf'], ['sejda', 'Sejda'], ['pdfescape', 'PDFescape'], ['pdf candy', 'PDF Candy'],
  ['pdfcandy', 'PDF Candy'], ['pdffiller', 'pdfFiller'], ['dochub', 'DocHub'], ['pdfelement', 'PDFelement'], ['wondershare', 'Wondershare'],
  ['foxit phantom', 'Foxit PhantomPDF'], ['foxit pdf editor', 'Foxit PDF Editor'], ['acrobat pro', 'Adobe Acrobat'], ['adobe acrobat', 'Adobe Acrobat'],
  ['acrobat distiller', 'Adobe Distiller'], ['photoshop', 'Photoshop'], ['illustrator', 'Illustrator'], ['canva', 'Canva'], ['microsoft® word', 'Microsoft Word'],
  ['microsoft word', 'Microsoft Word'], ['libreoffice', 'LibreOffice'], ['openoffice', 'OpenOffice'], ['writer', 'текстовый редактор'], ['pdf expert', 'PDF Expert'],
  ['nitro', 'Nitro PDF'], ['pdf-xchange', 'PDF-XChange'], ['pdfsam', 'PDFsam'], ['inkscape', 'Inkscape'], ['gimp', 'GIMP'], ['coreldraw', 'CorelDRAW'],
  ['figma', 'Figma'], ['google docs', 'Google Docs'], ['pages', 'Apple Pages'], ['keynote', 'Keynote'], ['pdf24', 'PDF24'], ['pdfforge', 'PDFCreator'],
  ['pdfcreator', 'PDFCreator'], ['bullzip', 'Bullzip'], ['cutepdf', 'CutePDF'], ['abbyy', 'ABBYY FineReader'], ['master pdf', 'Master PDF Editor'],
  ['pdf editor', 'PDF-редактор'], ['pdfedit', 'PDF-редактор'],
];
const IMG_EDITORS = ['photoshop', 'lightroom', 'snapseed', 'picsart', 'gimp', 'canva', 'pixelmator', 'facetune', 'meitu', 'polarr', 'vsco'];

function pdfStr(raw) { // строка PDF: (литерал) или <hex>, в т.ч. UTF-16BE
  if (!raw) return '';
  let b;
  if (raw[0] === '<') { const h = raw.slice(1, -1).replace(/\s/g, ''); b = Buffer.from(h.length % 2 ? h + '0' : h, 'hex'); }
  else {
    const s = raw.slice(1, -1).replace(/\\([nrtbf()\\]|[0-7]{1,3}|\r?\n)/g, (m, c) => ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '(': '(', ')': ')', '\\': '\\' })[c] ?? (/^[0-7]/.test(c) ? String.fromCharCode(parseInt(c, 8)) : ''));
    b = Buffer.from(s, 'latin1');
  }
  if (b[0] === 0xfe && b[1] === 0xff) { const u = Buffer.from(b.slice(2)); u.swap16(); return u.toString('utf16le'); }
  return b.toString('latin1');
}
function pdfDate(s) {
  const m = /D:(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?([Z+-])?(\d{2})?'?(\d{2})?/.exec(s || '');
  if (!m) return null;
  let t = Date.UTC(+m[1], (+m[2] || 1) - 1, +m[3] || 1, +m[4] || 0, +m[5] || 0, +m[6] || 0);
  if (m[7] === '+' || m[7] === '-') t -= (m[7] === '+' ? 1 : -1) * ((+m[8] || 0) * 60 + (+m[9] || 0)) * 60000;
  return t;
}

function parsePdf(buf) {
  const raw = buf.toString('latin1');
  const streams = [];
  const re = /stream\r?\n/g; let m;
  while ((m = re.exec(raw))) {
    const st = m.index + m[0].length, en = raw.indexOf('endstream', st);
    if (en < 0) break;
    const dictStart = raw.lastIndexOf('obj', m.index), dict = raw.slice(Math.max(dictStart, m.index - 600), m.index);
    let data = buf.slice(st, en);
    if (/ASCII85Decode|\/A85\b/.test(dict)) data = a85(data.toString('latin1'));
    if (/ASCIIHexDecode/.test(dict)) data = Buffer.from(data.toString('latin1').replace(/[^0-9A-Fa-f]/g, ''), 'hex');
    if (/FlateDecode/.test(dict)) { try { data = zlib.inflateSync(data); } catch (e) { try { data = zlib.inflateSync(data, { finishFlush: zlib.constants.Z_SYNC_FLUSH }); } catch (e2) { data = null; } } }
    if (data) streams.push({ dict, s: data.toString('latin1') });
    re.lastIndex = en + 9;
  }
  const all = raw + '\n' + streams.map(x => x.s).join('\n');
  const key = k => { const r = new RegExp('/' + k + '\\s*(\\((?:\\\\.|[^\\\\)])*\\)|<[0-9A-Fa-f\\s]*>)', 'g'); let x, last = null; while ((x = r.exec(all))) last = x; return last ? pdfStr(last[1]).trim() : ''; }; // последняя редакция файла
  const xmp = k => { const x = new RegExp('<' + k + '>([^<]{1,200})</' + k + '>').exec(all) || new RegExp(k + '="([^"]{1,200})"').exec(all); return x ? x[1].trim() : ''; };
  const info = {
    producer: key('Producer') || xmp('pdf:Producer'), creator: key('Creator') || xmp('xmp:CreatorTool'),
    created: pdfDate(key('CreationDate')) || Date.parse(xmp('xmp:CreateDate')) || null,
    modified: pdfDate(key('ModDate')) || Date.parse(xmp('xmp:ModifyDate')) || null,
    eofs: (raw.match(/%%EOF/g) || []).length, linearized: /\/Linearized\s/.test(raw.slice(0, 2048)),
    xmpHistory: /stEvt:action\s*=\s*"(?:saved|converted)"|<stEvt:action>(?:saved|converted)</.test(all),
  };
  info.text = extractText(streams);
  return info;
}

// Текст со страниц: собираем все таблицы ToUnicode (банковские PDF почти всегда кодируют цифры через них)
function extractText(streams) {
  const map = new Map();
  for (const { s } of streams) {
    if (!/begincmap/.test(s)) continue;
    for (const b of s.match(/beginbfchar[\s\S]*?endbfchar/g) || []) for (const x of b.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) map.set(x[1].toUpperCase(), u16(x[2]));
    for (const b of s.match(/beginbfrange[\s\S]*?endbfrange/g) || []) for (const x of b.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(<([0-9A-Fa-f]+)>|\[([^\]]*)\])/g)) {
      const a = parseInt(x[1], 16), z = parseInt(x[2], 16), w = x[1].length; if (z - a > 2000) continue;
      if (x[4]) { const base = parseInt(x[4], 16); for (let c = a; c <= z; c++) map.set(c.toString(16).toUpperCase().padStart(w, '0'), u16((base + c - a).toString(16).padStart(4, '0'))); }
      else { const arr = [...x[5].matchAll(/<([0-9A-Fa-f]+)>/g)]; for (let c = a; c <= z && c - a < arr.length; c++) map.set(c.toString(16).toUpperCase().padStart(w, '0'), u16(arr[c - a][1])); }
    }
  }
  const dec = hex => {
    hex = hex.replace(/\s/g, '').toUpperCase(); let out = '';
    const w = map.size && [...map.keys()][0].length === 2 ? 2 : 4;
    for (let i = 0; i < hex.length; i += w) { const c = hex.slice(i, i + w); out += map.has(c) ? map.get(c) : (w === 4 ? String.fromCharCode(parseInt(c, 16)) : String.fromCharCode(parseInt(c, 16))); }
    return out;
  };
  let text = '';
  for (const { s } of streams) {
    if (!/\b(BT|Tj|TJ)\b/.test(s)) continue;
    for (const blk of s.match(/BT[\s\S]*?ET/g) || []) {
      for (const t of blk.matchAll(/(\((?:\\.|[^\\)])*\)|<[0-9A-Fa-f\s]+>)\s*(?:Tj|'|")|\[((?:\((?:\\.|[^\\)])*\)|<[0-9A-Fa-f\s]+>|[-\d.\s])*)\]\s*TJ/g)) {
        const parts = t[1] ? [t[1]] : (t[2].match(/\((?:\\.|[^\\)])*\)|<[0-9A-Fa-f\s]+>/g) || []);
        for (const p of parts) {
          if (p[0] === '<') text += dec(p.slice(1, -1));
          else { const lit = pdfStr(p); text += map.size ? [...Buffer.from(lit, 'latin1')].map(b => { const k = b.toString(16).toUpperCase().padStart(2, '0'); return map.has(k) ? map.get(k) : String.fromCharCode(b); }).join('') : lit; }
        }
        text += ' ';
      }
      text += '\n';
    }
  }
  return text;
}
function a85(str) { // ASCII85 (так кодируют некоторые генераторы PDF)
  str = str.replace(/^\s*<~/, '').replace(/~>[\s\S]*$/, '').replace(/\s/g, '');
  const out = []; let t = [];
  for (const ch of str) {
    if (ch === 'z' && !t.length) { out.push(0, 0, 0, 0); continue; }
    t.push(ch.charCodeAt(0) - 33);
    if (t.length === 5) { let v = 0; for (const x of t) v = v * 85 + x; out.push(v >>> 24 & 255, v >>> 16 & 255, v >>> 8 & 255, v & 255); t = []; }
  }
  if (t.length) { const n = t.length; while (t.length < 5) t.push(84); let v = 0; for (const x of t) v = v * 85 + x; const b = [v >>> 24 & 255, v >>> 16 & 255, v >>> 8 & 255, v & 255]; out.push(...b.slice(0, n - 1)); }
  return Buffer.from(out);
}
function u16(h) { const b = Buffer.from(h.length % 4 ? h.padStart(Math.ceil(h.length / 4) * 4, '0') : h, 'hex'); b.swap16(); return b.toString('utf16le'); }

const BANKS = [
  [/т-?\s?банк|тинькофф|tinkoff|tbank/i, 'Т-Банк'], [/сбер|sberbank/i, 'Сбер'], [/втб|vtb/i, 'ВТБ'], [/альфа|alfa-?bank/i, 'Альфа'],
  [/отп\s?банк|otp\s?bank/i, 'ОТП'], [/банк\s+санкт-петербург|бспб|bspb/i, 'БСПБ'], [/озон\s?банк|ozon/i, 'Озон Банк'], [/газпромбанк|gazprombank/i, 'Газпром'],
  [/райффайзен|raiffeisen/i, 'Райф'], [/совкомбанк|sovcombank/i, 'Совком'], [/промсвязьбанк|псб|psbank/i, 'ПСБ'], [/мтс\s?банк|мтс\s?деньги|mts\s?bank/i, 'МТС Деньги'],
  [/юmoney|юмани|yoomoney/i, 'ЮMoney'], [/вбрр/i, 'ВБРР'], [/московский\s+кредитный|мкб/i, 'МКБ'], [/почта\s?банк/i, 'Почта Банк'], [/россельхоз/i, 'Россельхоз'], [/цупис/i, 'ЦУПИС'],
];
const bankOf = t => { let best = '', at = Infinity; for (const [re, n] of BANKS) { const m = re.exec(t); if (m && m.index < at) { at = m.index; best = n; } } return best; }; // банк, который встречается в чеке первым (шапка)
function docNo(t) {
  const m = /(?:Документ|Квитанция|Номер\s+(?:документа|операции|квитанции)|Идентификатор\s+операции|ID\s+операции)\s*(?:№|N|:)?\s*:?\s*([A-Za-z0-9][A-Za-z0-9-]{7,40})/i.exec(t);
  return m ? m[1] : '';
}
const fmtSum = n => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
function hasSum(text, sum) {
  const t = text.replace(/[\s   ]/g, '');
  const s = String(Math.round(sum));
  return new RegExp('(^|[^\\d])' + s + '([.,]0{1,2})?(?![\\d])').test(t);
}
function datesIn(text) {
  const out = [];
  for (const m of text.matchAll(/\b(\d{2})[.\/](\d{2})[.\/](\d{4}|\d{2})\b/g)) { const y = m[3].length === 2 ? 2000 + +m[3] : +m[3]; const t = Date.UTC(y, +m[2] - 1, +m[1]); if (y > 2020 && y < 2100) out.push(t); }
  const MON = { 'января': 0, 'февраля': 1, 'марта': 2, 'апреля': 3, 'мая': 4, 'июня': 5, 'июля': 6, 'августа': 7, 'сентября': 8, 'октября': 9, 'ноября': 10, 'декабря': 11 };
  for (const m of text.toLowerCase().matchAll(/\b(\d{1,2})\s+(января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря)\s+(\d{4})/g)) out.push(Date.UTC(+m[3], MON[m[2]], +m[1]));
  return out;
}

function checkFile(buf, type, order) {
  const sum = order && order.sum, at = order && (order.tk || order.at);
  const isPdf = buf.slice(0, 1024).toString('latin1').includes('%PDF');
  if (!isPdf) {
    const head = buf.slice(0, 65536).toString('latin1').toLowerCase();
    const ed = IMG_EDITORS.find(e => head.includes(e));
    if (ed) return { status: 'bad', info: 'Фото чека обработано в фоторедакторе (' + ed + ')', details: { kind: 'image', editor: ed } };
    return { status: 'warn', info: 'Это фото, а не PDF из банка: автоматически не проверить. Сверьте поступление в банке', details: { kind: 'image' } };
  }
  let p; try { p = parsePdf(buf); } catch (e) { return { status: 'warn', info: 'Не удалось прочитать PDF. Сверьте поступление в банке', details: { error: e.message } }; }
  const who = (p.producer + ' ' + p.creator).toLowerCase();
  const ed = EDITORS.find(([k]) => who.includes(k));
  const updates = Math.max(0, p.eofs - 1 - (p.linearized ? 1 : 0));
  const modGap = p.created && p.modified ? (p.modified - p.created) / 60000 : 0;
  const textOk = (p.text.match(/[0-9А-Яа-я]/g) || []).length > 20;
  const sumOk = textOk && sum ? hasSum(p.text, sum) : null;
  const ds = textOk ? datesIn(p.text) : [];
  const dayOk = at && ds.length ? ds.some(t => Math.abs(t - Date.UTC(new Date(at + 3 * 3600e3).getUTCFullYear(), new Date(at + 3 * 3600e3).getUTCMonth(), new Date(at + 3 * 3600e3).getUTCDate())) <= 86400e3) : null;
  const bank = textOk ? bankOf(p.text + ' ' + p.producer + ' ' + p.creator) : '', doc = textOk ? docNo(p.text) : '';
  const details = { bank, doc, producer: p.producer, creator: p.creator, updates, modGapMin: Math.round(modGap), textFound: textOk, sumFound: sumOk, dateFound: dayOk };
  const bad = [], warn = [];
  if (ed) bad.push('PDF сделан или пересохранён в программе «' + ed[1] + '», а не в банке');
  if (updates > 0 && (modGap > 1 || p.xmpHistory)) bad.push('PDF изменяли после создания');
  else if (updates > 0) warn.push('в PDF есть дописанные части');
  else if (modGap > 5) warn.push('дата изменения PDF позже даты создания');
  if (sumOk === false) bad.push('сумма ' + fmtSum(sum) + ' ₽ не найдена в чеке');
  if (dayOk === false) warn.push('дата в чеке не совпадает с датой сделки');
  const want = order && order.bank && order.bank !== 'Другой' ? order.bank.replace(/\s*банк$/i, '').toLowerCase() : '';
  if (bank && want && !bank.toLowerCase().startsWith(want.slice(0, 3))) warn.push('банк в чеке (' + bank + ') не тот, что указан в заявке (' + order.bank + ')');
  if (!textOk) warn.push('в PDF нет текста (похоже на картинку), сумму не сверить');
  if (bad.length) return { status: 'bad', info: cap(bad.concat(warn).join('; ')), details };
  if (warn.length) return { status: 'warn', info: cap(warn.join('; ')) + '. Сверьте поступление в банке', details };
  return { status: 'ok', info: (bank ? bank + ' · ' : '') + 'сумма ' + fmtSum(sum) + ' ₽ совпадает, PDF не изменялся' + (doc ? ' · документ ' + doc : ''), details };
}
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);

module.exports = { checkFile, parsePdf, hasSum, bankOf, docNo };
