// Орбита P2P: трёхстороннее слияние состояния (база, мои изменения, изменения с сервера).
// Нужно, чтобы действия с разных телефонов не затирали друг друга:
// мерчант взял заявку, а у покупателя в этот момент открыт свой экран.
(function (root) {
  'use strict';
  var J = function (x) { return JSON.stringify(x); };
  var eq = function (a, b) { return J(a) === J(b); };
  var isObj = function (x) { return !!x && typeof x === 'object' && !Array.isArray(x); };
  var keyed = function (a) { return Array.isArray(a) && a.every(function (x) { return isObj(x) && x.id != null; }); };

  function union3(b, l, r) {
    var k = J, Bs = new Set(b.map(k)), Ls = new Set(l.map(k)), Rs = new Set(r.map(k));
    var keepR = r.filter(function (x) { var s = k(x); return !(Bs.has(s) && !Ls.has(s)); });
    var newL = l.filter(function (x) { var s = k(x); return !Bs.has(s) && !Rs.has(s); });
    if (!newL.length) return keepR;
    var front = l.length && k(l[0]) === k(newL[0]);
    return front ? newL.concat(keepR) : keepR.concat(newL);
  }

  function keyed3(b, l, r, path) {
    var B = new Map(), L = new Map(), R = new Map();
    b.forEach(function (x) { B.set(x.id, x); }); r.forEach(function (x) { R.set(x.id, x); });
    var lArr = l.slice();
    if (path === 'orders') { // две новые заявки с одним номером: свою перенумеровываем
      var max = 0;
      l.concat(r).forEach(function (x) { if (+x.id > max) max = +x.id; });
      lArr = lArr.map(function (x) {
        var o = R.get(x.id);
        if (!B.has(x.id) && o && !eq(o, x) && (o.sid !== x.sid || o.at !== x.at)) return Object.assign({}, x, { id: ++max });
        return x;
      });
    }
    lArr.forEach(function (x) { L.set(x.id, x); });
    var newL = lArr.filter(function (x) { return !B.has(x.id) && !R.has(x.id); });
    var front = lArr.length && newL.length && lArr[0] === newL[0];
    var ids = (front ? newL : []).map(function (x) { return x.id; })
      .concat(r.map(function (x) { return x.id; }))
      .concat(front ? [] : newL.map(function (x) { return x.id; }));
    var out = [];
    ids.forEach(function (id) {
      var bi = B.get(id), li = L.get(id), ri = R.get(id), inL = L.has(id), inR = R.has(id);
      if (inL && inR) {
        // одну заявку взяли двое: побеждает тот, кто успел первым (уже на сервере)
        if (path === 'orders' && bi && li.muid !== ri.muid && li.muid !== bi.muid && ri.muid !== bi.muid) out.push(ri);
        else out.push(m3(bi, li, ri, path + '[]'));
      } else if (inR) { if (!(bi && eq(ri, bi))) out.push(ri); }
      else if (inL) { if (!(bi && eq(li, bi))) out.push(li); }
    });
    return out;
  }

  function m3(b, l, r, path) {
    if (eq(l, r)) return l;
    if (eq(l, b)) return r;
    if (eq(r, b)) return l;
    if (path === 'nid' || path === 'pid') return Math.max(+l || 0, +r || 0);
    if (Array.isArray(l) && Array.isArray(r)) {
      var bA = Array.isArray(b) ? b : [];
      if (keyed(l) && keyed(r) && keyed(bA) && (l.length || r.length)) return keyed3(bA, l, r, path);
      return union3(bA, l, r);
    }
    if (isObj(l) && isObj(r)) {
      var bo = isObj(b) ? b : {}, out = {}, keys = new Set(Object.keys(r).concat(Object.keys(l)));
      keys.forEach(function (k) {
        var inL = k in l, inR = k in r, inB = k in bo;
        if (inL && inR) out[k] = m3(bo[k], l[k], r[k], path ? path + '.' + k : k);
        else if (inL) { if (!(inB && eq(l[k], bo[k]))) out[k] = l[k]; }
        else { if (!(inB && eq(r[k], bo[k]))) out[k] = r[k]; }
      });
      return out;
    }
    return r; // одно и то же поле поменяли оба: оставляем то, что уже на сервере
  }

  function merge3(base, local, remote) {
    var out = m3(base || {}, local || {}, remote || {}, '');
    if (Array.isArray(out.orders)) out.orders.forEach(function (o) { if (+o.id > (out.nid || 0)) out.nid = +o.id; });
    return out;
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = { merge3: merge3 };
  else root.orbitMerge3 = merge3;
})(this);
