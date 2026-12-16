// Орбита P2P: подключает прототип к серверу вместо хранилища платформы Claude.
// Прототип вызывает window.claude.use('db') и работает с db.doc(path).get/set/onSnapshot.
(function () {
  var tg = window.Telegram && window.Telegram.WebApp;
  var CID = Math.random().toString(36).slice(2, 12);
  try { if (tg) { tg.ready(); tg.expand(); } } catch (e) {}
  // На телефоне — во весь экран: без белой шапки Telegram, свайп вниз не сворачивает приложение.
  try {
    if (tg && tg.isVersionAtLeast) {
      var mob = /ios|android/.test(tg.platform || '');
      if (tg.isVersionAtLeast('7.7') && tg.disableVerticalSwipes) tg.disableVerticalSwipes();
      if (mob && tg.isVersionAtLeast('8.0') && tg.requestFullscreen && !tg.isFullscreen) tg.requestFullscreen();
      if (tg.isVersionAtLeast('6.1')) { tg.setHeaderColor('#0d1720'); tg.setBackgroundColor('#0d1720'); }
      if (tg.isVersionAtLeast('7.10') && tg.setBottomBarColor) tg.setBottomBarColor('#0d1720');
      var paint = function () { var c = document.documentElement.dataset.theme === 'light' ? '#efe5d5' : '#0d1720'; try { tg.setHeaderColor(c); tg.setBackgroundColor(c); if (tg.setBottomBarColor && tg.isVersionAtLeast('7.10')) tg.setBottomBarColor(c); } catch (e) {} };
      if (tg.isVersionAtLeast('6.1')) new MutationObserver(paint).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
      if (tg.platform === 'ios') document.documentElement.style.setProperty('--min-sab', '20px');
    }
  } catch (e) {}
  function hdr() { var h = { 'Content-Type': 'application/json' }; var d = tg && tg.initData; if (d) h['X-Tg-Init-Data'] = d; h['X-Vis'] = document.hidden ? '0' : '1'; h['X-Client'] = CID; if (window.ORBIT_BASE) h['X-Base-Ts'] = String(window.ORBIT_BASE); return h; }
  // Перезагрузка с сохранением экрана: роль (для главного админа), вкладка, открытая сделка и введённый текст.
  function reloadSoft(now) {
    if (window.ORBIT_RELOADING) return; window.ORBIT_RELOADING = 1;
    var t0 = Date.now();
    (function w() {
      var a = document.activeElement;
      if (!now && a && /INPUT|TEXTAREA/.test(a.tagName) && a.value && Date.now() - t0 < 60000) return setTimeout(w, 1000); // человек печатает — подождём
      try { window.ORBIT_SAVE && window.ORBIT_SAVE(); } catch (e) {}
      location.reload();
    })();
  }
  window.ORBIT_RELOAD = reloadSoft;
  // Самолечение на телефоне: ошибки уходят Смотрителю; при серии ошибок или потере синхронизации — мягкая перезагрузка.
  var PV = window.ORBIT_PAGE_VER || '', errT = [], heal = function (why) {
    var last = +(sessionStorage.getItem('orbitHeal') || 0); if (Date.now() - last < 180000) return; // не чаще раза в 3 минуты
    // перезагружаемся, только если сервер жив: иначе вместо приложения откроется страница ошибки
    fetch('/health', { cache: 'no-store' }).then(function (r) { if (!r.ok) return; sessionStorage.setItem('orbitHeal', String(Date.now())); report('err', { m: 'самоперезагрузка: ' + why }); setTimeout(function () { reloadSoft(true); }, 300); }).catch(function () {});
  };
  function report(kind, b) { try { b = b || {}; b.v = PV; b.c = CID; fetch(kind === 'ok' ? '/api/cok' : '/api/cerr', { method: 'POST', headers: hdr(), body: JSON.stringify(b), keepalive: true }).catch(function () {}); } catch (e) {} }
  window.addEventListener('error', function (e) {
    var m = (e && e.message) || ''; if (!m || /^Script error|ResizeObserver/i.test(m)) return;
    if (e.filename && e.filename.indexOf(location.origin) !== 0) return; // чужие скрипты (Telegram и т.п.) не считаем
    report('err', { m: m, l: e.lineno });
    errT.push(Date.now()); errT = errT.filter(function (t) { return Date.now() - t < 15000; }); if (errT.length >= 4) heal('много ошибок подряд');
  });
  window.addEventListener('unhandledrejection', function (e) { var r = e && e.reason, m = (r && r.message) || String(r || ''); if (/conflict|http \d|Failed to fetch|NetworkError|Load failed|aborted/i.test(m)) return; report('err', { m: 'promise: ' + m }); });
  (function boot() { var t0 = Date.now(); (function w() { var ok = false; try { ok = typeof dbReady !== 'undefined' && !!dbReady; } catch (e) {} if (ok) return report('ok'); if (Date.now() - t0 > 25000) { report('err', { m: 'приложение не загрузилось за 25 с', boot: 1 }); return heal('не загрузилось'); } setTimeout(w, 1000); })(); })();
  var syncOk = Date.now();
  setInterval(function () { if (!document.hidden && navigator.onLine !== false && Date.now() - syncOk > 60000) heal('нет синхронизации 60 с'); }, 10000);
  function api(path, opt) {
    return fetch('/api/doc?path=' + encodeURIComponent(path) + (opt && opt.since ? '&since=' + opt.since : ''),
      { method: (opt && opt.method) || 'GET', headers: hdr(), body: opt && opt.body, cache: 'no-store' })
      .then(function (r) {
        if (!r.ok && r.status !== 409) throw new Error('http ' + r.status);
        var ld = r.headers.get('X-Leader'); if (ld != null) window.ORBIT_LEADER = ld === '1';
        var av = r.headers.get('X-App-Ver');
        if (av) { if (!window.ORBIT_VER) window.ORBIT_VER = av; else if (av !== window.ORBIT_VER && !window.ORBIT_RELOADING) setTimeout(function () { reloadSoft(); }, 300); }
        if (r.status === 409) return r.json().then(function (j) { var e = new Error('conflict'); e.conflict = j; throw e; });
        return r.json();
      });
  }
  function snap(j) { return { exists: !!j.exists, ts: j.ts, metadata: { fromCache: false }, data: function () { return j.data; } }; }
  function doc(path) {
    return {
      get: function () { return api(path).then(snap); },
      set: function (data) {
        var st = path === 'state/main';
        var body = st ? { data: data, base: { ts: window.ORBIT_BASE || 0, j: window.ORBIT_BASEJ || null } } : { data: data };
        return api(path, { method: 'PUT', body: JSON.stringify(body) }).then(function (j) {
          // Сервер склеил наши изменения с чужими: забираем общий результат сразу.
          if (j && j.merged) { force[path] = 1; kick(path); }
          else if (j && j.ts && st) { window.ORBIT_BASE = j.ts; window.ORBIT_BASEJ = data.j; }
        }, function (e) { if (e && e.conflict && e.conflict.reload) reloadSoft(true); throw e; });
      },
      onSnapshot: function (cb) {
        var stop = false, ts = 0, timer;
        kicks[path] = function () { clearTimeout(timer); tick(); };
        function tick() {
          if (stop) return;
          if (force[path]) { force[path] = 0; ts = 0; }
          api(path, { since: ts }).then(function (j) {
            syncOk = Date.now();
            if (j.exists && j.changed !== false) { ts = j.ts; try { cb(snap(j)); } catch (e) {} }
          }).catch(function () {}).then(function () { if (!stop) timer = setTimeout(tick, document.hidden ? 5000 : 1500); });
        }
        tick();
        return function () { stop = true; clearTimeout(timer); };
      }
    };
  }
  var force = {}, kicks = {};
  function kick(p) { if (kicks[p]) setTimeout(kicks[p], 30); }
  var db = { doc: doc };
  window.claude = window.claude || {};
  window.claude.use = function (name) { return Promise.resolve(name === 'db' ? db : null); };
})();

// Кто открыл приложение (проверяет сервер по подписи Telegram).
(function () {
  var tg = window.Telegram && window.Telegram.WebApp, d = tg && tg.initData;
  window.ORBIT_ME_READY = !d ? Promise.resolve(null) : fetch('/api/me', { headers: { 'X-Tg-Init-Data': d }, cache: 'no-store' })
    .then(function (r) { return r.json(); })
    .then(function (j) { return j && j.tg ? j : null; })
    .catch(function () { return null; })
    .then(function (me) { window.ORBIT_ME = me; return me; });
})();
