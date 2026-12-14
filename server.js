// Орбита P2P: демо-сервер для Railway.
// 1) раздаёт мини-апп (public/index.html), 2) хранит общее состояние (/api/doc),
// 3) запускает Telegram-бота: /start присылает кнопку «Открыть Орбиту P2P».
// Без внешних зависимостей: нужен только Node.js 20+.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const SUPER_ADMIN = (process.env.SUPER_ADMIN_TELEGRAM_ID || '').trim();
const REQUIRE_TG = TOKEN && process.env.REQUIRE_TELEGRAM !== '0';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC_DOMAIN = process.env.RAILWAY_PUBLIC_DOMAIN || '';
const WEBAPP_URL = (process.env.WEBAPP_URL || (PUBLIC_DOMAIN ? 'https://' + PUBLIC_DOMAIN : '')).replace(/\/+$/, '') + '/';
const MAX_BODY = 15 * 1024 * 1024;

// ---------- хранилище документов (в памяти + файлы на диске) ----------
const docs = new Map(); // path -> { data, ts }
const PATH_RE = /^[a-z]+\/[A-Za-z0-9_-]{1,80}$/;
const fileOf = p => path.join(DATA_DIR, encodeURIComponent(p) + '.json');
try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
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
} catch (e) { console.error('Папка данных недоступна:', e.message); }

let lastTs = 0;
function putDoc(p, data) {
  const ts = Math.max(Date.now(), lastTs + 1); lastTs = ts;
  const rec = { data, ts };
  docs.set(p, rec);
  const tmp = fileOf(p) + '.tmp';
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
function indexHtml() {
  if (indexCache) return indexCache;
  const raw = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
  const inject = TG_SCRIPT + '<script src="/shim.js"></script>';
  let html = /<head>/i.test(raw) ? raw.replace(/<head>/i, m => m + inject) : inject + raw;
  // roles.js должен идти после скриптов прототипа: вставляем перед последним </body>
  const tail = '<script src="/roles.js"></script>';
  const at = html.toLowerCase().lastIndexOf('</body>');
  indexCache = at >= 0 ? html.slice(0, at) + tail + html.slice(at) : html + tail;
  return indexCache;
}

function send(res, code, body, type = 'application/json; charset=utf-8', extra = {}) {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', ...extra });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { reject(new Error('too_big')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;

    if (p === '/health') return send(res, 200, { ok: true });
    if (p === '/' || p === '/index.html') return send(res, 200, indexHtml(), 'text/html; charset=utf-8');
    if (p === '/shim.js' || p === '/roles.js') return send(res, 200, fs.readFileSync(path.join(PUBLIC, p.slice(1))), 'application/javascript; charset=utf-8');
    if (p === '/api/me') {
      // Кто открыл приложение: проверенный Telegram-пользователь и признак главного админа.
      const u = TOKEN ? checkInitData(req.headers['x-tg-init-data']) : null;
      if (!u || !u.id) return send(res, 200, { tg: false });
      console.log(`Вход в мини-апп: id ${u.id} @${u.username || '-'}${SUPER_ADMIN && String(u.id) === SUPER_ADMIN ? ' (главный админ)' : ''}`);
      return send(res, 200, { tg: true, id: String(u.id), username: u.username || '', super: !!SUPER_ADMIN && String(u.id) === SUPER_ADMIN });
    }
    if (p === '/api/config') return send(res, 200, { requireTelegram: !!REQUIRE_TG });

    if (p === '/api/doc') {
      const docPath = url.searchParams.get('path') || '';
      if (!PATH_RE.test(docPath)) return send(res, 400, { error: 'bad_path' });
      if (REQUIRE_TG && !checkInitData(req.headers['x-tg-init-data'])) return send(res, 401, { error: 'telegram_only' });

      if (req.method === 'GET') {
        const rec = docs.get(docPath);
        const since = Number(url.searchParams.get('since') || 0);
        if (rec && since && rec.ts <= since) return send(res, 200, { exists: true, changed: false, ts: rec.ts });
        return send(res, 200, rec ? { exists: true, changed: true, data: rec.data, ts: rec.ts } : { exists: false });
      }
      if (req.method === 'PUT') {
        let body;
        try { body = JSON.parse(await readBody(req)); } catch (e) { return send(res, e.message === 'too_big' ? 413 : 400, { error: 'bad_body' }); }
        if (!body || typeof body.data !== 'object') return send(res, 400, { error: 'bad_body' });
        return send(res, 200, { ok: true, ts: putDoc(docPath, body.data) });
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
async function tg(method, payload) {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload || {}),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw Object.assign(new Error(`${method}: ${j.description || r.status}`), { code: j.error_code });
  return j.result;
}

async function startBot() {
  if (!TOKEN) return console.warn('TELEGRAM_BOT_TOKEN не задан: бот выключен, работает только мини-апп.');
  if (!WEBAPP_URL.startsWith('https://')) console.warn('Нет https-адреса мини-аппа: создайте домен в Railway (Settings → Networking → Generate Domain).');
  try {
    const me = await tg('getMe');
    console.log(`Бот запущен: @${me.username}`);
    await tg('deleteWebhook', { drop_pending_updates: false });
    await tg('setMyCommands', { commands: [{ command: 'start', description: 'Открыть Орбиту P2P' }] });
    if (WEBAPP_URL.startsWith('https://')) {
      await tg('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Орбита P2P', web_app: { url: WEBAPP_URL } } });
      console.log('Кнопка меню бота привязана к', WEBAPP_URL);
    }
  } catch (e) { console.error('Ошибка запуска бота:', e.message); if (e.code === 401) return console.error('Проверьте TELEGRAM_BOT_TOKEN.'); }

  let offset = 0;
  for (;;) {
    try {
      const updates = await tg('getUpdates', { offset, timeout: 30, allowed_updates: ['message'] });
      for (const u of updates) {
        offset = u.update_id + 1;
        const m = u.message;
        if (!m || !m.text) continue;
        console.log(`Сообщение боту от id ${m.from.id} @${m.from.username || '-'}: ${m.text.slice(0, 20)}`);
        if (/^\/start\b/.test(m.text)) await onStart(m).catch(e => console.error('start:', e.message));
        else if (/^\/id\b/.test(m.text)) await tg('sendMessage', { chat_id: m.chat.id, text: `Ваш Telegram ID: ${m.from.id}` }).catch(() => {});
      }
    } catch (e) {
      console.error('getUpdates:', e.message);
      await new Promise(r => setTimeout(r, e.code === 409 ? 10000 : 3000));
    }
  }
}

async function onStart(m) {
  const isSuper = SUPER_ADMIN && String(m.from.id) === SUPER_ADMIN;
  const text = 'Добро пожаловать в Орбиту P2P.' + (isSuper ? '\nВы главный администратор.' : '') + '\nНажмите кнопку ниже, чтобы открыть приложение.';
  const payload = { chat_id: m.chat.id, text };
  if (WEBAPP_URL.startsWith('https://')) payload.reply_markup = { inline_keyboard: [[{ text: '🚀 Открыть Орбиту P2P', web_app: { url: WEBAPP_URL } }]] };
  else payload.text += '\n\n(Адрес приложения ещё не настроен.)';
  await tg('sendMessage', payload);
}

startBot();
process.on('SIGTERM', () => server.close(() => process.exit(0)));
