// Разовое добавление основных покупателей (Гера, 2026-12-17). Выполняется один раз (маркер в DATA_DIR).
// Существующих (по юзернейму или номеру сотрудника) не трогает. Имена: свободные планеты/спутники.
const fs = require('fs'), path = require('path');
const LIST = [['@marksmann99','63'],['@twentezap','124'],['@Anitavv1','142'],['@trapstarook','144'],['@gnomixxxx','169'],['@danyabely6','175'],['@ks_trt','190'],['@nnnneennn','207'],['@chilzonees','208'],['@heartxplrr812','206'],['@gjjvgfuivgfd','138'],['@andkfx','101'],['@fedk4','132'],['@tezka_mitya','104']];
const NAMES = [['Mercury','Меркурий'],['Venus','Венера'],['Earth','Земля'],['Mars','Марс'],['Jupiter','Юпитер'],['Saturn','Сатурн'],['Uranus','Уран'],['Neptune','Нептун'],['Pluto','Плутон'],['Ceres','Церера'],['Eris','Эрида'],['Haumea','Хаумеа'],['Makemake','Макемаке'],['Luna','Луна'],['Phobos','Фобос'],['Deimos','Деймос'],['Io','Ио'],['Europa','Европа'],['Ganymede','Ганимед'],['Callisto','Каллисто'],['Titan','Титан'],['Enceladus','Энцелад'],['Mimas','Мимас'],['Rhea','Рея'],['Iapetus','Япет'],['Dione','Диона'],['Tethys','Тефия'],['Miranda','Миранда'],['Ariel','Ариэль'],['Titania','Титания'],['Oberon','Оберон'],['Triton','Тритон'],['Charon','Харон']];
const mk = (id, r, n) => ({ id, r, n, on: 0, exp: 0, link: '', ld: 300000, day: 1500000, used: 0, maxw: 3, until: 0, reason: '', warns: 0, hist: [], notice: '' });
const norm = e => String(e || '').replace(/^0+/, '');
function apply(st, rnd = Math.random) {
  st.U = st.U || [];
  const taken = new Set(); st.U.forEach(u => { const n = String(u.n || '').toLowerCase(); NAMES.forEach(x => { if (x[0].toLowerCase() === n || x[1].toLowerCase() === n) { taken.add(x[0]); } }); });
  const free = NAMES.filter(x => !taken.has(x[0])).map(x => x[0]);
  for (let i = free.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [free[i], free[j]] = [free[j], free[i]]; }
  const added = [], skipped = []; let t = Date.now();
  for (const [tg, emp] of LIST) {
    const ex = st.U.find(u => (u.tg || '').toLowerCase() === tg.toLowerCase() || (u.r === 'sap' && norm(u.emp) === emp));
    if (ex) { skipped.push(emp); continue; }
    const n = free.shift(); if (!n) { skipped.push(emp); continue; }
    const u = Object.assign(mk('s' + (t++).toString(36), 'sap', n), { st: 'ok', tg, bn: '', bp: '', emp, at: Date.now() });
    st.U.push(u); added.push(emp + '=' + n);
  }
  if (added.length) { st.log = st.log || []; st.log.unshift(new Date().toISOString().slice(11, 16) + ' · Добавлены покупатели: ' + added.length); }
  return { added, skipped };
}
function run({ DATA_DIR, getRaw, write }) {
  const mark = path.join(DATA_DIR, '.seed-buyers-20261217');
  if (fs.existsSync(mark)) return;
  const raw = getRaw(); if (!raw || typeof raw.j !== 'string') return console.log('Покупатели: состояние не готово, пропуск');
  let st; try { st = JSON.parse(raw.j); } catch (e) { return console.log('Покупатели: не читается состояние'); }
  const r = apply(st);
  if (r.added.length) write(Object.assign({}, raw, { j: JSON.stringify(st) }), 'добавлены покупатели ' + r.added.length);
  fs.writeFileSync(mark, JSON.stringify({ at: Date.now(), ...r }));
  console.log('Покупатели: добавлено ' + r.added.length + ' (' + r.added.join(', ') + '), уже были: ' + r.skipped.join(', '));
}
module.exports = { run, apply, LIST };
