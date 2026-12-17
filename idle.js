// Автоснятие покупателя с сессии: нет активности в мини-аппе 1 час (Гера, 2026-12-18).
// Активность = касания/ввод в приложении (клиент пишет u.la). Если la нет — считаем от начала сессии.
const IDLE = 60 * 60 * 1000;
function sweep(st, now = Date.now()) {
  const off = [];
  (st.U || []).forEach(u => {
    if (u.r !== 'sap' || !u.on) return;
    const s = (st.sess || []).find(x => x.uid === u.id && x.b == null);
    if (!u.la) { u.la = now; off.touched = 1; return; } // сессия открыта до этой функции: отсчёт часа с сейчас
    const last = Math.max(u.la, (s && s.a) || 0);
    if (now - last < IDLE) return;
    u.on = 0; (st.sess || []).forEach(x => { if (x.uid === u.id && x.b == null) x.b = now; });
    u.notice = '⏸ Сессия завершена автоматически: в приложении не было активности больше часа. Нажмите «Начать сессию», чтобы продолжить.';
    st.log = st.log || []; st.log.unshift(new Date(now + 3 * 3600e3).toISOString().slice(11, 16) + ' · Сессия ' + u.n + ' закрыта: нет активности 1 ч');
    off.push(u.n);
  });
  return off;
}
function start({ getRaw, write }) {
  setInterval(() => {
    try {
      const raw = getRaw(); if (!raw || typeof raw.j !== 'string') return;
      const st = JSON.parse(raw.j), off = sweep(st);
      if (off.length || off.touched) write(Object.assign({}, raw, { j: JSON.stringify(st) }), 'нет активности 1 ч, сессия закрыта: ' + off.join(', '));
    } catch (e) { console.error('idle:', e.message); }
  }, 60000).unref();
}
module.exports = { start, sweep, IDLE };
