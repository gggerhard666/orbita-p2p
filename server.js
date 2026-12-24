// Орбита P2P: демо-сервер для Railway.
// 1) раздаёт мини-апп (public/index.html), 2) хранит общее состояние (/api/doc),
// 3) запускает Telegram-бота: /start присылает кнопку «Открыть Орбиту P2P».
// Без внешних зависимостей: нужен только Node.js 20+.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { merge3 } = require('./public/merge.js');

const PORT = Number(process.env.PORT) || 3000;
const TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const SUPER_ADMIN = (process.env.SUPER_ADMIN_TELEGRAM_ID || '').trim();
const REQUIRE_TG = TOKEN && process.env.REQUIRE_TELEGRAM !== '0';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC_DOMAIN = process.env.RAILWAY_PUBLIC_DOMAIN || '';
const WEBAPP_URL = (process.env.WEBAPP_URL || (PUBLIC_DOMAIN ? 'https://' + PUBLIC_DOMAIN : '')).replace(/\/+$/, '') + '/';
const MAX_BODY = 30 * 1024 * 1024; // видео до 20 МБ в base64
const PDFJS = new Map();
let WD = null; // смотритель (watchdog.js)

// ---------- хранилище документов (в памяти + файлы на диске) ----------
const docs = new Map(); // path -> { data, ts }
const PATH_RE = /^[a-z]+\/[A-Za-z0-9_-]{1,80}$/;
const fileOf = p => path.join(DATA_DIR, encodeURIComponent(p) + '.json');
try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  // Переезд: если в папке данных лежит import.zip (архив из команды /backup), разворачиваем его до загрузки
  const IMP = fs.readdirSync(DATA_DIR).find(f => /^import\.zip$/i.test(f));
  if (IMP) {
    try { const r = require('./backup.js').restoreArchive(fs.readFileSync(path.join(DATA_DIR, IMP)), DATA_DIR); fs.renameSync(path.join(DATA_DIR, IMP), path.join(DATA_DIR, 'import-done-' + Date.now() + '.zip')); fs.writeFileSync(path.join(DATA_DIR, '.restored'), String(r.files)); console.log(`Данные восстановлены из архива: файлов ${r.files}, прежние данные отложены в ${path.basename(r.keep)}`); }
    catch (e) { console.error('Архив не развернулся:', e.message); try { fs.renameSync(path.join(DATA_DIR, IMP), path.join(DATA_DIR, 'import-failed-' + Date.now() + '.zip')); } catch (x) {} }
  }
  for (const f of fs.readdirSync(DATA_DIR)) {
    if (!f.endsWith('.json')) continue;
    try {
      const p = decodeURIComponent(f.slice(0, -5));
      if (PATH_RE.test(p)) docs.set(p, JSON.parse(fs.readFileSync(path.join(DATA_DIR, f), 'utf8')));
    } catch (e) { console.error('Не прочитан файл', f, e.message); }
  }
  // Одноразовая очистка демо-данных (2026-12-14): старт с чистого листа без демо-людей и заявок.
  const RESET_MARK = path.join(DATA_DIR, '.reset-demo-2026-12-14');
  if (!fs.existsSync(RESET_MARK)) {
    for (const f of fs.readdirSync(DATA_DIR)) if (f.endsWith('.json')) fs.unlinkSync(path.join(DATA_DIR, f));
    docs.clear();
    fs.writeFileSync(RESET_MARK, new Date().toISOString());
    console.log('Демо-данные очищены, старт с чистого листа.');
  }
  console.log(`Данные: ${DATA_DIR}, загружено документов: ${docs.size}`);
  // Профиль не может быть привязан к Telegram ID главного админа: такие привязки снимаем.
  try {
    const rec = docs.get('state/main'), o = rec && rec.data && rec.data.j ? JSON.parse(rec.data.j) : null;
    if (o && SUPER_ADMIN && (o.U || []).some(u => u.tgId === SUPER_ADMIN)) {
      o.U.forEach(u => { if (u.tgId === SUPER_ADMIN) delete u.tgId; });
      putDoc('state/main', { j: JSON.stringify(o), ts: Date.now() });
      console.log('Снята ошибочная привязка профиля к Telegram ID главного админа.');
    }
  } catch (e) { console.error('Проверка привязок:', e.message); }
  logUsers(docs.get('state/main'), 'при запуске');
} catch (e) { console.error('Папка данных недоступна:', e.message); }

var lastTs = 0;
// История последних версий общего состояния: нужна для слияния изменений с разных телефонов.
const RANK = { feed: 0, work: 1, done: 2, cnl: 2 };
const SAFE_SHORT = /^https:\/\/i\.bybit\.com\/[A-Za-z0-9]{5,16}\/?$/, SAFE_LONG = /^https:\/\/www\.bybit\.com(\/[a-z]{2}(-[A-Z]{2})?)?\/(fiat\/trade\/otc|p2p)(\/[A-Za-z0-9_-]+)*\/?(\?[A-Za-z0-9_-]+=[A-Za-z0-9_.-]*(&[A-Za-z0-9_-]+=[A-Za-z0-9_.-]*)*)?$/, safeLink = u => typeof u === 'string' && u.length <= 300 && (SAFE_SHORT.test(u) || SAFE_LONG.test(u));
const dangSent = new Map();
function dangerAlert(key, text) { // тревога главному админу в Telegram: отдельным сообщением, не удаляется следующими пушами
  if (dangSent.has(key) && Date.now() - dangSent.get(key) < 10 * 60000) return; dangSent.set(key, Date.now());
  if (typeof tg !== 'function' || !TOKEN || !SUPER_ADMIN) return;
  const payload = { chat_id: SUPER_ADMIN, text: ('⚠️ ОПАСНАЯ ССЫЛКА\n' + text).slice(0, 1000) };
  if (WEBAPP_URL.startsWith('https://')) payload.reply_markup = { inline_keyboard: [[{ text: 'Открыть Орбиту P2P', web_app: { url: WEBAPP_URL } }]] };
  tg('sendMessage', payload).then(() => console.log('Тревога админу отправлена: ' + key)).catch(e => console.error('Тревога админу НЕ отправлена: ' + e.message));
}
function guardOrders(cur, inc) {
  if (!cur || !inc || !Array.isArray(cur.orders) || !Array.isArray(inc.orders)) return null;
  const byId = new Map(cur.orders.map(o => [o.id, o]));
  let fixed = 0;
  inc.orders = inc.orders.map(o => {
    const c = o && byId.get(o.id);
    if (!c || c.sid !== o.sid) return o;
    const rc = RANK[c.st] ?? 0, ro = RANK[o.st] ?? 0;
    const cancelled = ((o.canc || []).length > (c.canc || []).length);
    if (cancelled) return o; // отмена с возвратом в ожидание — законный шаг назад
    if (ro < rc || (rc === 1 && ro === 1 && c.muid && o.muid && c.muid !== o.muid)) { fixed++; return c; }
    return o;
  });
  if (fixed) { console.log('Защита заявок: не дал откатить', fixed); WD && WD.note('guard', 'откат заявок: ' + fixed); }
  // Защита ссылок: в состояние попадают только ссылки строго официального формата Bybit
  let bad = 0;
  inc.orders.forEach(o => { if (o && o.mlink && !safeLink(o.mlink)) { const c = byId.get(o.id); console.log(`⚠️ ОПАСНАЯ ССЫЛКА в заявке #${o.id} убрана: ${JSON.stringify(String(o.mlink).slice(0, 120))}`); dangerAlert('o' + o.id + o.mlink, `Сделка #${o.id} · мерчант ${o.maker || o.muid || '?'}\nСсылка не совпадает с форматом Bybit и убрана сервером:\n${String(o.mlink).slice(0, 200)}`); o.dng = o.dng || { ts: Date.now(), h: 'формат', by: 'сервер' }; o.mlink = c && safeLink(c.mlink) ? c.mlink : ''; bad++; } });
  (Array.isArray(inc.U) ? inc.U : []).forEach(u => { if (u && u.link && !safeLink(u.link)) { console.log(`⚠️ ОПАСНАЯ ССЫЛКА мерчанта ${u.n || u.id} убрана: ${JSON.stringify(String(u.link).slice(0, 120))}`); dangerAlert('u' + u.id + u.link, `Мерчант ${u.n || u.id}${u.tg ? ' (' + u.tg + ')' : ''} вставил ссылку не формата Bybit. Сервер её убрал и выключил мерчанта из онлайна:\n${String(u.link).slice(0, 200)}`); u.link = ''; u.linkId = ''; u.on = 0; u.exp = 0; bad++; } });
  return fixed || bad ? inc : null;
}
var versions = new Map(); // ts -> j
function remember(ts, data) {
  if (!data || typeof data.j !== 'string') return;
  versions.set(ts, data.j);
  if (versions.size > 300) versions.delete(versions.keys().next().value);
}
{ const r0 = docs.get('state/main'); if (r0) remember(r0.ts, r0.data); }
// Короткая сводка людей в логах: помогает понять, кто кем открывается.
var lastUsersSig = '';
function logUsers(rec, why, prev, who) {
  try {
    const o = rec && rec.data && rec.data.j ? JSON.parse(rec.data.j) : null;
    if (!o) return;
    const sig = (o.U || []).map(u => [u.id, u.r, u.st, (u.tg || '').toLowerCase(), u.tgId || ''].join(':')).join(' | ');
    if (sig === lastUsersSig) return;
    lastUsersSig = sig;
    console.log(`Люди (${why}${who && who.id ? ', от id ' + who.id : ''}): ${sig || 'нет'}`);
  } catch (e) {}
}
function putDoc(p, data) {
  const ts = Math.max(Date.now(), (lastTs || 0) + 1); lastTs = ts;
  const rec = { data, ts };
  docs.set(p, rec);
  const tmp = fileOf(p) + '.' + ts + '.tmp';
  fs.writeFile(tmp, JSON.stringify(rec), err => {
    if (err) return console.error('Не сохранено на диск:', err.message);
    fs.rename(tmp, fileOf(p), e => e && console.error('Не сохранено на диск:', e.message));
  });
  return ts;
}

