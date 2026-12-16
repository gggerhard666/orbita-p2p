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
  dgFail: 3,            // сбоев связи с Datagrab (проверка чеков) за 30 минут
};

module.exports = function startWatchdog(ctx) {
  const { tg, getState, SUPER_ADMIN, TOKEN, WEBAPP_URL, DATA_DIR, clientsAlive } = ctx;
  const healLog = []; // что Смотритель починил сам: { t, text }
  const healed = text => { healLog.push({ t: Date.now(), text }); if (healLog.length > 50) healLog.shift(); console.log('🛠 Смотритель починил: ' + text); };
  const started = Date.now();
  const ev = [];                 // { t, kind, text }
  const sentAt = new Map();      // ключ тревоги -> время
  const day = { alerts: 0, errors: 0, pushFail: 0, conflicts: 0, guard: 0, net: 0 };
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
    if (kind === 'net') day.net++;
    if (kind === 'pushFail') day.pushFail++;
    if (kind === 'conflict') day.conflicts++;
    if (kind === 'guard') day.guard++;
  }

  // level: 'crit' — со звуком всегда; 'warn' — ночью без звука
  function alert(key, level, text, repeatMin = 60) {
    const last = sentAt.get(key);
    if (last && Date.now() - last < repeatMin * MIN) return;
    sentAt.set(key, Date.now());
    if (level !== 'report') day.alerts++;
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
  const PLANNED = path.join(DATA_DIR, '.planned-restart');
  let planned = null; try { planned = fs.readFileSync(PLANNED, 'utf8'); fs.unlinkSync(PLANNED); } catch (e) {}
  if (planned) setTimeout(() => alert('selfrestart', 'warn', '🛠 Я сам перезапустил сервер: ' + planned + '. Всё снова работает, данные на месте.'), 5000);
  else if (crashed) setTimeout(() => alert('crash', 'crit', 'Сервер бота упал и перезапустился сам. Данные на месте, бот снова работает. Если такое повторяется, нужно смотреть логи Railway.'), 5000);
  process.on('uncaughtException', e => { note('error', e.stack || e.message); console.error('Необработанная ошибка:', e); alert('uncaught', 'crit', 'Необработанная ошибка на сервере: ' + (e.message || e).toString().slice(0, 300)); });
  process.on('unhandledRejection', e => { note('error', (e && e.message) || String(e)); console.error('Необработанный отказ:', e); });

  // сбои связи с Datagrab (сам чекер не трогаем — только читаем его строки в логах).
  // Не считаем: ошибку разбора конкретного файла (reason error / not_pdf) и ключ/оплату (о них чекер пишет сам).
  const origLog = console.log.bind(console);
  console.log = (...a) => {
    const s = a.map(x => String(x)).join(' ');
    if (/^Datagrab: error \(/.test(s) && !/\((error|not_pdf|unpaid|forbidden)\)/.test(s)) note('dg', s);
    origLog(...a);
  };
  // считаем ошибки из логов сервера
  const origErr = console.error.bind(console);
  console.error = (...a) => {
    const s = a.map(x => (x && x.message) || String(x)).join(' ');
    if (/Пуш НЕ отправлен/.test(s)) { if (!/не нажал \/start|заблокировал/.test(s)) note('pushFail', s); }
    else if (/^getUpdates:/.test(s)) note('net', s); // кратковременный сбой связи с Telegram, бот сам переподключается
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
    if (count('dg', 30 * MIN) >= LIM.dgFail) alert('dg', 'warn', `Проверка чеков: сервис Datagrab не отвечает (${count('dg', 30 * MIN)} сбоя за 30 мин). Кнопка «Проверить» пока выдаёт ошибку, сверяйте поступления вручную.`, 6 * 60);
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
    return `${title}\nЗа сутки: завершено ${done.length} (${fmt(done.reduce((s, o) => s + (+o.sum || 0), 0))} ₽), отменено ${cnl.length}.\nСейчас: в работе ${work}, в ожидании ${feed}.\nЛюди: мерчантов ${U.filter(u => u.r === 'maker').length}, покупателей ${U.filter(u => u.r === 'sap').length}.\nТревог за сутки: ${day.alerts}. Ошибок сервера: ${day.errors}, сбоев связи с Telegram (бот переподключается сам): ${day.net}, неотправленных пушей: ${day.pushFail}.\nСервер работает без перезапуска ${up >= 120 ? Math.floor(up / 60) + ' ч' : up + ' мин'}.`;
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
    let t = `📊 ${to - from > 30 * 3600000 ? 'Недельный отчёт' : 'Отчёт за сутки'} ${d(from)} 08:00 — ${d(to)} 08:00 МСК\n\n` +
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
    if (to - from > 30 * 3600000) {
      const days = [];
      for (let t0 = from; t0 < to; t0 += 24 * 3600000) { const L = done.filter(o => o.dt >= t0 && o.dt < t0 + 24 * 3600000), ms = new Set(L.map(o => o.muid || o.maker)); const rr = L.reduce((t, o) => t + (+o.sum || 0), 0), uu = L.reduce((t, o) => t + usdt(o), 0); days.push([ts(t0).slice(0, 10), L.length, ms.size, rr, r2(uu), uu ? r2(rr / uu) : '']); }
      sheets.splice(1, 0, { name: 'По дням', head: true, widths: [14, 10, 12, 16, 16, 12], rows: [['Дата (с 08:00)', 'Сделок', 'Мерчантов', 'Оборот, ₽', 'Оборот, USDT', 'Ср. курс'], ...days] });
    }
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
    for (let i = 0; ; i++) { // повтор при сбое связи с Telegram
      try { const r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendDocument`, { method: 'POST', body: fd }); const j = await r.json().catch(() => ({}));
        if (j.ok) return; const ra = j.parameters && j.parameters.retry_after; if (i < 3 && (ra || j.error_code >= 500)) { await new Promise(z => setTimeout(z, (ra ? Math.min(ra, 60) : 3 * (i + 1)) * 1000)); continue; } throw new Error(j.description || r.status);
      } catch (e) { if (i < 2 && !/^[A-Z][a-z]/.test(e.message || '')) { await new Promise(z => setTimeout(z, 3000 * (i + 1))); continue; } throw e; } }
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
    const weekly = m.getUTCDay() === 4; // четверг: ещё и недельный отчёт за 7 дней
    const fname = t => { const d = new Date(t + 3 * 3600000); return String(d.getUTCDate()).padStart(2, '0') + '.' + String(d.getUTCMonth() + 1).padStart(2, '0') + '.' + d.getUTCFullYear(); };
    const sendX = (f, t, name, cap) => { try { return sendFile(reportFile(f, t), name, cap).then(() => console.log('Смотритель: Excel отправлен: ' + name)).catch(e => origErr('Смотритель: Excel НЕ отправлен: ' + e.message)); } catch (e) { origErr('Смотритель: Excel не собран: ' + e.message); return Promise.resolve(); } };
    sendX(from, to, `Отчёт_Орбита_${fname(from)}.xlsx`, '📎 Отчёт за сутки в Excel').then(() => {
      if (!weekly) return;
      const wf = to - 7 * 24 * 3600000;
      setTimeout(() => { alert('weekly|' + key, 'report', report(wf, to), 24 * 60); setTimeout(() => sendX(wf, to, `Недельный_отчёт_Орбита_${fname(wf)}-${fname(to - 1)}.xlsx`, '📎 Недельный отчёт в Excel').then(() => ctx.sendArchive && ctx.sendArchive('еженедельно').catch(e => origErr('Смотритель: архив не отправлен: ' + e.message))), 1500); }, 1500);
    });
    for (const k of Object.keys(day)) day[k] = 0;
  }


  // ======================= САМОЛЕЧЕНИЕ =======================
  // 1) Чистые копии данных: каждый час, хранятся 48 часов + по одной на день 14 дней
  const BK = path.join(DATA_DIR, 'backups');
  try { fs.mkdirSync(BK, { recursive: true }); } catch (e) {}
  const RANKS = { feed: 0, work: 1, done: 2, cnl: 2 };
  function problems(S) { // что не так с данными; пустой список — данные в порядке
    const out = [];
    if (!S || typeof S !== 'object') return ['данные не читаются'];
    if (!Array.isArray(S.orders) || !Array.isArray(S.U)) return ['нет списка заявок или людей'];
    const seen = new Set();
    for (const o of S.orders) {
      if (!o || typeof o !== 'object' || o.id == null) { out.push({ k: 'junk' }); continue; }
      if (seen.has(o.id)) out.push({ k: 'dup', id: o.id }); seen.add(o.id);
      if (o.st === 'work' && (!o.muid || !S.U.some(u => u.id === o.muid))) out.push({ k: 'nomu', id: o.id });
    }
    return out;
  }
  const fatal = P => P.some(x => typeof x === 'string');
  function backup() {
    const raw = ctx.rawState(), S = getState();
    if (!raw || !S || problems(S).length) return;
    const d = new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 13).replace('T', '_');
    try { fs.writeFileSync(path.join(BK, `state-${d}.json`), JSON.stringify(raw)); } catch (e) { origErr('Смотритель: копия не сохранена: ' + e.message); return; }
    try {
      const L = fs.readdirSync(BK).filter(f => /^state-.*\.json$/.test(f)).sort(), now = Date.now();
      for (const f of L) { const m = f.match(/state-(\d{4}-\d\d-\d\d)_(\d\d)/); if (!m) continue; const t = Date.parse(m[1] + 'T' + m[2] + ':00:00+03:00'), age = now - t;
        if (age > 48 * 3600000 && !(m[2] === '00' && age < 14 * 86400000)) fs.unlinkSync(path.join(BK, f)); }
    } catch (e) {}
  }
  function lastBackup() {
    try { const L = fs.readdirSync(BK).filter(f => /^state-.*\.json$/.test(f)).sort().reverse();
      for (const f of L) { try { const d = JSON.parse(fs.readFileSync(path.join(BK, f), 'utf8')); const S = JSON.parse(d.j); if (!problems(S).length) return { d, f }; } catch (e) {} } } catch (e) {}
    return null;
  }
  // 2) Починка данных
  const fixTimes = [];
  function repair() {
    if (!ctx.rawState()) return; // данных ещё нет (новый сервер) — чинить нечего
    const S = getState(), P = problems(S);
    if (!P.length) return;
    fixTimes.push(Date.now()); while (fixTimes.length && Date.now() - fixTimes[0] > 10 * MIN) fixTimes.shift();
    if (fixTimes.length > 3) return alert('fixloop', 'crit', 'Данные ломаются снова и снова (' + P.map(x => x.k || x).join(', ') + '). Сам больше не трогаю, нужен разбор кода.', 60);
    if (fatal(P)) {
      const b = lastBackup();
      if (!b) return alert('fatal', 'crit', 'Данные повреждены (' + P.join(', ') + '), а чистой копии нет. Нужна ручная помощь.', 30);
      ctx.writeState({ j: b.d.j, ts: Date.now() }, 'откат к копии ' + b.f);
      healed('данные были повреждены (' + P.join(', ') + '), вернул последнюю чистую копию ' + b.f.replace(/^state-|\.json$/g, ''));
      return alert('restore|' + b.f, 'crit', '🛠 Данные были повреждены (' + P.join(', ') + '). Я вернул последнюю чистую копию от ' + b.f.replace(/^state-|\.json$/g, '').replace('_', ' ') + ':00 МСК. То, что было сделано после неё, могло пропасть — проверь последние сделки.', 30);
    }
    const notes = [];
    let maxId = Math.max(0, ...S.orders.map(o => +o.id || 0));
    S.orders = S.orders.filter(o => o && typeof o === 'object' && o.id != null);
    // дубли номеров: оставляем самую «продвинутую» заявку, остальным даём новые номера
    const byId = new Map();
    S.orders.forEach(o => { const L = byId.get(o.id) || []; L.push(o); byId.set(o.id, L); });
    for (const [id, L] of byId) if (L.length > 1) {
      L.sort((a, b) => (RANKS[b.st] || 0) - (RANKS[a.st] || 0));
      L.slice(1).forEach(o => { o.id = ++maxId; (o.msgs = o.msgs || []).push('Система: номер заявки изменён с #' + id + ' на #' + o.id + ' (сбой синхронизации)'); notes.push(`дубль #${id} → #${o.id}`); });
    }
    // сделка в работе без мерчанта: берём мерчанта из прошлой версии, иначе возвращаем в ожидание
    for (const o of S.orders) if (o.st === 'work' && (!o.muid || !S.U.some(u => u.id === o.muid))) {
      const old = ctx.findOrder(o.id, x => x.st === 'work' && x.muid && S.U.some(u => u.id === x.muid));
      if (old) { o.muid = old.muid; o.maker = old.maker; if (!o.mlink) o.mlink = old.mlink; if (!o.tk) o.tk = old.tk; notes.push(`#${o.id}: вернул мерчанта ${old.maker || old.muid}`); }
      else { o.st = 'feed'; delete o.muid; delete o.tk; delete o.mlink; o.maker = ''; (o.msgs = o.msgs || []).push('Система: заявка возвращена в ожидание (сбой: пропал мерчант)'); notes.push(`#${o.id}: мерчант пропал, вернул заявку в ожидание`); }
    }
    if (!notes.length) return;
    ctx.writeState({ j: JSON.stringify(S), ts: Date.now() }, notes.join('; '));
    healed(notes.join('; '));
    alert('fix|' + notes.join('|'), 'warn', '🛠 Починил данные сам: ' + notes.join('; ') + '.', 60);
  }
  // 3) Зависший сервер и связь с Telegram
  let lagHits = 0, lastTick = Date.now();
  setInterval(() => { const now = Date.now(), lag = now - lastTick - 1000; lastTick = now; if (lag > 15000) { lagHits++; note('error', 'сервер подвис на ' + Math.round(lag / 1000) + ' с'); } }, 1000).unref();
  function restart(reason) {
    try { fs.writeFileSync(PLANNED, reason); } catch (e) {}
    console.log('🛠 Смотритель перезапускает сервер: ' + reason);
    setTimeout(() => process.exit(1), 2000); // Railway поднимет сервер заново, данные уже на диске
  }
  let pollFixAt = 0;
  function healServer() {
    const rss = process.memoryUsage().rss / 1048576;
    if (rss > 700) return restart(`память выросла до ${Math.round(rss)} МБ`);
    if (lagHits >= 3) return restart('сервер несколько раз подвисал');
    if (TOKEN && ctx.pollAge() > 5 * MIN && Date.now() - pollFixAt > 5 * MIN) {
      pollFixAt = Date.now();
      tg('deleteWebhook', { drop_pending_updates: false }).then(() => healed('бот перестал получать сообщения — переподключил его к Telegram')).catch(() => {});
    }
    if (TOKEN && ctx.pollAge() > 20 * MIN) return restart('бот 20 минут не мог связаться с Telegram');
  }
  // 4) Версии мини-аппы: запоминаем рабочую, при массовых ошибках откатываемся на неё
  const A = ctx.app;
  const cl = new Map(); // ver -> { first, ok:Set, err:Map(cid -> [msg]) }
  const verRec = v => { let r = cl.get(v); if (!r) { r = { first: Date.now(), ok: new Set(), err: new Map() }; cl.set(v, r); } return r; };
  const goodInfo = () => { try { return JSON.parse(fs.readFileSync(path.join(A.GOOD_DIR, 'latest.json'), 'utf8')); } catch (e) { return null; } };
  function saveGood() {
    const g = goodInfo(); if (g && g.ver === A.APP_VER) return;
    try { const dir = path.join(A.GOOD_DIR, A.APP_VER); fs.mkdirSync(dir, { recursive: true }); for (const f of A.APP_FILES) fs.copyFileSync(path.join(A.PUBLIC, f), path.join(dir, f));
      fs.writeFileSync(path.join(A.GOOD_DIR, 'latest.json'), JSON.stringify({ ver: A.APP_VER, prev: g && g.ver, at: Date.now() }));
      const keep = new Set([A.APP_VER, g && g.ver, g && g.prev]); for (const d of fs.readdirSync(A.GOOD_DIR)) if (/^[0-9a-f]{12}$/.test(d) && !keep.has(d)) fs.rmSync(path.join(A.GOOD_DIR, d), { recursive: true, force: true });
      console.log('Смотритель: версия ' + A.APP_VER + ' признана рабочей и сохранена'); } catch (e) { origErr('Смотритель: рабочая версия не сохранена: ' + e.message); }
  }
  const rate = new Map();
  function client(kind, b, src) {
    const v = String(b.v || '').slice(0, 20), cid = String(b.c || '').slice(0, 40);
    if (!v || !cid) return;
    const k = cid, n = (rate.get(k) || []).filter(t => Date.now() - t < 10 * MIN); n.push(Date.now()); rate.set(k, n); if (n.length > 20) return;
    const r = verRec(v);
    if (kind === 'ok') r.ok.add(cid);
    else { const m = String(b.m || 'ошибка').slice(0, 200) + (b.l ? ' (строка ' + (+b.l || 0) + ')' : ''); const L = r.err.get(cid) || []; L.push(m); r.err.set(cid, L); note('clientErr', `[${v}] ${m}`); }
  }
  function judgeApp() {
    if (A.getRoll()) return;
    const r = cl.get(A.APP_VER); if (!r) return;
    const errC = r.err.size, all = new Set([...r.ok, ...r.err.keys()]).size;
    if (errC === 0 && r.ok.size >= 2 && Date.now() - r.first > 20 * MIN) return saveGood();
    const g = goodInfo();
    if (errC >= 3 && errC / Math.max(1, all) >= 0.5 && g && g.ver !== A.APP_VER && fs.existsSync(path.join(A.GOOD_DIR, g.ver, 'index.html'))) {
      A.setRoll({ ver: g.ver, dir: path.join(A.GOOD_DIR, g.ver), bad: A.APP_VER });
      const sample = [...r.err.values()].flat().slice(-2).join(' | ');
      healed('в новой версии мини-аппы ошибки у ' + errC + ' из ' + all + ' — вернул всем прошлую рабочую версию');
      alert('roll|' + A.APP_VER, 'crit', `🛠 После обновления у людей посыпались ошибки в приложении (${errC} из ${all} телефонов). Я сам вернул всем прошлую рабочую версию — приложения перезагрузятся. Новую версию нужно исправить.\nОшибка: ${sample}`, 24 * 60);
    }
  }
  setTimeout(() => { backup(); }, 60000);
  setInterval(() => { try { backup(); } catch (e) { origErr('Смотритель (копия):', e); } }, 60 * MIN).unref();
  setInterval(() => { try { repair(); healServer(); judgeApp(); } catch (e) { origErr('Смотритель (лечение):', e); } }, 30000).unref();
  setTimeout(() => { check(); daily(); }, 30000);
  setInterval(() => { try { check(); daily(); } catch (e) { origErr('Смотритель:', e); } }, MIN).unref();
  console.log('🛰 Смотритель запущен: проверка каждую минуту, тревоги — главному админу в Telegram.');

  return {
    note,
    pollError: () => pollErr.push(Date.now()),
    lastErrors: () => ev.filter(e => e.kind === 'error' || e.kind === 'net').slice(-5),
    status: () => {
      const m = new Date(Date.now() + 3 * 3600000);
      let from = Date.UTC(m.getUTCFullYear(), m.getUTCMonth(), m.getUTCDate(), 8) - 3 * 3600000; if (from > Date.now()) from -= 24 * 3600000;
      const hm = t => new Date(t + 3 * 3600000).toISOString().slice(11, 16);
      const errs = ev.filter(e => e.kind === 'error').slice(-5).map(e => `• ${hm(e.t)} МСК: ${e.text.slice(0, 140)}`).join('\n');
      const hl = healLog.filter(h => Date.now() - h.t < 24 * 3600000).slice(-5).map(h => `• ${hm(h.t)} МСК: ${h.text}`).join('\n');
      const R0 = ctx.app.getRoll(), ce = ev.filter(e => e.kind === 'clientErr').slice(-3).map(e => `• ${hm(e.t)} МСК: ${e.text.slice(0, 140)}`).join('\n');
      const ver = '\nМини-аппа: ' + (R0 ? `откат на рабочую версию ${R0.ver} (новая ${R0.bad} с ошибками)` : `версия ${ctx.app.APP_VER}` + ((goodInfo() || {}).ver === ctx.app.APP_VER ? ', проверена — рабочая' : ''));
      return summary('🛰 Смотритель: состояние сейчас') + ver + (hl ? '\n\n🛠 Починил сам за сутки:\n' + hl : '') + (ce ? '\n\nОшибки в приложении у людей:\n' + ce : '') + (errs ? '\n\nПоследние ошибки сервера:\n' + errs : '') + '\n\n' + report(from, Date.now()).replace(/^📊 Отчёт за сутки .*?МСК/, '📊 С 08:00 МСК до сейчас');
    },
    check, alert, report, reportFile, client, repair, backup, judgeApp, healLog,
  };
};
module.exports.LIM = LIM;
