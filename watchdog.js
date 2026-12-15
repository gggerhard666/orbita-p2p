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
  function report(from, to, S0) {
    const S = S0 || getState() || {};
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
  function reportFile(from, to, S0) {
    const S = S0 || getState() || {};
    const orders = Array.isArray(S.orders) ? S.orders : [];
    const U = Array.isArray(S.U) ? S.U : [];
    const nm = id => { const u = U.find(x => x.id === id); return u ? (u.n || u.tg || id) : (id || ''); };
    const ts = t => { if (!t) return ''; const x = new Date(t + 3 * 3600000); return x.toISOString().slice(0, 16).replace('T', ' ').replace(/^(\d+)-(\d+)-(\d+)/, '$3.$2.$1'); };
    const r2 = n => Math.round(n * 100) / 100;
    const done = orders.filter(o => o.st === 'done' && o.dt >= from && o.dt < to).sort((a, b) => a.dt - b.dt);
    const cnl = orders.filter(o => o.st === 'cnl' && (o.dt || o.at || 0) >= from && (o.dt || o.at || 0) < to);
    const usdt = o => (+o.rate > 0 ? (+o.sum || 0) / +o.rate : 0);
    const rub = done.reduce((t, o) => t + (+o.sum || 0), 0), usd = done.reduce((t, o) => t + usdt(o), 0);
    const by = new Map();
    for (const o of done) { const k = o.muid || o.maker || '?'; const r = by.get(k) || { n: o.maker || nm(o.muid), c: 0, rub: 0, usd: 0, t: 0 }; r.c++; r.rub += +o.sum || 0; r.usd += usdt(o); r.t += o.tk ? o.dt - o.tk : 0; by.set(k, r); }
    const sheets = [
      { name: 'Сводка', widths: [28, 22], bold: [0], rows: [
        ['Отчёт Орбита P2P', ''], ['Период (МСК)', ts(from) + ' — ' + ts(to)], ['Сделок завершено', done.length], ['Сделок отменено', cnl.length],
        ['Мерчантов работало', by.size], ['Оборот, ₽', rub], ['Оборот, USDT', r2(usd)], ['Средний курс, ₽', usd ? r2(rub / usd) : '']] },
      { name: 'По мерчантам', head: true, widths: [24, 10, 16, 16, 14, 18], rows: [['Мерчант', 'Сделок', 'Оборот, ₽', 'Оборот, USDT', 'Ср. курс', 'Ср. время сделки, мин'],
        ...[...by.values()].sort((a, b) => b.rub - a.rub).map(r => [r.n, r.c, r.rub, r2(r.usd), r.usd ? r2(r.rub / r.usd) : '', r.c ? Math.round(r.t / r.c / 6000) / 10 : ''])] },
      { name: 'Сделки', head: true, widths: [10, 17, 17, 18, 18, 14, 12, 10, 12, 22], rows: [['Заявка', 'Взята', 'Завершена', 'Мерчант', 'Покупатель', 'Банк', 'Сумма, ₽', 'Курс', 'USDT', 'Ордер Bybit'],
        ...done.map(o => [o.id, ts(o.tk), ts(o.dt), o.maker || nm(o.muid), o.sap || nm(o.sid), o.bank || '', +o.sum || 0, +o.rate || '', r2(usdt(o)), o.ono ? String(o.ono) : ''])] },
    ];
    if (cnl.length) sheets.push({ name: 'Отменённые', head: true, widths: [10, 17, 18, 14, 12, 40], rows: [['Заявка', 'Создана', 'Покупатель', 'Банк', 'Сумма, ₽', 'Причина'],
      ...cnl.map(o => [o.id, ts(o.at), o.sap || nm(o.sid), o.bank || '', +o.sum || 0, ((o.canc || []).slice(-1)[0] || {}).reason || o.note || ''])] });
    return require('./xlsx.js').xlsx(sheets);
  }
  async function sendFile(buf, name, caption) {
    if (!TOKEN || !SUPER_ADMIN) return;
    const fd = new FormData();
    fd.append('chat_id', SUPER_ADMIN);
    if (caption) fd.append('caption', caption);
    fd.append('document', new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), name);
    const r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendDocument`, { method: 'POST', body: fd });
    const j = await r.json().catch(() => ({}));
    if (!j.ok) throw new Error(j.description || r.status);
  }
  // Пример отчёта на выдуманных данных (по просьбе Геры): один раз после обновления и командой /report_demo
  function demoState(to) {
    const H = 3600e3, M = 60000, from = to - 24 * H; let seed = 7; const r = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const mk = [['m1', 'Nova'], ['m2', 'Vega'], ['m3', 'Orion'], ['m4', 'Sirius'], ['m5', 'Altair']], bs = [['s1', 'Mars'], ['s2', 'Titan'], ['s3', 'Europa'], ['s4', 'Io']], banks = ['Сбер', 'Т-Банк', 'ВТБ', 'Альфа', 'Озон Банк', 'Райф'];
    const U = [...mk.map(([id, n]) => ({ id, n, r: 'maker' })), ...bs.map(([id, n]) => ({ id, n, r: 'sap' }))], orders = []; let id = 1201;
    for (let i = 0; i < 27; i++) { const m = mk[Math.floor(r() * r() * 5)], b = bs[Math.floor(r() * 4)], tk = from + H + r() * 21 * H, sum = Math.round((2000 + r() * 48000) / 500) * 500, rate = +(94.6 + r() * 1.2).toFixed(2);
      orders.push({ id: id++, st: 'done', sum, rate, muid: m[0], maker: m[1], sid: b[0], sap: b[1], bank: banks[Math.floor(r() * 6)], at: tk - 2 * M, tk, dt: tk + (4 + r() * 14) * M, ono: String(1712345678901230000 + Math.floor(r() * 99999)) }); }
    ['Снята из ожидания', 'Мерчант не выдал реквизиты', 'Покупатель передумал'].forEach((reason, i) => { const b = bs[i], at = from + 3 * H + i * 6 * H; orders.push({ id: id++, st: 'cnl', sum: 5000 + i * 2500, sid: b[0], sap: b[1], bank: banks[i], at, dt: at + 5 * M, canc: [{ reason }] }); });
    return { U, orders };
  }
  async function sendDemo() {
    const m = new Date(Date.now() + 3 * 3600000);
    let to = Date.UTC(m.getUTCFullYear(), m.getUTCMonth(), m.getUTCDate(), 8) - 3 * 3600000; if (to > Date.now()) to -= 24 * 3600000;
    const st = demoState(to), from = to - 24 * 3600000;
    if (!TOKEN || !SUPER_ADMIN) return;
    const payload = { chat_id: SUPER_ADMIN, text: '🛰 Смотритель Орбиты · ПРИМЕР (выдуманные данные)\n' + report(from, to, st) };
    if (WEBAPP_URL.startsWith('https://')) payload.reply_markup = { inline_keyboard: [[{ text: 'Открыть Орбиту P2P', web_app: { url: WEBAPP_URL } }]] };
    await tg('sendMessage', payload);
    const d = new Date(from + 3 * 3600000), dd = String(d.getUTCDate()).padStart(2, '0') + '.' + String(d.getUTCMonth() + 1).padStart(2, '0') + '.' + d.getUTCFullYear();
    await sendFile(reportFile(from, to, st), `Отчёт_Орбита_${dd}_ПРИМЕР.xlsx`, '📎 Отчёт в Excel (пример)');
    console.log('Смотритель: пример отчёта отправлен');
  }
  const DEMO_MARK = path.join(DATA_DIR, '.demo-report-1');
  if (!fs.existsSync(DEMO_MARK)) setTimeout(() => { try { fs.writeFileSync(DEMO_MARK, ''); } catch (e) {} sendDemo().catch(e => origErr('Смотритель: пример отчёта НЕ отправлен: ' + e.message)); }, 15000);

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
    const d = new Date(from + 3 * 3600000), dd = String(d.getUTCDate()).padStart(2, '0') + '.' + String(d.getUTCMonth() + 1).padStart(2, '0') + '.' + d.getUTCFullYear();
    try { sendFile(reportFile(from, to), `Отчёт_Орбита_${dd}.xlsx`, '📎 Отчёт в Excel').then(() => console.log('Смотритель: Excel-отчёт отправлен')).catch(e => origErr('Смотритель: Excel-отчёт НЕ отправлен: ' + e.message)); } catch (e) { origErr('Смотритель: Excel-отчёт не собран: ' + e.message); }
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
    check, alert, report, reportFile, sendDemo,
  };
};
module.exports.LIM = LIM;