// ---------- проверка, что запрос пришёл из Telegram (initData) ----------
function checkInitData(initData) {
  if (!initData) return null;
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    if (!hash) return null;
    params.delete('hash');
    const dcs = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(TOKEN).digest();
    const calc = crypto.createHmac('sha256', secret).update(dcs).digest('hex');
    if (calc.length !== hash.length || !crypto.timingSafeEqual(Buffer.from(calc), Buffer.from(hash))) return null;
    const user = JSON.parse(params.get('user') || '{}');
    return { id: user.id, username: user.username };
  } catch { return null; }
}

// ---------- HTTP ----------
const PUBLIC = path.join(__dirname, 'public');
const TG_SCRIPT = '<script src="https://telegram.org/js/telegram-web-app.js"></script>';
let indexCache = null;
// ---------- Скачивание файлов (чеков) по подписанной ссылке ----------
const DL_SECRET = TOKEN || crypto.randomBytes(16).toString('hex');
const dlSig = key => crypto.createHmac('sha256', DL_SECRET).update('dl:' + key).digest('hex').slice(0, 32);
function jpegSize(b) {
  let i = 2;
  while (i < b.length) {
    if (b[i] !== 0xFF) return null;
    const m = b[i + 1], len = b.readUInt16BE(i + 2);
    if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) return { h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7), c: b[i + 9] };
    i += 2 + len;
  }
  return null;
}
function jpegToPdf(jpg) {
  const sz = jpegSize(jpg); if (!sz) return null;
  const W = 595, H = Math.round(595 * sz.h / sz.w); // ширина A4, высота по картинке
  const cs = sz.c === 1 ? '/DeviceGray' : sz.c === 4 ? '/DeviceCMYK' : '/DeviceRGB';
  const parts = [], offs = []; let len = 0;
  const add = x => { const b = Buffer.isBuffer(x) ? x : Buffer.from(x, 'latin1'); parts.push(b); len += b.length; };
  const obj = (n, body) => { offs[n] = len; add(n + ' 0 obj\n'); body(); add('\nendobj\n'); };
  add('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
  obj(1, () => add('<< /Type /Catalog /Pages 2 0 R >>'));
  obj(2, () => add('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'));
  obj(3, () => add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`));
  obj(4, () => { add(`<< /Type /XObject /Subtype /Image /Width ${sz.w} /Height ${sz.h} /ColorSpace ${cs} /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`); add(jpg); add('\nendstream'); });
  const cnt = `q ${W} 0 0 ${H} 0 0 cm /Im0 Do Q`;
  obj(5, () => add(`<< /Length ${cnt.length} >>\nstream\n${cnt}\nendstream`));
  const x = len;
  add('xref\n0 6\n0000000000 65535 f \n' + [1, 2, 3, 4, 5].map(n => String(offs[n]).padStart(10, '0') + ' 00000 n \n').join(''));
  add(`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`);
  return Buffer.concat(parts);
}
const tmpFiles = new Map(); // key -> { buf, type, exp }
setInterval(() => { const now = Date.now(); for (const [k, v] of tmpFiles) if (v.exp < now) tmpFiles.delete(k); }, 60000).unref();
function serveDl(res, key, q) {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(key) || q.get('s') !== dlSig(key)) return send(res, 403, 'Ссылка недействительна', 'text/plain; charset=utf-8');
  const tf = tmpFiles.get(key);
  if (tf) {
    const nm = (q.get('n') || 'file').replace(/[\\/:*?"<>|\r\n]+/g, '_').slice(0, 120);
    res.writeHead(200, { 'Content-Type': tf.type, 'Content-Length': tf.buf.length, 'Cache-Control': 'private, max-age=600',
      'Content-Disposition': `attachment; filename="${nm.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(nm)}` });
    return res.end(tf.buf);
  }
  const rec = docs.get('files/' + key), d = rec && rec.data && rec.data.d;
  const m = typeof d === 'string' && d.match(/^data:([^;,]*)(;base64)?,(.*)$/s);
  if (!m) return send(res, 404, 'Файл не найден', 'text/plain; charset=utf-8');
  let buf = m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3])), type = m[1] || 'application/octet-stream';
  let name = (q.get('n') || 'file').replace(/[\\/:*?"<>|\r\n]+/g, '_').slice(0, 120);
  if (q.get('pdf') === '1' && /jpe?g/.test(type)) { const pdf = jpegToPdf(buf); if (pdf) { buf = pdf; type = 'application/pdf'; name = name.replace(/\.[a-z0-9]{2,5}$/i, '') + '.pdf'; } }
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'private, max-age=600',
    'Content-Disposition': `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}` });
  res.end(buf);
}
const APP_FILES = ['index.html', 'shim.js', 'roles.js', 'merge.js'];
const APP_VER = (() => { try { const c = require('crypto').createHash('sha1'); APP_FILES.forEach(f => c.update(fs.readFileSync(path.join(PUBLIC, f)))); return c.digest('hex').slice(0, 12); } catch (e) { return String(Date.now()); } })();
// Откат мини-аппы: если в новой версии у людей сыпятся ошибки, Смотритель включает последнюю рабочую (ROLL).
const GOOD_DIR = path.join(DATA_DIR, 'good');
var ROLL = null; // { ver, dir, bad }
try { const r = JSON.parse(fs.readFileSync(path.join(GOOD_DIR, 'rollback.json'), 'utf8')); if (r && r.bad === APP_VER && fs.existsSync(path.join(GOOD_DIR, r.to, 'index.html'))) { ROLL = { ver: r.to, dir: path.join(GOOD_DIR, r.to), bad: r.bad }; console.log('Мини-аппа: действует откат на рабочую версию ' + r.to); } } catch (e) {}
const appVer = () => (ROLL ? ROLL.ver : APP_VER);
const appFile = f => fs.readFileSync(path.join(ROLL ? ROLL.dir : PUBLIC, f));
function setRoll(r) { ROLL = r; indexCache = null; try { if (r) fs.writeFileSync(path.join(GOOD_DIR, 'rollback.json'), JSON.stringify({ bad: r.bad, to: r.ver, at: Date.now() })); else fs.unlinkSync(path.join(GOOD_DIR, 'rollback.json')); } catch (e) {} }
function indexHtml() {
  if (indexCache) return indexCache;
  const raw = appFile('index.html').toString('utf8');
  const inject = TG_SCRIPT + `<script>window.ORBIT_PAGE_VER=${JSON.stringify(appVer())}</script><script src="/merge.js"></script><script src="/shim.js"></script>`;
  let html = /<head>/i.test(raw) ? raw.replace(/<head>/i, m => m + inject) : inject + raw;
  // roles.js должен идти после скриптов прототипа: вставляем перед последним </body>
  const tail = '<script src="/roles.js"></script>';
  const at = html.toLowerCase().lastIndexOf('</body>');
  indexCache = at >= 0 ? html.slice(0, at) + tail + html.slice(at) : html + tail;
  return indexCache;
}

