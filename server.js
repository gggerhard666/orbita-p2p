// Орбита P2P: демо-сервер для Railway.
// 1) раздаёт мини-апп (public/index.html), 2) хранит общее состояние (/api/doc),
// 3) запускает Telegram-бота: /start присылает кнопку «Открыть Орбиту P2P».
// Без внешних зависимостей: нужен только Node.js 20+.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { merge3 } = require('./public/merge.js');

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
function guardOrders(cur, inc) {
  if (!cur || !inc || !Array.isArray(cur.orders) || !Array.isArray(inc.orders)) return null;
  const byId = new Map(cur.orders.map(o => [o.id, o]));
  let fixed = 0;
  inc.orders = inc.orders.map(o => {
    const c = o && byId.get(o.id);
    if (!c || c.sid !== o.sid) return o;
    const rc = RANK[c.st] ?? 0, ro = RANK[o.st] ?? 0;
    if (ro < rc || (rc === 1 && ro === 1 && c.muid && o.muid && c.muid !== o.muid)) { fixed++; return c; }
    return o;
  });
  if (fixed) console.log('Защита заявок: не дал откатить', fixed);
  return fixed ? inc : null;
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
const APP_VER = (() => { try { const c = require('crypto').createHash('sha1'); ['public/index.html', 'public/shim.js', 'public/roles.js', 'public/merge.js'].forEach(f => c.update(fs.readFileSync(path.join(__dirname, f)))); return c.digest('hex').slice(0, 12); } catch (e) { return String(Date.now()); } })();
function indexHtml() {
  if (indexCache) return indexCache;
  const raw = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
  const inject = TG_SCRIPT + '<script src="/merge.js"></script><script src="/shim.js"></script>';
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
    if (p === '/shim.js' || p === '/roles.js' || p === '/merge.js') return send(res, 200, fs.readFileSync(path.join(PUBLIC, p.slice(1))), 'application/javascript; charset=utf-8');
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
      const who = TOKEN ? checkInitData(req.headers['x-tg-init-data']) : null;
      if (REQUIRE_TG && !who) return send(res, 401, { error: 'telegram_only' });
      if (who && who.id) seen.set(String(who.id), { t: Date.now(), vis: req.headers['x-vis'] !== '0' });
      const lead = who && who.id ? isLeader(String(who.id)) : true;

      if (req.method === 'GET') {
        const rec = docs.get(docPath);
        const since = Number(url.searchParams.get('since') || 0);
        const lh = { 'X-Leader': lead ? '1' : '0', 'X-App-Ver': APP_VER };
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
          if (!base || !baseTs) return send(res, 409, { error: 'old_client', reload: true });
          if (baseTs !== prev.ts) {
            const baseJ = versions.get(baseTs) || (typeof base.j === 'string' ? base.j : null);
            if (!baseJ) return send(res, 409, { error: 'no_base', reload: true });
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
const lastMsg = new Map();     // chatId -> message_id последнего уведомления
const RDY_HEAD_MS = 20000;
const parseJ = d => { try { return d && d.j ? JSON.parse(d.j) : null; } catch { return null; } };
const nkey = (who, n) => who + '|' + n.ts + '|' + n.ico + '|' + n.title + '|' + (n.oid || '');
const watching = tgId => { const x = seen.get(String(tgId)); return !!(x && x.vis && Date.now() - x.t < 4500); };
const restricted = u => !!(u && u.until && u.until > Date.now());
const readyFor = (u, o) => !!(u && u.r === 'maker' && u.ready && u.on && u.exp > 0 && !restricted(u) && o.sum >= u.ready.min && o.sum <= u.ready.max);

function onState(prevData, newData) {
  if (!TOKEN) return;
  const A = parseJ(prevData), B = parseJ(newData);
  if (!B) return;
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
      let delay = 0;
      if (n.ico === '🆕' && n.oid) {
        const o = (B.orders || []).find(x => x.id === n.oid);
        if (o && !readyFor(u, o) && (B.U || []).some(x => x !== u && readyFor(x, o))) delay = Math.max(0, RDY_HEAD_MS - (Date.now() - (o.at || Date.now())));
      }
      schedulePush(u.tgId, n, delay);
    }
  }
  for (const [rid, L] of Object.entries(B.ib || {})) {
    const chat = rid === 'admin' ? SUPER_ADMIN : ((B.U || []).find(x => x.id === rid) || {}).tgId;
    if (!chat || !pushOn(rid)) continue;
    for (const n of L || []) {
      const k = nkey('ib:' + rid, n);
      if (old.has(k) || sent.has(k) || !fresh(n)) continue;
      sent.add(k);
      schedulePush(chat, n, 0);
    }
  }
  if (sent.size > 5000) { const keep = [...sent].slice(-2000); sent.clear(); keep.forEach(k => sent.add(k)); }
}

function schedulePush(chatId, n, delay) {
  setTimeout(() => {
    if (n.ico === '🆕' && n.oid) { // заявку уже взяли за время ожидания: не беспокоим
      const st = parseJ((docs.get('state/main') || {}).data);
      const o = st && (st.orders || []).find(x => x.id === n.oid);
      if (o && o.st !== 'feed') return;
    }
    if (watching(chatId)) return;
    sendPush(chatId, n).catch(e => console.error('push', chatId, e.message));
  }, delay);
}

async function sendPush(chatId, n) {
  const text = `${n.ico || '🔔'} ${n.title || 'Орбита P2P'}${n.text ? '\n' + n.text : ''}`;
  const payload = { chat_id: chatId, text: text.slice(0, 1000) };
  if (WEBAPP_URL.startsWith('https://')) payload.reply_markup = { inline_keyboard: [[{ text: 'Открыть Орбиту P2P', web_app: { url: WEBAPP_URL } }]] };
  const prev = lastMsg.get(String(chatId));
  if (prev) tg('deleteMessage', { chat_id: chatId, message_id: prev }).catch(() => {});
  const m = await tg('sendMessage', payload);
  lastMsg.set(String(chatId), m.message_id);
}
process.on('SIGTERM', () => server.close(() => process.exit(0)));
