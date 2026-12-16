/* ============================================================================
 * 24-mp-battle.js —— 原版承载的联机对局桥接（第 138 轮起点）
 *
 * 原则：联机对局必须跑在原版单人的同一套游戏里。
 *   · 视觉/飞控/座舱/HUD/音效/世界全部继续由原版 AC.Game.startGame 驱动；
 *   · 本文件只做网络：本地原版 Player 的状态同步给房主 → 房主汇总 →
 *     其他客户端把远端玩家状态放到原版 AC.Aircraft 模型代理上（复用敌人机模）。
 * 这是“先让房主/访客都进入原版游戏并能看到彼此”的第一步：
 *   玩家本地飞行/操作/受击暂由原版 Player 自己算；房主权威判定、AI、
 *   阵营伤害、复活等后续接入。当前不改动单人玩法（仅 Game._mpBattle 为真时）。
 * ========================================================================== */
(function (AC) {
  'use strict';
  var B = {
    active: false, role: '', selfId: 'host', period: 'day',
    remotes: {}, proxies: {}, sendAcc: 0, seq: 0, hostId: 'host', error: '', menuOpen: false, lats: { host: 0 }, rtt: {}, pingAcc: 0, pingSent: 0, aiSpawned: false
  };
  function state() { return B; }
  function sec() { return AC.MP && AC.MP.state ? AC.MP.state() : null; }
  function playerState() {
    var P = AC.Player; if (!P) return null;
    return [r2(P.pos.x), r2(P.pos.y), r2(P.pos.z), r3(P.quat.x), r3(P.quat.y), r3(P.quat.z), r3(P.quat.w), r1(P.speed), Math.round(P.health), P.alive ? 1 : 0];
  }
  function r1(v) { return Math.round(v * 10) / 10; }
  function r2(v) { return Math.round(v * 100) / 100; }
  function r3(v) { return Math.round(v * 1000) / 1000; }
  function parseState(a) { return { x: a[0], y: a[1], z: a[2], q: [a[3], a[4], a[5], a[6]], speed: a[7], hp: a[8], alive: !!a[9] }; }
  function playerFaction(S, id) {
    if (!S || !S.room || !S.room.players) return 'A';
    for (var i = 0; i < S.room.players.length; i++) if (S.room.players[i].id === id) return S.room.players[i].faction === 'B' ? 'B' : 'A';
    return 'A';
  }
  function makeProxy(id, faction) {
    try {
      var def = (AC.CFG.enemyTypes && (AC.CFG.enemyTypes.fighter || AC.CFG.enemyTypes.scout)) || null;
      if (!def || !AC.Aircraft) return null;
      var a = new AC.Aircraft(def, 1, faction === 'A' ? 'ally' : 'enemy');
      if (AC.Game && AC.Game.scene) AC.Game.scene.add(a.mesh);
      a.mesh.visible = false; B.proxies[id] = a; return a;
    } catch (e) { B.error = 'proxy: ' + e.message; return null; }
  }
  function updateProxy(id, st, faction) {
    if (!st) return;
    var a = B.proxies[id] || makeProxy(id, faction); if (!a) return;
    a.x = st.x; a.y = st.y; a.z = st.z;
    a.dir.set(0, 0, -1).applyQuaternion(new THREE.Quaternion(st.q[0], st.q[1], st.q[2], st.q[3]));
    a.roll = 0; a._latTarget = 0;
    try { a._syncOrientation(0); } catch (e) {}
    a.mesh.position.set(st.x, st.y, st.z);
    a.mesh.visible = !!st.alive;
    a.speed = st.speed;
  }
  function clearProxies() {
    for (var id in B.proxies) {
      if (!Object.prototype.hasOwnProperty.call(B.proxies, id)) continue;
      try { if (AC.Game && AC.Game.scene) AC.Game.scene.remove(B.proxies[id].mesh); } catch (e) {}
    }
    B.proxies = {}; B.remotes = {};
  }
  function sendFast(pid, msg) {
    var S = sec(); if (!S || !S.links || !S.links[pid]) return false;
    var l = S.links[pid]; if (!l.fast || l.fast.readyState !== 'open') return false;
    try { l.fast.send(JSON.stringify(msg)); return true; } catch (e) { return false; }
  }

  function setupHostHandlers() {
    var S = sec(); if (!S) return;
    for (var pid in S.links) {
      if (!Object.prototype.hasOwnProperty.call(S.links, pid)) continue;
      (function (id, link) {
        if (!link.fast) return;
        link.fast.onmessage = function (ev) {
          var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
          if (!m) return;
          if (m.t === 'mppong') {
            var rtt = Math.max(0, Date.now() - Number(m.ts));
            if (isFinite(rtt)) { B.rtt[id] = B.rtt[id] ? (B.rtt[id] * 0.6 + rtt * 0.4) : rtt; B.lats[id] = Math.round(B.rtt[id]); }
            return;
          }
          if (m.t !== 'mpp') return;
          B.recv = (B.recv || 0) + 1;
          B.remotes[id] = parseState(m.st);
        };
      })(pid, S.links[pid]);
    }
  }
  function hostSendSnapshot() {
    var S = sec(); if (!S) return; B.sent = (B.sent || 0) + 1;
    var players = { host: playerState() };
    for (var id in B.remotes) if (Object.prototype.hasOwnProperty.call(B.remotes, id)) {
      var r = B.remotes[id];
      if (r) players[id] = [r2(r.x), r2(r.y), r2(r.z), r3(r.q[0]), r3(r.q[1]), r3(r.q[2]), r3(r.q[3]), r1(r.speed), r.hp, r.alive ? 1 : 0];
    }
    var npcs = [];
    var G = AC.Game; if (G && G.enemies && G.allies) {
      function pushNpc(a) { if (!a || !a.mesh) return; npcs.push([a.uid, a._mpTeam || (a.isAlly ? 'A' : 'B'), r1(a.x), r1(a.y), r1(a.z), r3(a.dir.x), r3(a.dir.y), r3(a.dir.z), r1(a.speed || 0), Math.round(a.health), a.alive ? 1 : 0]); }
      for (var ei = 0; ei < G.enemies.length; ei++) pushNpc(G.enemies[ei]);
      for (var ai = 0; ai < G.allies.length; ai++) pushNpc(G.allies[ai]);
    }
    var msg = JSON.stringify({ t: 'mps', players: players, npcs: npcs, hostId: 'host', lats: B.lats });
    for (var pid in S.links) {
      if (!Object.prototype.hasOwnProperty.call(S.links, pid)) continue;
      var l = S.links[pid];
      if (l && l.fast && l.fast.readyState === 'open') { try { l.fast.send(msg); } catch (e) {} }
    }
  }
  function setupGuestHandlers() {
    var S = sec(); if (!S || !S.hostLink || !S.hostLink.fast) return;
    S.hostLink.fast.onmessage = function (ev) {
      var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (!m) return;
      if (m.t === 'mpping') {
        try { S.hostLink.fast.send(JSON.stringify({ t: 'mppong', ts: m.ts })); } catch (e) {}
        return;
      }
      if (m.t !== 'mps' || !m.players) return;
      if (m.lats) B.lats = m.lats;
      if (m.npcs) {
        for (var ni = 0; ni < m.npcs.length; ni++) {
          var nn = m.npcs[ni], nid = 'npc_' + nn[0], na = B.proxies[nid] || makeProxy(nid, nn[1]);
          if (na) {
            na.x = nn[2]; na.y = nn[3]; na.z = nn[4]; na.dir.set(nn[5], nn[6], nn[7]); na.speed = nn[8]; na.health = nn[9]; na.alive = !!nn[10];
            na.roll = 0; na._latTarget = 0; try { na._syncOrientation(0); } catch (e) {}
            na.mesh.position.set(nn[2], nn[3], nn[4]); na.mesh.visible = !!nn[10];
          }
        }
        B._npcIds = m.npcs.map(function (n) { return 'npc_' + n[0]; });
      }
      B.recv = (B.recv || 0) + 1;
      var pl = m.players;
      for (var id in pl) {
        if (!Object.prototype.hasOwnProperty.call(pl, id) || id === B.selfId) continue;
        var st = parseState(pl[id]);
        B.remotes[id] = st;
        updateProxy(id, st, playerFaction(sec(), id));
      }
    };
  }

  function leaveOriginalToRoom(msg) {
    var was = B.active; B.active = false; B.menuOpen = false; clearProxies();
    var menu = document.getElementById('mpMatchMenu'); if (menu) menu.classList.add('hidden');
    var tp = document.getElementById('tcPause'); if (tp && tp._mpOld) { tp.textContent = tp._mpOld; tp._mpOld = null; }
    if (AC.Game) { AC.Game._mpBattle = null; try { if (AC.Game.quitToMenu) AC.Game.quitToMenu(); } catch (e) {} }
    if (AC.MP && AC.MP.leaveRoom) { try { AC.MP.leaveRoom(msg || ''); } catch (e2) {} }
    if (msg && AC.MP && AC.MP.toast) AC.MP.toast(msg);
    void was;
  }

  /* ---------------------------------------------------- 联机菜单（不暂停）/ 延迟 */
  function ensureMenu() {
    if (!document.getElementById('mpMatchMenu')) {
      var ui = document.getElementById('ui'); if (!ui) return;
      var el = document.createElement('section'); el.id = 'mpMatchMenu'; el.className = 'mp-match-menu hidden';
      el.innerHTML = '<div class="mp-menucard"><header><h2>联机菜单</h2><span class="mp-menu-sub">对局进行中 · 不暂停</span></header>' +
        '<div class="mp-menuinfo" id="mpMenuInfo"></div>' +
        '<div class="mp-menubtns"><button class="btn primary" id="mpMenuResume" type="button">继续战斗</button>' +
        '<button class="btn ghost" id="mpMenuLeave" type="button">离开房间</button></div></div>';
      ui.appendChild(el);
      el.addEventListener('click', function (e) { if (e.target === el) toggleMenu(false); });
      document.getElementById('mpMenuResume').addEventListener('click', function () { toggleMenu(false); });
      document.getElementById('mpMenuLeave').addEventListener('click', function () {
        if (typeof window.confirm === 'function' && !window.confirm('确定离开房间？对局会直接结束。')) return;
        leaveOriginalToRoom('');
      });
    }
  }
  document.addEventListener('click', function (e) {
    if (!B.active) return;
    var t = e.target && e.target.closest ? e.target.closest('#tcPause') : null;
    if (t) { e.preventDefault(); e.stopImmediatePropagation(); toggleMenu(!B.menuOpen); }
  }, true);
  window.addEventListener('keydown', function (e) {
    if (!B.active) return;
    if (e.key === 'Escape' || e.code === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); toggleMenu(!B.menuOpen); }
  }, true);

  function toggleMenu(on) {
    if (!B.active) return;
    B.menuOpen = !!on; ensureMenu();
    var el = document.getElementById('mpMatchMenu'); if (!el) return;
    el.classList.toggle('hidden', !B.menuOpen);
    if (B.menuOpen) fillMenu();
  }
  function fillMenu() {
    var info = document.getElementById('mpMenuInfo'); if (!info) return;
    var S = sec(); if (!S) return;
    var rows = ['<p class="mp-menu-count">当前房间：' + S.room.players.length + ' 名玩家 · 原版游戏 · 按 Esc / 暂停键开菜单不暂停 · 当前 ' + (B.period === 'night' ? '夜间' : '日间') + '</p>'];
    rows.push('<table class="mp-menutable"><thead><tr><th>玩家</th><th>阵营</th><th>延迟</th></tr></thead><tbody>');
    for (var i = 0; i < S.room.players.length; i++) {
      var p = S.room.players[i];
      var lat = (B.lats && B.lats[p.id] != null) ? (p.id === 'host' ? '本机' : Math.round(B.lats[p.id]) + ' ms') : '测量中…';
      rows.push('<tr><td>' + String(p.name || '飞行员').replace(/[&<>"]/g, '') + (p.id === S.selfId ? '（我）' : '') + '</td><td>' + (p.faction === 'B' ? 'B' : 'A') + '</td><td>' + lat + '</td></tr>');
    }
    rows.push('</tbody></table>');
    info.innerHTML = rows.join('');
  }
  function setupMenuState() {
    B.menuOpen = false; B.lats = { host: 0 }; B.rtt = {}; B.pingAcc = 0; B.pingSent = 0;
    ensureMenu(); var m = document.getElementById('mpMatchMenu'); if (m) m.classList.add('hidden');
    var tp = document.getElementById('tcPause'); if (tp && !tp._mpOld) { tp._mpOld = tp.textContent; tp.textContent = '☰ 菜单'; }
  }

  function startHost() {
    if (B.active) return false;
    var S = sec(); if (!S) return false;
    if (AC.MP.canStartBattle && !AC.MP.canStartBattle()) return false;
    B.active = true; B.role = 'host'; B.selfId = 'host'; B.hostId = 'host'; B.period = (S.room.settings.period === 'night') ? 'night' : 'day'; B.remotes = {}; B.sendAcc = 0; B.error = ''; setupMenuState();
    try { S.matchActive = true; } catch (e0) {}
    var room = document.getElementById('mpRoom'); if (room) room.classList.add('hidden');
    AC.Game._mpBattle = B;
    setupHostHandlers();
    try {
      AC.Game.startGame(B.period === 'night' ? 'night' : 'day', 'air');
    } catch (e) {
      B.error = 'startGame: ' + e.message; B.active = false; AC.Game._mpBattle = null; if (room) room.classList.remove('hidden'); return false;
    }
    /* 通知房间里所有访客一起进入原版游戏。 */
    for (var pid in S.links) if (Object.prototype.hasOwnProperty.call(S.links, pid)) AC.MP._sendToPeer(pid, { t: 'mp-start', period: B.period });
    return true;
  }
  function startGuest(msg) {
    if (B.active) return false;
    var S = sec(); if (!S) return false;
    B.active = true; B.role = 'guest'; B.selfId = S.selfId || ''; B.hostId = 'host'; B.period = (msg && msg.period === 'night') ? 'night' : 'day'; B.remotes = {}; B.sendAcc = 0; B.error = ''; setupMenuState();
    try { S.matchActive = true; } catch (e0) {}
    var room = document.getElementById('mpRoom'); if (room) room.classList.add('hidden');
    AC.Game._mpBattle = B;
    setupGuestHandlers();
    try { AC.Game.startGame(B.period === 'night' ? 'night' : 'day', 'air'); } catch (e) { B.error = 'startGuest: ' + e.message; B.active = false; AC.Game._mpBattle = null; if (room) room.classList.remove('hidden'); return false; }
    return true;
  }

  /* 第 139 轮：房主按房间 AI 数量，用原版 spawnEnemy/spawnAlly 生成原版 AI（原版机模 + 原版 AI）。
     站在房主自己的阵营看：同阵营 AI → 原版友军（allies）；对面 AI → 原版敌军（enemies）。
     只有房主模拟这些 AI；访客通过快照把它们的原版模型代理显示出来。 */
  function spawnAiFromSettings(S) {
    B.aiSpawned = true;
    if (!S || !AC.Game || !AC.Game.spawnEnemy) return;
    var st = S.room.settings || { aiA: 4, aiB: 4 };
    var hostTeam = playerFaction(S, 'host') === 'B' ? 'B' : 'A';
    var nA = Math.max(0, Math.min(16, st.aiA | 0)), nB = Math.max(0, Math.min(16 - nA, st.aiB | 0));
    var jobs = [];
    for (var i = 0; i < nA; i++) jobs.push({ team: 'A', type: (i % 2 === 0) ? 'scout' : 'fighter' });
    for (var j = 0; j < nB; j++) jobs.push({ team: 'B', type: (j % 3 === 2) ? 'fighter' : 'scout' });
    for (var k = 0; k < jobs.length; k++) {
      var job = jobs[k], a = null;
      try { a = (job.team === hostTeam) ? AC.Game.spawnAlly('wingman') : AC.Game.spawnEnemy(job.type); } catch (e) { a = null; }
      if (a) a._mpTeam = job.team;
    }
  }

  /* 由原版 Game.update 在玩家/座舱刷新之后调用（只在 _mpBattle 激活时）。 */
  function update(dt) {
    if (!B.active) return;
    var S = sec(); if (!S) return;
    if (B.role === 'host' && !B.aiSpawned && AC.Game && AC.Game.state === 'playing') spawnAiFromSettings(S);
    // 更新远端代理
    for (var id in B.remotes) if (Object.prototype.hasOwnProperty.call(B.remotes, id)) updateProxy(id, B.remotes[id], playerFaction(S, id));
    B.sendAcc += dt;
    if (B.sendAcc >= 1 / 15) {
      B.sendAcc = 0;
      B.sent = (B.sent || 0) + 1;
      if (B.role === 'host') hostSendSnapshot();
      else if (S.hostLink && S.hostLink.fast && S.hostLink.fast.readyState === 'open') {
        try { S.hostLink.fast.send(JSON.stringify({ t: 'mpp', st: playerState() })); } catch (e) {}
      }
    }
    /* 延迟测量：房主每 1.2s 给访客发 ping（fast），访客回 pong，结果写入快照 lats。 */
    B.pingAcc += dt;
    if (B.pingAcc >= 1.2) {
      B.pingAcc = 0;
      if (B.role === 'host') {
        for (var pid in S.links) if (Object.prototype.hasOwnProperty.call(S.links, pid)) {
          var lk = S.links[pid]; if (lk && lk.fast && lk.fast.readyState === 'open') { try { lk.fast.send(JSON.stringify({ t: 'mpping', ts: Date.now() })); } catch (e) {} }
        }
      }
    }
    if (B.menuOpen) fillMenu();
  }

  /* 给原版 Game 的钩子用：原版暂停/死亡/回大厅在联机时的行为后续再细化。 */
  function isActive() { return !!B.active; }
  B.update = update;   // 原版 Game._mpBattle = B 时能调用此方法
  AC.MP.Battle = {
    isActive: isActive, state: state, startHost: startHost, startGuest: startGuest,
    update: update, leaveToRoom: leaveOriginalToRoom
  };
})(window.AC = window.AC || {});