function send(res, code, body, type = 'application/json; charset=utf-8', extra = {}) {
  let out = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  const h = { 'Content-Type': type, 'Cache-Control': 'no-store', ...extra };
  const ae = (res.req && res.req.headers['accept-encoding']) || '';
  // Сжатие: страница 270 КБ → ~60 КБ, данные — в 5–10 раз меньше. Быстрее на мобильном интернете.
  if (/gzip/.test(ae) && /json|javascript|html|text/.test(type) && Buffer.byteLength(out) > 1024) { out = zlib.gzipSync(out, { level: 6 }); h['Content-Encoding'] = 'gzip'; h['Vary'] = 'Accept-Encoding'; }
  res.writeHead(code, h);
  res.end(out);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { reject(new Error('too_big')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}


// ---------- Раскрытие короткой ссылки Bybit (i.bybit.com/код → длинная ссылка на приватный ордер) ----------
const expCache = new Map();
const BYBIT_HOST = h => /(^|\.)(bybit\.com|bybitglobal\.com|bybit\.nl|bybit\.eu|bybit\.kz|bybit\.tr|bybit-exchange\.com)$/i.test(h);
async function expandBybit(short) {
  const c = expCache.get(short); if (c && c.exp > Date.now()) return c.r;
  let cur = short, hops = 0, last = 0, r, danger = '';
  const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
  try {
    while (hops < 8) {
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 6000);
      let resp; try { resp = await fetch(cur, { redirect: 'manual', signal: ctl.signal, headers: { 'user-agent': UA, 'accept': 'text/html,*/*', 'accept-language': 'ru-RU,ru;q=0.9' } }); } finally { clearTimeout(t); }
      last = resp.status;
      const loc = resp.headers.get('location');
      if (resp.status >= 300 && resp.status < 400 && loc) {
        const nx = new URL(loc, cur);
        if (nx.protocol !== 'https:' || !BYBIT_HOST(nx.hostname)) { // ссылка на приложение (bybitapp://…) — ищем внутри https-адрес
          const inner = decodeURIComponent(nx.href).match(/https:\/\/[^\s"'&]*bybit[^\s"'&]*/i);
          if (inner && BYBIT_HOST(new URL(inner[0]).hostname)) { cur = inner[0]; } else if (/^https?:$/.test(nx.protocol)) danger = nx.hostname;
          break;
        }
        cur = nx.href; hops++; continue;
      }
      if (resp.status === 200) { // переход может быть внутри страницы: meta refresh / location.href
        const html = (await resp.text()).slice(0, 200000);
        const m = html.match(/http-equiv=["']?refresh["']?[^>]*url=([^"'>\s]+)/i) || html.match(/location(?:\.href)?\s*=\s*["'](https:\/\/[^"']+)["']/i) || html.match(/["'](https:\/\/www\.bybit[a-z]*\.[a-z.]+\/[^"']*(?:fiat|p2p|otc)[^"']*)["']/i);
        if (m) { const nx = new URL(m[1].replace(/&amp;/g, '&'), cur); if (nx.protocol === 'https:' && BYBIT_HOST(nx.hostname) && nx.href !== cur) { cur = nx.href; hops++; continue; } }
      }
      break;
    }
    try { const q = new URL(cur).searchParams, w = q.get('by_web_link') || q.get('web_link') || q.get('url'); if (w) { const wu = new URL(w); if (wu.protocol === 'https:' && BYBIT_HOST(wu.hostname)) cur = wu.href; } } catch (_) {}
    const ok = cur !== short && last < 400;
    r = danger ? { ok: false, danger, url: short } : ok ? { ok: true, url: cur, hops } : { ok: false, status: last, url: short };
  } catch (e) { r = { ok: false, error: String(e.name || e.message || e).slice(0, 60), url: short }; }
  console.log(r.danger ? `⚠️ ОПАСНАЯ ССЫЛКА: ${short} ведёт на ${r.danger}` : r.ok ? `Ссылка раскрыта: ${short} → ${r.url}` : `Ссылка не раскрылась: ${short} (${r.status || r.error})`);
  expCache.set(short, { r, exp: Date.now() + (r.ok ? 10 : 1) * 60000 });
  return r;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;

    if (p === '/health') return send(res, 200, { ok: true });
    if (p === '/' || p === '/index.html') return send(res, 200, indexHtml(), 'text/html; charset=utf-8');
    if (p === '/shim.js' || p === '/roles.js' || p === '/merge.js') return send(res, 200, appFile(p.slice(1)), 'application/javascript; charset=utf-8');
    // pdf.js для просмотра PDF-чеков внутри приложения (только файлы из public/pdfjs, без подпапок выше)
    if (p.startsWith('/pdfjs/')) {
      const rel = p.slice(7);
      if (!/^(pdf\.min\.mjs|pdf\.worker\.min\.mjs|cmaps\/[A-Za-z0-9_.-]+\.bcmap|standard_fonts\/[A-Za-z0-9_.-]+\.(pfb|ttf))$/.test(rel)) return send(res, 404, { error: 'not_found' });
      const fp = path.join(PUBLIC, 'pdfjs', rel);
      if (!PDFJS.has(rel)) { try { PDFJS.set(rel, fs.readFileSync(fp)); } catch (e) { return send(res, 404, { error: 'not_found' }); } }
      return send(res, 200, PDFJS.get(rel), /\.mjs$/.test(rel) ? 'text/javascript; charset=utf-8' : 'application/octet-stream', { 'Cache-Control': 'public, max-age=604800' });
    }
    // Телефоны сообщают Смотрителю: приложение загрузилось (cok) или в нём ошибка (cerr)
    if ((p === '/api/cok' || p === '/api/cerr') && req.method === 'POST') {
      let b = {}; try { b = JSON.parse(await readBody(req)); } catch (e) {}
      if (WD) WD.client(p === '/api/cok' ? 'ok' : 'err', b || {}, req.headers['x-tg-init-data'] ? 'tg' : 'web');
      return send(res, 200, { ok: true });
    }
    if (p === '/api/me') {
      // Кто открыл приложение: проверенный Telegram-пользователь и признак главного админа.
      const u = TOKEN ? checkInitData(req.headers['x-tg-init-data']) : null;
      if (!u || !u.id) return send(res, 200, { tg: false });
      console.log(`Вход в мини-апп: id ${u.id} @${u.username || '-'}${SUPER_ADMIN && String(u.id) === SUPER_ADMIN ? ' (главный админ)' : ''}`);
      return send(res, 200, { tg: true, id: String(u.id), username: u.username || '', super: !!SUPER_ADMIN && String(u.id) === SUPER_ADMIN });
    }
    // Видео-превью для профиля бота (публичные инструкции)
    if (p === '/preview/merchant.mp4' || p === '/preview/buyer.mp4') {
      const b = fs.readFileSync(path.join(PUBLIC, p.slice(1)));
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': b.length, 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=3600' });
      return res.end(b);
    }
    if (p.startsWith('/dl/')) return serveDl(res, p.slice(4), url.searchParams);
    if (p === '/api/tmpfile' && req.method === 'POST') {
      const who = TOKEN ? checkInitData(req.headers['x-tg-init-data']) : null;
      if (REQUIRE_TG && !who) return send(res, 401, { error: 'telegram_only' });
      const chunks = []; let size = 0;
      for await (const c of req) { size += c.length; if (size > MAX_BODY) return send(res, 413, { error: 'too_big' }); chunks.push(c); }
      const key = 't' + crypto.randomBytes(9).toString('hex');
      tmpFiles.set(key, { buf: Buffer.concat(chunks), type: String(req.headers['content-type'] || 'application/octet-stream').slice(0, 100), exp: Date.now() + 15 * 60000 });
      const qs = new URLSearchParams({ s: dlSig(key), n: url.searchParams.get('n') || 'file' });
      const base = WEBAPP_URL.startsWith('http') ? WEBAPP_URL : `http://${req.headers.host}/`;
      return send(res, 200, { url: base + 'dl/' + key + '?' + qs });
    }
    if (p === '/api/expand') {
      const who = TOKEN ? checkInitData(req.headers['x-tg-init-data']) : null;
      if (REQUIRE_TG && !who) return send(res, 401, { error: 'telegram_only' });
      const u = String(url.searchParams.get('u') || '').trim();
      if (!/^https:\/\/i\.bybit\.com\/[A-Za-z0-9]{4,20}\/?$/.test(u)) return send(res, 200, { ok: false, error: 'not_short', url: u });
      const er = await expandBybit(u);
      if (er.danger) console.log(`⚠️ Покупателю заблокировано копирование опасной ссылки (сделка #${url.searchParams.get('o') || '?'})`);
      return send(res, 200, er);
    }
    if (p === '/api/check' && req.method === 'POST') {
      const who = TOKEN ? checkInitData(req.headers['x-tg-init-data']) : null;
      if (REQUIRE_TG && !who) return send(res, 401, { error: 'telegram_only' });
      // Проверка чека только через Datagrab (BankPdfBot). Сумму сверяем с заявкой на сервере, а не с телефона.
      let b = {}; try { b = JSON.parse(await readBody(req)); } catch (e) {}
      const key = String(b.key || '');
      const rec = /^[A-Za-z0-9_-]{1,80}$/.test(key) && docs.get('files/' + key), d = rec && rec.data && rec.data.d;
      const m = typeof d === 'string' && d.match(/^data:([^;,]*)(;base64)?,(.*)$/s);
      if (!m) return send(res, 200, { status: 'unavailable', message: 'Файл чека ещё не загрузился, попробуйте через минуту' });
      const buf = m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]));
      const S = parseJ((docs.get('state/main') || {}).data) || {}, o = (S.orders || []).find(x => x && x.id === b.oid) || { sum: +b.sum || 0 };
      let r; try { r = await viaDatagrab(buf, o); } catch (e) { r = { status: 'unavailable', message: 'Проверка не удалась, попробуйте ещё раз' }; console.error('Datagrab: ' + e.message); }
      console.log(`Проверка чека #${b.oid || '?'} (${who && who.id ? 'id ' + who.id : 'без Telegram'}): ${r.status} · ${r.label || r.message || ''}${r.bank ? ' · ' + r.bank : ''}`);
      if (r.status === 'unavailable') return send(res, 200, { status: 'unavailable', message: r.message });
      return send(res, 200, { status: r.status, info: r.info, label: r.label || '', bank: r.bank || '', det: r.det || null });
    }
    if (p === '/api/dlsign') {
      const who = TOKEN ? checkInitData(req.headers['x-tg-init-data']) : null;
      if (REQUIRE_TG && !who) return send(res, 401, { error: 'telegram_only' });
      const key = url.searchParams.get('key') || '';
      if (!/^[A-Za-z0-9_-]{1,80}$/.test(key)) return send(res, 400, { error: 'bad_key' });
      if (!docs.has('files/' + key)) return send(res, 404, { error: 'not_found' });
      const qs = new URLSearchParams({ s: dlSig(key), n: url.searchParams.get('n') || 'file', pdf: url.searchParams.get('pdf') || '0' });
      const base = WEBAPP_URL.startsWith('http') ? WEBAPP_URL : `http://${req.headers.host}/`;
      return send(res, 200, { url: base + 'dl/' + key + '?' + qs });
    }
    if (p === '/api/config') return send(res, 200, { requireTelegram: !!REQUIRE_TG });

    if (p === '/api/doc') {
      const docPath = url.searchParams.get('path') || '';
      if (!PATH_RE.test(docPath)) return send(res, 400, { error: 'bad_path' });
      const who = TOKEN ? checkInitData(req.headers['x-tg-init-data']) : null;
      if (REQUIRE_TG && !who) return send(res, 401, { error: 'telegram_only' });
      if (who && who.id) seen.set(String(who.id), { t: Date.now(), vis: req.headers['x-vis'] !== '0' });
      const cid = String(req.headers['x-client'] || '').slice(0, 40), lkey = cid ? 'c:' + cid : (who && who.id ? String(who.id) : '');
      if (lkey) seen.set(lkey, { t: Date.now() });
      const lead = lkey ? isLeader(lkey) : true;

      if (req.method === 'GET') {
        const rec = docs.get(docPath);
        const since = Number(url.searchParams.get('since') || 0);
        const lh = { 'X-Leader': lead ? '1' : '0', 'X-App-Ver': appVer() };
        if (rec && since && rec.ts <= since) return send(res, 200, { exists: true, changed: false, ts: rec.ts }, undefined, lh);
        return send(res, 200, rec ? { exists: true, changed: true, data: rec.data, ts: rec.ts } : { exists: false }, undefined, lh);
      }
      if (req.method === 'PUT') {
        let body;
        try { body = JSON.parse(await readBody(req)); } catch (e) { return send(res, e.message === 'too_big' ? 413 : 400, { error: 'bad_body' }); }
        if (!body || typeof body.data !== 'object') return send(res, 400, { error: 'bad_body' });
        const prev = docs.get(docPath);
        let data = body.data, merged = false;
        if (docPath === 'state/main' && prev && typeof data.j === 'string') {
          const base = body.base && typeof body.base === 'object' ? body.base : null;
          const baseTs = Number((base && base.ts) || req.headers['x-base-ts'] || 0);
          // Старая версия приложения (без слияния) больше не может перезаписывать общие данные.
          if (!base || !baseTs) { WD && WD.note('conflict', 'old_client'); return send(res, 409, { error: 'old_client', reload: true }); }
          if (baseTs !== prev.ts) {
            const baseJ = versions.get(baseTs) || (typeof base.j === 'string' ? base.j : null);
            if (!baseJ) { WD && WD.note('conflict', 'no_base'); return send(res, 409, { error: 'no_base', reload: true }); }
            try {
              const out = merge3(JSON.parse(baseJ), JSON.parse(data.j), JSON.parse(prev.data.j));
              data = { j: JSON.stringify(out), ts: Date.now() };
              merged = true;
            } catch (e) { console.error('Слияние не удалось:', e.message); return send(res, 409, { error: 'merge_failed' }); }
          }
          // Защита: заявка никогда не откатывается назад (взята → ожидание, закрыта → в работе).
          try {
            const g = guardOrders(JSON.parse(prev.data.j), JSON.parse(data.j));
            if (g) { data = { j: JSON.stringify(g), ts: Date.now() }; merged = true; }
          } catch (e) { console.error('Защита заявок:', e.message); }
          if (docPath === 'state/main') try { const st = JSON.parse(data.j); if (require('./prod-reset.js').scrub(DATA_DIR, st)) { data = { j: JSON.stringify(st), ts: Date.now() }; merged = true; } } catch (e) {}
        }
        const ts = putDoc(docPath, data);
        if (docPath === 'state/main') remember(ts, data);
        if (docPath === 'state/main') logUsers({ data }, 'изменение', prev, who);
        if (docPath === 'state/main') { try { onState(prev && prev.data, data); } catch (e) { console.error('push:', e.message); } }
        return send(res, 200, { ok: true, ts, merged });
      }
      return send(res, 405, { error: 'method' });
    }
    send(res, 404, 'Не найдено', 'text/plain; charset=utf-8');
  } catch (e) {
    console.error(e);
    send(res, 500, { error: 'server' });
  }
});
server.listen(PORT, () => console.log(`Орбита P2P запущена на порту ${PORT}. Адрес мини-аппа: ${WEBAPP_URL}`));

