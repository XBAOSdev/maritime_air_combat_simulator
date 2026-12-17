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
    remotes: {}, proxies: {}, sendAcc: 0, seq: 0, hostId: 'host', error: '', menuOpen: false, lats: { host: 0 }, rtt: {}, pingAcc: 0, pingSent: 0, aiSpawned: false, respawning: false, respawnEnd: 0, rev: 0, respawnGrace: 0, remoteRev: {}, supplyArmed: false, supplyWarned: false, killsBy: { host: 0 }, myKills: 0, avatars: {}, names: {}, timeBy: { host: 0 }, myTime: 0, _lastWall: 0, deathsBy: { host: 0 }, myDeaths: 0, scoreBy: { host: 0 }, myScore: 0, _escGuardUntil: 0, matchTime: 0, scoreboard: false, aiRespawnAt: {}, ciws: null, supplyZones: [{ x: -2300, z: -6000 }, { x: 2200, z: 5000 }], supplyRadius: 3600, _ciwsShots: [], _ciwsSeq: 0, _lastCiwsSeq: 0, locked: false, incoming: false, _ghostBullets: null, _ghostMissiles: null, _threatBy: {}, pidIdentity: {}, records: {}, _idRestored: {}, pidFaction: {}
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
      var hostRole = B.role === 'host';
      var myTeam = playerFaction(sec(), B.selfId);
      var side = (faction === myTeam) ? 'ally' : 'enemy';
      var a = new AC.Aircraft(def, { hp: 1, rof: 1, aim: 0.08 }, side);
      a.mpProxy = true; a._mpFaction = faction; a.mpId = id; a._netAlive = true; if (hostRole && id.indexOf('npc_') !== 0) { B.pidFaction[id] = faction; if (B.scoreBy[id] == null) B.scoreBy[id] = 0; }
      if (id.indexOf('npc_') !== 0) { a.maxHealth = (AC.CFG.player && AC.CFG.player.maxHealth) || 100; a.health = a.maxHealth; }   /* 玩家代理血量口径必须与原版 Player 100 一致，不能用敌机 def.health */
      if (AC.Game && AC.Game.scene) AC.Game.scene.add(a.mesh);
      if (AC.Game && AC.Game.state === 'playing') {
        if (hostRole) {
          if (id.indexOf('npc_') !== 0) { if (side === 'ally') AC.Game.allies.push(a); else AC.Game.enemies.push(a); }
        } else if (side === 'enemy') {
          /* 第 141 轮：访客本地把敌方代理放进原版 enemies，使访客的机炮/导弹能命中；命中伤害转发房主裁决。 */
          AC.Game.enemies.push(a);
        }
      }
      if (!hostRole) {
        a.applyDamage = function (amount, hitX, hitY, hitZ, cause) {
          var S2 = sec();
          if (S2 && S2.hostLink && S2.hostLink.fast && S2.hostLink.fast.readyState === 'open') {
            try { S2.hostLink.fast.send(JSON.stringify({ t: 'mphit', target: id, dmg: amount, cause: cause || 'gun' })); } catch (e) {}
          }
          return false;   /* 伤害由房主权威结算，本地代理不从快照以外改血量 */
        };
      }
      a.mesh.visible = false; a._netInit = false; a._netTargetQ = null; a._saveQ = new THREE.Quaternion(); B.proxies[id] = a; return a;
    } catch (e) { B.error = 'proxy: ' + e.message; return null; }
  }
  function updateProxy(id, st, faction) {
    if (!st) return;
    var a = B.proxies[id] || makeProxy(id, faction); if (!a) return;
    a.x = st.x; a.y = st.y; a.z = st.z;
    a.dir.set(0, 0, -1).applyQuaternion(new THREE.Quaternion(st.q[0], st.q[1], st.q[2], st.q[3]));
    a.roll = 0; a._latTarget = 0;
    /* 第 145 轮：快照只更新目标值，网格位置/姿态在 smoothProxies 中逐帧插值，避免 15Hz 一格一格。 */
    a._saveQ.copy(a.mesh.quaternion);
    try { a._syncOrientation(0); } catch (e) {}
    if (!a._netTargetQ) a._netTargetQ = new THREE.Quaternion();
    a._netTargetQ.copy(a.mesh.quaternion);
    if (!a._netInit) { a._netInit = true; a.mesh.position.set(st.x, st.y, st.z); a.mesh.quaternion.copy(a._netTargetQ); }
    else { a.mesh.quaternion.copy(a._saveQ); }
    a.speed = st.speed;
    if (B.role === 'host') {
      /* 房主权威：血量/死活由原版 applyDamage 决定（访客状态只喂位置）。 */
      if (a.health <= 0 || a.dying || a.alive === false) { a.mesh.visible = false; } else { a.mesh.visible = true; }
    } else {
      a.alive = !!st.alive; a.health = st.hp; a.mesh.visible = !!st.alive;
    }
  }
  function removeProxy(id) {
    var a = B.proxies[id]; if (!a) { delete B.remotes[id]; delete B.remoteRev[id]; return; }
    try { if (AC.Game && AC.Game.scene) AC.Game.scene.remove(a.mesh); } catch (e) {}
    try { if (AC.Game && AC.Game.enemies) { var xi = AC.Game.enemies.indexOf(a); if (xi >= 0) AC.Game.enemies.splice(xi, 1); var yi = AC.Game.allies.indexOf(a); if (yi >= 0) AC.Game.allies.splice(yi, 1); } } catch (e2) {}
    delete B.proxies[id]; delete B.remotes[id]; delete B.remoteRev[id];
  }
  /* 第 147 轮：房主允许中途加入的新访客，初始化其权威统计；访客 startGuest 后 mpp 到达会自动创建代理。 */
  function onMidGuest(pid, faction) {
    if (B.role !== 'host' || !pid) return;
    setupHostHandlers();   /* 新加入的 link 之前不在 S.links 里，需补挂 fast 接收 handler，否则收不到 mpp */
    B.pidFaction[pid] = faction === 'B' ? 'B' : 'A';
    if (B.timeBy[pid] == null) B.timeBy[pid] = 0;
    if (B.killsBy[pid] == null) B.killsBy[pid] = 0;
    if (B.deathsBy[pid] == null) B.deathsBy[pid] = 0;
    if (B.scoreBy[pid] == null) B.scoreBy[pid] = 0;
  }

  function onGuestLeft(id) {
    if (!id) return; var idk = B.pidIdentity[id];
    if (idk) B.records[idk] = { time: B.timeBy[id] || 0, kills: B.killsBy[id] || 0, deaths: B.deathsBy[id] || 0, score: B.scoreBy[id] || 0, faction: B.pidFaction[id] || 'A', name: B.names[id] || '', avatar: B.avatars[id] || '', savedAt: Date.now() };
    delete B.timeBy[id]; delete B.killsBy[id]; delete B.deathsBy[id]; delete B.scoreBy[id]; delete B.pidIdentity[id]; delete B.pidFaction[id]; delete B.avatars[id]; delete B.names[id]; delete B._idRestored[id];
    removeProxy(id);
  }
  function clearProxies() {
    for (var id in B.proxies) {
      if (!Object.prototype.hasOwnProperty.call(B.proxies, id)) continue;
      var pr = B.proxies[id];
      try { if (AC.Game && AC.Game.scene) AC.Game.scene.remove(pr.mesh); } catch (e) {}
      try { if (AC.Game && AC.Game.enemies) { var ix = AC.Game.enemies.indexOf(pr); if (ix >= 0) AC.Game.enemies.splice(ix, 1); var ix2 = AC.Game.allies.indexOf(pr); if (ix2 >= 0) AC.Game.allies.splice(ix2, 1); } } catch (e2) {}
    }
    B.proxies = {}; B.remotes = {}; B.remoteRev = {};
  }
  function sendFast(pid, msg) {
    var S = sec(); if (!S || !S.links || !S.links[pid]) return false;
    var l = S.links[pid]; if (!l.fast || l.fast.readyState !== 'open') return false;
    try { l.fast.send(JSON.stringify(msg)); return true; } catch (e) { return false; }
  }

  /* 第 141 轮：访客上报的命中由房主对其权威对象 applyDamage，并只在致死时给上报者加击落数。 */
  function handleRemoteHit(shooterId, m) {
    var dmg = Math.max(0, Number(m.dmg) || 0); if (!(dmg > 0)) return;
    var targetId = String(m.target || ''), cause = m.cause || 'gun', killed = false, pts = 0;
    if (targetId === 'host') {
      if (AC.Player && AC.Player.alive) {
        var hb = AC.Player.health;
        try { AC.Player.applyDamage(dmg, AC.Player.pos.x, AC.Player.pos.y, AC.Player.pos.z, cause); } catch (e) {}
        killed = hb > 0 && (!AC.Player.alive || AC.Player.health <= 0); if (killed) pts = 100;
      }
    } else if (targetId.indexOf('npc_') === 0) {
      var uid = Number(targetId.slice(4)), G = AC.Game; if (!G) return;
      var all = (G.enemies || []).concat(G.allies || []);
      for (var i = 0; i < all.length; i++) {
        var na = all[i]; if (!na || na.uid !== uid || na.mpProxy) continue;
        var nb = na.health || 0;
        try { na.applyDamage(dmg, na.x, na.y, na.z, cause); } catch (e2) {}
        killed = nb > 0 && (na.health <= 0 || na.alive === false || na.dying); if (killed) pts = (na.def && na.def.score) || 0;
        break;
      }
    } else {
      var pa = B.proxies[targetId];
      if (pa && pa.health > 0 && pa.alive !== false && !pa.dying) {
        var pb = pa.health;
        try { pa.applyDamage(dmg, pa.x, pa.y, pa.z, cause); } catch (e3) {}
        killed = pb > 0 && (pa.health <= 0 || pa.alive === false || pa.dying); if (killed) pts = 100;
      }
    }
    if (killed) { B.killsBy[shooterId] = (B.killsBy[shooterId] || 0) + 1; B.scoreBy[shooterId] = (B.scoreBy[shooterId] || 0) + pts; }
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
          if (m.t === 'mpsupply') {
            var supA = B.proxies[id]; if (supA && supA.alive !== false && !supA.dying) { supA.health = supA.maxHealth; if (B.remotes[id]) B.remotes[id].hp = supA.health; }
            return;
          }
          if (m.t === 'mppong') {
            var rtt = Math.max(0, Date.now() - Number(m.ts));
            if (isFinite(rtt)) { B.rtt[id] = B.rtt[id] ? (B.rtt[id] * 0.6 + rtt * 0.4) : rtt; B.lats[id] = Math.round(B.rtt[id]); }
            return;
          }
          if (m.t === 'mphit') { handleRemoteHit(id, m); return; }
          if (m.t !== 'mpp') return;
          B.recv = (B.recv || 0) + 1;
          if (m.av) B.avatars[id] = String(m.av); if (m.nm) B.names[id] = String(m.nm);
          if (m.idk) noteGuestIdentity(id, m.idk);
          B.remotes[id] = parseState(m.st);
          var rv = m.rv || 0;
          if (B.remoteRev[id] === undefined) B.remoteRev[id] = rv;
          else if (rv !== B.remoteRev[id]) {
            B.remoteRev[id] = rv;
            var pa = B.proxies[id];
            if (pa) { pa.health = pa.maxHealth; pa.alive = true; pa.dying = false; pa.mesh.visible = true; B.remotes[id].alive = true; B.remotes[id].hp = pa.maxHealth; }
          }
        };
      })(pid, S.links[pid]);
    }
  }
  function myNickName() { var S = sec(); if (AC.Toy && AC.Toy.nickname) { var n = AC.Toy.nickname(); if (n) return n; } if (S && S.room && S.room.players) for (var i = 0; i < S.room.players.length; i++) if (S.room.players[i].id === B.selfId) return S.room.players[i].name || '飞行员'; return '飞行员'; }
  function myAvatarUrl() { try { return (AC.Toy && AC.Toy.avatar) ? (AC.Toy.avatar() || '') : ''; } catch (e) { return ''; } }
  function myIdentity() { try { if (AC.Toy && AC.Toy.userKey) { var u = AC.Toy.userKey(); if (u) return 'toy:' + String(u).slice(0, 140); } } catch (e) {} return 'name:' + myNickName(); }
  /* 第 147 轮：按 B站假名标识/离线名字识别重连；首次见到该连接时若存在已保留记录则恢复实际时长、击落、阵亡。 */
  function noteGuestIdentity(id, idk) {
    idk = String(idk || '').slice(0, 160); if (!idk || !id) return;
    if (B._idRestored[id]) return;
    B._idRestored[id] = true; B.pidIdentity[id] = idk;
    var rec = B.records[idk];
    if (rec) { B.timeBy[id] = rec.time || 0; B.killsBy[id] = rec.kills || 0; B.deathsBy[id] = rec.deaths || 0; B.scoreBy[id] = rec.score || 0; B._restoredFromRecord = idk; }
  }
  function hostSendSnapshot() {
    var S = sec(); if (!S) return; B.sent = (B.sent || 0) + 1;
    if (AC.Game) { B.killsBy.host = AC.Game.kills || 0; B.scoreBy.host = AC.Game.score || 0; }
    B.timeBy.host = Math.round((B.timeBy.host || 0) * 10) / 10;
    B.avatars.host = myAvatarUrl(); B.names.host = myNickName();
    var players = { host: playerState() };
    for (var id in B.remotes) if (Object.prototype.hasOwnProperty.call(B.remotes, id)) {
      var r = B.remotes[id];
      if (r) players[id] = [r2(r.x), r2(r.y), r2(r.z), r3(r.q[0]), r3(r.q[1]), r3(r.q[2]), r3(r.q[3]), r1(r.speed), r.hp, r.alive ? 1 : 0];
    }
    /* 房主权威：访客玩家血量/存活以本端原版代理的受击结果为准，覆盖访客自报的 hp/alive。 */
    for (var pid2 in B.proxies) if (Object.prototype.hasOwnProperty.call(B.proxies, pid2) && pid2.indexOf('npc_') !== 0 && players[pid2]) {
      var pxa = B.proxies[pid2];
      players[pid2][8] = Math.max(0, Math.round(pxa.health));
      players[pid2][9] = (pxa.health > 0 && !pxa.dying && pxa.alive !== false) ? 1 : 0;
    }
    var npcs = [];
    var G = AC.Game; if (G && G.enemies && G.allies) {
      function pushNpc(a) { if (!a || !a.mesh) return; npcs.push([a.uid, a._mpTeam || (a.isAlly ? 'A' : 'B'), r1(a.x), r1(a.y), r1(a.z), r3(a.dir.x), r3(a.dir.y), r3(a.dir.z), r1(a.speed || 0), Math.round(a.health), a.alive ? 1 : 0]); }
      for (var ei = 0; ei < G.enemies.length; ei++) pushNpc(G.enemies[ei]);
      for (var ai = 0; ai < G.allies.length; ai++) pushNpc(G.allies[ai]);
    }
    /* 第 157 轮：把房主端原版 Projectiles 的子弹/导弹状态同步给访客做可视化；伤害仍在房主端结算。 */
    var _bl = [], _ms = [], _G = AC.Game;
    if (AC.Projectiles && AC.Projectiles.bullets && _G) { for (var _bi = 0; _bi < AC.Projectiles.bullets.length; _bi++) { var _bb = AC.Projectiles.bullets[_bi]; if (!_bb.active) continue; _bl.push([Math.round(_bb.x * 10) / 10, Math.round(_bb.y * 10) / 10, Math.round(_bb.z * 10) / 10, Math.round(_bb.vx / 20), Math.round(_bb.vy / 20), Math.round(_bb.vz / 20), _bb.owner === 'enemy' ? 2 : (_bb.owner === 'ally' ? 1 : 0)]); if (_bl.length >= 420) break; } }
    if (AC.Projectiles && AC.Projectiles.missiles) { for (var _mi = 0; _mi < AC.Projectiles.missiles.length; _mi++) { var _mm = AC.Projectiles.missiles[_mi]; if (!_mm.active) continue; _ms.push([Math.round(_mm.x), Math.round(_mm.y), Math.round(_mm.z), Math.round(_mm.dx * 1000) / 1000, Math.round(_mm.dy * 1000) / 1000, Math.round(_mm.dz * 1000) / 1000, _mm.owner === 'enemy' ? 2 : (_mm.owner === 'ally' ? 1 : 0), _mm.target === AC.Player ? 1 : 0]); } }
    for (var _tid2 in B.proxies) if (Object.prototype.hasOwnProperty.call(B.proxies, _tid2) && _tid2.indexOf('npc_') !== 0) { var _px = B.proxies[_tid2], _lk = false, _inc = 0; if (_px && _px.alive !== false) { for (var _ei = 0; _ei < _G.enemies.length; _ei++) { var _en = _G.enemies[_ei]; if (_en && !_en.mpProxy && (_en.target === _px || _en.lockTarget === _px)) { _lk = true; break; } } for (var _mj = 0; _mj < _ms.length; _mj++) {} for (var _mk = 0; _mk < AC.Projectiles.missiles.length; _mk++) { var _mq = AC.Projectiles.missiles[_mk]; if (_mq.active && _mq.owner === 'enemy' && _mq.target === _px) _inc++; } } B._threatBy[_tid2] = { locked: _lk, incoming: _inc }; }
    var msg = JSON.stringify({ t: 'mps', players: players, npcs: npcs, hostId: 'host', lats: B.lats, killsBy: B.killsBy, avatars: B.avatars, names: B.names, times: B.timeBy, deathsBy: B.deathsBy, scores: B.scoreBy, elapsed: B.matchTime, ciws: B._ciwsShots, bullets: _bl, missiles: _ms, threat: B._threatBy });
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
      if (m.avatars) B.avatars = m.avatars; if (m.names) B.names = m.names;
      if (m.killsBy && m.killsBy[B.selfId] != null) B.myKills = m.killsBy[B.selfId];
      if (m.times) { B.timeBy = m.times; if (m.times[B.selfId] != null) B.myTime = m.times[B.selfId]; }
      if (m.deathsBy) { B.deathsBy = m.deathsBy; if (m.deathsBy[B.selfId] != null) B.myDeaths = m.deathsBy[B.selfId]; }
      if (m.scores) { B.scoreBy = m.scores; if (m.scores[B.selfId] != null) B.myScore = m.scores[B.selfId]; }
      if (m.elapsed != null) B.matchTime = Number(m.elapsed) || 0;
      if (m.bullets || m.missiles) applyHostWeaponVisuals(m.bullets || [], m.missiles || []);
      if (m.threat && m.threat[B.selfId]) { B.locked = !!m.threat[B.selfId].locked; B.incoming = (m.threat[B.selfId].incoming || 0) > 0; } else { B.locked = false; B.incoming = false; }
      updateThreatHud();
      if (m.ciws) spawnGuestCiwsTracers(m.ciws);
      var ownA = m.players[B.selfId];
      if (ownA && AC.Player && Date.now() >= (B.respawnGrace || 0)) {
        var hp = Number(ownA[8]) || 0, aliveNet = !!ownA[9];
        if (B._lastNetHp == null) B._lastNetHp = Number(AC.Player.health) || 0;
        var netDmg = B._lastNetHp - hp;
        /* 只用房主权威血量的“下降量”触发受击，本地回血不会每个快照都被当成新伤害再次触发镜头抖动。 */
        if (netDmg > 0.0001) { try { AC.Player.applyDamage(netDmg, AC.Player.pos.x, AC.Player.pos.y, AC.Player.pos.z, 'gun'); } catch (e) {} }
        else if (Math.abs(hp - AC.Player.health) > 0.0001) AC.Player.health = hp;
        B._lastNetHp = hp;
        if (!aliveNet && AC.Player.alive) { try { AC.Player.destroy('missile'); } catch (e2) {} }
      }
      if (m.npcs) {
        for (var ni = 0; ni < m.npcs.length; ni++) {
          var nn = m.npcs[ni], nid = 'npc_' + nn[0], na = B.proxies[nid] || makeProxy(nid, nn[1]);
          if (na) {
            na.x = nn[2]; na.y = nn[3]; na.z = nn[4]; na.dir.set(nn[5], nn[6], nn[7]); na.speed = nn[8]; na.health = nn[9]; na.alive = !!nn[10];
            na.roll = 0; na._latTarget = 0;
            if (!na._saveQ) na._saveQ = new THREE.Quaternion();
            na._saveQ.copy(na.mesh.quaternion); try { na._syncOrientation(0); } catch (e) {}
            if (!na._netTargetQ) na._netTargetQ = new THREE.Quaternion(); na._netTargetQ.copy(na.mesh.quaternion);
            if (!na._netInit) { na._netInit = true; na.mesh.position.set(nn[2], nn[3], nn[4]); na.mesh.quaternion.copy(na._netTargetQ); }
            else { na.mesh.quaternion.copy(na._saveQ); }
            na.mesh.visible = !!nn[10];
          }
        }
        B._npcIds = m.npcs.map(function (n) { return 'npc_' + n[0]; });
        var _seenNpc = {}; for (var _ni in B._npcIds) _seenNpc[B._npcIds[_ni]] = 1;
        for (var _pid in B.proxies) if (Object.prototype.hasOwnProperty.call(B.proxies, _pid) && _pid.indexOf('npc_') === 0 && !_seenNpc[_pid]) removeProxy(_pid);
      }
      B.recv = (B.recv || 0) + 1;
      var pl = m.players;
      for (var rid in B.remotes) if (Object.prototype.hasOwnProperty.call(B.remotes, rid) && !Object.prototype.hasOwnProperty.call(pl, rid)) removeProxy(rid);
      for (var id in pl) {
        if (!Object.prototype.hasOwnProperty.call(pl, id) || id === B.selfId) continue;
        var st = parseState(pl[id]);
        B.remotes[id] = st;
        updateProxy(id, st, playerFaction(sec(), id));
      }
    };
  }

  function showDisconnectPage(reason) {
    var el = document.getElementById('mpDisconnectPage');
    if (!el) {
      el = document.createElement('section'); el.id = 'mpDisconnectPage'; el.className = 'mp-result';
      (document.getElementById('ui') || document.body).appendChild(el);
      el.innerHTML = '<div class="mp-result-card"><h1>连接已断开</h1><div class="mp-result-sub" id="mpDiscSub"></div><div class="mp-result-stats"><div class="mp-rrow"><span>对局状态</span><b>已中止，不生成成绩结算</b></div></div><p class="mp-result-note">联机数据链已中断，本局不会脱离房主继续运行，也不会切换为本地模拟。</p><div class="mp-result-btns"><button class="btn primary" id="mpDiscReturn" type="button">返回大厅</button></div></div>';
      document.getElementById('mpDiscReturn').addEventListener('click', function () { el.classList.add('hidden'); leaveOriginalToRoom(''); });
    }
    document.getElementById('mpDiscSub').textContent = reason || '与房主的连接已断开';
    el.classList.remove('hidden');
  }
  function leaveOriginalToRoom(msg) {
    var was = B.active;
    /* 第 150 轮：断线/被解散/被移出时不进入正常结算，也不继续跑本地游戏；冻结后只显示断开页面。 */
    if (was && msg && (msg.indexOf('断开') >= 0 || msg.indexOf('解散') >= 0 || msg.indexOf('移出') >= 0)) {
      B.active = false; B.menuOpen = false; clearProxies(); if (AC.MP.Tags) AC.MP.Tags.clear();
      document.body.classList.remove('mp-battle-on');
      var mm = document.getElementById('mpMatchMenu'); if (mm) mm.classList.add('hidden');
      var rp0 = document.getElementById('mpRespawn'); if (rp0) rp0.style.display = 'none';
      var tm0h = document.getElementById('mpTopTimer'); if (tm0h) tm0h.style.display = 'none';
      if (AC.Audio && AC.Audio.stopEngine) AC.Audio.stopEngine();
      if (AC.Game) { try { AC.Game._mpBattle = null; AC.Game.setState('mp_result'); } catch (e0) {} }
      showDisconnectPage(msg); return;
    }
    B.active = false; B.menuOpen = false; clearProxies(); if (AC.MP.Tags) AC.MP.Tags.clear();
    document.body.classList.remove('mp-battle-on');
    var menu = document.getElementById('mpMatchMenu'); if (menu) menu.classList.add('hidden');
    var disc = document.getElementById('mpDisconnectPage'); if (disc) disc.classList.add('hidden');
    var tmHide = document.getElementById('mpTopTimer'); if (tmHide) tmHide.style.display = 'none'; var twHide = document.getElementById('mpThreatWarn'); if (twHide) twHide.style.display = 'none'; clearHostWeaponVisuals();
    var sbHide = document.getElementById('mpScoreboard'); if (sbHide) sbHide.classList.add('hidden');
    var tp = document.getElementById('tcPause'); if (tp && tp._mpOld) { tp.textContent = tp._mpOld; tp._mpOld = null; }
    if (AC.Game) { AC.Game._mpBattle = null; try { if (AC.Game.quitToMenu) AC.Game.quitToMenu(); } catch (e) {} }
    if (AC.MP && AC.MP.leaveRoom) { try { AC.MP.leaveRoom(msg || ''); } catch (e2) {} }
    if (msg && AC.MP && AC.MP.toast) AC.MP.toast(msg);
    void was;
  }

  /* 第 157 轮：访客端只负责显示房主端原版子弹/导弹（不参与伤害判定）。 */
  function clearHostWeaponVisuals() {
    if (B._ghostBullets && B._ghostBullets.parent) B._ghostBullets.parent.remove(B._ghostBullets);
    if (B._ghostMissiles && B._ghostMissiles.parent) B._ghostMissiles.parent.remove(B._ghostMissiles);
    B._ghostBullets = null; B._ghostMissiles = null;
  }
  function applyHostWeaponVisuals(bullets, missiles) {
    if (B.role !== 'guest' || !THREE || !AC.Game || !AC.Game.scene) return;
    var scene = AC.Game.scene;
    /* 子弹统一为一次 LineSegments：每条两点，长度按速度向量约 32m 的曳光，颜色按 owner 分三色。 */
    if (!B._ghostBullets) {
      var bg = new THREE.BufferGeometry(); bg.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(840 * 3), 3)); bg.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(840 * 3), 3));
      var bm = new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.95, depthWrite: false });
      B._ghostBullets = new THREE.LineSegments(bg, bm); B._ghostBullets.frustumCulled = false; scene.add(B._ghostBullets);
    }
    var bgm = B._ghostBullets.geometry, bp = bgm.attributes.position.array, bc = bgm.attributes.color.array, vCount = 0;
    for (var i = 0; i < bullets.length && vCount < 840; i++) {
      var x = bullets[i]; var fl = Math.sqrt(x[3] * x[3] + x[4] * x[4] + x[5] * x[5]) || 1; var tl = 42;
      bp[vCount * 3] = x[0]; bp[vCount * 3 + 1] = x[1]; bp[vCount * 3 + 2] = x[2];
      bp[vCount * 3 + 3] = x[0] - x[3] / fl * tl; bp[vCount * 3 + 4] = x[1] - x[4] / fl * tl; bp[vCount * 3 + 5] = x[2] - x[5] / fl * tl;
      var col = x[6] === 2 ? [1.0, 0.45, 0.30] : (x[6] === 1 ? [0.55, 0.95, 1.0] : [1.0, 0.88, 0.45]);
      bc[vCount * 3] = col[0]; bc[vCount * 3 + 1] = col[1]; bc[vCount * 3 + 2] = col[2]; bc[vCount * 3 + 3] = col[0] * 0.55; bc[vCount * 3 + 4] = col[1] * 0.55; bc[vCount * 3 + 5] = col[2] * 0.55; vCount += 2;
    }
    bgm.setDrawRange(0, vCount); bgm.attributes.position.needsUpdate = true; bgm.attributes.color.needsUpdate = true; bsSetAttr(bgm, 'position', bp); bsSetAttr(bgm, 'color', bc);
    /* 导弹：每次快照重建少量锥体 + 尾迹线（最多 12 枚），可视即可。 */
    if (B._ghostMissiles) scene.remove(B._ghostMissiles);
    var mg = new THREE.Group(); var up = new THREE.Vector3(0, 1, 0);
    for (var j = 0; j < missiles.length && j < 12; j++) {
      var m = missiles[j]; var dir = new THREE.Vector3(m[3], m[4], m[5]).normalize();
      var cMat = new THREE.MeshBasicMaterial({ color: m[6] === 2 ? 0xff7a4a : 0xbfeeff });
      var cone = new THREE.Mesh(new THREE.ConeGeometry(1.6, 8, 6), cMat); cone.position.set(m[0], m[1], m[2]); cone.quaternion.setFromUnitVectors(up, dir); mg.add(cone);
      var tail = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(m[0], m[1], m[2]), new THREE.Vector3(m[0] - dir.x * 80, m[1] - dir.y * 80, m[2] - dir.z * 80)]), new THREE.LineBasicMaterial({ color: m[6] === 2 ? 0xffb17a : 0xaee8ff, transparent: true, opacity: 0.65 })); mg.add(tail);
    }
    if (mg.children.length) { B._ghostMissiles = mg; scene.add(mg); } else B._ghostMissiles = null;
  }
  function bsSetAttr(geom, name, arr) { if (geom.attributes[name]) geom.attributes[name].needsUpdate = true; }

  /* 第 153 轮：把房主近防炮最近发射的曳光弹以极短寿命 Line 同步到访客画面。 */
  function spawnGuestCiwsTracers(shots) {
    if (!Array.isArray(shots) || !THREE || !AC.Game || !AC.Game.scene) return;
    for (var i = 0; i < shots.length; i++) {
      var s = shots[i]; if (!s || s.id <= (B._lastCiwsSeq || 0)) continue; B._lastCiwsSeq = s.id;
      try {
        var len = 1400, g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.Float32BufferAttribute([s.x, s.y, s.z, s.x + s.ax * len, s.y + s.ay * len, s.z + s.az * len], 3));
        var m = new THREE.LineBasicMaterial({ color: 0xffe1a0, transparent: true, opacity: 0.8, depthWrite: false });
        var line = new THREE.Line(g, m); line.frustumCulled = false; AC.Game.scene.add(line);
        (function (ln, geo, mat) { setTimeout(function () { try { AC.Game.scene.remove(ln); geo.dispose(); mat.dispose(); } catch (e) {} }, 180); })(line, g, m);
      } catch (e) {}
    }
  }

  /* 第 151 轮：顶部计时与 PC Tab 积分板、全员结算表。 */
  function fmtClock(sec) { sec = Math.max(0, Math.floor(sec)); var m = Math.floor(sec / 60), s = sec % 60; return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s; }
  function updateThreatHud() {
    var el = document.getElementById('mpThreatWarn'); if (!el) return;
    if (!B.active) { el.style.display = 'none'; return; }
    var txt = B.incoming ? '导弹来袭！' : (B.locked ? '被敌方锁定' : '');
    if (!txt) { el.style.display = 'none'; return; }
    if (el.textContent !== txt) el.textContent = txt; el.style.display = 'block';
  }
  function ensureExtras() {
    var ui = document.getElementById('ui'); if (!ui) return;
    if (!document.getElementById('mpThreatWarn')) { var tw = document.createElement('div'); tw.id = 'mpThreatWarn'; tw.className = 'mp-threat-warn'; tw.style.display = 'none'; ui.appendChild(tw); }
    if (!document.getElementById('mpTopTimer')) { var d = document.createElement('div'); d.id = 'mpTopTimer'; d.className = 'mp-top-timer'; d.style.display = 'none'; ui.appendChild(d); }
    if (!document.getElementById('mpScoreboard')) { var s = document.createElement('div'); s.id = 'mpScoreboard'; s.className = 'mp-scoreboard hidden'; ui.appendChild(s); }
  }
  function updateTimerHud() {
    var el = document.getElementById('mpTopTimer'); if (!el) return; if (el.style.display === 'none') el.style.display = 'block';
    var S = sec(); var durs = (AC.MP && AC.MP.config && AC.MP.config.durations) || [5,10,15,'inf'];
    var di = (S && S.room && S.room.settings && S.room.settings.durationIndex) || 0; var dv = durs[di];
    var elapsed = B.matchTime || 0, label;
    if (dv !== 'inf' && Number(dv) > 0) label = '剩余时间  ' + fmtClock(Number(dv) * 60 - elapsed);
    else label = '已进行  ' + fmtClock(elapsed);
    if (el.textContent !== label) el.textContent = label;
  }
  function statOf(id) {
    var kills = (B.killsBy && B.killsBy[id] != null) ? B.killsBy[id] : 0;
    var deaths = (B.deathsBy && B.deathsBy[id] != null) ? B.deathsBy[id] : 0;
    var score = (B.scoreBy && B.scoreBy[id] != null) ? B.scoreBy[id] : 0;
    var time = (B.timeBy && B.timeBy[id] != null) ? B.timeBy[id] : 0;
    var lat = (B.lats && B.lats[id] != null) ? B.lats[id] : null;
    return { kills: Math.round(kills), deaths: Math.round(deaths), score: Math.round(score), time: Math.round(time), lat: lat };
  }
  function buildScoreTable() {
    var S = sec(); if (!S || !S.room || !S.room.players) return '';
    var rows = ['<table class="mp-menutable mp-scoretable"><thead><tr><th>玩家</th><th>阵营</th><th>击落</th><th>阵亡</th><th>得分</th><th>游玩时长</th><th>延迟</th></tr></thead><tbody>'];
    for (var i = 0; i < S.room.players.length; i++) {
      var p = S.room.players[i]; if (!p) continue; var st = statOf(p.id);
      var lat = p.id === 'host' ? '本机' : (st.lat == null ? '—' : Math.round(st.lat) + ' ms');
      rows.push('<tr><td>' + String(p.name || '飞行员').replace(/[&<>"]/g, '') + (p.id === S.selfId ? '（我）' : '') + '</td><td>' + (p.faction === 'B' ? 'B' : 'A') + '</td><td>' + st.kills + '</td><td>' + st.deaths + '</td><td>' + st.score + '</td><td>' + fmtClock(st.time) + '</td><td>' + lat + '</td></tr>');
    }
    rows.push('</tbody></table>'); return rows.join('');
  }
  function renderScoreboard() {
    ensureExtras(); var el = document.getElementById('mpScoreboard'); if (!el) return;
    if (!B.scoreboard) { el.classList.add('hidden'); return; }
    var html = '<div class="mp-sb-head">对局积分板</div>' + buildScoreTable();
    if (el._html !== html) { el.innerHTML = html; el._html = html; }
    el.classList.remove('hidden');
  }
  function hideScoreboard() { B.scoreboard = false; var el = document.getElementById('mpScoreboard'); if (el) el.classList.add('hidden'); }

  /* ---------------------------------------------------- 联机菜单（不暂停）/ 延迟 */
  function ensureMenu() {
    if (!document.getElementById('mpMatchMenu')) {
      var ui = document.getElementById('ui'); if (!ui) return;
      var el = document.createElement('section'); el.id = 'mpMatchMenu'; el.className = 'mp-match-menu hidden';
      el.innerHTML = '<div class="mp-menucard"><header><h2>联机菜单</h2><span class="mp-menu-sub">对局进行中，不暂停</span></header>' +
        '<div class="mp-menuinfo" id="mpMenuInfo"></div>' +
        '<div class="mp-menubtns"><button class="btn primary" id="mpMenuResume" type="button">继续战斗</button>' +
        '<button class="btn" id="mpMenuInvite" type="button">邀请玩家</button>' +
        '<button class="btn" id="mpMenuEnd" type="button">结束本局</button>' +
        '<button class="btn ghost" id="mpMenuLeave" type="button">离开房间</button></div></div>';
      ui.appendChild(el);
      el.addEventListener('click', function (e) { if (e.target === el) toggleMenu(false); });
      document.getElementById('mpMenuResume').addEventListener('click', function () { toggleMenu(false); });
      document.getElementById('mpMenuInvite').addEventListener('click', function () {
        if (B.role !== 'host' || !B.active) return;
        toggleMenu(false, true);   /* 局内邀请需要鼠标点击复制，关闭菜单时绝不能重新锁定鼠标 */
        if (AC.MP && AC.MP.openMatchInvite) AC.MP.openMatchInvite();
      });
      document.getElementById('mpMenuEnd').addEventListener('click', function () {
        if (B.role !== 'host' || !B.active) return;
        if (typeof window.confirm === 'function' && !window.confirm('确定结束本局？所有玩家将进入结算。')) return;
        toggleMenu(false); hostEndMatch();
      });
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
  /* 第 151 轮：任何联机覆盖菜单或邀请弹窗打开时，原版 Player 的鼠标、键盘、滚轮输入全部隔离；
     后台模拟继续（Game 仍 playing），关闭覆盖层后恢复。 */
  function isInputBlocked() {
    if (!B.active) return false;
    var mm = document.getElementById('mpMatchMenu'); if (mm && !mm.classList.contains('hidden')) return true;
    var md = document.getElementById('mpModal'); if (md && !md.classList.contains('hidden')) return true;
    return false;
  }
  function clearPlayerInput() {
    var P = AC.Player; if (!P) return;
    P.stickX = 0; P.stickY = 0;
    if (P.input) { P.input.fire = false; P.input.missileFire = false; P.input.flare = false; P.input.burner = false; P.input.rearView = false; P.input.throttleUp = false; P.input.throttleDown = false; }
    if (P.keys) P.keys = Object.create(null);
  }

  window.addEventListener('keydown', function (e) {
    if (!B.active) return;
    if (e.code === 'Tab') { if (!isInputBlocked()) { e.preventDefault(); B.scoreboard = true; renderScoreboard(); } return; }
    if (e.code === 'KeyV' && !isInputBlocked() && AC.Player && AC.Player.input) AC.Player.input.rearView = true;
    if (e.code === 'KeyX' && !isInputBlocked() && AC.Player && AC.Player.input) AC.Player.input.flare = true;
    if (e.key === 'Escape' || e.code === 'Escape') {
      e.preventDefault(); e.stopImmediatePropagation();
      if (Date.now() < (B._escGuardUntil || 0)) return;   /* 同一次 Esc 已由 pointerlockchange 打开菜单，避免又关掉 */
      toggleMenu(!B.menuOpen);
    }
  }, true);

  function onPointerLockLost() {
    if (!B.active) return;
    B._escGuardUntil = Date.now() + 480;
    if (!B.menuOpen) toggleMenu(true);
  }
  window.addEventListener('keyup', function (e) { if (e.code === 'Tab') hideScoreboard(); }, true);
  window.addEventListener('blur', function () { if (B.active) hideScoreboard(); });
  function toggleMenu(on, keepUnlocked) {
    if (!B.active) return;
    B.menuOpen = !!on; ensureMenu();
    var el = document.getElementById('mpMatchMenu'); if (!el) return;
    el.classList.toggle('hidden', !B.menuOpen);
    if (B.menuOpen) { clearPlayerInput(); fillMenu(); }
    else if (!keepUnlocked && AC.Player && AC.Player.requestLock && !(AC.Touch && AC.Touch.isActive())) { try { AC.Player.requestLock(); } catch (e) {} }
  }
  function fillMenu() {
    var info = document.getElementById('mpMenuInfo'); if (!info) return;
    var S = sec(); if (!S) return;
    var rows = ['<p class="mp-menu-count">当前房间：' + S.room.players.length + ' 名玩家，原版游戏，按 Esc / 暂停键开菜单不暂停，当前 ' + (B.period === 'night' ? '夜间' : '日间') + '</p>'];
    rows.push('<table class="mp-menutable"><thead><tr><th>玩家</th><th>阵营</th><th>延迟</th></tr></thead><tbody>');
    for (var i = 0; i < S.room.players.length; i++) {
      var p = S.room.players[i];
      var lat = (B.lats && B.lats[p.id] != null) ? (p.id === 'host' ? '本机' : Math.round(B.lats[p.id]) + ' ms') : '测量中…';
      rows.push('<tr><td>' + String(p.name || '飞行员').replace(/[&<>"]/g, '') + (p.id === S.selfId ? '（我）' : '') + '</td><td>' + (p.faction === 'B' ? 'B' : 'A') + '</td><td>' + lat + '</td></tr>');
    }
    rows.push('</tbody></table>');
    info.innerHTML = rows.join('');
    var endBtn = document.getElementById('mpMenuEnd'); if (endBtn) endBtn.style.display = B.role === 'host' ? '' : 'none';
    var invBtn = document.getElementById('mpMenuInvite'); if (invBtn) invBtn.style.display = B.role === 'host' ? '' : 'none';
  }
  function setupMenuState() {
    B.menuOpen = false; B.lats = { host: 0 }; B.rtt = {}; B.pingAcc = 0; B.pingSent = 0; B.supplyArmed = false; B.supplyWarned = false; B.killsBy = { host: 0 }; B.myKills = 0; B.spawnPlaced = false; B.avatars = {}; B.names = {}; B.timeBy = { host: 0 }; B.myTime = 0; B._lastWall = 0; B._lastNetHp = null; B.deathsBy = { host: 0 }; B.myDeaths = 0; B.scoreBy = { host: 0 }; B.myScore = 0; B._escGuardUntil = 0; B.matchTime = 0; B.scoreboard = false; B.aiRespawnAt = {}; B.ciws = null; B._ciwsShots = []; B._ciwsSeq = 0; B._lastCiwsSeq = 0; B.locked = false; B.incoming = false; B._ghostBullets = null; B._ghostMissiles = null; B._threatBy = {}; B.pidIdentity = {}; B.records = {}; B._idRestored = {}; B.pidFaction = {};
    ensureMenu(); ensureExtras(); var m = document.getElementById('mpMatchMenu'); if (m) m.classList.add('hidden'); var sb0 = document.getElementById('mpScoreboard'); if (sb0) sb0.classList.add('hidden'); var tm0 = document.getElementById('mpTopTimer'); if (tm0) { tm0.textContent = ''; tm0.style.display = 'block'; }
    var tp = document.getElementById('tcPause'); if (tp && !tp._mpOld) { tp._mpOld = tp.textContent; tp.textContent = '☰ 菜单'; }
  }

  function startHost() {
    if (B.active) return false;
    var S = sec(); if (!S) return false;
    if (AC.MP.canStartBattle && !AC.MP.canStartBattle()) return false;
    document.body.classList.add('mp-battle-on');
    B.active = true; B.role = 'host'; B.selfId = 'host'; B.hostId = 'host'; B.period = (S.room.settings.period === 'night') ? 'night' : 'day'; B.remotes = {}; B.sendAcc = 0; B.error = ''; setupMenuState();
    try { S.matchActive = true; } catch (e0) {}
    var room = document.getElementById('mpRoom'); if (room) room.classList.add('hidden');
    AC.Game._mpBattle = B;
    setupHostHandlers();
    try {
      AC.Game.startGame(B.period === 'night' ? 'night' : 'day', 'coast');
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
    document.body.classList.add('mp-battle-on');
    B.active = true; B.role = 'guest'; B.selfId = S.selfId || ''; B.hostId = 'host'; B.period = (msg && msg.period === 'night') ? 'night' : 'day'; B.remotes = {}; B.sendAcc = 0; B.error = ''; setupMenuState();
    try { S.matchActive = true; } catch (e0) {}
    var room = document.getElementById('mpRoom'); if (room) room.classList.add('hidden');
    AC.Game._mpBattle = B;
    setupGuestHandlers();
    try { AC.Game.startGame(B.period === 'night' ? 'night' : 'day', 'coast'); } catch (e) { B.error = 'startGuest: ' + e.message; B.active = false; AC.Game._mpBattle = null; if (room) room.classList.remove('hidden'); return false; }
    return true;
  }

  /* 第 141 轮：房主结束本局 → 原版对局结束，各端显示简化个人结算并调用 reportMp（只报累计击落+时长）。 */
  function hostEndMatch() {
    if (!B.active || B.role !== 'host') return;
    var S = sec(); hostSendSnapshot(); if (S && AC.MP && AC.MP._sendToPeer) for (var pid in S.links) if (Object.prototype.hasOwnProperty.call(S.links, pid)) AC.MP._sendToPeer(pid, { t: 'mp-end', times: B.timeBy, killsBy: B.killsBy, deathsBy: B.deathsBy, scores: B.scoreBy });
    finishMatchLocal('房主结束了本局');
  }
  function finishMatchLocal(reason) {
    if (!B.active) return;
    var kills = (B.role === 'guest') ? (B.myKills || 0) : ((AC.Game && AC.Game.kills) || 0);
    var time = Math.round(B.role === 'guest' ? (B.myTime || 0) : (B.timeBy.host || 0));
    var deaths = (B.role === 'guest') ? (B.myDeaths || 0) : (B.deathsBy.host || 0);
    var score = (B.role === 'guest') ? (B.myScore || 0) : (B.scoreBy.host || 0);
    try { if (AC.Toy && AC.Toy.reportMp) AC.Toy.reportMp({ kills: kills, time: time }); } catch (e) {}
    B.active = false; B.menuOpen = false; B.scoreboard = false;
    var sb0 = document.getElementById('mpScoreboard'); if (sb0) sb0.classList.add('hidden');
    var tm0f = document.getElementById('mpTopTimer'); if (tm0f) tm0f.style.display = 'none'; var tw0f = document.getElementById('mpThreatWarn'); if (tw0f) tw0f.style.display = 'none'; clearHostWeaponVisuals();
    if (AC.MP.Tags) AC.MP.Tags.clear();
    if (AC.Audio && AC.Audio.stopEngine) AC.Audio.stopEngine();
    if (AC.Game && AC.Game.setState) AC.Game.setState('mp_result');   /* 冻结原版循环：倒计时、AI、飞机全部停在结算瞬间 */
    var menu = document.getElementById('mpMatchMenu'); if (menu) menu.classList.add('hidden');
    var rp = document.getElementById('mpRespawn'); if (rp) rp.style.display = 'none';
    var res = document.getElementById('mpEndResult');
    if (!res) {
      res = document.createElement('section'); res.id = 'mpEndResult'; res.className = 'mp-result';
      var ui = document.getElementById('ui'); if (ui) ui.appendChild(res);
      res.innerHTML = '<div class="mp-result-card"><h1>战斗结束</h1><div class="mp-result-sub" id="mpEndSub"></div><div class="mp-result-stats"><div class="mp-rrow"><span>本局得分</span><b id="mpEndScore">0</b></div><div class="mp-rrow"><span>本局击落</span><b id="mpEndKills">0 架</b></div><div class="mp-rrow"><span>本局阵亡</span><b id="mpEndDeaths">0 次</b></div><div class="mp-rrow"><span>本局游玩时长</span><b id="mpEndTime">0:00</b></div></div><p class="mp-result-note">联机得分不计入排行榜；累计击落与飞行时长已通过 reportMp 尝试计入累计榜。访客命中经房主结算，访客击落由房主计入并随快照下发。</p><div class="mp-result-table" id="mpResultTable"></div><div class="mp-result-btns"><button class="btn primary" id="mpEndReturn" type="button">返回大厅</button></div></div>';
      document.getElementById('mpEndReturn').addEventListener('click', function () { res.classList.add('hidden'); leaveOriginalToRoom(''); });
    }
    res.classList.remove('hidden');
    document.getElementById('mpEndSub').textContent = reason || '';
    document.getElementById('mpEndScore').textContent = String(score);
    document.getElementById('mpEndKills').textContent = kills + ' 架';
    document.getElementById('mpEndDeaths').textContent = deaths + ' 次';
    var rt = document.getElementById('mpResultTable'); if (rt) rt.innerHTML = buildScoreTable();
    var m = Math.floor(time / 60), secs = time % 60;
    document.getElementById('mpEndTime').textContent = m + ':' + (secs < 10 ? '0' : '') + secs;
  }
  function onEndMessage(m) {
    if (!B.active) return;
    if (m && m.times) { B.timeBy = m.times; if (m.times[B.selfId] != null) B.myTime = m.times[B.selfId]; }
    if (m && m.killsBy) B.killsBy = m.killsBy;
    if (m && m.deathsBy) B.deathsBy = m.deathsBy;
    if (m && m.scores) B.scoreBy = m.scores;
    if (m && m.killsBy && m.killsBy[B.selfId] != null) B.myKills = m.killsBy[B.selfId];
    if (m && m.deathsBy && m.deathsBy[B.selfId] != null) B.myDeaths = m.deathsBy[B.selfId];
    if (m && m.scores && m.scores[B.selfId] != null) B.myScore = m.scores[B.selfId];
    finishMatchLocal('房主结束了本局');
  }

  /* 第 139 轮：本机（玩家）被房主权威判定击落或自己坠毁后的 5 秒倒计时自动复活。 */
  function startRespawn() {
    if (B.respawning) return;
    B.respawning = true; B.respawnEnd = Date.now() + 5000;
    var el = document.getElementById('mpRespawn');
    if (!el) { var ui = document.getElementById('ui'); el = document.createElement('div'); el.id = 'mpRespawn'; if (ui) ui.appendChild(el); }
    el.style.display = 'flex';
    updateRespawn();
  }
  function updateRespawn() {
    var el = document.getElementById('mpRespawn'); if (!el) return;
    var left = Math.max(0, B.respawnEnd - Date.now());
    var n = Math.ceil(left / 1000);
    el.innerHTML = '<div class="mp-rs-inner"><div class="mp-rs-title">已被击落，等待重新出击</div><div class="mp-rs-num">' + n + '</div><div class="mp-rs-sub">自动复活，5 秒倒计时</div></div>';
    if (left <= 0) respawnLocal();
  }
  function respawnLocal() {
    if (!B.respawning) return;
    B.respawning = false; B.rev++; B.respawnGrace = Date.now() + 1800; B._lastNetHp = null; B.supplyArmed = false; B.supplyWarned = false;
    var el = document.getElementById('mpRespawn'); if (el) { el.style.display = 'none'; el.innerHTML = ''; }
    try {
      if (AC.Player && AC.Player.reset) AC.Player.reset();
      if (AC.Player) placeLocalSpawn();
      if (AC.Game) { AC.Game._pullArmed = false; if (AC.Game.setBlackout) AC.Game.setBlackout(false); AC.Game.setState('playing'); }
      if (AC.Audio && AC.Audio.resume) AC.Audio.resume();
    } catch (e) { B.error = 'respawn: ' + e.message; }
  }
  function onLocalDeath() { if (B.role === 'host') B.deathsBy.host = (B.deathsBy.host || 0) + 1; startRespawn(); }
  function onDeathTimer() { if (!B.respawning) startRespawn(); }

  /* 第 142 轮：海岸线地图上两个阵营的出生点各自有一个补给圈。
     半径 3600m，小于原版近防炮射程 5200m；比原单圈 2200m 大，但两个出生点之间不重叠。
     规则仍是：初始在区内不补给，飞出本阵营补给圈再飞回才补给。 */
  var SUPPLY_RADIUS = 3600;
  var FACTION_SPAWNS = { A: { x: -2300, y: 1300, z: -6000 }, B: { x: 2200, y: 1000, z: 5000 } };
  function myTeam() { return playerFaction(sec(), B.selfId) === 'B' ? 'B' : 'A'; }
  function updateSupplyZone() {
    var P = AC.Player; if (!P) return;
    var zone = FACTION_SPAWNS[myTeam()];
    var dx = P.pos.x - zone.x, dz = P.pos.z - zone.z;
    var inside = (dx * dx + dz * dz) <= SUPPLY_RADIUS * SUPPLY_RADIUS;
    if (!inside) {
      B.supplyArmed = true;
      if (!B.supplyWarned) { B.supplyWarned = true; if (AC.Game && AC.Game.toast) AC.Game.toast('已离开补给区', '返回本阵营出生点附近即可补给', 2000, 'warn'); }
      return;
    }
    if (!B.supplyArmed) return;
    B.supplyArmed = false; B.supplyWarned = false;
    var CFG = AC.CFG;
    P.health = CFG.player.maxHealth;
    P.missileCount = CFG.player.missile.count;
    P.flareCount = CFG.player.flare.max;
    P.energy = CFG.player.energy.max;
    P.heat = 0; P.overheated = false;
    if (B.role === 'guest') { var _Ss = sec(); if (_Ss && _Ss.hostLink && _Ss.hostLink.fast && _Ss.hostLink.fast.readyState === 'open') { try { _Ss.hostLink.fast.send(JSON.stringify({ t: 'mpsupply' })); } catch (e) {} } }
    if (AC.Audio && AC.Audio.uiConfirm) AC.Audio.uiConfirm();
    if (AC.Game && AC.Game.toast) AC.Game.toast('补给完成', '机体修复 弹药已满', 1600, 'info');
  }
  /* 把本机原版 Player 放到本阵营出生点并朝向地图中央；只在联机地图使用。 */
  function placeLocalSpawn() {
    var P = AC.Player; if (!P) return;
    var sp = FACTION_SPAWNS[myTeam()];
    var gy = (AC.World && AC.World.groundHeightAt) ? AC.World.groundHeightAt(sp.x, sp.z) : 0;
    P.pos.set(sp.x, Math.max(sp.y, gy + 950), sp.z);
    var yaw = Math.atan2(-(0 - sp.x), -(0 - sp.z));
    P.quat.setFromEuler(new THREE.Euler(0.03, yaw, 0, 'YXZ'));
    P.forward.set(0, 0, -1).applyQuaternion(P.quat);
    P.right.set(1, 0, 0).applyQuaternion(P.quat);
    P.up.set(0, 1, 0).applyQuaternion(P.quat);
    P.velDir.copy(P.forward); P.burnUp.copy(P.forward).negate();
    P.speed = 240; P.throttle = 0.68;
  }

  /* 第 152 轮：房主权威近防炮。双方各 2 座，射程沿用原版 5200m；对进入射程的敌方玩家代理/原版 AI 发射原版 Projectiles 曳光弹（owner ally/enemy），
     命中/伤害仍走原版 Projectile -> Aircraft.applyDamage/Player.applyDamage 链路。当前只做战斗判定，B 方炮位借用舰船位置；不做可摧毁状态。 */
  var CIWS_RANGE = 5200, AGUN = { speed: 1800, life: 3.2, spread: 0.5, damage: 4.0 }, CIWS_CD = 0.05, CIWS_TRACERS = 4;
  function syncCiwsConfig() { try { var C = (AC.CFG.sea && AC.CFG.sea.ciws) || {}; if (C.range) CIWS_RANGE = C.range; if (C.spread !== undefined) AGUN.spread = C.spread; if (C.cooldown) CIWS_CD = C.cooldown; if (C.tracers) CIWS_TRACERS = C.tracers; } catch (e) {} }
  function initCiws() {
    if (B.role !== 'host' || B.ciws) return;
    syncCiwsConfig();
    var G = AC.World && AC.World.groundHeightAt ? AC.World : null;
    var a1 = G ? G.groundHeightAt(-3000, -6300) : 0, a2 = G ? G.groundHeightAt(-1600, -6300) : 0;
    B.ciws = [ { team: 'A', x: -3000, y: Math.max(20, a1 + 16), z: -6300, cd: 1.2 }, { team: 'A', x: -1600, y: Math.max(20, a2 + 16), z: -6300, cd: 1.55 },
      { team: 'B', x: 2200, y: 34, z: 5000, cd: 1.3 }, { team: 'B', x: 1020, y: 27, z: 5280, cd: 1.6 } ];
  }
  function targetState(t) {
    if (!t) return null;
    if (t === AC.Player) { if (!t.alive) return null; return { x: t.pos.x, y: t.pos.y, z: t.pos.z, vx: t.forward.x * (t.speed || 0), vy: t.forward.y * (t.speed || 0), vz: t.forward.z * (t.speed || 0) }; }
    if (t.alive === false || t.dying || t.removeMe) return null;
    return { x: t.x, y: t.y, z: t.z, vx: (t.dir ? t.dir.x : 0) * (t.speed || 0), vy: (t.dir ? t.dir.y : 0) * (t.speed || 0), vz: (t.dir ? t.dir.z : 0) * (t.speed || 0) };
  }
  function updateCiws(dt) {
    if (B.role !== 'host' || !B.ciws || !AC.Projectiles || !AC.Projectiles.enemyFire) return;
    var S = sec(); if (!S || !S.room || !S.room.settings) return; if (AC.Game.state !== 'playing' && AC.Game.state !== 'dying') return;
    var hostTeam = playerFaction(S, 'host') === 'B' ? 'B' : 'A', G = AC.Game; var r2 = CIWS_RANGE * CIWS_RANGE;
    for (var i = 0; i < B.ciws.length; i++) {
      var c = B.ciws[i]; c.cd -= dt; if (c.cd > 0) continue;
      var list = c.team === hostTeam ? G.enemies : ([AC.Player].concat(G.allies || []));
      var best = null, bestD = r2;
      for (var k = 0; k < list.length; k++) {
        var ts = targetState(list[k]); if (!ts) continue;
        var dx = ts.x - c.x, dy = ts.y - c.y, dz = ts.z - c.z, d2 = dx * dx + dy * dy + dz * dz;
        if (d2 <= bestD && d2 > 100) { bestD = d2; best = ts; }
      }
      if (!best) continue;
      var dist = Math.sqrt(bestD), lead = dist / AGUN.speed * 0.85;
      var ax = best.x + best.vx * lead - c.x, ay = best.y + best.vy * lead - c.y, az = best.z + best.vz * lead - c.z;
      var al = Math.sqrt(ax * ax + ay * ay + az * az) || 1; ax /= al; ay /= al; az /= al;
      try { for (var _shot = 0; _shot < CIWS_TRACERS; _shot++) AC.Projectiles.enemyFire({ x: c.x, y: c.y, z: c.z }, { x: ax, y: ay, z: az }, AGUN, { owner: c.team === hostTeam ? 'ally' : 'enemy' }); } catch (e) {}
      B._ciwsShots.push({ id: ++B._ciwsSeq, x: c.x, y: c.y, z: c.z, ax: ax, ay: ay, az: az }); if (B._ciwsShots.length > 12) B._ciwsShots.shift();
      try { if (AC.Audio && AC.Audio.ciwsPass) AC.Audio.ciwsPass(Math.sqrt(bestD), 0); } catch (e2) {}
      c.cd = CIWS_CD;
    }
  }

  /* 第 152 轮：AI 被击毁后 20 到 30 秒补充一架（按原房间 A/B 数量维持），避免 AI 越打越少直至全灭。 */
  function updateAiRespawn(S) {
    if (B.role !== 'host' || !B.aiSpawned || !AC.Game) return;
    var G = AC.Game, hostTeam = playerFaction(S, 'host') === 'B' ? 'B' : 'A';
    var st = S.room.settings || {}; var wants = { A: Math.max(0, Math.min(16, st.aiA | 0)), B: Math.max(0, Math.min(16, st.aiB | 0)) };
    var countTeam = function (team) {
      var list = team === hostTeam ? G.allies : G.enemies; if (!list) return 0; var n = 0;
      for (var i = 0; i < list.length; i++) { var e = list[i]; if (!e || e.mpProxy || e._mpTeam !== team) continue; if (e.alive === false || e.dying || e.removeMe) continue; n++; }
      return n;
    };
    var now = Date.now();
    var teams = ['A', 'B'];
    for (var ti = 0; ti < teams.length; ti++) {
      var team = teams[ti], want = wants[team], have = countTeam(team);
      if (have >= want) { B.aiRespawnAt[team] = 0; continue; }
      if (!B.aiRespawnAt[team]) { B.aiRespawnAt[team] = now + 20000 + Math.floor(Math.random() * 10001); continue; }
      if (now < B.aiRespawnAt[team]) continue;
      var a = null;
      try { a = (team === hostTeam) ? G.spawnAlly('wingman') : G.spawnEnemy((have % 2 === 0) ? 'scout' : 'fighter'); } catch (e) { a = null; }
      if (a) a._mpTeam = team;
      B.aiRespawnAt[team] = 0;
    }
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
    B.aiRespawnAt = { A: 0, B: 0 };
  }

  /* 第 145 轮：所有远程代理的可视位置/姿态做指数插值（略延迟换平滑）；权威 .x/.y/.z 与 .dir 仍为目标值供房主判定。 */
  function smoothProxies(dt) {
    var kp = 1 - Math.exp(-Math.min(0.1, dt) * 14);
    var kq = 1 - Math.exp(-Math.min(0.1, dt) * 16);
    for (var id in B.proxies) if (Object.prototype.hasOwnProperty.call(B.proxies, id)) {
      var a = B.proxies[id]; if (!a || !a.mesh || !a._netInit) continue;
      var dx = a.x - a.mesh.position.x, dy = a.y - a.mesh.position.y, dz = a.z - a.mesh.position.z;
      if (dx * dx + dy * dy + dz * dz > 250000) { a.mesh.position.set(a.x, a.y, a.z); }
      else { a.mesh.position.x += dx * kp; a.mesh.position.y += dy * kp; a.mesh.position.z += dz * kp; }
      if (a._netTargetQ) a.mesh.quaternion.slerp(a._netTargetQ, kq);
    }
  }

  /* 由原版 Game.update 在玩家/座舱刷新之后调用（只在 _mpBattle 激活时）。 */
  function update(dt) {
    if (!B.active) return;
    var S = sec(); if (!S) return;
    /* 第 146 轮：房主权威实际游玩时长（墙钟，菜单覆盖不暂停仍累计；断开后不再累计，已累计值保留）。 */
    var _nowMs = Date.now(); if (!B._lastWall) B._lastWall = _nowMs;
    var _wall = Math.max(0, Math.min(0.25, (_nowMs - B._lastWall) / 1000)); B._lastWall = _nowMs;
    if (B.role === 'host') {
      B.matchTime = (B.matchTime || 0) + _wall;
      B.timeBy.host = (B.timeBy.host || 0) + _wall;
      for (var _tid in S.links) if (Object.prototype.hasOwnProperty.call(S.links, _tid)) B.timeBy[_tid] = (B.timeBy[_tid] || 0) + _wall;
      var _durs = (AC.MP && AC.MP.config && AC.MP.config.durations) || [5,10,15,'inf'];
      var _di = (S.room && S.room.settings && S.room.settings.durationIndex) || 0; var _dv = _durs[_di];
      if (_dv !== 'inf' && Number(_dv) > 0 && B.matchTime >= Number(_dv) * 60) { hostEndMatch(); return; }
    }
    if (!B.spawnPlaced && AC.Game && AC.Game.state === 'playing' && AC.Player) { B.spawnPlaced = true; placeLocalSpawn(); }
    if (B.respawning) updateRespawn(); else updateSupplyZone();
    if (B.role === 'host' && !B.aiSpawned && AC.Game && AC.Game.state === 'playing') spawnAiFromSettings(S);
    if (B.role === 'host') { initCiws(); }
    if (B.role === 'host' && B.aiSpawned) updateAiRespawn(S);
    if (B.role === 'host') updateCiws(dt);
    // 更新远端代理
    for (var id in B.remotes) if (Object.prototype.hasOwnProperty.call(B.remotes, id)) updateProxy(id, B.remotes[id], playerFaction(S, id));
    smoothProxies(dt);
    if (B.role === 'host') {
      for (var _did in B.proxies) if (Object.prototype.hasOwnProperty.call(B.proxies, _did) && _did.indexOf('npc_') !== 0) {
        var _da = B.proxies[_did]; if (!_da) continue;
        var _deadNow = (_da.health <= 0 || _da.dying || _da.alive === false);
        if (_deadNow && !_da._netDead) { _da._netDead = true; B.deathsBy[_did] = (B.deathsBy[_did] || 0) + 1; }
        else if (!_deadNow && _da._netDead) { _da._netDead = false; }
      }
    }
    if (AC.MP.Tags) AC.MP.Tags.update(dt);
    B.sendAcc += dt;
    if (B.sendAcc >= 1 / 15) {
      B.sendAcc = 0;
      B.sent = (B.sent || 0) + 1;
      if (B.role === 'host') hostSendSnapshot();
      else if (S.hostLink && S.hostLink.fast && S.hostLink.fast.readyState === 'open') {
        try { S.hostLink.fast.send(JSON.stringify({ t: 'mpp', st: playerState(), rv: B.rev, av: myAvatarUrl(), nm: myNickName(), idk: myIdentity() })); } catch (e) {}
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
    updateTimerHud(); updateThreatHud();
    if (B.scoreboard) renderScoreboard();
    if (B.menuOpen) fillMenu();
  }

  /* 给原版 Game 的钩子用：原版暂停/死亡/回大厅在联机时的行为后续再细化。 */
  function isActive() { return !!B.active; }
  B.update = update;   // 原版 Game._mpBattle = B 时能调用此方法
  B.onLocalDeath = onLocalDeath; B.onDeathTimer = onDeathTimer; B.onPointerLockLost = onPointerLockLost;
  AC.MP.Battle = {
    isActive: isActive, state: state, startHost: startHost, startGuest: startGuest,
    update: update, leaveToRoom: leaveOriginalToRoom, onLocalDeath: onLocalDeath, onDeathTimer: onDeathTimer, onEndMessage: onEndMessage, onGuestLeft: onGuestLeft, onMidGuest: onMidGuest, onPointerLockLost: onPointerLockLost, isInputBlocked: isInputBlocked
  };
})(window.AC = window.AC || {});
