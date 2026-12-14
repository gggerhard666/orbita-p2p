// Орбита P2P: подключает прототип к серверу вместо хранилища платформы Claude.
// Прототип вызывает window.claude.use('db') и работает с db.doc(path).get/set/onSnapshot.
(function () {
  var tg = window.Telegram && window.Telegram.WebApp;
  try { if (tg) { tg.ready(); tg.expand(); } } catch (e) {}
  function hdr() { var h = { 'Content-Type': 'application/json' }; var d = tg && tg.initData; if (d) h['X-Tg-Init-Data'] = d; h['X-Vis'] = document.hidden ? '0' : '1'; if (window.ORBIT_BASE) h['X-Base-Ts'] = String(window.ORBIT_BASE); return h; }
  function api(path, opt) {
    return fetch('/api/doc?path=' + encodeURIComponent(path) + (opt && opt.since ? '&since=' + opt.since : ''),
      { method: (opt && opt.method) || 'GET', headers: hdr(), body: opt && opt.body, cache: 'no-store' })
      .then(function (r) {
        if (!r.ok) throw new Error('http ' + r.status);
        var ld = r.headers.get('X-Leader'); if (ld != null) window.ORBIT_LEADER = ld === '1';
        return r.json();
      });
  }
  function snap(j) { return { exists: !!j.exists, ts: j.ts, metadata: { fromCache: false }, data: function () { return j.data; } }; }
  function doc(path) {
    return {
      get: function () { return api(path).then(snap); },
      set: function (data) {
        return api(path, { method: 'PUT', body: JSON.stringify({ data: data }) }).then(function (j) {
          // Сервер склеил наши изменения с чужими: забираем общий результат при следующем опросе.
          if (j && j.merged) force[path] = 1; else if (j && j.ts && path === 'state/main') window.ORBIT_BASE = j.ts;
        });
      },
      onSnapshot: function (cb) {
        var stop = false, ts = 0, timer;
        function tick() {
          if (stop) return;
          if (force[path]) { force[path] = 0; ts = 0; }
          api(path, { since: ts }).then(function (j) {
            if (j.exists && j.changed !== false) { ts = j.ts; try { cb(snap(j)); } catch (e) {} }
          }).catch(function () {}).then(function () { if (!stop) timer = setTimeout(tick, document.hidden ? 5000 : 1500); });
        }
        tick();
        return function () { stop = true; clearTimeout(timer); };
      }
    };
  }
  var force = {};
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
