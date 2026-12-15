// Смотритель Орбиты P2P: круглосуточно следит за мини-аппом прямо на сервере
// и пишет главному админу в Telegram, если что-то пошло не так.
// Сообщения смотрителя — отдельные (не удаляются следующими пушами), с дедупликацией.
'use strict';
const fs = require('fs');
const path = require('path');

const MIN = 60000;
const LIM = {
  admWait: 10 * MIN,    // позвали админа, а ответа нет
  errBurst: 10,         // ошибок сервера за 10 минут
  pushFail: 3,          // неотправленных пушей за 10 минут
  conflicts: 15,        // отказов синхронизации (старые копии приложения) за 10 минут
  guardFix: 3,          // сколько раз защита не дала откатить заявку за 10 минут
  rssMb: 400,           // память сервера
  stateKb: 3000,        // размер общего состояния
};

module.exports = function startWatchdog(ctx) {
  const { tg, getState, SUPER_ADMIN, TOKEN, WEBAPP_URL, DATA_DIR, clientsAlive } = ctx;
  const started = Date.now();
  const ev = [];                 // { t, kind, text }
  const sentAt = new Map();      // ключ тревоги -> время
  const day = { alerts: 0, errors: 0, pushFail: 0, conflicts: 0, guard: 0 };
  const CRASH = path.join(DATA_DIR, '.running');
  const LOG = path.join(DATA_DIR, '.watchdog.json');

  const mskHour = () => (new Date().getUTCHours() + 3) % 24;
  const night = () => { const h = mskHour(); return h < 9 || h >= 23; };
  const fmt = n => Number(n || 0).toLocaleString('ru-RU');
  const mins = ms => Math.round(ms / MIN);
  const count = (kind, win = 10 * MIN) => ev.filter(e => e.kind === kind && Date.now() - e.t < win).length;

  function note(kind, text) {
    ev.push({ t: Date.now(), kind, text: String(text || '').slice(0, 200) });
    if (ev.length > 2000) ev.splice(0, 1000);
    if (kind === 'error') day.errors++;
    if (kind === 'pushFail') day.pushFail++;
    if (kind === 'conflict') day.conflicts++;
    if (kind === 'guard') day.guard++;
  }

  // level: 'crit' — со звуком всегда; 'warn' — ночью без звука
  function alert(key, level, text, repeatMin = 60) {
    const last = sentAt.get(key);
    if (last && Date.now() - last < repeatMin * MIN) return;
    sentAt.set(key, Date.now());
    day.alerts++;
    console.log(`🛰 Смотритель: ${text.replace(/\n/g, ' · ')}`);
    try { fs.writeFileSync(LOG, JSON.stringify({ last: { t: Date.now(), key, text }, day })); } catch (e) {}
    if (!TOKEN || !SUPER_ADMIN) return;
    const payload = { chat_id: SUPER_ADMIN, text: ((level === 'crit' ? '🚨' : '🛰') + ' Смотритель Орбиты\n' + text).slice(0, 1500), disable_notification: level === 'warn' && night() };
    if (WEBAPP_URL.startsWith('https://')) payload.reply_markup = { inline_keyboard: [[{ text: 'Открыть Орбиту P2P', web_app: { url: WEBAPP_URL } }]] };
    tg('sendMessage', payload).catch(e => console.error('Смотритель: сообщение не отправлено: ' + e.message));
  }

  // ---------- падения сервера ----------
  const crashed = fs.existsSync(CRASH);
  try { fs.writeFileSync(CRASH, String(started)); } catch (e) {}
  const clean = () => { try { fs.unlinkSync(CRASH); } catch (e) {} };
  process.on('SIGTERM', clean);
  process.on('exit', clean);
  if (crashed) setTimeout(() => alert('crash', 'crit', 'Сервер бота упал и перезапустился сам. Данные на месте, бот снова работает. Если такое повторяется, нужно смотреть логи Railway.'), 5000);
  process.on('uncaughtException', e => { note('error', e.stack || e.message); console.error('Необработанная ошибка:', e); alert('uncaught', 'crit', 'Необработанная ошибка на сервере: ' + (e.message || e).toString().slice(0, 300)); });
  process.on('unhandledRejection', e => { note('error', (e && e.message) || String(e)); console.error('Необработанный отказ:', e); });

  // считаем ошибки из логов сервера
  const origErr = console.error.bind(console);
  console.error = (...a) => {
    const s = a.map(x => (x && x.message) || String(x)).join(' ');
    if (/Пуш НЕ отправлен/.test(s)) { if (!/не нажал \/start|заблокировал/.test(s)) note('pushFail', s); }
    else if (!/Смотритель/.test(s)) note('error', s);
    origErr(...a);
  };

  // ---------- проверка каждую минуту ----------
  function check() {
    const S = getState();
    const now = Date.now();
    if (S) {
      const orders = Array.isArray(S.orders) ? S.orders : [];
      const U = Array.isArray(S.U) ? S.U : [];
      const uById = new Map(U.map(u => [u.id, u]));
      const ids = new Map();
      for (const o of orders) ids.set(o.id, (ids.get(o.id) || 0) + 1);
      const dup = [...ids].filter(([, n]) => n > 1).map(([id]) => '#' + id);
      if (dup.length) alert('dup|' + dup.join(','), 'crit', 'Дубли номеров заявок: ' + dup.join(', ') + '. Похоже на сбой синхронизации.');

      for (const o of orders) {
        const who = '#' + o.id + ' · ' + fmt(o.sum) + ' ₽' + (o.bank ? ' · ' + o.bank : '');
        if (o.st === 'work') {
          const mu = uById.get(o.muid);
          if (!o.muid || !mu) alert('nomu|' + o.id, 'crit', `Сделка ${who} в работе, но без мерчанта. Похоже на сбой синхронизации.`, 24 * 60);
          if (o.adm && !o.adm.done && o.adm.ts && now - o.adm.ts > LIM.admWait)
            alert('adm|' + o.id + '|' + o.adm.ts, 'crit', `В сделке ${who} позвали администратора ${mins(now - o.adm.ts)} мин назад (${o.adm.by || ''}), ответа в чате нет.`, 24 * 60);
          if (mu && mu.until > now) alert('rban|' + o.id, 'warn', `Сделка ${who} в работе у мерчанта с ограничением (${mu.n || mu.id}).`, 24 * 60);
        }
        if (o.st === 'feed' && o.muid && o.tk && !(o.canc || []).length) alert('feedmu|' + o.id, 'warn', `Заявка ${who} в ожидании, но у неё записан мерчант. Нужно проверить.`, 24 * 60);
      }
      const kb = Math.round(Buffer.byteLength(JSON.stringify(S)) / 1024);
      if (kb > LIM.stateKb) alert('size', 'warn', `Общее состояние выросло до ${fmt(kb)} КБ. Пора чистить архив, иначе приложение начнёт тормозить.`, 24 * 60);
      // системные таймеры приложения работают, только пока хоть у кого-то открыта мини-аппа
      const busy = orders.some(o => o.st === 'work');
      if (busy && !clientsAlive()) { if (!check.idleSince) check.idleSince = now; }
      else check.idleSince = 0;
      if (check.idleSince && now - check.idleSince > 15 * MIN)
        alert('idle', 'warn', 'Есть сделки в работе, но 15 минут ни у кого не открыто приложение: таймеры сделок стоят, пока кто-то не зайдёт.', 3 * 60);
    }
    if (count('error') >= LIM.errBurst) {
      const last = ev.filter(e => e.kind === 'error').slice(-3).map(e => '• ' + e.text.slice(0, 120)).join('\n');
      alert('errors', 'crit', `Много ошибок на сервере: ${count('error')} за 10 мин. Последние:\n${last}`, 30);
    }
    if (count('pushFail') >= LIM.pushFail) alert('push', 'crit', `Не доходят уведомления в Telegram: ${count('pushFail')} неудач за 10 мин.`, 30);
    if (count('conflict') >= LIM.conflicts) alert('conflict', 'warn', `У кого-то открыта старая копия приложения: ${count('conflict')} отклонённых сохранений за 10 мин. Ей нужно перезайти.`, 60);
    if (count('guard') >= LIM.guardFix) alert('guard', 'warn', `Защита ${count('guard')} раз за 10 мин не дала откатить заявки. Данные целы, но кто-то работает с устаревшего экрана.`, 60);
    const rss = Math.round(process.memoryUsage().rss / 1048576);
    if (rss > LIM.rssMb) alert('mem', 'warn', `Сервер занимает ${rss} МБ памяти.`, 6 * 60);
    if (getPollErr() >= 5) alert('poll', 'crit', 'Бот не получает сообщения от Telegram несколько минут подряд.', 30);
  }
  let pollErr = [];
  const getPollErr = () => (pollErr = pollErr.filter(t => Date.now() - t < 10 * MIN)).length;

  // ---------- состояние для команды /status ----------
  function summary(title) {
    const S = getState() || {};
    const orders = Array.isArray(S.orders) ? S.orders : [];
    const since = Date.now() - 24 * 60 * MIN;
    const done = orders.filter(o => o.st === 'done' && (o.dt || o.tk || 0) > since);
    const cnl = orders.filter(o => o.st === 'cnl' && (o.dt || o.at || 0) > since);
    const work = orders.filter(o => o.st === 'work').length, feed = orders.filter(o => o.st === 'feed').length;
    const U = Array.isArray(S.U) ? S.U : [];
    const up = mins(Date.now() - started);
    return `${title}\nЗа сутки: завершено ${done.length} (${fmt(done.reduce((s, o) => s + (+o.sum || 0), 0))} ₽), отменено ${cnl.length}.\nСейчас: в работе ${work}, в ожидании ${feed}.\nЛюди: мерчантов ${U.filter(u => u.r === 'maker').length}, покупателей ${U.filter(u => u.r === 'sap').length}.\nТревог за сутки: ${day.alerts}. Ошибок сервера: ${day.errors}, неотправленных пушей: ${day.pushFail}.\nСервер работает без перезапуска ${up >= 120 ? Math.floor(up / 60) + ' ч' : up + ' мин'}.`;
  }
  // ---------- суточный отчёт: каждый день в 08:00 МСК за прошедшие 24 часа ----------
  const f2 = n => Number(n || 0).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  function report(from, to) {
    const S = getState() || {};
    const orders = Array.isArray(S.orders) ? S.orders : [];
    const U = Array.isArray(S.U) ? S.U : [];
    const done = orders.filter(o => o.st === 'done' && o.dt >= from && o.dt < to);
    const cnl = orders.filter(o => o.st === 'cnl' && (o.dt || o.at || 0) >= from && (o.dt || o.at || 0) < to).length;
    const usdt = o => (+o.rate > 0 ? (+o.sum || 0) / +o.rate : 0);
    const rub = done.reduce((t, o) => t + (+o.sum || 0), 0), usd = done.reduce((t, o) => t + usdt(o), 0);
    const by = new Map();
    for (const o of done) {
      const u = U.find(x => x.id === o.muid), k = o.muid || o.maker || '?';
      const r = by.get(k) || { n: o.maker || (u && (u.n || u.tg)) || 'мерчант', c: 0, rub: 0, usd: 0 };
      r.c++; r.rub += +o.sum || 0; r.usd += usdt(o); by.set(k, r);
    }
    const d = t => { const x = new Date(t + 3 * 3600000); return String(x.getUTCDate()).padStart(2, '0') + '.' + String(x.getUTCMonth() + 1).padStart(2, '0'); };
    let t = `📊 Отчёт за сутки ${d(from)} 08:00 — ${d(to)} 08:00 МСК\n\n` +
      `Сделок завершено: ${done.length}` + (cnl ? ` (отменено: ${cnl})` : '') + `\n` +
      `Мерчантов работало: ${by.size}\n` +
      `Оборот: ${fmt(rub)} ₽ · ${f2(usd)} USDT` + (usd ? `\nСредний курс: ${f2(rub / usd)} ₽` : '');
    if (by.size) t += '\n\nПо мерчантам:\n' + [...by.values()].sort((a, b) => b.rub - a.rub).map(r => `• ${r.n}: ${r.c} сд. · ${fmt(r.rub)} ₽ · ${f2(r.usd)} USDT`).join('\n');
    return t;
  }
  const REP_MARK = path.join(DATA_DIR, '.report-last');
  function daily() {
    const m = new Date(Date.now() + 3 * 3600000);
    if (m.getUTCHours() < 8) return;
    const key = m.toISOString().slice(0, 10);
    let last = ''; try { last = fs.readFileSync(REP_MARK, 'utf8'); } catch (e) {}
    if (last === key) return;
    try { fs.writeFileSync(REP_MARK, key); } catch (e) {}
    const to = Date.UTC(m.getUTCFullYear(), m.getUTCMonth(), m.getUTCDate(), 8) - 3 * 3600000, from = to - 24 * 3600000;
    if (!last && Date.now() - to > 2 * 3600000) return; // первый запуск днём: ждём следующего утра
    alert('daily|' + key, 'report', report(from, to), 24 * 60);
    for (const k of Object.keys(day)) day[k] = 0;
  }

  setTimeout(() => { check(); daily(); }, 30000);
  setInterval(() => { try { check(); daily(); } catch (e) { origErr('Смотритель:', e); } }, MIN).unref();
  console.log('🛰 Смотритель запущен: проверка каждую минуту, тревоги — главному админу в Telegram.');

  return {
    note,
    pollError: () => pollErr.push(Date.now()),
    status: () => {
      const m = new Date(Date.now() + 3 * 3600000);
      let from = Date.UTC(m.getUTCFullYear(), m.getUTCMonth(), m.getUTCDate(), 8) - 3 * 3600000; if (from > Date.now()) from -= 24 * 3600000;
      return summary('🛰 Смотритель: состояние сейчас') + '\n\n' + report(from, Date.now()).replace(/^📊 Отчёт за сутки .*?МСК/, '📊 С 08:00 МСК до сейчас');
    },
    check, alert, report,
  };
};
module.exports.LIM = LIM;
