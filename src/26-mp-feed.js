/* 26-mp-feed.js: compact multiplayer kill/join/leave feed. Display only; events come from host. */
(function (AC) {
  'use strict';
  var ITEMS = [], seqSeen = 0, box = null, TTL = 6500, localSeq = 0;
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; }); }
  function shortName(s) { s = String(s || ''); return s.length > 9 ? s.slice(0, 8) + '…' : s; }
  function cls(team) { return team === 'B' ? 'feed-b' : 'feed-a'; }
  function ensureBox() {
    if (box && box.parentNode) return box;
    box = document.getElementById('mpFeed');
    if (!box) { box = document.createElement('div'); box.id = 'mpFeed'; box.className = 'mp-feed hidden'; box.setAttribute('aria-live', 'polite'); (document.getElementById('ui') || document.body).appendChild(box); }
    return box;
  }
  function maxItems() { return (window.innerWidth < 760 || (window.matchMedia && window.matchMedia('(pointer: coarse)').matches)) ? 4 : 6; }
  function position() {
    var b = ensureBox(); if (!b) return;
    var anchor = null;
    try {
      var dep = document.getElementById('mpDeploy');
      if (dep && !dep.classList.contains('hidden')) anchor = document.getElementById('mpDeployMenuBtn');
      else {
        var tl = document.getElementById('touchLayer'), tp = document.getElementById('tcPause');
        if (tl && !tl.classList.contains('hidden') && tp && document.body.classList.contains('mp-battle-on')) { var cs = getComputedStyle(tp); if (cs.display !== 'none' && cs.visibility !== 'hidden') anchor = tp; }
      }
      if (anchor) { var r = anchor.getBoundingClientRect(); b.style.left = Math.round(r.right + 10) + 'px'; b.style.top = Math.round(r.top) + 'px'; }
      else { b.style.left = 'max(14px, env(safe-area-inset-left))'; b.style.top = 'max(12px, env(safe-area-inset-top))'; }
    } catch (e) { b.style.left = '14px'; b.style.top = '12px'; }
  }
  function actorNames(ks, fallbackName, fallbackTeam) {
    var arr = (ks && ks.length) ? ks : [{ n: fallbackName, t: fallbackTeam }];
    var html = [], seen = {};
    for (var i = 0; i < arr.length; i++) { var a = arr[i] || {}; var nm = shortName(a.n || '飞行员'); if (seen[nm + a.t]) continue; seen[nm + a.t] = 1; html.push('<span class="' + cls(a.t) + '">' + esc(nm) + '</span>'); }
    return html.join('<span class="feed-plus">、</span>');
  }
  function rowHtml(it) {
    if (it.k === 'kill') return actorNames(it.ks, it.kn, it.kt) + '<span class="feed-verb">击落</span><span class="' + cls(it.vt) + '">' + esc(shortName(it.vn)) + '</span>';
    if (it.k === 'collision') return actorNames(it.ks, '', '') + '<span class="feed-verb">相撞</span>';
    if (it.k === 'death') return '<span class="' + cls(it.vt) + '">' + esc(shortName(it.vn)) + '</span><span class="feed-tail">坠毁</span>';
    if (it.k === 'join') return '<span class="' + cls(it.pt) + '">' + esc(shortName(it.pn)) + '</span><span class="feed-tail">加入</span>';
    if (it.k === 'leave') return '<span class="' + cls(it.pt) + '">' + esc(shortName(it.pn)) + '</span><span class="feed-tail">退出</span>';
    return '';
  }
  function render() {
    var b = ensureBox(); if (!b) return;
    var now = Date.now(); ITEMS = ITEMS.filter(function (it) { return it.exp > now; });
    var lim = maxItems(); if (ITEMS.length > lim) ITEMS = ITEMS.slice(-lim);
    var sig = ITEMS.map(function (x) { return x.id; }).join(',');
    if (b._sig !== sig) { b.innerHTML = ITEMS.map(function (it) { return '<div class="mp-feed-row" data-id="' + it.id + '">' + rowHtml(it) + '</div>'; }).join(''); b._sig = sig; }
    b.classList.toggle('hidden', ITEMS.length === 0); position();
  }
  function add(ev) {
    if (!ev || !ev.id || ev.id <= seqSeen) return;
    seqSeen = ev.id; ITEMS.push(Object.assign({ exp: Date.now() + TTL }, ev));
    var lim = Math.max(maxItems() + 4, 10); if (ITEMS.length > lim) ITEMS = ITEMS.slice(-lim);
    render();
  }
  function addLocal(ev) {
    if (!ev) return; ev.id = 'local-' + (++localSeq); ITEMS.push(Object.assign({ exp: Date.now() + TTL }, ev));
    var lim = Math.max(maxItems() + 4, 10); if (ITEMS.length > lim) ITEMS = ITEMS.slice(-lim);
    render();
  }
  function clear() { ITEMS = []; seqSeen = 0; var b = ensureBox(); if (b) { b.innerHTML = ''; b._sig = ''; b.classList.add('hidden'); } }
  function ensureVisible() { ensureBox(); position(); }
  AC.MP = AC.MP || {};
  AC.MP.Feed = { add: add, addLocal: addLocal, render: render, clear: clear, maxItems: maxItems, position: position, ensureVisible: ensureVisible };
})(window.AC = window.AC || {});