// ---------- Telegram-бот (long polling, без вебхука) ----------
// Самолечение связи с Telegram: таймауты, повтор при сбое сети или ошибке 5xx, ожидание при лимите 429.
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function tg(method, payload) {
  const poll = method === 'getUpdates', tries = poll ? 1 : 3;
  for (let i = 0, extra = 0; ; i++) {
    const ac = new AbortController(), tmo = setTimeout(() => ac.abort(), poll ? 45000 : 20000);
    let r, j;
    try {
      r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload || {}), signal: ac.signal });
      j = await r.json().catch(() => ({}));
    } catch (e) {
      clearTimeout(tmo);
      if (i + 1 < tries) { await sleep(1500 * (i + 1)); continue; }
      throw Object.assign(new Error(`${method}: нет связи с Telegram (${e.name === 'AbortError' ? 'таймаут' : e.message})`), { net: true });
    }
    clearTimeout(tmo);
    if (j && j.ok) { if (poll) tgPollOk = Date.now(); return j.result; }
    const ra = j && j.parameters && j.parameters.retry_after;
    if (j && j.error_code === 429 && ra && extra < 3) { extra++; i--; console.log(`Telegram просит подождать ${ra} с (${method})`); await sleep(Math.min(ra, 60) * 1000); continue; }
    if (j && j.error_code >= 500 && i + 1 < tries) { await sleep(2000 * (i + 1)); continue; }
    throw Object.assign(new Error(`${method}: ${(j && j.description) || (r && r.status)}`), { code: j && j.error_code });
  }
}
var tgPollOk = Date.now();

