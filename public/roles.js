// Орбита P2P: роль по Telegram-аккаунту.
// Главный админ (SUPER_ADMIN_TELEGRAM_ID) открывает админку. Остальные:
// если админ добавил их (по @юзернейму) или они уже регистрировались, открывается их профиль,
// иначе открывается регистрация мерчанта.
(function () {
  if (!window.ORBIT_ME_READY) return;
  // Пока роль не определена, не показываем чужой экран.
  var V = document.getElementById('v'), hid = false;
  if (window.Telegram && window.Telegram.WebApp && window.Telegram.WebApp.initData && V) { V.style.visibility = 'hidden'; hid = true; }
  function show() { if (hid && V) V.style.visibility = ''; }

  function waitState(cb) {
    var t0 = Date.now();
    (function tick() { if (dbReady || Date.now() - t0 > 8000) cb(); else setTimeout(tick, 150); })();
  }
  function apply(me) {
    if (!me) return;
    S.tab = 'orders'; S.nav = []; S.navK = null;
    if (me.super) {
      // Главный админ не может быть привязан к чужому профилю (например, если регистрировал кого-то из демо-режима).
      S.U.forEach(function (x) { if (x.tgId === String(me.id)) delete x.tgId; });
      S.role = 'admin'; return;
    }
    var id = String(me.id), un = me.username ? '@' + me.username.toLowerCase() : '';
    var u = S.U.find(function (x) { return x.tgId === id; }) ||
            (un && S.U.find(function (x) { return !x.tgId && (x.tg || '').toLowerCase() === un; }));
    if (u) {
      if (!u.tgId) u.tgId = id; // привязываем Telegram ID к профилю, который добавил админ
      if (u.r === 'sap') { S.role = 'sap'; S.sid = u.id; }
      else { S.role = 'maker'; S.mid = u.id; }
    } else {
      S.role = 'maker'; S.mid = 'new';
      if (me.username && !S.rg.tg) S.rg.tg = '@' + me.username;
    }
  }
  window.ORBIT_ME_READY.then(function (me) {
    if (!me) { show(); waitState(function () { try { window.ORBIT_RESTORE && window.ORBIT_RESTORE(true); } catch (e) {} }); return; }
    waitState(function () {
      try { apply(me); if (typeof cl === 'function') cl(); render(); if (window.ORBIT_RESTORE) window.ORBIT_RESTORE(!!me.super); } catch (e) { console.error(e); }
      show();
    });
  });
})();
