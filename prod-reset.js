// Разовый переход на рабочую версию (Гера, 2026-12-24).
// Обнуляет сделки, отчёты, тикеты, чаты, уведомления и журнал. Покупатели остаются (сессии и счётчики сброшены).
// Мерчанты удаляются все, кроме личного тестового мерчанта главного админа (adm_mk).
// Перед записью полная копия состояния кладётся в DATA_DIR/before-prod-reset-<время>.json — из неё можно вернуть всё как было.
const fs = require('fs'), path = require('path');
const KEY = '20261224';
let gone = null; // id удалённых заявок и мерчантов: старые телефоны не вернут их обратно

function load(DATA_DIR) {
  if (gone) return gone;
  try { const m = JSON.parse(fs.readFileSync(path.join(DATA_DIR, '.prod-reset-' + KEY), 'utf8')); gone = { o: new Set(m.orders || []), u: new Set(m.users || []), until: m.at + 3 * 86400000 }; } catch (e) { gone = { o: new Set(), u: new Set(), until: 0 }; }
  return gone;
}

function apply(st) {
  const orders = (st.orders || []).map(o => o && o.id).filter(x => x != null);
  const U = st.U || [];
  const removed = U.filter(u => u && u.r === 'maker' && u.id !== 'adm_mk');
  const keep = U.filter(u => u && !(u.r === 'maker' && u.id !== 'adm_mk'));
  keep.forEach(u => {
    Object.assign(u, { on: 0, exp: 0, used: 0, warns: 0, hist: [], until: 0, reason: '', notice: '' });
    delete u.tkDec; delete u.la; delete u.bb; delete u.warned; delete u.rdy;
    if (u.r === 'maker') u.link = '';
  });
  st.U = keep;
  st.orders = []; st.sl = []; st.sess = []; st.dm = {}; st.dmr = {}; st.ib = {}; st.posts = []; st.tk = []; st.tq = []; st.log = [];
  // Номера заявок продолжаются (не с 1001), чтобы новые заявки не совпали с удалёнными
  st.nid = Math.max(+st.nid || 1001, ...orders.map(x => +x + 1).filter(Number.isFinite), 1001);
  return { orders, users: removed.map(u => u.id), names: removed.map(u => u.n), buyers: keep.filter(u => u.r === 'sap').length };
}

function run({ DATA_DIR, getRaw, write }) {
  const mark = path.join(DATA_DIR, '.prod-reset-' + KEY);
  if (fs.existsSync(mark)) return;
  const raw = getRaw(); if (!raw || typeof raw.j !== 'string') return console.log('Переход на рабочую версию: состояние не готово, пропуск');
  let st; try { st = JSON.parse(raw.j); } catch (e) { return console.log('Переход на рабочую версию: не читается состояние'); }
  const at = Date.now();
  fs.writeFileSync(path.join(DATA_DIR, 'before-prod-reset-' + at + '.json'), raw.j);
  const r = apply(st);
  write(Object.assign({}, raw, { j: JSON.stringify(st) }), 'переход на рабочую версию');
  fs.writeFileSync(mark, JSON.stringify({ at, orders: r.orders, users: r.users }));
  gone = null;
  console.log(`Переход на рабочую версию: удалено сделок ${r.orders.length}, мерчантов ${r.users.length}; покупателей осталось ${r.buyers}`);
}

// Если старый телефон пришлёт удалённые заявки или мерчантов — убираем их (первые 3 дня после сброса).
function scrub(DATA_DIR, st) {
  const g = load(DATA_DIR); if (!g.until || Date.now() > g.until || !st) return false;
  let n = 0;
  if (Array.isArray(st.orders)) { const b = st.orders.length; st.orders = st.orders.filter(o => !(o && g.o.has(o.id))); n += b - st.orders.length; }
  if (Array.isArray(st.U)) { const b = st.U.length; st.U = st.U.filter(u => !(u && g.u.has(u.id))); n += b - st.U.length; }
  return n > 0;
}

// 2026-12-24 (Гера): у админа остаётся покупатель «Земля» (adm_sap); тестовый покупатель «Луна» удаляется.
// Мерчант админа «Гера (тест)» → «Админ (тест)». Сотрудников из основного списка не трогаем.
const STAFF = ['63', '101', '104', '124', '132', '138', '142', '144', '169', '175', '190', '206', '207', '208'];
function apply2(st) {
  const U = st.U || [], gone = [];
  st.U = U.filter(u => {
    const luna = u && u.r === 'sap' && u.id !== 'adm_sap' && (/^(луна|luna)$/i.test(String(u.n || '').trim()) || /orbital/i.test(String(u.tg || '') + ' ' + String(u.n || ''))) && !STAFF.includes(String(u.emp || '').replace(/^0+/, ''));
    if (luna) gone.push(u.id);
    return !luna;
  });
  const mk = st.U.find(u => u && u.id === 'adm_mk'); if (mk) mk.n = 'Админ (тест)';
  return gone;
}
function run2({ DATA_DIR, getRaw, write }) {
  const mark = path.join(DATA_DIR, '.prod-reset-20261224b');
  if (fs.existsSync(mark)) return;
  const raw = getRaw(); if (!raw || typeof raw.j !== 'string') return;
  let st; try { st = JSON.parse(raw.j); } catch (e) { return; }
  fs.writeFileSync(path.join(DATA_DIR, 'before-prod-reset-b-' + Date.now() + '.json'), raw.j);
  const g = apply2(st);
  write(Object.assign({}, raw, { j: JSON.stringify(st) }), 'тестовый покупатель удалён, мерчант админа переименован');
  fs.writeFileSync(mark, JSON.stringify({ at: Date.now(), users: g }));
  try { const m = JSON.parse(fs.readFileSync(path.join(DATA_DIR, '.prod-reset-' + KEY), 'utf8')); m.users = [...new Set([...(m.users || []), ...g])]; fs.writeFileSync(path.join(DATA_DIR, '.prod-reset-' + KEY), JSON.stringify(m)); } catch (e) {}
  gone = null;
  console.log(`Тестовых покупателей удалено: ${g.length}; мерчант админа → «Админ (тест)»`);
}

module.exports = { run, run2, scrub, apply, apply2 };