// Аватарка бота: анимированная комета (public/avatar.mp4), ставится один раз на каждую новую версию файла.
async function setAvatar() {
  const mp4 = path.join(__dirname, 'public', 'avatar.mp4'), jpg = path.join(__dirname, 'public', 'avatar.jpg');
  if (!fs.existsSync(mp4)) return;
  const buf = fs.readFileSync(mp4), sig = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 10);
  const mark = path.join(DATA_DIR, '.avatar-' + sig);
  if (fs.existsSync(mark)) return;
  const send = async (photo, field, data, name, type) => {
    const fd = new FormData();
    fd.append('photo', JSON.stringify(photo));
    fd.append(field, new Blob([data], { type }), name);
    const r = await fetch(`https://api.telegram.org/bot${TOKEN}/setMyProfilePhoto`, { method: 'POST', body: fd });
    return r.json().catch(() => ({}));
  };
  let j = await send({ type: 'animated', animation: 'attach://anim', main_frame_timestamp: 1.3 }, 'anim', buf, 'avatar.mp4', 'video/mp4');
  if (j.ok) { fs.writeFileSync(mark, ''); return console.log('Аватарка бота: анимированная комета установлена'); }
  console.error('Аватарка бота (анимация) не установилась:', j.description || j.error_code);
  if (fs.existsSync(jpg)) {
    j = await send({ type: 'static', photo: 'attach://pic' }, 'pic', fs.readFileSync(jpg), 'avatar.jpg', 'image/jpeg');
    if (j.ok) { fs.writeFileSync(mark, ''); console.log('Аватарка бота: поставлена статичная комета'); }
    else console.error('Аватарка бота (картинка) не установилась:', j.description || j.error_code);
  }
}
async function startBot() {
  if (!TOKEN) return console.warn('TELEGRAM_BOT_TOKEN не задан: бот выключен, работает только мини-апп.');
  if (!WEBAPP_URL.startsWith('https://')) console.warn('Нет https-адреса мини-аппа: создайте домен в Railway (Settings → Networking → Generate Domain).');
  try {
    const me = await tg('getMe');
    console.log(`Бот запущен: @${me.username}`);
    await tg('deleteWebhook', { drop_pending_updates: false });
    await tg('setMyCommands', { commands: [{ command: 'start', description: 'Открыть Орбиту P2P' }] });
    if (SUPER_ADMIN) await tg('setMyCommands', { commands: [{ command: 'start', description: 'Открыть Орбиту P2P' }, { command: 'status', description: 'Смотритель: состояние бота' }, { command: 'backup', description: 'Архив всех данных (для переезда)' }], scope: { type: 'chat', chat_id: Number(SUPER_ADMIN) } }).catch(e => console.error('Команды админа:', e.message));
    if (WEBAPP_URL.startsWith('https://')) {
      await tg('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Орбита P2P', web_app: { url: WEBAPP_URL } } });
      console.log('Кнопка меню бота привязана к', WEBAPP_URL);
    }
    setAvatar().catch(e => console.error('Аватарка бота:', e.message));
  } catch (e) { console.error('Ошибка запуска бота:', e.message); if (e.code === 401) return console.error('Проверьте TELEGRAM_BOT_TOKEN.'); }

  let offset = 0;
  for (;;) {
    try {
      const updates = await tg('getUpdates', { offset, timeout: 30, allowed_updates: ['message'] });
      for (const u of updates) {
        offset = u.update_id + 1;
        const m = u.message;
        if (m && m.document && SUPER_ADMIN && String(m.from.id) === SUPER_ADMIN && /\.pdf$/i.test(m.document.file_name || '')) { await onPdfCheck(m).catch(e => tg('sendMessage', { chat_id: m.chat.id, text: '⚠️ Чек не проверен: ' + e.message }).catch(() => {})); continue; }
        if (m && m.document && SUPER_ADMIN && String(m.from.id) === SUPER_ADMIN) { await onArchive(m).catch(e => tg('sendMessage', { chat_id: m.chat.id, text: '⚠️ Архив не принят: ' + e.message }).catch(() => {})); continue; }
        if (!m || !m.text) continue;
        console.log(`Сообщение боту от id ${m.from.id} @${m.from.username || '-'}: ${m.text.slice(0, 20)}`);
        if (/^\/start\b/.test(m.text)) await onStart(m).catch(e => console.error('start:', e.message));
        else if (/^\/backup\b/.test(m.text) && SUPER_ADMIN && String(m.from.id) === SUPER_ADMIN) await sendArchive('по команде').catch(e => tg('sendMessage', { chat_id: m.chat.id, text: '⚠️ Архив не отправлен: ' + e.message }).catch(() => {}));
        else if (/^\/new_version\b/.test(m.text) && SUPER_ADMIN && String(m.from.id) === SUPER_ADMIN) { const was = ROLL; setRoll(null); await tg('sendMessage', { chat_id: m.chat.id, text: was ? '✅ Откат отменён: всем снова показывается новая версия мини-аппы.' : 'Отката нет: все и так на новой версии.' }).catch(() => {}); }
        else if (/^\/status\b/.test(m.text) && SUPER_ADMIN && String(m.from.id) === SUPER_ADMIN && WD) { WD.check(); await tg('sendMessage', { chat_id: m.chat.id, text: WD.status() }).catch(() => {}); }
        else if (/^\/id\b/.test(m.text)) await tg('sendMessage', { chat_id: m.chat.id, text: `Ваш Telegram ID: ${m.from.id}` }).catch(() => {});
      }
    } catch (e) {
      console.error('getUpdates:', e.message); WD && WD.pollError();
      await new Promise(r => setTimeout(r, e.code === 409 ? 10000 : 3000));
    }
  }
}

// ---------- Архив данных для переезда ----------
async function sendArchive(why) {
  if (!TOKEN || !SUPER_ADMIN) return;
  const buf = require('./backup.js').makeArchive(DATA_DIR);
  const d = new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 16).replace('T', '_').replace(':', '-');
  const name = `Орбита_данные_${d}.zip`, mb = (buf.length / 1048576).toFixed(1);
  if (buf.length > 49 * 1048576) { await tg('sendMessage', { chat_id: SUPER_ADMIN, text: `⚠️ Архив данных ${mb} МБ — больше лимита Telegram (50 МБ). Для переезда скопируйте папку /data целиком (см. ПЕРЕЕЗД.md).` }); return; }
  const fd = new FormData();
  fd.append('chat_id', SUPER_ADMIN);
  fd.append('caption', `🗄 Архив всех данных Орбиты (${why}), ${mb} МБ.\nСохраните его. Для переезда: перешлите этот файл боту на новом сервере (или положите как import.zip в папку данных).`);
  fd.append('document', new Blob([buf], { type: 'application/zip' }), name);
  for (let i = 0; ; i++) {
    try { const r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendDocument`, { method: 'POST', body: fd }); const j = await r.json().catch(() => ({}));
      if (j.ok) return console.log(`Архив данных отправлен (${why}): ${name}, ${mb} МБ`); throw Object.assign(new Error(j.description || r.status), { api: true, ra: j.parameters && j.parameters.retry_after }); }
    catch (e) { if (i < 2 && (!e.api || e.ra)) { await sleep(((e.ra && Math.min(e.ra, 60)) || 3 * (i + 1)) * 1000); continue; } throw e; }
  }
}
// Главный админ прислал боту архив: проверяем и разворачиваем через перезапуск
async function onArchive(m) {
  const doc = m.document, chat = m.chat.id;
  if (!/\.zip$/i.test(doc.file_name || '')) return tg('sendMessage', { chat_id: chat, text: 'Чтобы восстановить данные, пришлите архив .zip из команды /backup.' });
  if (doc.file_size > 20 * 1048576) return tg('sendMessage', { chat_id: chat, text: '⚠️ Архив больше 20 МБ: Telegram не даёт боту скачать такой файл. Положите его в папку данных сервера под именем import.zip и перезапустите сервер (см. ПЕРЕЕЗД.md).' });
  const f = await tg('getFile', { file_id: doc.file_id });
  const r = await fetch(`https://api.telegram.org/file/bot${TOKEN}/${f.file_path}`); const buf = Buffer.from(await r.arrayBuffer());
  const files = require('./backup.js').unzip(buf);
  if (!files.some(x => x.name === 'ORBITA-ARCHIVE.json')) throw new Error('это не архив Орбиты');
  const cur = parseJ((docs.get('state/main') || {}).data), busy = cur && ((cur.orders || []).length || (cur.U || []).length);
  if (busy && !/^\/restore\b/.test(m.caption || '')) return tg('sendMessage', { chat_id: chat, text: `На этом сервере уже есть данные (заявок: ${(cur.orders || []).length}, людей: ${(cur.U || []).length}). Если точно заменить их архивом, пришлите архив ещё раз с подписью /restore. Текущие данные не удалятся, а отложатся в отдельную папку.` });
  fs.writeFileSync(path.join(DATA_DIR, 'import.zip'), buf);
  await tg('sendMessage', { chat_id: chat, text: `✅ Архив принят (${files.length - 1} файлов). Перезапускаю сервер и разворачиваю данные, это займёт около минуты.` });
  try { fs.writeFileSync(path.join(DATA_DIR, '.planned-restart'), 'восстановил данные из присланного архива'); } catch (e) {}
  setTimeout(() => process.exit(1), 1500);
}

// Главный админ прислал боту PDF-чек: проверяем через Datagrab и отвечаем (сумма из подписи, если есть)
async function onPdfCheck(m) {
  const doc = m.document, chat = m.chat.id;
  if (doc.file_size > 20 * 1048576) return tg('sendMessage', { chat_id: chat, text: '⚠️ Файл больше 20 МБ, бот не может его скачать.' });
  const f = await tg('getFile', { file_id: doc.file_id });
  const r = await fetch(`https://api.telegram.org/file/bot${TOKEN}/${f.file_path}`); const buf = Buffer.from(await r.arrayBuffer());
  const sum = +String(m.caption || '').replace(/[^0-9.,]/g, '').replace(',', '.') || 0;
  const res = await viaDatagrab(buf, { sum });
  const ic = { ok: '✅', bad: '⛔', warn: '⚠️', unavailable: '🧾' }[res.status] || '🧾';
  console.log(`Проверка чека из чата бота: ${res.status}`);
  await tg('sendMessage', { chat_id: chat, text: `${ic} ${res.label ? res.label + (res.bank ? ' · ' + res.bank : '') + '\n' : ''}${res.det ? [res.det.who && 'ФИО: ' + res.det.who, res.det.sum && 'Сумма: ' + fmtR(res.det.sum) + ' ₽', res.det.bank && 'Банк: ' + res.det.bank, res.det.time && 'Время: ' + res.det.time, res.det.rname && 'Получатель: ' + res.det.rname + (res.det.rbank ? ' (' + res.det.rbank + ')' : '')].filter(Boolean).join('\n') + '\n' : ''}${res.info || res.message}`  });
}

async function onStart(m) {
  guideFail.clear(); setTimeout(() => guideCheck(parseJ((docs.get('state/main') || {}).data)), 1500); // нажал /start → можно снова пробовать прислать видео
  const isSuper = SUPER_ADMIN && String(m.from.id) === SUPER_ADMIN;
  const text = 'Добро пожаловать в Орбиту P2P.' + (isSuper ? '\nВы главный администратор.' : '') + '\nНажмите кнопку ниже, чтобы открыть приложение.';
  const payload = { chat_id: m.chat.id, text };
  if (WEBAPP_URL.startsWith('https://')) payload.reply_markup = { inline_keyboard: [[{ text: '🚀 Открыть Орбиту P2P', web_app: { url: WEBAPP_URL } }]] };
  else payload.text += '\n\n(Адрес приложения ещё не настроен.)';
  await tg('sendMessage', payload);
}

startBot();
setTimeout(() => guideCheck(parseJ((docs.get('state/main') || {}).data)), 5000);
setTimeout(() => { try { const SB = require('./seed-buyers.js'), A = { DATA_DIR, getRaw: () => (docs.get('state/main') || {}).data, write: (data, why) => { const ts = putDoc('state/main', data); remember(ts, data); console.log('Записано: ' + why); } }; SB.run(A); SB.runRu(A); SB.runRenames(A); try { require('./prod-reset.js').run(A); require('./prod-reset.js').run2(A); } catch (e) { console.error('prod-reset:', e.message); } require('./idle.js').start(A); } catch (e) { console.error('seed-buyers:', e.message); } }, 7000);
WD = require('./watchdog.js')({
  tg, TOKEN, SUPER_ADMIN, WEBAPP_URL, DATA_DIR,
  getState: () => parseJ((docs.get('state/main') || {}).data),
  clientsAlive: () => [...seen.values()].some(v => Date.now() - v.t < 60000),
  rawState: () => (docs.get('state/main') || {}).data,
  writeState: (data, why) => { const ts = putDoc('state/main', data); remember(ts, data); console.log('Смотритель записал данные: ' + why); return ts; },
  findOrder: (id, ok) => { for (const j of [...versions.values()].reverse()) { try { const o = (JSON.parse(j).orders || []).find(x => x && x.id === id && ok(x)); if (o) return o; } catch (e) {} } return null; },
  pollAge: () => Date.now() - tgPollOk,
  sendArchive: why => sendArchive(why),
  app: { APP_VER, APP_FILES, PUBLIC, GOOD_DIR, appVer, getRoll: () => ROLL, setRoll },
});

// ---------- Пуш-уведомления в Telegram ----------
// Сервер сравнивает новое состояние с прошлым и ищет новые «громкие» уведомления
// (то же, что приложение показывает со звуком): user.inbox[] и ib[rid] с rd === 0.
// Если человек прямо сейчас смотрит приложение, пуш не шлём: он видит уведомление внутри.
// В чате с ботом держим одно сообщение-уведомление: перед новым удаляем прошлое.
const seen = new Map();        // tgId -> { t, vis }
// «Ведущий» телефон: только он выполняет системные проверки (таймеры, просрочки), чтобы не было дублей.
let leader = null;
function isLeader(id) {
  const alive = x => { const v = seen.get(x); return v && Date.now() - v.t < 8000; };
  if (!leader || !alive(leader)) leader = id;
  return leader === id;
}
const sent = new Set();        // ключи уже отправленных уведомлений
const LASTMSG_FILE = path.join(DATA_DIR, '.lastmsg.json');
const lastMsg = new Map((() => { try { return Object.entries(JSON.parse(fs.readFileSync(LASTMSG_FILE, 'utf8'))); } catch { return []; } })());
const saveLastMsg = () => { try { fs.writeFileSync(LASTMSG_FILE, JSON.stringify(Object.fromEntries(lastMsg))); } catch (e) {} };
const RDY_HEAD_MS = 20000;
const parseJ = d => { try { return d && d.j ? JSON.parse(d.j) : null; } catch { return null; } };
const nkey = (who, n) => who + '|' + n.ts + '|' + n.ico + '|' + n.title + '|' + (n.oid || '');
const watching = tgId => { const x = seen.get(String(tgId)); return !!(x && x.vis && Date.now() - x.t < 4500); };
const restricted = u => !!(u && u.until && u.until > Date.now());
const onlineM = u => !!(u && u.r === 'maker' && u.on && (u.expAt || 0) > Date.now());
const readyFor = (u, o) => !!(u && onlineM(u) && u.ready && !restricted(u) && o.sum >= u.ready.min && o.sum <= u.ready.max);
const fmt = n => Number(n || 0).toLocaleString('ru-RU');

// ---------- Проверка чеков через Datagrab ----------
const DG = require('./datagrab.js');
const DG_CACHE_F = path.join(DATA_DIR, '.check-dg.json');
let dgAlertAt = 0;
const fmtR = n => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
async function viaDatagrab(buf, o) { const r = await viaDatagrab0(buf, o); if (r && r.status !== 'unavailable' && r._d) { const d = r._d; r.det = { who: d.who || '', acc: d.acc || '', sum: d.sum || 0, bank: d.bankName || '', time: d.time || '', rname: d.rname || '', rbank: d.rbank || '', prev: d.lastChecks || 0 }; } if (r) delete r._d; return r; }
async function viaDatagrab0(buf, o) {
  if (!buf.slice(0, 1024).toString('latin1').includes('%PDF')) return { status: 'unavailable', message: 'Datagrab проверяет только PDF из банка. Попросите покупателя прислать PDF' };
  const h = crypto.createHash('sha256').update(buf).digest('hex');
  let cache = {}; try { cache = JSON.parse(fs.readFileSync(DG_CACHE_F, 'utf8')); } catch (e) {}
  let d = cache[h];
  if (!d || d.verdict === 'unknown' || d.acc === undefined) { // старые записи кэша без ФИО/времени — запрашиваем заново // «недостаточно данных» не кэшируем навсегда — проверяем заново
    d = await DG.check(buf);
    if (d.verdict === 'not_configured') return { status: 'unavailable', message: 'Проверка чеков заработает после добавления ключа Datagrab' };
    console.log(`Datagrab: ${d.verdict}${d.reason ? ' (' + d.reason + ')' : ''} · банк ${d.bank || '-'} · HTTP ${d.http || '-'} · ${d.ms || 0} мс${d.checksLeft != null ? ' · осталось проверок ' + d.checksLeft : ''} · поля чека: ${d.cdKeys || '-'}`);
    if (d.verdict !== 'error') { cache[h] = d; const ks = Object.keys(cache); if (ks.length > 3000) delete cache[ks[0]]; try { fs.writeFileSync(DG_CACHE_F, JSON.stringify(cache)); } catch (e) {} } // за тот же файл второй раз не платим
  }
  if (d.verdict === 'error') {
    const why = { unpaid: 'закончилась оплата сервиса Datagrab', forbidden: 'ключ Datagrab не принят', timeout: 'сервис Datagrab не ответил', error: 'Datagrab не смог обработать этот PDF (похоже, это не банковский чек)' }[d.reason] || 'сервис Datagrab недоступен';
    if ((d.reason === 'unpaid' || d.reason === 'forbidden') && SUPER_ADMIN && Date.now() - dgAlertAt > 6 * 3600e3) { dgAlertAt = Date.now(); tg('sendMessage', { chat_id: SUPER_ADMIN, text: '🧾 Проверка чеков не работает: ' + why + '.' }).catch(() => {}); }
    return { status: 'unavailable', message: 'Проверка не прошла: ' + why + '. Попробуйте позже' };
  }
  const RS = { fake: 'признаки подделки', mod: 'PDF пересохранён или изменён (фотошоп / редактор)', size: 'размер не как у оригинала банка (печать через виртуальный принтер)' };
  const LB = { fake: 'Подделка', mod: 'Чек изменён', size: 'Не оригинал банка' };
  const bn = d.bankName || '', who = d.who ? ' · отправитель ' + d.who : '', sumT = d.sum ? 'сумма ' + fmtR(d.sum) + ' ₽' : '';
  if (d.verdict === 'suspicious') return { _d: d, status: 'bad', label: LB[d.reason] || 'Подделка', bank: bn, info: (bn ? bn + ' · ' : '') + (RS[d.reason] || 'подозрительный чек') };
  if (d.verdict === 'unrecognized') return { _d: d, status: 'warn', label: 'Не распознан', info: 'Datagrab не распознал этот документ как банковский чек. Сверьте поступление в банке' };
  if (d.verdict === 'unknown') return { _d: d, status: 'warn', label: 'Проверьте вручную', info: 'Datagrab не дал однозначного ответа. Сверьте поступление в банке' };
  if (d.status === 'reject') return { _d: d, status: 'bad', label: 'Операция отменена', bank: bn, info: bn + ' · в чеке операция отменена' };
  // Сумму с заявкой НЕ сверяем (Гера: проверяем только сам чек — подделка или нет). Сумму из чека просто показываем.
  if (d.status === 'processed') return { _d: d, status: 'warn', label: 'В обработке', bank: bn, info: bn + ' · оригинал, но операция ещё в обработке. Сверьте поступление' + who };
  return { _d: d, status: 'ok', label: 'Проверен', bank: bn, who: d.who || '', info: bn + ' · оригинал банка, изменений нет' + (sumT ? ' · ' + sumT : '') + who + (d.lastChecks ? ' · ранее проверяли: ' + d.lastChecks : '') };
}

// ---------- Видеоинструкция после регистрации ----------
// Когда у человека появляется подтверждённая роль (покупатель / мерчант) и известен его Telegram,
// бот один раз присылает ему видео: покупателю — preview/buyer.mp4, мерчанту — preview/merchant.mp4.
// Кто уже был в системе до этой функции, видео не получает (помечаются при первом запуске).
const GUIDE = {
  sap: ['buyer.mp4', '🎬 Видеоинструкция для покупателя Орбиты P2P: как открыть сделку и получить реквизиты.'],
  maker: ['merchant.mp4', '🎬 Видеоинструкция для мерчанта Орбиты P2P: как начать сессию, взять заявку и провести сделку.'],
};
const GUIDE_F = path.join(DATA_DIR, '.guide-sent.json');
let guideSent = null; try { guideSent = JSON.parse(fs.readFileSync(GUIDE_F, 'utf8')); } catch (e) {}
const guideFid = {}, guideFail = new Map();
let guideBusy = false;
const guideReady = u => u && u.tgId && String(u.tgId) !== SUPER_ADMIN && GUIDE[u.r] && u.st !== 'pending' && u.st !== 'bad';
async function sendGuide(chatId, role) {
  const g = GUIDE[role];
  if (guideFid[role]) return tg('sendVideo', { chat_id: chatId, video: guideFid[role], caption: g[1], supports_streaming: true });
  const fd = new FormData();
  fd.append('chat_id', String(chatId)); fd.append('caption', g[1]); fd.append('supports_streaming', 'true');
  fd.append('width', '780'); fd.append('height', '1688');
  fd.append('video', new Blob([fs.readFileSync(path.join(PUBLIC, 'preview', g[0]))], { type: 'video/mp4' }), g[0]);
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendVideo`, { method: 'POST', body: fd });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw new Error(j.description || ('HTTP ' + r.status));
  if (j.result && j.result.video) guideFid[role] = j.result.video.file_id;
}
async function guideCheck(S) {
  if (!TOKEN || guideBusy || !S) return;
  const save = () => { try { fs.writeFileSync(GUIDE_F, JSON.stringify(guideSent)); } catch (e) {} };
  if (!guideSent) { // первый запуск: всех, кто уже работает, считаем получившими
    guideSent = {}; (S.U || []).forEach(u => { if (guideReady(u)) guideSent[u.id + ':' + u.r] = 'old'; }); save(); return;
  }
  guideBusy = true;
  try {
    for (const u of S.U || []) {
      if (!guideReady(u)) continue;
      const k = u.id + ':' + u.r, nm = u.tg || u.n || u.id;
      if (guideSent[k] || Date.now() - (guideFail.get(k) || 0) < 3600000) continue;
      try {
        await sendGuide(u.tgId, u.r);
        guideSent[k] = Date.now(); save();
        console.log(`Видеоинструкция (${u.r === 'sap' ? 'покупатель' : 'мерчант'}) отправлена: ${nm}`);
      } catch (e) {
        guideFail.set(k, Date.now());
        console.error(`Видеоинструкция НЕ отправлена ${nm}: ${e.message}${/blocked|initiate|not found/i.test(e.message) ? ' (не нажал /start в боте)' : ''}`);
      }
    }
  } finally { guideBusy = false; }
}

function onState(prevData, newData) {
  if (!TOKEN) return;
  const A = parseJ(prevData), B = parseJ(newData);
  if (!B) return;
  guideCheck(B);
  const old = new Set();
  if (A) {
    (A.U || []).forEach(u => (u.inbox || []).forEach(n => old.add(nkey(u.id, n))));
    Object.entries(A.ib || {}).forEach(([rid, L]) => (L || []).forEach(n => old.add(nkey('ib:' + rid, n))));
  }
  const fresh = n => n && n.rd === 0 && Date.now() - (n.ts || 0) < 120000;
  const pushOn = id => !(B.ns && B.ns[id] && B.ns[id].push === 0);
  for (const u of B.U || []) {
    if (!u.tgId || !pushOn(u.id)) continue;
    for (const n of u.inbox || []) {
      const k = nkey(u.id, n);
      if (old.has(k) || sent.has(k) || !fresh(n)) continue;
      sent.add(k);
      if (n.ico === '🆕' || n.ico === '🤝') continue; // эти пуши сервер шлёт сам (ниже), даже если у отправителя закрыто приложение
      schedulePush(u.tgId, n, 0, u);
    }
  }
  // Новая заявка → всем подтверждённым мерчантам без ограничения; взятие → покупателю.
  if (A) {
    const prevO = new Map((A.orders || []).map(o => [o.id, o]));
    for (const o of B.orders || []) {
      const was = prevO.get(o.id);
      if (!was && o.st === 'feed' && Date.now() - (o.at || 0) < 120000) {
        for (const u of B.U || []) {
          if (u.r !== 'maker' || u.st !== 'ok' || restricted(u) || !pushOn(u.id)) continue;
          if (!u.tgId) { console.log(`Пуш пропущен (новая заявка #${o.id}): мерчант ${u.tg || u.id} ещё не открывал мини-апп`); continue; }
          const k = 'new|' + o.id + '|' + u.id; if (sent.has(k)) continue; sent.add(k);
          const delay = !readyFor(u, o) && (B.U || []).some(x => x !== u && readyFor(x, o)) ? Math.max(0, RDY_HEAD_MS - (Date.now() - (o.at || Date.now()))) : 0;
          schedulePush(u.tgId, { ico: '🆕', title: 'Новая заявка #' + o.id, text: fmt(o.sum) + ' ₽ · ' + (o.bank || '') + (onlineM(u) ? '' : '\nЗайдите онлайн, чтобы взять'), oid: o.id }, delay, u, true);
        }
      }
      if (was && was.st === 'feed' && o.st === 'work') {
        const b = (B.U || []).find(x => x.id === o.sid);
        if (!b || !pushOn(b.id)) continue;
        if (!b.tgId) { console.log(`Пуш пропущен (взяли #${o.id}): покупатель ${b.tg || b.id} ещё не открывал мини-апп`); continue; }
        const k = 'take|' + o.id + '|' + (o.muid || ''); if (sent.has(k)) continue; sent.add(k);
        schedulePush(b.tgId, { ico: '🤝', title: 'Мерчант ' + (o.maker || '') + ' взял заявку', text: '#' + o.id + ' · ' + fmt(o.sum) + ' ₽ · ' + (o.bank || '') + '. Ждите реквизиты', oid: o.id }, 0, b, true);
      }
    }
  }
  for (const [rid, L] of Object.entries(B.ib || {})) {
    const chat = rid === 'admin' ? SUPER_ADMIN : ((B.U || []).find(x => x.id === rid) || {}).tgId;
    if (!chat || !pushOn(rid)) continue;
    for (const n of L || []) {
      const k = nkey('ib:' + rid, n);
      if (old.has(k) || sent.has(k) || !fresh(n)) continue;
      sent.add(k);
      if (rid === 'admin' && (n.ico === '🤝' || n.ico === '✅')) continue; // Гера 15.12: взятие и завершение — админу без сообщения в бот
      schedulePush(chat, n, 0, { tg: rid === 'admin' ? 'главный админ' : rid });
    }
  }
  if (sent.size > 5000) { const keep = [...sent].slice(-2000); sent.clear(); keep.forEach(k => sent.add(k)); }
}

function schedulePush(chatId, n, delay, who, always) {
  const nm = (who && (who.tg || who.n || who.id)) || '';
  setTimeout(() => {
    if (n.ico === '🆕' && n.oid) { // заявку уже взяли за время ожидания: не беспокоим
      const st = parseJ((docs.get('state/main') || {}).data);
      const o = st && (st.orders || []).find(x => x.id === n.oid);
      if (o && o.st !== 'feed') return console.log(`Пуш отменён (заявку #${n.oid} уже взяли): ${nm} ${chatId}`);
    }
    if (!always && watching(chatId)) return console.log(`Пуш не нужен (приложение открыто): ${nm} ${chatId} · ${n.title}`);
    sendPush(chatId, n).then(() => console.log(`Пуш отправлен: ${nm} ${chatId} · ${n.ico} ${n.title}`))
      .catch(e => console.error(`Пуш НЕ отправлен: ${nm} ${chatId} · ${e.message}${/blocked|initiate|not found/i.test(e.message) ? ' (пользователь не нажал /start в боте или заблокировал бота)' : ''}`));
  }, delay);
}

async function sendPush(chatId, n) {
  const text = `${n.ico === 'TANOS' ? '💎' : n.ico === 'TSAD' ? '😢' : (n.ico || '🔔')} ${n.title || 'Орбита P2P'}${n.text ? '\n' + n.text : ''}`;
  const payload = { chat_id: chatId, text: text.slice(0, 1000) };
  if (WEBAPP_URL.startsWith('https://')) payload.reply_markup = { inline_keyboard: [[{ text: 'Открыть Орбиту P2P', web_app: { url: WEBAPP_URL } }]] };
  const prev = lastMsg.get(String(chatId));
  if (prev) tg('deleteMessage', { chat_id: chatId, message_id: prev }).catch(() => {});
  const m = await tg('sendMessage', payload);
  lastMsg.set(String(chatId), m.message_id);
  saveLastMsg();
}
process.on('SIGTERM', () => server.close(() => process.exit(0)));
