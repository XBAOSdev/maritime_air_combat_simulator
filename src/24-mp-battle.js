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
    remotes: {}, proxies: {}, sendAcc: 0, seq: 0, hostId: 'host', error: '', menuOpen: false, lats: { host: 0 }, rtt: {}, pingAcc: 0, pingSent: 0, aiSpawned: false, respawning: false, respawnEnd: 0, rev: 0, respawnGrace: 0, remoteRev: {}, supplyArmed: false, supplyWarned: false, killsBy: { host: 0 }, myKills: 0, avatars: {}, names: {}, timeBy: { host: 0 }, myTime: 0, _lastWall: 0, deathsBy: { host: 0 }, myDeaths: 0, scoreBy: { host: 0 }, myScore: 0, _escGuardUntil: 0, matchTime: 0, scoreboard: false, aiRespawnAt: {}, ciws: null, supplyZones: [{ x: -2300, z: -6000 }, { x: 2200, z: 5000 }], supplyRadius: 3600, _ciwsShots: [], _ciwsSeq: 0, _lastCiwsSeq: 0, locked: false, incoming: false, _ghostBullets: null, _ghostMissiles: null, _threatBy: {}, remoteShots: {}, _playerThreats: {}, pidIdentity: {}, records: {}, _idRestored: {}, pidFaction: {}
  };
  function state() { return B; }
  function sec() { return AC.MP && AC.MP.state ? AC.MP.state() : null; }
  function playerState() {
    var P = AC.Player; if (!P) return null;
    return [r2(P.pos.x), r2(P.pos.y), r2(P.pos.z), r3(P.quat.x), r3(P.quat.y), r3(P.quat.z), r3(P.quat.w), r1(P.speed), Math.round(P.health), P.alive ? 1 : 0, r1(P.vx || 0), r1(P.vy || 0), r1(P.vz || 0)];
  }
  function r1(v) { return Math.round(v * 10) / 10; }
  function r2(v) { return Math.round(v * 100) / 100; }
  function r3(v) { return Math.round(v * 1000) / 1000; }
  function parseState(a) { return { x: a[0], y: a[1], z: a[2], q: [a[3], a[4], a[5], a[6]], speed: a[7], hp: a[8], alive: !!a[9], vx: Number(a[10]) || 0, vy: Number(a[11]) || 0, vz: Number(a[12]) || 0 }; }
  function playerFaction(S, id) {
    if (!S || !S.room || !S.room.players) return 'A';
    for (var i = 0; i < S.room.players.length; i++) if (S.room.players[i].id === id) return S.room.players[i].faction === 'B' ? 'B' : 'A';
    return 'A';
  }
  function playerTargetId(t) {
    if (!t) return '';
    if (t === AC.Player) return 'host';
    var id = t.mpId || '';
    if (!id || id.indexOf('npc_') === 0) return '';
    return id;
  }
  function collectPlayerThreatInfo() {
    var out = { lockId: '', mslIds: [] };
    try {
      if (!AC.Player || !AC.Player.alive || AC.Player.dying) return out;
      if (AC.Player.locked && AC.Player.lockTarget) { var lid = playerTargetId(AC.Player.lockTarget); if (lid && lid !== B.selfId) out.lockId = lid; }
      if (AC.Projectiles && AC.Projectiles.missiles) for (var i = 0; i < AC.Projectiles.missiles.length; i++) { var m = AC.Projectiles.missiles[i]; if (!m.active || m.owner !== 'player') continue; var tid = playerTargetId(m.target); if (tid && tid !== B.selfId) out.mslIds.push(tid); }
    } catch (e) {}
    return out;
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
    /* 第 186 轮：同步完整姿态四元数（含滚转），不再把 roll 清零后 _syncOrientation，否则对方做滚转时总被看成平飞。 */
    var _qs = st.q || [0, 0, 0, 1];
    var _qi = new THREE.Quaternion(_qs[0], _qs[1], _qs[2], _qs[3]);
    if (_qi.lengthSq() < 1e-8) _qi.set(0, 0, 0, 1); else _qi.normalize();
    a.dir.set(0, 0, -1).applyQuaternion(_qi);
    a.roll = 0; a._latTarget = 0;
    if (!a._netTargetQ) a._netTargetQ = new THREE.Quaternion();
    if (a._lastNetQ) { var _ndot = Math.max(-1, Math.min(1, Math.abs(a._lastNetQ.dot(_qi)))); var _nang = 2 * Math.acos(_ndot); a.angularActivity = Math.max(0, Math.min(2.4, _nang * 15 * 0.45)); } else a.angularActivity = 0;
    if (!a._lastNetQ) a._lastNetQ = _qi.clone(); else a._lastNetQ.copy(_qi);
    a._netTargetQ.copy(_qi);
    if (a._quat) a._quat.copy(_qi);
    if (!a._netInit) { a._netInit = true; a.mesh.position.set(st.x, st.y, st.z); a.mesh.quaternion.copy(_qi); }
    /* 之后由 smoothProxies 的 slerp 把当前网格姿态平滑到新目标，避免 15Hz 卡顿。 */
    a.speed = st.speed;
    if (B.role === 'host') {
      /* 房主权威：死亡由原版 applyDamage 或访客上报的 alive=false（坠毁/主动死亡）共同决定；活着时血量仍以房主结算为准。 */
      if (st.alive === false && a.mpId && a.mpId.indexOf('npc_') !== 0) { a.alive = false; a.health = 0; a.dying = true; a.mesh.visible = false; }
      else if (a.health > 0 && !a.dying && a.alive !== false) { a.mesh.visible = true; a._mpEverAlive = true; }
      else { a.mesh.visible = false; }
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
    if (!id) return;
    if (B._playerThreats) delete B._playerThreats[id];
    if (B.remoteShots) delete B.remoteShots[id];
    if (B.role === 'host' && B._feedJoined && B._feedJoined[id]) { var _lp = feedPlayer(id); feedPush({ k: 'leave', pn: _lp.n, pt: _lp.t }); }
    var idk = B.pidIdentity[id];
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
  /* 第 175 轮：房主权威战况事件；只负责记录并广播，AC.MP.Feed 负责显示。 */
  function feedPush(ev) {
    if (B.role !== 'host' || !ev) return;
    ev.id = ++B.feedSeq; B.feedRecent.push(ev); if (B.feedRecent.length > 30) B.feedRecent.shift();
    if (AC.MP && AC.MP.Feed) AC.MP.Feed.add(ev);
  }
  function feedPlayer(id) {
    var S = sec(); var nm = (B.names && B.names[id]) || '';
    if (!nm && S && S.room && S.room.players) for (var i = 0; i < S.room.players.length; i++) if (S.room.players[i].id === id) { nm = S.room.players[i].name; break; }
    return { n: nm || (id === 'host' ? '主机' : '飞行员'), t: playerFaction(S, id) };
  }
  function feedAi(a, team) { return { n: (a && a._mpAiName) || 'AI', t: team || (a && a._mpTeam) || 'A' }; }
  function feedAiByUid(uid) {
    var G = AC.Game, all = G ? (G.allies || []).concat(G.enemies || []) : [];
    for (var i = 0; i < all.length; i++) if (all[i] && all[i].uid === uid && !all[i].mpProxy) return feedAi(all[i]);
    return { n: 'AI', t: 'A' };
  }
  function feedActorFromId(id) {
    if (id === 'host') return feedPlayer('host');
    if (String(id).indexOf('npc_') === 0) return feedAiByUid(Number(String(id).slice(4)));
    var pa = B.proxies[id]; if (pa && pa._mpAiName) return feedAi(pa);
    if (pa) return feedPlayer(id);
    return feedPlayer(id);
  }
  function actorKeyOf(info) { return (info && info.t || '') + '|' + (info && info.n || ''); }
  /* 房主权威伤害贡献记录：同一目标的每次有效伤害都登记来源，死亡时按首次命中顺序汇总。 */
  function noteDamageActor(victimKey, actor, cause) {
    if (B.role !== 'host' || !victimKey || !actor || !actor.n) return;
    var now = Date.now(), e = B._damageBy[victimKey];
    if (!e || now - (e.at || 0) > 12000) { e = { at: now, list: [] }; B._damageBy[victimKey] = e; }
    e.at = now;
    var key = actorKeyOf(actor);
    for (var i = 0; i < e.list.length; i++) if (e.list[i].key === key) return;
    e.list.push({ key: key, n: actor.n, t: actor.t });
    if (e.list.length > 8) e.list.length = 8;
  }
  function actorFromGame(owner, shooter) {
    if (owner === 'player' || shooter === AC.Player) return feedPlayer('host');
    if (shooter && shooter._mpAiName) return feedAi(shooter);
    if (shooter && shooter.mpId) return feedActorFromId(shooter.mpId);
    if (owner === 'ally') return { n: 'AI', t: 'A' };
    if (owner === 'enemy') return { n: 'AI', t: 'B' };
    return null;
  }
  function noteGameDamage(target, owner, shooter, cause) {
    if (B.role !== 'host' || !target) return;
    var vkey = target.mpId || (target.uid != null ? ('npc_' + target.uid) : '');
    var actor = actorFromGame(owner || '', shooter);
    if (vkey && actor) noteDamageActor(vkey, actor, cause);
  }
  function recordDeathEvent(victimKey, victim, killer, cause) {
    if (B.role !== 'host' || !victimKey) return;
    var now = Date.now(), last = B._lastDeathAt[victimKey] || 0;
    if (now - last < 1500) return;
    B._lastDeathAt[victimKey] = now;
    var entry = B._damageBy[victimKey], list = [];
    if (entry && now - (entry.at || 0) <= 12000) list = entry.list.map(function (x) { return { n: x.n, t: x.t }; });
    B._damageBy[victimKey] = null;
    if (!list.length && killer) list = [{ n: killer.n, t: killer.t }];
    if (list.length) feedPush({ k: 'kill', ks: list, vn: victim.n, vt: victim.t, cause: cause || 'gun' });
    else feedPush({ k: 'death', vn: victim.n, vt: victim.t, cause: cause || 'crash' });
  }
  function noteAttacker(attacker, cause, shooterId) { B._pendingKiller = attacker || null; B._pendingShooterId = shooterId || ''; B._pendingKillerAt = Date.now(); B._pendingCause = cause || 'gun'; }
  function onEnemyKilled(enemy, owner, shooter, cause) {
    if (B.role !== 'host' || !enemy) return;
    var isPlayer = enemy.mpId && enemy.mpId.indexOf('npc_') !== 0;
    var vkey = isPlayer ? enemy.mpId : 'npc_' + enemy.uid;
    var victim = isPlayer ? feedPlayer(enemy.mpId) : { n: enemy._mpAiName || 'AI', t: enemy._mpTeam || (enemy.isAlly ? 'A' : 'B') };
    var killer = null;
    if (owner === 'player' || shooter === AC.Player) killer = feedPlayer('host');
    else if (shooter && shooter._mpAiName) killer = feedAi(shooter);
    recordDeathEvent(vkey, victim, killer, cause || 'gun');
  }
  function onAllyKilled(ally, shooter, cause) {
    if (B.role !== 'host' || !ally) return;
    var vkey = 'npc_' + ally.uid, victim = { n: ally._mpAiName || 'AI', t: ally._mpTeam || (ally.isAlly ? 'A' : 'B') };
    var killer = null;
    if (shooter && shooter._mpAiName) killer = feedAi(shooter); else if (shooter === AC.Player) killer = feedPlayer('host');
    recordDeathEvent(vkey, victim, killer, cause || 'gun');
  }
  function assignAiName(a, team) {
    if (!a) return '';
    var G = AC.Game, all = G ? (G.allies || []).concat(G.enemies || []) : [], used = {};
    for (var i = 0; i < all.length; i++) { var o = all[i]; if (o === a || !o || o.mpProxy || !o.alive || o._mpTeam !== team) continue; var m = /^AI\((\d+)\)$/.exec(o._mpAiName || ''); if (m) used[m[1]] = true; }
    for (var n = 1; n < 100; n++) if (!used[n]) { a._mpAiName = 'AI(' + n + ')'; a._mpTeam = team; return a._mpAiName; }
    a._mpAiName = 'AI(1)'; a._mpTeam = team; return a._mpAiName;
  }
  function handleRemoteHit(shooterId, m) {
    var dmg = Math.max(0, Number(m.dmg) || 0); if (!(dmg > 0)) return;
    var targetId = String(m.target || ''), cause = m.cause || 'gun', killed = false, pts = 0;
    noteDamageActor(targetId, feedPlayer(shooterId), cause);
    if (targetId === 'host') {
      if (AC.Player && AC.Player.alive) {
        var hb = AC.Player.health;
        /* 第 180 轮：先记录射手，再造成伤害；applyDamage 内部会同步触发 onLocalDeath。 */
        noteAttacker(null, cause, shooterId);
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
    if (killed) { B.killsBy[shooterId] = (B.killsBy[shooterId] || 0) + 1; B.scoreBy[shooterId] = (B.scoreBy[shooterId] || 0) + pts; recordDeathEvent(targetId, feedActorFromId(targetId), feedPlayer(shooterId), cause); }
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
          if (m.t === 'mpscuttle') { onGuestScuttle(id); return; }
          if (m.t === 'mphit') { handleRemoteHit(id, m); return; }
          if (m.t !== 'mpp') return;
          B.recv = (B.recv || 0) + 1;
          if (m.av) B.avatars[id] = String(m.av); if (m.nm) B.names[id] = String(m.nm);
          if (m.shotsB || m.shotsM || m.shotsF) B.remoteShots[id] = { b: m.shotsB || [], m: m.shotsM || [], f: m.shotsF || [] };
          B._playerThreats[id] = { lockId: m.lockId || '', mslIds: Array.isArray(m.mslIds) ? m.mslIds : [] };
          if (!B._feedJoined[id]) { B._feedJoined[id] = true; if (B.phase === 'playing' || (B.phase === 'deploy' && B._rosterGreeted)) { var _jp = feedPlayer(id); feedPush({ k: 'join', pn: _jp.n, pt: _jp.t }); } }
          if (m.idk) noteGuestIdentity(id, m.idk);
          var _ns = parseState(m.st); _ns._rxAt = Date.now();
          if (B._needResync && B._needResync[id] && !m.corr) { /* 等访客确认已被拉回房主权威姿态，期间不采纳旧客户端位置 */ }
          else { B.remotes[id] = _ns; if (m.corr) B._needResync[id] = false; }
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
  function myNickName() { var S = sec(); if (S && S.room && S.room.players) for (var i = 0; i < S.room.players.length; i++) if (S.room.players[i].id === B.selfId) return S.room.players[i].name || '飞行员'; if (AC.Toy && AC.Toy.nickname) { var n = AC.Toy.nickname(); if (n) return n; } return '飞行员'; }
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
      if (r) players[id] = [r2(r.x), r2(r.y), r2(r.z), r3(r.q[0]), r3(r.q[1]), r3(r.q[2]), r3(r.q[3]), r1(r.speed), r.hp, r.alive ? 1 : 0, r1(r.vx || 0), r1(r.vy || 0), r1(r.vz || 0)];
    }
    /* 房主权威：访客玩家血量/存活以本端原版代理的受击结果为准，覆盖访客自报的 hp/alive。 */
    for (var pid2 in B.proxies) if (Object.prototype.hasOwnProperty.call(B.proxies, pid2) && pid2.indexOf('npc_') !== 0 && players[pid2]) {
      var pxa = B.proxies[pid2];
      players[pid2][8] = Math.max(0, Math.round(pxa.health));
      players[pid2][9] = (pxa.health > 0 && !pxa.dying && pxa.alive !== false) ? 1 : 0;
    }
    var npcs = [];
    var G = AC.Game; if (G && G.enemies && G.allies) {
      function pushNpc(a) { if (!a || !a.mesh || a.mpProxy) return; npcs.push([a.uid, a._mpTeam || (a.isAlly ? 'A' : 'B'), r1(a.x), r1(a.y), r1(a.z), r3(a.dir.x), r3(a.dir.y), r3(a.dir.z), r1(a.speed || 0), Math.round(a.health), a.alive ? 1 : 0]); }
      for (var ei = 0; ei < G.enemies.length; ei++) pushNpc(G.enemies[ei]);
      for (var ai = 0; ai < G.allies.length; ai++) pushNpc(G.allies[ai]);
    }
    /* 第 157 轮：把房主端原版 Projectiles 的子弹/导弹状态同步给访客做可视化；伤害仍在房主端结算。 */
    var _bl = [], _ms = [], _fl = [], _G = AC.Game;
    if (AC.Projectiles && AC.Projectiles.flares) { for (var _fi = 0; _fi < AC.Projectiles.flares.length; _fi++) { var _ff = AC.Projectiles.flares[_fi]; if (!_ff.active) continue; var _fsc = (_ff.mesh && _ff.mesh.scale) ? _ff.mesh.scale.x : (_ff.scale0 || 8); _fl.push([Math.round(_ff.x), Math.round(_ff.y), Math.round(_ff.z), _ff.side === 'red' ? 1 : 0, Math.round(_fsc * 10) / 10, 'host']); if (_fl.length >= 140) break; } }
    if (AC.Projectiles && AC.Projectiles.bullets && _G) { for (var _bi = 0; _bi < AC.Projectiles.bullets.length; _bi++) { var _bb = AC.Projectiles.bullets[_bi]; if (!_bb.active) continue; _bl.push([Math.round(_bb.x * 10) / 10, Math.round(_bb.y * 10) / 10, Math.round(_bb.z * 10) / 10, Math.round(_bb.vx / 20), Math.round(_bb.vy / 20), Math.round(_bb.vz / 20), _bb.owner === 'enemy' ? 2 : (_bb.owner === 'ally' ? 1 : 0), _bb._mpCiws ? 1 : 0]); if (_bl.length >= 420) break; } }
    if (AC.Projectiles && AC.Projectiles.missiles) { for (var _mi = 0; _mi < AC.Projectiles.missiles.length; _mi++) { var _mm = AC.Projectiles.missiles[_mi]; if (!_mm.active) continue; _ms.push([Math.round(_mm.x), Math.round(_mm.y), Math.round(_mm.z), Math.round(_mm.dx * 1000) / 1000, Math.round(_mm.dy * 1000) / 1000, Math.round(_mm.dz * 1000) / 1000, _mm.owner === 'enemy' ? 2 : (_mm.owner === 'ally' ? 1 : 0), _mm.target === AC.Player ? 1 : 0]); } }
    /* 第 158 轮：合并各访客上传的本地原版投射物视图，让所有玩家都能看到其他人的机炮与导弹。 */
    var _gbl = [], _gms = [], _gfl = [];
    for (var _hc = 0; _hc < _bl.length; _hc++) if (_bl[_hc][7] === 1) _gbl.push(_bl[_hc]);
    for (var _rId in B.remoteShots) if (Object.prototype.hasOwnProperty.call(B.remoteShots, _rId)) {
      var _rs = B.remoteShots[_rId] || {};
      if (_rs.b) for (var _rb = 0; _rb < _rs.b.length; _rb++) { _gbl.push(_rs.b[_rb]); if (_bl.length < 420) _bl.push(_rs.b[_rb]); }
      if (_rs.m) for (var _rm = 0; _rm < _rs.m.length; _rm++) { _gms.push(_rs.m[_rm]); if (_ms.length < 12) _ms.push(_rs.m[_rm]); }
      if (_rs.f) for (var _rf = 0; _rf < _rs.f.length; _rf++) { var _rfa = _rs.f[_rf]; if (!Array.isArray(_rfa)) continue; var _rfc = _rfa.slice(); _rfc[5] = _rId; _gfl.push(_rfc); if (_fl.length < 140) _fl.push(_rfc); }
    }
    applyHostWeaponVisuals(_gbl.slice(0, 420), _gms.slice(0, 12));
    if (AC.Projectiles) AC.Projectiles.foreignFlares = _gfl;
    if (_gfl.length) applyHostFlareVisuals(_gfl.slice(0, 180)); else if (B._ghostFlareItems && B._ghostFlareItems.length) applyHostFlareVisuals([]);
    /* 第 164 轮：威胁提示同时覆盖 AI 与玩家之间的锁定、导弹。访客上报自己的锁定目标与玩家导弹目标，房主汇总后按受害者广播。 */
    var _threatBy = {}; B._threatBy = _threatBy; _threatBy.host = { locked: false, incoming: 0 };
    for (var _tid2 in B.proxies) if (Object.prototype.hasOwnProperty.call(B.proxies, _tid2) && _tid2.indexOf('npc_') !== 0) {
      var _px = B.proxies[_tid2], _lk = false, _inc = 0;
      if (_px && _px.alive !== false && _px.health > 0) {
        var _guestTeam = playerFaction(S, _tid2), _allAi = (G.allies || []).concat(G.enemies || []);
        for (var _ei = 0; _ei < _allAi.length; _ei++) { var _en = _allAi[_ei]; if (!_en || _en.mpProxy) continue; var _et = _en._mpTeam || (_en.isAlly ? 'A' : 'B'); if (_et === _guestTeam) continue; if (_en.target === _px || _en.lockTarget === _px) { _lk = true; break; } }
        if (AC.Projectiles && AC.Projectiles.missiles) for (var _mk = 0; _mk < AC.Projectiles.missiles.length; _mk++) { var _mq = AC.Projectiles.missiles[_mk]; if (_mq.active && _mq.target === _px) _inc++; }
      }
      _threatBy[_tid2] = { locked: _lk, incoming: _inc };
    }
    function aliveActorForThreat(id) {
      if (id === 'host') return !!(AC.Player && AC.Player.alive && !AC.Player.dying);
      var pa = B.proxies[id]; return !!(pa && pa.alive !== false && !pa.dying && pa.health > 0);
    }
    function addPlayerThreat(shooterId, info) {
      if (!info || !aliveActorForThreat(shooterId)) return; var lt = info.lockId;
      if (lt && (lt === 'host' || B.proxies[lt]) && lt !== shooterId && aliveActorForThreat(lt)) { if (!_threatBy[lt]) _threatBy[lt] = { locked: false, incoming: 0 }; _threatBy[lt].locked = true; }
      var arr = info.mslIds || [];
      for (var _t = 0; _t < arr.length; _t++) { var tid = arr[_t]; if (tid === shooterId || !(tid === 'host' || B.proxies[tid]) || !aliveActorForThreat(tid)) continue; if (!_threatBy[tid]) _threatBy[tid] = { locked: false, incoming: 0 }; _threatBy[tid].incoming++; }
    }
    addPlayerThreat('host', collectPlayerThreatInfo());
    for (var _ptid in B._playerThreats) if (Object.prototype.hasOwnProperty.call(B._playerThreats, _ptid)) addPlayerThreat(_ptid, B._playerThreats[_ptid]);
    B.locked = !!(_threatBy.host && _threatBy.host.locked); B.incoming = !!(_threatBy.host && _threatBy.host.incoming > 0);
    var _resync = {}; for (var _rsId in (B._needResync || {})) if (B._needResync[_rsId] && players[_rsId]) _resync[_rsId] = players[_rsId].slice(0, 13);
    var msg = JSON.stringify({ t: 'mps', players: players, npcs: npcs, resync: _resync, hostId: 'host', lats: B.lats, killsBy: B.killsBy, avatars: B.avatars, names: B.names, times: B.timeBy, deathsBy: B.deathsBy, scores: B.scoreBy, elapsed: B.matchTime, ciws: B._ciwsShots, ciwsPos: (B.ciws || []).map(function (c) { return [c.x, c.z, c.team]; }), bullets: _bl, missiles: _ms, flares: _fl, threat: B._threatBy, feed: B.feedRecent.slice(-24) });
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
      if (m.t === 'mp-end') { onEndMessage(m); return; }
      if (m.t !== 'mps' || !m.players) return;
      if (m.lats) B.lats = m.lats;
      if (m.avatars) B.avatars = m.avatars; if (m.names) B.names = m.names;
      if (m.killsBy) { B.killsBy = m.killsBy; if (m.killsBy[B.selfId] != null) B.myKills = m.killsBy[B.selfId]; }
      if (m.times) { B.timeBy = m.times; if (m.times[B.selfId] != null) B.myTime = m.times[B.selfId]; }
      if (m.deathsBy) { B.deathsBy = m.deathsBy; if (m.deathsBy[B.selfId] != null) B.myDeaths = m.deathsBy[B.selfId]; }
      if (m.scores) { B.scoreBy = m.scores; if (m.scores[B.selfId] != null) B.myScore = m.scores[B.selfId]; }
      if (m.elapsed != null) B.matchTime = Number(m.elapsed) || 0;
      if (m.players || m.npcs || m.missiles) B._mapSnap = m;
      if (m.ciwsPos) B._deployCiws = m.ciwsPos;
      if (m.bullets || m.missiles) applyHostWeaponVisuals(m.bullets || [], m.missiles || []);
      if (m.flares) { applyHostFlareVisuals(m.flares); if (AC.Projectiles) AC.Projectiles.foreignFlares = m.flares.filter(function (f) { return f && f[5] !== B.selfId; }); }
      if (m.feed) { for (var _fi = 0; _fi < m.feed.length; _fi++) { var _fe = m.feed[_fi]; if (_fe && _fe.id > (B._feedLastId || 0)) { B._feedLastId = _fe.id; if (AC.MP && AC.MP.Feed) AC.MP.Feed.add(_fe); } } }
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
      if (m.resync && m.resync[B.selfId] && AC.Player && AC.Player.alive) {
        var _rr = m.resync[B.selfId];
        try {
          AC.Player.pos.set(_rr[0], _rr[1], _rr[2]); AC.Player.quat.set(_rr[3], _rr[4], _rr[5], _rr[6]).normalize();
          AC.Player.forward.set(0, 0, -1).applyQuaternion(AC.Player.quat); AC.Player.right.set(1, 0, 0).applyQuaternion(AC.Player.quat); AC.Player.up.set(0, 1, 0).applyQuaternion(AC.Player.quat);
          if (_rr.length > 12) { AC.Player.vx = _rr[10] || 0; AC.Player.vy = _rr[11] || 0; AC.Player.vz = _rr[12] || 0; var _vl = Math.sqrt(AC.Player.vx * AC.Player.vx + AC.Player.vy * AC.Player.vy + AC.Player.vz * AC.Player.vz); if (_vl > 0.01) AC.Player.velDir.set(AC.Player.vx / _vl, AC.Player.vy / _vl, AC.Player.vz / _vl); }
          AC.Player.speed = Number(_rr[7]) || AC.Player.speed;
          if (AC.Player._syncCockpit) AC.Player._syncCockpit();
          B._needCorrAck = true;
        } catch (e3) {}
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
    var was = B.active; hideDeployScreens(); releasePointerControl(); if (AC.MP && AC.MP.Feed) AC.MP.Feed.clear();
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
    if (msg && AC.Game && AC.Game.toast) AC.Game.toast(msg, '', 2200, 'info');
    void was;
  }

  /* 第 159 轮：主机端原版 mesh 子弹用于所有普通弹道；近防炮子弹单独标记，隐藏原网格并改用与访客相同的 ghost 曳光显示，保证两端样式一致。 */
  function maskCiwsBullets() {
    if (B.role !== 'host' || !B.active || !AC.Projectiles || !AC.Projectiles.bullets) return;
    for (var i = 0; i < AC.Projectiles.bullets.length; i++) { var x = AC.Projectiles.bullets[i]; if (x && x.active && x._mpCiws) x.mesh.visible = false; }
  }
  /* 第 157 轮：访客端只负责显示房主端原版子弹/导弹（不参与伤害判定）。 */
  function clearHostWeaponVisuals() {
    if (B._ghostBullets && B._ghostBullets.parent) B._ghostBullets.parent.remove(B._ghostBullets);
    if (B._ghostMissiles && B._ghostMissiles.parent) B._ghostMissiles.parent.remove(B._ghostMissiles);
    if (B._ghostFlares && B._ghostFlares.parent) B._ghostFlares.parent.remove(B._ghostFlares);
    B._ghostBullets = null; B._ghostMissiles = null; B._ghostFlares = null; B._ghostBulletMeshes = []; B._ghostMissileMeshes = []; B._ghostFlareItems = [];
  }
  /* 第 164 轮：同步弹道不再画细线，而是直接克隆原版 Projectiles 的子弹网格与导弹网格，保证两端视觉一致且足够可见。 */
  function ensureGhostBulletPool() {
    if (B._ghostBullets) return B._ghostBullets;
    if (!AC.Projectiles || !AC.Projectiles.bullets || !AC.Projectiles.bullets[0] || !THREE) return null;
    var src = AC.Projectiles.bullets[0].mesh, grp = new THREE.Group(); B._ghostBulletMeshes = [];
    if (!B._ghostBulletMats) B._ghostBulletMats = [AC.Projectiles.matPlayer, AC.Projectiles.matAlly, AC.Projectiles.matEnemy];
    for (var i = 0; i < 420; i++) { var m = new THREE.Mesh(src.geometry, B._ghostBulletMats[0]); m.visible = false; m.frustumCulled = false; m.renderOrder = 20; grp.add(m); B._ghostBulletMeshes.push(m); }
    grp.frustumCulled = false; AC.Game.scene.add(grp); B._ghostBullets = grp; return grp;
  }
  function ensureGhostMissilePool() {
    if (B._ghostMissiles) return B._ghostMissiles;
    if (!AC.Projectiles || !AC.Projectiles.missiles || !AC.Projectiles.missiles[0] || !THREE) return null;
    var src = AC.Projectiles.missiles[0].mesh, grp = new THREE.Group(); B._ghostMissileMeshes = [];
    for (var i = 0; i < 14; i++) {
      var m = src.clone(true); m.visible = false; m.frustumCulled = false; m.renderOrder = 19;
      /* 第 199 轮：原版导弹网格只有两米长，15Hz 同步在远处几乎看不见；
         放大 ghost 弹体并加一个暖色发动机光点，确保友军/敌军导弹都能被看到。 */
      m.scale.setScalar(2.0);
      var glowMat = (AC.Projectiles.matFlareRed || AC.Projectiles.matFlareBlue);
      if (glowMat) { var glow = new THREE.Sprite(glowMat); glow.scale.set(4.5, 4.5, 1); glow.position.z = 2.2; glow.renderOrder = 21; m.add(glow); }
      grp.add(m); B._ghostMissileMeshes.push(m);
    }
    grp.frustumCulled = false; AC.Game.scene.add(grp); B._ghostMissiles = grp; return grp;
  }
  function applyHostWeaponVisuals(bullets, missiles) {
    if (!THREE || !AC.Game || !AC.Game.scene) return;
    var bgrp = ensureGhostBulletPool(); var bms = B._ghostBulletMeshes || [];
    var _camPos = (AC.Game && AC.Game.camera && AC.Game.camera.position) ? AC.Game.camera.position : null;
    if (bgrp) {
      var mats = B._ghostBulletMats || [];
      for (var i = 0; i < bms.length; i++) {
        var m = bms[i]; if (i >= bullets.length) { m.visible = false; continue; }
        var x = bullets[i], vx = x[3], vy = x[4], vz = x[5], l = Math.sqrt(vx * vx + vy * vy + vz * vz) || 1;
        m.material = mats[x[6] || 0] || mats[0]; m.position.set(x[0], x[1], x[2]);
        var _bdx = _camPos ? x[0] - _camPos.x : 99, _bdy = _camPos ? x[1] - _camPos.y : 99, _bdz = _camPos ? x[2] - _camPos.z : 99;
        m.visible = (!_camPos || (_bdx * _bdx + _bdy * _bdy + _bdz * _bdz) >= 64);   /* 第 167 轮：摄影机 8m 内的同步曳光不渲染，杜绝透进第一视角座舱 */
        m.lookAt(x[0] + vx / l, x[1] + vy / l, x[2] + vz / l); m.scale.set(1, 1, x[7] === 1 ? 30 : 24);
      }
    }
    var mgrp = ensureGhostMissilePool(); var mms = B._ghostMissileMeshes || [];
    if (mgrp) {
      var _nowG = (window.performance && performance.now()) || Date.now();
      for (var j = 0; j < mms.length; j++) {
        var mm = mms[j]; if (j >= missiles.length) { mm.visible = false; mm._mphPrev = null; continue; }
        var q = missiles[j], dx = q[3], dy = q[4], dz = q[5], dl = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
        mm.position.set(q[0], q[1], q[2]); mm.lookAt(q[0] + dx / dl, q[1] + dy / dl, q[2] + dz / dl);
        var _mdx = _camPos ? q[0] - _camPos.x : 99, _mdy = _camPos ? q[1] - _camPos.y : 99, _mdz = _camPos ? q[2] - _camPos.z : 99;
        mm.visible = (!_camPos || (_mdx * _mdx + _mdy * _mdy + _mdz * _mdz) >= 144);
        mm.traverse(function (ch) { if (ch.isMesh) ch.visible = true; });
        var _prevM = mm._mphPrev;
        if (mm.visible && AC.Effects && AC.Effects.missileTrail) {
          try {
            if (_prevM && _nowG > _prevM.t && _nowG - _prevM.t < 600) {
              var steps = Math.min(3, Math.max(1, Math.ceil(Math.hypot(q[0] - _prevM.x, q[1] - _prevM.y, q[2] - _prevM.z) / 18)));
              for (var _ms = 1; _ms <= steps; _ms++) { var _mf = _ms / steps; AC.Effects.missileTrail({ x: _prevM.x + (q[0] - _prevM.x) * _mf, y: _prevM.y + (q[1] - _prevM.y) * _mf, z: _prevM.z + (q[2] - _prevM.z) * _mf }, q[3], q[4], q[5], false); }
            } else { AC.Effects.missileTrail({ x: q[0], y: q[1], z: q[2] }, q[3], q[4], q[5], false); }
          } catch (e) {}
        }
        mm._mphPrev = mm.visible ? { x: q[0], y: q[1], z: q[2], t: _nowG } : null;
      }
    }
  }
  function ensureGhostFlareGroup() { if (B._ghostFlares) return B._ghostFlares; if (!THREE || !AC.Game || !AC.Game.scene) return null; B._ghostFlares = new THREE.Group(); B._ghostFlares.frustumCulled = false; B._ghostFlareItems = []; AC.Game.scene.add(B._ghostFlares); return B._ghostFlares; }
  function applyHostFlareVisuals(list) {
    var grp = ensureGhostFlareGroup(); if (!grp) return;
    var items = B._ghostFlareItems; if (!AC.Projectiles) return;
    var src = list || [];
    /* 自己的干扰弹由本地 _updateFlares 负责尾焰；ghost 只画其他玩家/AI 的，防止重复粒子。 */
    if (B.role === 'guest') { var filtered = []; for (var fi = 0; fi < src.length; fi++) if (String(src[fi] && src[fi][5] || '') !== String(B.selfId || '')) filtered.push(src[fi]); src = filtered; }
    var cap = Math.min(180, src.length);
    while (items.length < cap) {
      var mat = (src[items.length][3] === 1 && AC.Projectiles.matFlareRed) ? AC.Projectiles.matFlareRed : (AC.Projectiles.matFlareBlue || AC.Projectiles.matFlareRed);
      if (!mat) break;
      var sp = new THREE.Sprite(mat); sp.visible = false; sp.renderOrder = 21; grp.add(sp); sp._mphPrev = null; items.push(sp);
    }
    var nowP = (window.performance && performance.now()) || Date.now();
    for (var i = 0; i < items.length; i++) {
      var sp = items[i]; if (i >= src.length) { sp.visible = false; sp._mphPrev = null; continue; }
      var f = src[i]; var mat2 = (f[3] === 1 && AC.Projectiles.matFlareRed) ? AC.Projectiles.matFlareRed : (AC.Projectiles.matFlareBlue || AC.Projectiles.matFlareRed);
      if (mat2) sp.material = mat2;
      var prev = sp._mphPrev;
      sp.position.set(f[0], f[1], f[2]); var sc = f[4] || 8; sp.scale.set(sc, sc, 1);
      var _gcam = (AC.Game && AC.Game.camera && AC.Game.camera.position), _gdx = _gcam ? f[0] - _gcam.x : 99, _gdy = _gcam ? f[1] - _gcam.y : 99, _gdz = _gcam ? f[2] - _gcam.z : 99;
      var vis = (!_gcam || (_gdx * _gdx + _gdy * _gdy + _gdz * _gdz) >= 64);
      sp.visible = vis;
      if (vis && AC.Effects && AC.Effects.flareBurn) {
        var vx = 0, vy = 0, vz = 0;
        if (prev && nowP > prev.t) { var dtE = (nowP - prev.t) / 1000; if (dtE > 0.005 && dtE < 0.6) { vx = (f[0] - prev.x) / dtE; vy = (f[1] - prev.y) / dtE; vz = (f[2] - prev.z) / dtE; } }
        /* 每个 15Hz 快照补两簇火花/烟，接近本地每帧发射的尾焰密度；初帧也立即有出舱火焰。 */
        AC.Effects.flareBurn(sp.position, vx, vy, vz);
        AC.Effects.flareBurn(sp.position, vx, vy, vz);
      }
      if (vis) sp._mphPrev = { x: f[0], y: f[1], z: f[2], t: nowP }; else sp._mphPrev = null;
    }
  }
  function collectLocalWeapons() {
    var bl = [], ms = [];
    if (AC.Projectiles && AC.Projectiles.bullets) { for (var i = 0; i < AC.Projectiles.bullets.length && bl.length < 180; i++) { var x = AC.Projectiles.bullets[i]; if (!x.active) continue; bl.push([Math.round(x.x * 10) / 10, Math.round(x.y * 10) / 10, Math.round(x.z * 10) / 10, Math.round(x.vx / 20), Math.round(x.vy / 20), Math.round(x.vz / 20), x.owner === 'enemy' ? 2 : (x.owner === 'ally' ? 1 : 0), 0]); } }
    if (AC.Projectiles && AC.Projectiles.missiles) { for (var j = 0; j < AC.Projectiles.missiles.length && ms.length < 12; j++) { var m = AC.Projectiles.missiles[j]; if (!m.active) continue; ms.push([Math.round(m.x), Math.round(m.y), Math.round(m.z), Math.round(m.dx * 1000) / 1000, Math.round(m.dy * 1000) / 1000, Math.round(m.dz * 1000) / 1000, m.owner === 'enemy' ? 2 : (m.owner === 'ally' ? 1 : 0), 0]); } }
    var fl = []; if (AC.Projectiles && AC.Projectiles.flares) { for (var k = 0; k < AC.Projectiles.flares.length && fl.length < 96; k++) { var q = AC.Projectiles.flares[k]; if (!q.active) continue; var qsc = (q.mesh && q.mesh.scale) ? q.mesh.scale.x : (q.scale0 || 8); fl.push([Math.round(q.x), Math.round(q.y), Math.round(q.z), q.side === 'red' ? 1 : 0, Math.round(qsc * 10) / 10, B.selfId || '']); } }
    return { b: bl, m: ms, f: fl };
  }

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
    /* 第 158 轮：不再自造通知样式，状态变化时直接复用单人模式的原版 toast 通知管线。 */
    if (!B._threatPrev) B._threatPrev = { locked: false, incoming: false };
    var prev = B._threatPrev;
    if (B.incoming && !prev.incoming && AC.Game && AC.Game.toast) AC.Game.toast('导弹来袭', '注意规避', 1800, 'warn');
    else if (B.locked && !prev.locked && !B.incoming && AC.Game && AC.Game.toast) AC.Game.toast('被敌方锁定', '机动摆脱锁定', 1400, 'warn');
    prev.locked = !!B.locked; prev.incoming = !!B.incoming;
    var tw = document.getElementById('mpThreatWarn'); if (tw) tw.style.display = 'none';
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
    var lt = document.getElementById('mpLoadTimer'), dt = document.getElementById('mpDeployTimer'); if (lt) lt.textContent = label;
    if (dt) { var _cl = (B.phase === 'deploy' && B.deployCooldownUntil) ? Math.max(0, B.deployCooldownUntil - Date.now()) : 0; dt.textContent = _cl > 0 ? ('重新部署  ' + fmtClock(Math.ceil(_cl / 1000)) + '    ' + label) : label; }
  }
  function statOf(id) {
    var kills = (B.killsBy && B.killsBy[id] != null) ? B.killsBy[id] : 0;
    var deaths = (B.deathsBy && B.deathsBy[id] != null) ? B.deathsBy[id] : 0;
    var score = (B.scoreBy && B.scoreBy[id] != null) ? B.scoreBy[id] : 0;
    var time = Math.round(B.matchTime || 0);   /* 积分板统一显示本局共享时长 */
    var lat = (B.lats && B.lats[id] != null) ? B.lats[id] : null;
    return { kills: Math.round(kills), deaths: Math.round(deaths), score: Math.round(score), time: Math.round(time), lat: lat };
  }
  function buildScoreTable() {
    var S = sec(); if (!S || !S.room || !S.room.players) return '';
    var rows = ['<table class="mp-menutable mp-scoretable"><thead><tr><th>玩家</th><th>阵营</th><th>击落</th><th>阵亡</th><th>得分</th><th>游玩时长</th><th>延迟</th></tr></thead><tbody>'];
    for (var i = 0; i < S.room.players.length; i++) {
      var p = S.room.players[i]; if (!p) continue; var st = statOf(p.id);
      var lat = p.id === 'host' ? '主机' : (st.lat == null ? '—' : Math.round(st.lat) + ' ms');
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

  function confirmAction(text) { if (AC.MP && AC.MP.confirm) return AC.MP.confirm(text); return Promise.resolve(false); }

  /* ---------------------------------------------------- 联机菜单（不暂停）/ 延迟 */
  function ensureMenu() {
    if (!document.getElementById('mpMatchMenu')) {
      var ui = document.getElementById('ui'); if (!ui) return;
      var el = document.createElement('section'); el.id = 'mpMatchMenu'; el.className = 'mp-match-menu hidden';
      el.innerHTML = '<div class="mp-menucard"><header><h2>联机菜单</h2><span class="mp-menu-sub">对局进行中，不暂停</span></header>' +
        '<div class="mp-menuinfo" id="mpMenuInfo"></div>' +
        '<div class="mp-menubtns"><button class="btn primary" id="mpMenuResume" type="button">继续战斗</button>' +
        '<button class="btn" id="mpMenuRedeploy" type="button">重新部署</button>' +
        '<button class="btn" id="mpMenuInvite" type="button">邀请玩家</button>' +
        '<button class="btn" id="mpMenuEnd" type="button">结束本局</button>' +
        '<button class="btn ghost" id="mpMenuLeave" type="button">离开房间</button></div></div>';
      ui.appendChild(el);
      el.addEventListener('click', function (e) { if (e.target === el) toggleMenu(false); });
      document.getElementById('mpMenuResume').addEventListener('click', function () { toggleMenu(false); });
      document.getElementById('mpMenuRedeploy').addEventListener('click', function () { if (!B.active) return; toggleMenu(false, true); scuttleSelf(); });
      document.getElementById('mpMenuInvite').addEventListener('click', function () {
        if (B.role !== 'host' || !B.active) return;
        toggleMenu(false, true);   /* 局内邀请需要鼠标点击复制，关闭菜单时绝不能重新锁定鼠标 */
        if (AC.MP && AC.MP.openMatchInvite) AC.MP.openMatchInvite();
      });
      document.getElementById('mpMenuEnd').addEventListener('click', function () {
        if (B.role !== 'host' || !B.active) return;
        confirmAction('确定结束本局并返回联机设置？所有玩家会回到房间设置，可以调整后再开一局。').then(function (ok) { if (!ok || !B.active || B.role !== 'host') return; toggleMenu(false, true); hostReturnToRoom(); });
      });
      document.getElementById('mpMenuLeave').addEventListener('click', function () {
        confirmAction('确定离开房间？对局会直接结束。').then(function (ok) { if (ok && B.active) leaveOriginalToRoom(''); });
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
    if (B.phase !== 'playing' || B.deploying || B.respawning) return;
    B._escGuardUntil = Date.now() + 480;
    if (!B.menuOpen) toggleMenu(true);
  }
  window.addEventListener('keyup', function (e) { if (e.code === 'Tab') hideScoreboard(); }, true);
  window.addEventListener('blur', function () { if (B.active) hideScoreboard(); });
  function onMenuKey() {
    if (!B.active) return;
    if (B.menuOpen) { toggleMenu(false, B.phase === 'deploy' || B.phase === 'loading'); return; }
    if (B.phase === 'deploy' || B.phase === 'playing') toggleMenu(true);
  }
  function explodeScuttledProxy(proxy, id) {
    if (!proxy) return;
    try { if (AC.Effects && AC.Effects.explosion) AC.Effects.explosion({ x: proxy.x, y: proxy.y, z: proxy.z }, 1.5, { warm: 1.0 }); } catch (e) {}
    proxy.alive = false; proxy.dying = true; proxy.health = 0; if (proxy.mesh) proxy.mesh.visible = false;
  }
  function onGuestScuttle(id) {
    if (!B.active || B.role !== 'host' || !id) return;
    var p = B.proxies[id]; if (!p) return;
    explodeScuttledProxy(p, id);
    var S = sec(); if (S && S.links) for (var pid in S.links) if (Object.prototype.hasOwnProperty.call(S.links, pid)) { if (AC.MP && AC.MP._sendToPeer) { try { AC.MP._sendToPeer(pid, { t: 'mp-scuttle', id: id }); } catch (e) {} } }
  }
  function onScuttle(msg) {
    if (!B.active || !msg || !msg.id || msg.id === B.selfId) return;
    var p = B.proxies[msg.id]; if (!p) return;
    explodeScuttledProxy(p, msg.id);
  }
  function forceDeployFromScuttle() {
    if (!B.active) return;
    releasePointerControl(); setLocalUndeployed();
    B.phase = 'deploy'; B.deploying = true; B.deploySelected = myTeam(); B.deployCooldownUntil = 0; B.respawning = false; B.menuOpen = false;
    ensureDeployUI();
    var l = document.getElementById('mpLoading'); if (l) l.classList.add('hidden');
    var d = document.getElementById('mpDeploy'); if (d) { d.classList.remove('hidden'); d.classList.remove('mp-deploy-leaving'); }
    var mm = document.getElementById('mpMatchMenu'); if (mm) mm.classList.add('hidden');
    document.body.classList.add('mp-deploy-on'); document.body.classList.add('mp-battle-on');
    try { if (AC.Game) { AC.Game._pullArmed = false; if (AC.Game.setState) AC.Game.setState('playing'); } } catch (e) {}
    updateDeployButtons(); updateTimerHud(); B._deployTick = 0; try { drawDeployMap(true); } catch (e2) {}
  }
  function scuttleSelf() {
    if (!B.active || B.phase !== 'playing') return;
    if (B.role === 'host') {
      var S = sec(); if (S && S.links) for (var pid in S.links) if (Object.prototype.hasOwnProperty.call(S.links, pid)) { if (AC.MP && AC.MP._sendToPeer) { try { AC.MP._sendToPeer(pid, { t: 'mp-scuttle', id: 'host' }); } catch (e) {} } }
    } else { var S0 = sec(); if (S0) { try { if (S0.hostLink && S0.hostLink.fast && S0.hostLink.fast.readyState === 'open') S0.hostLink.fast.send(JSON.stringify({ t: 'mpscuttle' })); } catch (e2) {} } }
    forceDeployFromScuttle();
  }

  function toggleMenu(on, keepUnlocked) {
    if (!B.active) return;
    B.menuOpen = !!on; ensureMenu();
    var el = document.getElementById('mpMatchMenu'); if (!el) return;
    el.classList.toggle('hidden', !B.menuOpen);
    if (B.menuOpen) { clearPlayerInput(); fillMenu(); }
    else if (!keepUnlocked && B.phase === 'playing' && AC.Player && AC.Player.requestLock && !(AC.Touch && AC.Touch.isActive())) { try { AC.Player.requestLock(); } catch (e) {} }
  }
  function fillMenu() {
    var info = document.getElementById('mpMenuInfo'); if (!info) return;
    var S = sec(); if (!S) return;
    var rows = ['<p class="mp-menu-count">当前房间：' + S.room.players.length + ' 名玩家，原版游戏，按 Esc / 暂停键开菜单不暂停，当前 ' + (B.period === 'night' ? '夜间' : '日间') + '</p>'];
    rows.push('<table class="mp-menutable"><thead><tr><th>玩家</th><th>阵营</th><th>延迟</th></tr></thead><tbody>');
    for (var i = 0; i < S.room.players.length; i++) {
      var p = S.room.players[i];
      var lat = (B.lats && B.lats[p.id] != null) ? (p.id === 'host' ? '主机' : Math.round(B.lats[p.id]) + ' ms') : '测量中…';
      rows.push('<tr><td>' + String(p.name || '飞行员').replace(/[&<>"]/g, '') + (p.id === S.selfId ? '（我）' : '') + '</td><td>' + (p.faction === 'B' ? 'B' : 'A') + '</td><td>' + lat + '</td></tr>');
    }
    rows.push('</tbody></table>');
    info.innerHTML = rows.join('');
    var endBtn = document.getElementById('mpMenuEnd'); if (endBtn) endBtn.style.display = B.role === 'host' ? '' : 'none';
    var invBtn = document.getElementById('mpMenuInvite'); if (invBtn) invBtn.style.display = B.role === 'host' ? '' : 'none';
  }
  function setupMenuState() {
    B.menuOpen = false; B.lats = { host: 0 }; B.rtt = {}; B.pingAcc = 0; B.pingSent = 0; B.supplyArmed = false; B.supplyWarned = false; B.killsBy = { host: 0 }; B.myKills = 0; B.spawnPlaced = false; B.avatars = {}; B.names = {}; B.timeBy = { host: 0 }; B.myTime = 0; B._lastWall = 0; B._lastNetHp = null; B.deathsBy = { host: 0 }; B.myDeaths = 0; B.scoreBy = { host: 0 }; B.myScore = 0; B._escGuardUntil = 0; B.matchTime = 0; B.scoreboard = false; B.aiRespawnAt = {}; B.ciws = null; B._ciwsShots = []; B._ciwsSeq = 0; B._lastCiwsSeq = 0; B.locked = false; B.incoming = false; B._threatPrev = { locked: false, incoming: false }; B._ghostBullets = null; B._ghostMissiles = null; B._threatBy = {}; B.remoteShots = {}; B._playerThreats = {}; B.pidIdentity = {}; B.records = {}; B._idRestored = {}; B.pidFaction = {}; B._damageBy = {}; B._needResync = {}; B._needCorrAck = false; B.feedSeq = 0; B.feedRecent = []; B._feedJoined = {}; B._lastDeathAt = {}; B._pendingKiller = null; B._pendingKillerAt = 0; B._feedLastId = 0; B._aiMemo = {};
    ensureMenu(); ensureExtras(); var m = document.getElementById('mpMatchMenu'); if (m) m.classList.add('hidden'); var sb0 = document.getElementById('mpScoreboard'); if (sb0) sb0.classList.add('hidden'); var tm0 = document.getElementById('mpTopTimer'); if (tm0) { tm0.textContent = ''; tm0.style.display = 'block'; }
    var tp = document.getElementById('tcPause'); if (tp && !tp._mpOld) { tp._mpOld = tp.textContent; tp.textContent = '☰ 菜单'; }
  }

  /* 第 160 轮：联机加载页与部署页（俯瞰战术地图）。二者是独立全屏页面，和游玩画面互斥，但共用同一套对局结束与结算流程。 */
  var DEPLOY_MAP = { zMin: -11000, zMax: 11000, xMin: -7500, xMax: 7500 };
  var DEPLOY_TIPS = [
    '回到本阵营补给圈可恢复机体与弹药。',
    '近防炮会自动拦截进入射程的敌机。',
    '被锁定后及时机动，可以甩开来袭导弹。',
    '阵亡后可从部署页面重新选择出生点。',
    '按 Tab 可查看全员战况。'
  ];
  function deployMapPoint(wz, wx, w, h) {
    if (DEPLOY_MAP.orientation === 'north-up') { var ext = DEPLOY_MAP.imageExtent || 15025; return [((wx + ext) / (2 * ext)) * w, ((wz + ext) / (2 * ext)) * h]; }
    return [((wz - DEPLOY_MAP.zMin) / (DEPLOY_MAP.zMax - DEPLOY_MAP.zMin)) * w, ((wx - DEPLOY_MAP.xMin) / (DEPLOY_MAP.xMax - DEPLOY_MAP.xMin)) * h];
  }
  function setLoadingBackground(mapId) {
    var md = AC.MapRegistry && AC.MapRegistry.get(mapId || B.mapId || 'coast');
    var url = (md && md.deployMap && md.deployMap.loadingImage) || 'assets/img/mp-coast-deploy.jpg';
    var bg = document.querySelector('#mpLoading .mp-loading-bg'); if (bg) bg.style.backgroundImage = 'url("' + url + '")';
  }
  function ensureDeployUI() {
    var ui = document.getElementById('ui') || document.body;
    if (!document.getElementById('mpLoading')) {
      var l = document.createElement('section'); l.id = 'mpLoading'; l.className = 'mp-loading hidden';
      l.innerHTML = '<div class="mp-loading-bg"></div><div class="mp-loading-timer" id="mpLoadTimer"></div><div class="mp-loading-inner"><div class="mp-loading-tip" id="mpLoadTip"></div><div class="mp-loading-bar"><i id="mpLoadFill"></i></div><div class="mp-loading-pct" id="mpLoadPct">0%</div></div>';
      ui.appendChild(l);
      var bg = l.querySelector('.mp-loading-bg'); var _lm = (AC.MapRegistry && AC.MapRegistry.get(B.mapId || 'coast')) || null; var _li = (_lm && _lm.deployMap && _lm.deployMap.loadingImage) || 'assets/img/mp-coast-deploy.jpg'; if (bg) bg.style.backgroundImage = 'url("' + _li + '")';
    }
    if (!document.getElementById('mpDeploy')) {
      var d = document.createElement('section'); d.id = 'mpDeploy'; d.className = 'mp-deploy hidden';
      d.innerHTML = '<canvas id="mpDeployCanvas"></canvas><div class="mp-deploy-timer" id="mpDeployTimer"></div><button class="mp-deploy-menu-btn" id="mpDeployMenuBtn" type="button">菜单</button><button class="mp-spawn-btn" data-spawn="A" type="button" aria-label="A 阵营出生点">A</button><button class="mp-spawn-btn" data-spawn="B" type="button" aria-label="B 阵营出生点">B</button><button class="mp-deploy-btn btn primary" id="mpDeployBtn" type="button" disabled>部署</button>';
      ui.appendChild(d);
      var btns = d.querySelectorAll('.mp-spawn-btn');
      for (var i = 0; i < btns.length; i++) btns[i].addEventListener('click', (function (b) { return function () { chooseDeploySpawn(b.getAttribute('data-spawn')); }; })(btns[i]));
      var db = d.querySelector('#mpDeployBtn'); if (db) db.addEventListener('click', function () { deployNow(); });
      var mb = d.querySelector('#mpDeployMenuBtn'); if (mb) mb.addEventListener('click', function () { toggleMenu(true); });
    }
    positionDeployButtons();
  }
  function positionDeployButtons() {
    var sp = FACTION_SPAWNS; var d = document.getElementById('mpDeploy'); if (!d) return;
    var a = d.querySelector('[data-spawn="A"]'), b = d.querySelector('[data-spawn="B"]');
    var pa = deployMapPoint(sp.A.z, sp.A.x, 100, 100), pb = deployMapPoint(sp.B.z, sp.B.x, 100, 100);
    if (a) { a.style.left = pa[0] + '%'; a.style.top = pa[1] + '%'; }
    if (b) { b.style.left = pb[0] + '%'; b.style.top = pb[1] + '%'; }
  }
  function releasePointerControl() { try { if (document.pointerLockElement && document.exitPointerLock) document.exitPointerLock(); } catch (e) {} }
  function setLocalUndeployed() {
    try { if (AC.Player) { AC.Player.alive = false; if (AC.Player.mesh) AC.Player.mesh.visible = false; } } catch (e) {}
  }
  function hideDeployScreens() {
    var l = document.getElementById('mpLoading'), d = document.getElementById('mpDeploy');
    if (l) l.classList.add('hidden'); if (d) { d.classList.add('hidden'); d.classList.remove('mp-deploy-leaving'); }
    document.body.classList.remove('mp-deploy-on');
  }
  function beginLoading() {
    ensureDeployUI(); setLoadingBackground(B.mapId || 'coast');
    B.phase = 'loading'; B.deploying = false; B.deploySelected = null; B.loadingStart = Date.now(); B._rosterGreeted = false; if (B._rosterTimers) { for (var _rt = 0; _rt < B._rosterTimers.length; _rt++) clearTimeout(B._rosterTimers[_rt]); } B._rosterTimers = []; if (AC.MP && AC.MP.Feed) AC.MP.Feed.clear(); releasePointerControl(); B._deploySignal = !!B._pendingDeploy; B._pendingDeploy = false; B._deployAnnounced = false; B._deploySignals = {}; B._loadingPct = -1; B._deployTick = 0;
    setLocalUndeployed();
    var tip = DEPLOY_TIPS[Math.floor(Math.random() * DEPLOY_TIPS.length)] || DEPLOY_TIPS[0];
    var tipEl = document.getElementById('mpLoadTip'); if (tipEl) tipEl.textContent = tip;
    var l = document.getElementById('mpLoading'); if (l) l.classList.remove('hidden');
    var d = document.getElementById('mpDeploy'); if (d) { d.classList.add('hidden'); d.classList.remove('mp-deploy-leaving'); }
    document.body.classList.add('mp-deploy-on');
    var fill = document.getElementById('mpLoadFill'); if (fill) fill.style.width = '0%'; var pct = document.getElementById('mpLoadPct'); if (pct) pct.textContent = '0%';
    updateTimerHud();
  }
  function announceDeploy(pid) {
    if (B.role !== 'host' || !AC.MP || !AC.MP._sendToPeer) return;
    var S = sec(); if (!S || !S.links) return;
    for (var id in S.links) if (Object.prototype.hasOwnProperty.call(S.links, id)) {
      if (pid && id !== pid) continue;
      if (!pid && B._deploySignals && B._deploySignals[id]) continue;
      if (!B._deploySignals) B._deploySignals = {};
      B._deploySignals[id] = true; AC.MP._sendToPeer(id, { t: 'mp-deploy' });
    }
  }
  function onDeploySignal() {
    B._deploySignal = true;
    if (!B.active || B.phase !== 'loading') B._pendingDeploy = true;
    if (B.phase === 'loading' && Date.now() - B.loadingStart >= 3000) enterDeploy();
  }
  function queueRosterJoinFeed() {
    if (B._rosterGreeted || !AC.MP || !AC.MP.Feed || !AC.MP.Feed.addLocal) return;
    B._rosterGreeted = true;
    var S = sec(), order = ['host'];
    if (S && S.room && S.room.players) for (var i = 0; i < S.room.players.length; i++) { var _rid = S.room.players[i] && S.room.players[i].id; if (_rid && _rid !== 'host' && order.indexOf(_rid) < 0) order.push(_rid); }
    if (B.selfId && order.indexOf(B.selfId) < 0) order.push(B.selfId);
    B._rosterTimers = [];
    for (var k = 0; k < order.length; k++) (function (pid, idx) {
      var _tm = setTimeout(function () {
        if (!B.active || B.phase === 'result' || B.phase === 'loading') return;
        var p = feedPlayer(pid); if (AC.MP && AC.MP.Feed) AC.MP.Feed.addLocal({ k: 'join', pn: p.n, pt: p.t });
      }, idx * 450);
      B._rosterTimers.push(_tm);
    })(order[k], k);
  }
  function enterDeploy() {
    if (!B.active || (B.phase !== 'loading' && B.phase !== 'deploy')) return;
    ensureDeployUI();
    B.phase = 'deploy'; B.deploying = true; /* 默认选中本方当前的唯一出生点，进入部署页即可直接点部署；未来多出生点时再按地图配置选择默认点。 */
    B.deploySelected = myTeam(); B.respawning = false; B.deployCooldownUntil = 0; releasePointerControl();
    setLocalUndeployed();
    var l = document.getElementById('mpLoading'); if (l) l.classList.add('hidden');
    var d = document.getElementById('mpDeploy'); if (d) { d.classList.remove('hidden'); d.classList.remove('mp-deploy-leaving'); }
    var tm = document.getElementById('mpTopTimer'); if (tm) tm.style.display = 'none';
    document.body.classList.add('mp-deploy-on');
    updateDeployButtons(); updateTimerHud();
    queueRosterJoinFeed();
    try { drawDeployMap(true); } catch (e) {}
  }
  function chooseDeploySpawn(team) {
    if (B.phase !== 'deploy' || !B.active) return;
    if ((team === 'B' ? 'B' : 'A') !== myTeam()) return;
    B.deploySelected = team === 'B' ? 'B' : 'A'; updateDeployButtons();
  }
  function updateDeployButtons() {
    var d = document.getElementById('mpDeploy'); if (!d) return;
    var mt = myTeam(); var btns = d.querySelectorAll('.mp-spawn-btn');
    for (var i = 0; i < btns.length; i++) { var t = btns[i].getAttribute('data-spawn'); var isMine = t === mt; var picked = B.deploySelected === t; btns[i].classList.toggle('is-enemy', !isMine); btns[i].classList.toggle('on', picked); btns[i].style.background = picked ? (t === 'B' ? '#ff8181' : '#7fd2ff') : ''; btns[i].style.color = picked ? '#071116' : ''; btns[i].disabled = !isMine; }
    var _cdLeft = Math.max(0, (B.deployCooldownUntil || 0) - Date.now());
    var db = document.getElementById('mpDeployBtn'); if (db) { db.disabled = !(B.deploySelected === mt) || _cdLeft > 0; }
  }
  function deployNow() {
    if (!B.active || B.phase !== 'deploy' || B.deploySelected !== myTeam()) return;
    if (B.deployCooldownUntil && Date.now() < B.deployCooldownUntil) return;
    B.phase = 'deploying'; B.deploying = false;
    var d = document.getElementById('mpDeploy'); if (d) d.classList.add('mp-deploy-leaving');
    try { if (AC.Game && AC.Game.setBlackout) AC.Game.setBlackout(true); } catch (e) {}
    setTimeout(function () {
      if (!B.active) return;
      var dd = document.getElementById('mpDeploy'); if (dd) { dd.classList.add('hidden'); dd.classList.remove('mp-deploy-leaving'); }
      try {
        if (AC.Player && AC.Player.reset) AC.Player.reset();
        if (AC.Player) { AC.Player.alive = true; if (AC.Player.mesh) AC.Player.mesh.visible = true; }
        placeLocalSpawn(); B.rev++; B._lastNetHp = null; B.respawnGrace = Date.now() + 1800; B.supplyArmed = false; B.supplyWarned = false; B.spawnPlaced = true;
        B.phase = 'playing'; B.deploying = false; B.respawning = false;
        if (AC.Game) { AC.Game._pullArmed = false; if (AC.Game.setState) AC.Game.setState('playing'); if (AC.Game.setBlackout) AC.Game.setBlackout(false); }
        if (AC.Audio && AC.Audio.resume) AC.Audio.resume();
        document.body.classList.remove('mp-deploy-on');
        var cv = document.getElementById('gl'); if (cv && cv.requestPointerLock) { try { cv.requestPointerLock(); } catch (e) {} }
      } catch (e) { B.error = 'deploy: ' + e.message; }
    }, 430);
  }
  function updateLoading() {
    var now = Date.now(); var t = Math.max(0, Math.min(1, (now - (B.loadingStart || now)) / 3000));
    var pct = Math.round(t * 100);
    if (pct !== B._loadingPct) { B._loadingPct = pct; var fi = document.getElementById('mpLoadFill'); if (fi) fi.style.width = pct + '%'; var pe = document.getElementById('mpLoadPct'); if (pe) pe.textContent = pct + '%'; }
    if (B.role === 'host' && t >= 1 && !B._deployAnnounced) { B._deployAnnounced = true; announceDeploy(); }
    if (t >= 1 && (B.role === 'host' || B._deploySignal)) enterDeploy();
  }
  function updateDeployPage() {
    var now = Date.now(); if (now - (B._deployTick || 0) < 80) return; B._deployTick = now;
    updateDeployButtons(); try { drawDeployMap(false); } catch (e) {}
  }
  var _deployAvatarCache = {};
  function deployAvatar(url) {
    if (!url) return null; var im = _deployAvatarCache[url]; if (!im) { im = new Image(); im.crossOrigin = 'anonymous'; im.onload = function () { B._deployTick = 0; }; im.onerror = function () {}; im.src = url; _deployAvatarCache[url] = im; } return im;
  }
  function drawDeployMap(force) {
    var cv = document.getElementById('mpDeployCanvas'); if (!cv) return;
    var rect = cv.getBoundingClientRect(); var w = Math.max(320, rect.width || window.innerWidth), h = Math.max(240, rect.height || window.innerHeight);
    var dpr = Math.min(2, window.devicePixelRatio || 1); var cw = Math.round(w * dpr), ch = Math.round(h * dpr);
    if (cv.width !== cw || cv.height !== ch) { cv.width = cw; cv.height = ch; }
    var g = cv.getContext('2d'); if (!g) return; g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
    var _dBay = DEPLOY_MAP.orientation === 'north-up', _dExt = DEPLOY_MAP.imageExtent || 15025;
    var sx = _dBay ? w / (2 * _dExt) : w / (DEPLOY_MAP.zMax - DEPLOY_MAP.zMin), sy = _dBay ? h / (2 * _dExt) : h / (DEPLOY_MAP.xMax - DEPLOY_MAP.xMin), TAU = Math.PI * 2;
    var S = sec(); var mt = myTeam(), other = mt === 'A' ? 'B' : 'A';
    /* 第 167 轮：若地图注册表提供俯视渲染图（Blender 海湾地图），直接用作底图；旧海岸线继续程序化绘制。 */
    var _md = (AC.MapRegistry && AC.MapRegistry.get(B.mapId || 'coast')) || null, _dm = _md && _md.deployMap;
    var _topUrl = (_dm && _dm.layout === 'image' && _dm.topImage) || '', _topReady = false;
    if (_topUrl) {
      if (!B._deployTopImg || B._deployTopImg._src !== _topUrl) { var _im = new Image(); _im._src = _topUrl; _im.onload = function () { B._deployTick = 0; }; _im.src = _topUrl; B._deployTopImg = _im; }
      if (B._deployTopImg.complete && B._deployTopImg.naturalWidth > 0) { try { g.drawImage(B._deployTopImg, 0, 0, w, h); _topReady = true; } catch (e) {} }
      if (!_topReady) { g.fillStyle = '#07161f'; g.fillRect(0, 0, w, h); }
    }
    if (!_topReady) {
    /* 海面 */
    var sea = g.createLinearGradient(0, 0, w, 0); sea.addColorStop(0, '#0b2433'); sea.addColorStop(1, '#07161f'); g.fillStyle = sea; g.fillRect(0, 0, w, h);
    /* 陆地：世界坐标 z 越小越靠陆地，z 越大越靠海；地图 x=世界 z，y=世界 x，因此 A 陆地在左，B 舰群在右。 */
    g.beginPath(); g.moveTo(0, 0); g.lineTo(0, h);
    for (var k = 0; k <= 80; k++) { var wx = DEPLOY_MAP.xMax - (DEPLOY_MAP.xMax - DEPLOY_MAP.xMin) * k / 80; var zc = -2300 + 520 * Math.sin(wx / 4200) + 220 * Math.sin(wx / 1250 + 1.1) - 136; var pt = deployMapPoint(zc, wx, w, h); g.lineTo(pt[0], pt[1]); }
    g.closePath(); var lg = g.createLinearGradient(0, 0, w * 0.45, 0); lg.addColorStop(0, '#223126'); lg.addColorStop(.72, '#3a4330'); lg.addColorStop(1, '#6f684d'); g.fillStyle = lg; g.fill();
    /* 网格 */
    g.lineWidth = 1; g.strokeStyle = 'rgba(160,200,205,0.10)';
    for (var gz = -10000; gz <= 10000; gz += 2000) { var gp = deployMapPoint(gz, 0, w, h); g.beginPath(); g.moveTo(gp[0], 0); g.lineTo(gp[0], h); g.stroke(); }
    for (var gx = -7000; gx <= 7000; gx += 2000) { var gq = deployMapPoint(0, gx, w, h); g.beginPath(); g.moveTo(0, gq[1]); g.lineTo(w, gq[1]); g.stroke(); }
    }
    /* 空气墙：橙色虚线圆，随地图缩放为椭圆 */
    var ori = deployMapPoint(0, 0, w, h); var wall = (AC.CFG && AC.CFG.world && AC.CFG.world.softBoundary) || (_md && _md.world && _md.world.softBoundary) || 8200;
    g.save(); g.strokeStyle = 'rgba(255,184,82,.9)'; g.lineWidth = 2; g.setLineDash([8, 7]); g.beginPath(); g.ellipse(ori[0], ori[1], wall * sx, wall * sy, 0, 0, TAU); g.stroke(); g.restore();
    /* 补给圈：A/B 各一个，虚线椭圆 */
    var teams = ['A', 'B'];
    for (var ti = 0; ti < 2; ti++) {
      var tm = teams[ti], sp = FACTION_SPAWNS[tm], cp = deployMapPoint(sp.z, sp.x, w, h), col = tm === mt ? '120,214,255' : '255,120,120';
      g.fillStyle = 'rgba(' + col + ',0.08)'; g.strokeStyle = 'rgba(' + col + ',0.88)'; g.lineWidth = 2; g.setLineDash([7, 6]);
      g.beginPath(); g.ellipse(cp[0], cp[1], SUPPLY_RADIUS * sx, SUPPLY_RADIUS * sy, 0, 0, TAU); g.fill(); g.stroke(); g.setLineDash([]);
    }
    var units = [], missiles = [], ciwsList = [], hostTeam = playerFaction(S, 'host');
    if (B.role === 'host') {
      var players = (S.room && S.room.players) || [];
      for (var pi = 0; pi < players.length; pi++) {
        var p = players[pi], px, pz, fx, fz, aliveP = false, q = null;
        if (p.id === 'host') { if (B.phase === 'playing' && AC.Player && AC.Player.alive) { px = AC.Player.pos.x; pz = AC.Player.pos.z; fx = AC.Player.forward.x; fz = AC.Player.forward.z; aliveP = true; } }
        else { var r = B.remotes[p.id]; if (r && r.alive) { px = r.x; pz = r.z; q = r.q; fx = -2 * (q[0] * q[2] + q[3] * q[1]); fz = 2 * (q[0] * q[0] + q[1] * q[1]) - 1; aliveP = true; } }
        if (aliveP) units.push({ x: px, z: pz, fx: fx, fz: fz, team: p.faction === 'B' ? 'B' : 'A', player: true, id: p.id, name: B.names[p.id] || p.name || '飞行员', avatar: B.avatars[p.id] || p.avatar || '' });
      }
      if (AC.Game && AC.Game.allies) for (var ai = 0; ai < AC.Game.allies.length; ai++) { var a = AC.Game.allies[ai]; if (a && a.alive && !a.mpProxy) units.push({ x: a.x, z: a.z, fx: a.dir ? a.dir.x : 0, fz: a.dir ? a.dir.z : -1, team: a._mpTeam || 'A', player: false }); }
      if (AC.Game && AC.Game.enemies) for (var ei = 0; ei < AC.Game.enemies.length; ei++) { var e = AC.Game.enemies[ei]; if (e && e.alive && !e.mpProxy) units.push({ x: e.x, z: e.z, fx: e.dir ? e.dir.x : 0, fz: e.dir ? e.dir.z : -1, team: e._mpTeam || (e.isAlly ? 'A' : 'B'), player: false }); }
      if (AC.Projectiles && AC.Projectiles.missiles) for (var mi = 0; mi < AC.Projectiles.missiles.length; mi++) { var m = AC.Projectiles.missiles[mi]; if (m.active) missiles.push({ x: m.x, z: m.z, dx: m.dx, dz: m.dz, team: m.owner === 'enemy' ? (hostTeam === 'A' ? 'B' : 'A') : hostTeam }); }
      for (var rid in B.remoteShots) if (Object.prototype.hasOwnProperty.call(B.remoteShots, rid)) { var rsh = B.remoteShots[rid]; if (rsh && rsh.m) for (var rm = 0; rm < rsh.m.length; rm++) { var qm = rsh.m[rm]; missiles.push({ x: qm[0], z: qm[2], dx: qm[3], dz: qm[5], team: playerFaction(S, rid) }); } }
      if (B.ciws) for (var ci = 0; ci < B.ciws.length; ci++) ciwsList.push({ x: B.ciws[ci].x, z: B.ciws[ci].z, team: B.ciws[ci].team });
    } else {
      var ms = B._mapSnap || null;
      if (ms && ms.players) {
        for (var gid in ms.players) if (Object.prototype.hasOwnProperty.call(ms.players, gid)) { var arr = ms.players[gid]; if (!arr || !arr[9]) continue; var q2 = [arr[3], arr[4], arr[5], arr[6]]; var fx2 = -2 * (q2[0] * q2[2] + q2[3] * q2[1]); var fz2 = 2 * (q2[0] * q2[0] + q2[1] * q2[1]) - 1; units.push({ x: arr[0], z: arr[2], fx: fx2, fz: fz2, team: gid === 'host' ? hostTeam : playerFaction(S, gid), player: true, id: gid, name: B.names[gid] || ((S.room.players || []).find(function (x) { return x.id === gid; }) || {}).name || '飞行员', avatar: B.avatars[gid] || '' }); }
      }
      if (ms && ms.npcs) for (var n = 0; n < ms.npcs.length; n++) { var nn = ms.npcs[n]; if (nn[10] === 0) continue; units.push({ x: nn[2], z: nn[4], fx: nn[5], fz: nn[7], team: nn[1] === 'B' ? 'B' : 'A', player: false }); }
      if (ms && ms.missiles) for (var mm = 0; mm < ms.missiles.length; mm++) { var mo = ms.missiles[mm]; var mteam = mo[6] === 2 ? (hostTeam === 'A' ? 'B' : 'A') : (mo[6] === 1 ? hostTeam : hostTeam); missiles.push({ x: mo[0], z: mo[2], dx: mo[3], dz: mo[5], team: mteam }); }
      if (ms && ms.ciwsPos) for (var cj = 0; cj < ms.ciwsPos.length; cj++) ciwsList.push({ x: ms.ciwsPos[cj][0], z: ms.ciwsPos[cj][1], team: ms.ciwsPos[cj][2] || 'A' });
    }
    /* CIWS 符号：金色菱形 + 中心点 */
    for (var kc = 0; kc < ciwsList.length; kc++) { var cc = deployMapPoint(ciwsList[kc].z, ciwsList[kc].x, w, h); g.save(); g.translate(cc[0], cc[1]); g.rotate(Math.PI / 4); g.fillStyle = 'rgba(10,22,22,.9)'; g.strokeStyle = '#f0c56e'; g.lineWidth = 2; g.fillRect(-5, -5, 10, 10); g.strokeRect(-5, -5, 10, 10); g.restore(); g.fillStyle = '#f0c56e'; g.beginPath(); g.arc(cc[0], cc[1], 2, 0, TAU); g.fill(); }
    /* 导弹：小菱形/箭头，沿航向 */
    /* 导弹：独立的细长弹体加尾翼剪影，与飞机三角形区分。 */
    for (var km = 0; km < missiles.length; km++) { var mmk = missiles[km], mp = deployMapPoint(mmk.z, mmk.x, w, h), ma = (DEPLOY_MAP.orientation === 'north-up') ? Math.atan2(mmk.dz, mmk.dx) : Math.atan2(mmk.dx, mmk.dz); g.save(); g.translate(mp[0], mp[1]); g.rotate(ma); g.fillStyle = mmk.team === mt ? '#a9edff' : '#ff9c92'; g.strokeStyle = 'rgba(5,12,16,.95)'; g.lineWidth = 1.4; g.beginPath(); g.moveTo(12, 0); g.quadraticCurveTo(8, -3, 3, -3); g.lineTo(-8, -3); g.lineTo(-8, 3); g.lineTo(3, 3); g.quadraticCurveTo(8, 3, 12, 0); g.closePath(); g.fill(); g.stroke(); g.beginPath(); g.moveTo(-5, -3); g.lineTo(-12, -7); g.lineTo(-8, -3); g.closePath(); g.fill(); g.stroke(); g.beginPath(); g.moveTo(-5, 3); g.lineTo(-12, 7); g.lineTo(-8, 3); g.closePath(); g.fill(); g.stroke(); g.fillStyle = 'rgba(5,12,16,.85)'; g.beginPath(); g.arc(3, 0, 1.4, 0, Math.PI * 2); g.fill(); g.restore(); }
    /* 飞机：小三角形，颜色按敌我，真实玩家附头像圆片 */
    for (var ku = 0; ku < units.length; ku++) {
      var u = units[ku], up = deployMapPoint(u.z, u.x, w, h), ang = (DEPLOY_MAP.orientation === 'north-up') ? Math.atan2(u.fz, u.fx) : Math.atan2(u.fx, u.fz), teamCol = u.team === mt ? '#7fd2ff' : '#ff7d73';
      g.save(); g.translate(up[0], up[1]); g.rotate(ang); g.fillStyle = teamCol; g.strokeStyle = 'rgba(5,12,16,.92)'; g.lineWidth = 2; g.beginPath(); g.moveTo(11, 0); g.lineTo(-7, -6); g.lineTo(-3, 0); g.lineTo(-7, 6); g.closePath(); g.fill(); g.stroke(); g.restore();
      if (u.player) {
        var avx = up[0], avy = up[1] - 19, avr = 11; var im = deployAvatar(u.avatar);
        g.save(); g.beginPath(); g.arc(avx, avy, avr, 0, TAU); g.closePath(); g.fillStyle = u.team === mt ? '#12354a' : '#4a1d20'; g.fill(); g.clip();
        if (im && im.complete && im.naturalWidth > 0) { try { g.drawImage(im, avx - avr, avy - avr, avr * 2, avr * 2); } catch (e) {} } else { g.fillStyle = '#e6dcc3'; g.font = '700 12px "Noto Sans SC", sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText((u.name || '飞').slice(0, 1), avx, avy + 1); }
        g.restore(); g.strokeStyle = teamCol; g.lineWidth = 1.6; g.beginPath(); g.arc(avx, avy, avr, 0, TAU); g.stroke();
      }
    }
  }
  function showMapPreloading(mapId) {
    ensureDeployUI(); setLoadingBackground(mapId); var l = document.getElementById('mpLoading'), d = document.getElementById('mpDeploy');
    if (l) l.classList.remove('hidden'); if (d) { d.classList.add('hidden'); d.classList.remove('mp-deploy-leaving'); }
    var tip = document.getElementById('mpLoadTip'); if (tip) tip.textContent = '正在加载地图资源…';
    var fill = document.getElementById('mpLoadFill'); if (fill) fill.style.width = '12%';
    var pct = document.getElementById('mpLoadPct'); if (pct) pct.textContent = '加载中';
    var tt = document.getElementById('mpLoadTimer'); var md = AC.MapRegistry && AC.MapRegistry.get(mapId); if (tt) tt.textContent = (md && md.name) || '地图加载';
    document.body.classList.add('mp-deploy-on');
  }
  function startAfterMapPreload(mapId, isGuest, msg) {
    if (B._preloadingMap !== mapId) return;
    B._preloadingMap = '';
    if (!isGuest) {
      var S = sec();
      if (!AC.MapAssets.ready(mapId)) {
        hideDeployScreens(); if (S && S.room && S.room.settings) S.room.settings.map = 'coast';
        if (AC.MP && AC.MP.toast) AC.MP.toast('地图加载失败，已回退海岸线');
        startHost(); return;
      }
      startHost(); return;
    }
    if (!AC.MapAssets.ready(mapId)) { hideDeployScreens(); if (AC.MP && AC.MP.toast) AC.MP.toast('地图加载失败，已断开对局'); if (AC.MP && AC.MP.leaveRoom) AC.MP.leaveRoom('地图加载失败'); return; }
    startGuest(msg); return;
  }
  function beginMapPreload(mapId, isGuest, msg) {
    if (B._preloadingMap === mapId) return;
    B._preloadingMap = mapId; showMapPreloading(mapId);
    AC.MapAssets.preload(mapId).then(function () { startAfterMapPreload(mapId, isGuest, msg); }, function () { startAfterMapPreload(mapId, isGuest, msg); });
  }
  function startHost() {
    if (B.active) return false;
    var S = sec(); if (!S) return false;
    if (AC.MP.canStartBattle && !AC.MP.canStartBattle()) return false;
    var _preMap = (AC.MapRegistry && AC.MapRegistry.resolveRoomMap && AC.MapRegistry.resolveRoomMap((S.room.settings && S.room.settings.map) || 'coast')) || 'coast';
    var _preDef = AC.MapRegistry && AC.MapRegistry.get(_preMap);
    if (_preDef && _preDef.assets && AC.MapAssets && !AC.MapAssets.ready(_preMap)) { beginMapPreload(_preMap, false, null); return true; }
    document.body.classList.add('mp-battle-on');
    B.active = true; B.role = 'host'; B.selfId = 'host'; B.hostId = 'host'; B.period = (S.room.settings.period === 'night') ? 'night' : 'day'; B.remotes = {}; B.sendAcc = 0; B.error = ''; setupMenuState();
    try { S.matchActive = true; } catch (e0) {}
    var _mapId = applyMapDef((S.room.settings && S.room.settings.map) || 'coast');
    var room = document.getElementById('mpRoom'); if (room) room.classList.add('hidden');
    AC.Game._mpBattle = B;
    setupHostHandlers();
    try {
      AC.Game.startGame(B.period === 'night' ? 'night' : 'day', _mapId);
    } catch (e) {
      B.error = 'startGame: ' + e.message; B.active = false; AC.Game._mpBattle = null; if (room) room.classList.remove('hidden'); return false;
    }
    beginLoading();
    /* 通知房间里所有访客一起进入原版游戏。 */
    for (var pid in S.links) if (Object.prototype.hasOwnProperty.call(S.links, pid)) AC.MP._sendToPeer(pid, { t: 'mp-start', period: B.period, mapId: B.mapId || 'coast' });
    return true;
  }
  function startGuest(msg) {
    if (B.active) return false;
    var S = sec(); if (!S) return false;
    var _gPreMap = (AC.MapRegistry && AC.MapRegistry.resolveRoomMap && AC.MapRegistry.resolveRoomMap((msg && msg.mapId) || 'coast')) || 'coast';
    var _gPreDef = AC.MapRegistry && AC.MapRegistry.get(_gPreMap);
    if (_gPreDef && _gPreDef.assets && AC.MapAssets && !AC.MapAssets.ready(_gPreMap)) { beginMapPreload(_gPreMap, true, msg); return true; }
    document.body.classList.add('mp-battle-on');
    B.active = true; B.role = 'guest'; B.selfId = S.selfId || ''; B.hostId = 'host'; B.period = (msg && msg.period === 'night') ? 'night' : 'day'; B.remotes = {}; B.sendAcc = 0; B.error = ''; setupMenuState();
    try { S.matchActive = true; } catch (e0) {}
    var _gmapId = applyMapDef((msg && msg.mapId) || 'coast');
    var room = document.getElementById('mpRoom'); if (room) room.classList.add('hidden');
    AC.Game._mpBattle = B;
    setupGuestHandlers();
    try { AC.Game.startGame(B.period === 'night' ? 'night' : 'day', _gmapId); } catch (e) { B.error = 'startGuest: ' + e.message; B.active = false; AC.Game._mpBattle = null; if (room) room.classList.remove('hidden'); return false; }
    beginLoading();
    return true;
  }

  /* 房间保留连接，仅退出本局并回到联机设置。房主菜单的“结束本局”和结算页的“返回房间”都走这里。 */
  function resetBattleForRoom() {
    B.active = false; B.menuOpen = false; B.scoreboard = false; B.phase = 'room'; B.deploying = false; B.respawning = false;
    releasePointerControl(); clearProxies(); if (AC.MP && AC.MP.Feed) AC.MP.Feed.clear();
    if (AC.MP && AC.MP.Tags) AC.MP.Tags.clear();
    if (AC.Audio && AC.Audio.stopEngine) AC.Audio.stopEngine();
    hideDeployScreens(); clearHostWeaponVisuals();
    var mm = document.getElementById('mpMatchMenu'); if (mm) mm.classList.add('hidden');
    var er = document.getElementById('mpEndResult'); if (er) er.classList.add('hidden');
    var sb = document.getElementById('mpScoreboard'); if (sb) sb.classList.add('hidden');
    var rp = document.getElementById('mpRespawn'); if (rp) rp.style.display = 'none';
    var tp = document.getElementById('mpTopTimer'); if (tp) tp.style.display = 'none';
    var tw = document.getElementById('mpThreatWarn'); if (tw) tw.style.display = 'none';
    var fb = document.getElementById('mpFeed'); if (fb) fb.classList.add('hidden');
    document.body.classList.remove('mp-battle-on');
    var S = sec(); if (S) { S.matchActive = false; S.midInvite = false; }
    if (AC.Game) {
      AC.Game._mpBattle = null; AC.Game._pullArmed = false;
      try { AC.Game.quitToMenu(); AC.Game.openModeSelect(); } catch (e1) {}
      try { if (AC.Display && AC.Display.enterTask) AC.Display.enterTask(); } catch (e2) {}
    }
    if (AC.MP && AC.MP.showRoomPage) AC.MP.showRoomPage();
  }
  function hostReturnToRoom() {
    if (!B.active || B.role !== 'host') return;
    var S = sec(); var msg = { t: 'mp-return-room' }; var raw = JSON.stringify(msg);
    if (S && S.links) for (var pid in S.links) if (Object.prototype.hasOwnProperty.call(S.links, pid)) {
      if (AC.MP && AC.MP._sendToPeer) { try { AC.MP._sendToPeer(pid, msg); } catch (e0) {} }
      var lk = S.links[pid]; if (lk && lk.fast && lk.fast.readyState === 'open') { try { lk.fast.send(raw); } catch (e1) {} }
    }
    resetBattleForRoom();
  }
  function onReturnToRoom() { if (!B.active) return; resetBattleForRoom(); }

  /* 第 141 轮：房主结束本局 → 原版对局结束，各端显示简化个人结算并调用 reportMp（只报累计击落+时长）。 */
  function hostEndMatch() {
    if (!B.active || B.role !== 'host') return;
    var S = sec(); hostSendSnapshot();
    var _endPayload = { t: 'mp-end', times: B.timeBy, killsBy: B.killsBy, deathsBy: B.deathsBy, scores: B.scoreBy, elapsed: B.matchTime };
    function _sendEnd() {
      if (!S || !S.links) return;
      var raw = JSON.stringify(_endPayload);
      for (var pid in S.links) if (Object.prototype.hasOwnProperty.call(S.links, pid)) {
        var lk = S.links[pid]; if (!lk) continue;
        /* 双重投递：控制信道可能因缓冲/后台节流变慢，可靠快信道也发一份。 */
        if (AC.MP && AC.MP._sendToPeer) { try { AC.MP._sendToPeer(pid, _endPayload); } catch (e) {} }
        if (lk.fast && lk.fast.readyState === 'open') { try { lk.fast.send(raw); } catch (e2) {} }
      }
    }
    _sendEnd();
    /* 房主立即进入结算，但短时间重发终局消息，避免正处于部署/死亡过渡的客户机只收到一次后丢失。 */
    [260, 850, 1800].forEach(function (ms) { setTimeout(_sendEnd, ms); });
    finishMatchLocal('房主结束了本局');
  }
  function finishMatchLocal(reason) {
    if (!B.active) return;
    var kills = (B.role === 'guest') ? (B.myKills || 0) : ((AC.Game && AC.Game.kills) || 0);
    var time = Math.round(B.matchTime || 0);   /* 同一局的结算时长以房主共享对局时钟为准 */
    var deaths = (B.role === 'guest') ? (B.myDeaths || 0) : (B.deathsBy.host || 0);
    var score = (B.role === 'guest') ? (B.myScore || 0) : (B.scoreBy.host || 0);
    /* 第 158 轮：「数据不上榜」是全局设置，多人结算、累计击落与时长同样禁止上传。 */
    var _rankBlocked = !!(AC.Lobby && AC.Lobby.settings && AC.Lobby.settings.noUpload);
    if (!_rankBlocked) { try { if (AC.Toy && AC.Toy.reportMp) AC.Toy.reportMp({ kills: kills, time: time }); } catch (e) {} }
    if (B._rosterTimers) { for (var _rt2 = 0; _rt2 < B._rosterTimers.length; _rt2++) clearTimeout(B._rosterTimers[_rt2]); } B._rosterTimers = [];
    B.active = false; B.menuOpen = false; B.scoreboard = false; B.phase = 'result'; B.deploying = false; B.respawning = false; releasePointerControl(); if (AC.MP && AC.MP.Feed) AC.MP.Feed.clear(); if (AC.MP && AC.MP.Feed) { var _fb = document.getElementById('mpFeed'); if (_fb) _fb.classList.add('hidden'); }
    hideDeployScreens();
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
      res.innerHTML = '<div class="mp-result-card"><h1>战斗结束</h1><div class="mp-result-sub" id="mpEndSub"></div><div class="mp-result-stats"><div class="mp-rrow"><span>本局得分</span><b id="mpEndScore">0</b></div><div class="mp-rrow"><span>本局击落</span><b id="mpEndKills">0 架</b></div><div class="mp-rrow"><span>本局阵亡</span><b id="mpEndDeaths">0 次</b></div><div class="mp-rrow"><span>本局游玩时长</span><b id="mpEndTime">0:00</b></div></div><p class="mp-result-note" id="mpEndWait" style="display:none">等待房主开始下一局，或点击返回大厅离开房间。</p><p class="mp-result-note" id="mpResultNote">联机得分不计入排行榜；累计击落与飞行时长已通过 reportMp 尝试计入累计榜。访客命中经房主结算，访客击落由房主计入并随快照下发。</p><div class="mp-result-table" id="mpResultTable"></div><div class="mp-result-btns"><button class="btn primary" id="mpEndReturnRoom" type="button">返回房间</button><button class="btn ghost" id="mpEndReturn" type="button">返回大厅</button></div></div>';
      document.getElementById('mpEndReturnRoom').addEventListener('click', function () { res.classList.add('hidden'); hostReturnToRoom(); });
      document.getElementById('mpEndReturn').addEventListener('click', function () { res.classList.add('hidden'); leaveOriginalToRoom(''); });
    }
    res.classList.remove('hidden');
    var _rrBtn = document.getElementById('mpEndReturnRoom'); if (_rrBtn) _rrBtn.style.display = B.role === 'host' ? '' : 'none';
    var _waitNote = document.getElementById('mpEndWait'); if (_waitNote) _waitNote.style.display = B.role === 'host' ? 'none' : '';
    document.getElementById('mpEndSub').textContent = reason || '';
    var _note = document.getElementById('mpResultNote'); if (_note) _note.textContent = _rankBlocked ? '已开启「数据不上榜」，本局成绩仅保存在本机，不会上传排行榜。' : '联机得分不计入排行榜；累计击落与飞行时长已通过 reportMp 尝试计入累计榜。访客命中经房主结算，访客击落由房主计入并随快照下发。';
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
    if (m && m.elapsed != null) B.matchTime = Number(m.elapsed) || B.matchTime;
    finishMatchLocal('房主结束了本局');
  }

  /* 第 139 轮：本机（玩家）被房主权威判定击落或自己坠毁后的 5 秒倒计时自动复活。 */
  /* 第 160 轮：阵亡后不再原地 5 秒自动复活，而是沿用原版死亡黑屏过渡回部署页，重新选择出生点并部署。 */
  function startRespawn() {
    if (B.respawning || B.phase !== 'playing') return;
    B.respawning = true; releasePointerControl();
    setTimeout(function () {
      if (!B.active || B.phase !== 'playing') { B.respawning = false; return; }
      try { if (AC.Game && AC.Game.setBlackout) AC.Game.setBlackout(true); } catch (e) {}
      setTimeout(function () {
        if (!B.active) { B.respawning = false; return; }
        setLocalUndeployed();
        B.respawning = false; B.phase = 'deploy'; B.deploying = true; B.deploySelected = myTeam(); B.deployCooldownUntil = Date.now() + 10000;
        ensureDeployUI(); var l = document.getElementById('mpLoading'); if (l) l.classList.add('hidden');
        var d = document.getElementById('mpDeploy'); if (d) { d.classList.remove('hidden'); d.classList.remove('mp-deploy-leaving'); }
        document.body.classList.add('mp-deploy-on'); document.body.classList.add('mp-battle-on');
        try { if (AC.Game) { AC.Game._pullArmed = false; if (AC.Game.setState) AC.Game.setState('playing'); } } catch (e) {}
        updateDeployButtons(); updateTimerHud(); B._deployTick = 0;
      }, 430);
    }, 650);
  }
  function updateRespawn() { /* 旧版 5 秒倒计时入口保留为空壳，避免旧调用路径误触自动复活。 */ }
  function respawnLocal() { deployNow(); }
  function onLocalDeath() {
    if (B.role === 'host') {
      B.deathsBy.host = (B.deathsBy.host || 0) + 1;
      var _fresh = (B._pendingKillerAt && Date.now() - B._pendingKillerAt < 3500);
      var _ka = (_fresh && B._pendingKiller) ? B._pendingKiller : null;
      var _ki = null;
      if (_fresh && B._pendingShooterId) _ki = feedActorFromId(B._pendingShooterId);
      if (!_ki && _ka) { if (_ka._mpAiName) _ki = feedAi(_ka); else if (_ka === AC.Player) _ki = feedPlayer('host'); else if (_ka.mpId) _ki = feedActorFromId(_ka.mpId); }
      recordDeathEvent('host', feedPlayer('host'), _ki, _ki ? (B._pendingCause || 'gun') : 'crash');
      B._pendingKiller = null; B._pendingShooterId = '';
    }
  }
  function onDeathTimer() { if (!B.respawning) startRespawn(); }

  /* 第 142 轮：海岸线地图上两个阵营的出生点各自有一个补给圈。
     半径 3600m，小于原版近防炮射程 5200m；比原单圈 2200m 大，但两个出生点之间不重叠。
     规则仍是：初始在区内不补给，飞出本阵营补给圈再飞回才补给。 */
  var SUPPLY_RADIUS = 3600;
  var FACTION_SPAWNS = { A: { x: -2300, y: 1300, z: -6000 }, B: { x: 2200, y: 1000, z: 5000 } };
  function applyMapDef(id) {
    var reg = AC.MapRegistry, d = reg && reg.get(id);
    if (!d || !d.enabled) d = reg && reg.get('coast');
    if (!d) { B.mapId = 'coast'; return 'coast'; }
    B.mapId = d.id;
    if (d.spawns && d.spawns.A && d.spawns.B) { FACTION_SPAWNS = { A: Object.assign({}, d.spawns.A), B: Object.assign({}, d.spawns.B) }; }
    SUPPLY_RADIUS = d.supplyRadius || 3600;
    if (d.deployMap) { DEPLOY_MAP.zMin = d.deployMap.zMin; DEPLOY_MAP.zMax = d.deployMap.zMax; DEPLOY_MAP.xMin = d.deployMap.xMin; DEPLOY_MAP.xMax = d.deployMap.xMax; DEPLOY_MAP.orientation = d.deployMap.orientation || ''; DEPLOY_MAP.imageExtent = d.deployMap.imageExtent || 15025; }
    if (d.supplyZones && d.supplyZones.length) B.supplyZones = d.supplyZones.map(function (z) { return { x: z.x, z: z.z }; });
    B.supplyRadius = SUPPLY_RADIUS;
    return d.id;
  }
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
    var _md = AC.MapRegistry && AC.MapRegistry.get(B.mapId || 'coast'), _defs = (_md && _md.ciws && _md.ciws.length) ? _md.ciws : [
      { team: 'A', x: -3000, z: -6300, yFromGround: 16 }, { team: 'A', x: -1600, z: -6300, yFromGround: 16 },
      { team: 'B', x: 2200, z: 5000, y: 34 }, { team: 'B', x: 1020, z: 5280, y: 27 } ];
    B.ciws = _defs.map(function (c, i) { var y = c.y; if (y == null) y = Math.max(20, (G ? G.groundHeightAt(c.x, c.z) : 0) + (c.yFromGround != null ? c.yFromGround : 16)); return { team: c.team, x: c.x, y: y, z: c.z, cd: 1.2 + ((i * 0.35) % 0.7) }; });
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
      try { for (var _shot = 0; _shot < CIWS_TRACERS; _shot++) { var _cb = AC.Projectiles.enemyFire({ x: c.x, y: c.y, z: c.z }, { x: ax, y: ay, z: az }, AGUN, { owner: c.team === hostTeam ? 'ally' : 'enemy' }); if (_cb) _cb._mpCiws = true; } } catch (e) {}
      B._ciwsShots.push({ id: ++B._ciwsSeq, x: c.x, y: c.y, z: c.z, ax: ax, ay: ay, az: az }); if (B._ciwsShots.length > 12) B._ciwsShots.shift();
      try { if (AC.Audio && AC.Audio.ciwsPass) AC.Audio.ciwsPass(Math.sqrt(bestD), 0); } catch (e2) {}
      c.cd = CIWS_CD;
    }
  }

  /* 第 163 轮：联机 AI 与玩家一样从各自阵营出生点起飞，保持小型编队间距，不再使用单人波次的随机远处出生位置。 */
  function placeAiAtTeamSpawn(a, team, slot) {
    if (!a || !a.spawn) return;
    var sp = FACTION_SPAWNS[team === 'B' ? 'B' : 'A'];
    var gy = (AC.World && AC.World.groundHeightAt) ? AC.World.groundHeightAt(sp.x, sp.z) : 0;
    var baseY = Math.max(sp.y, gy + 950);
    var dx = -sp.x, dz = -sp.z, l = Math.sqrt(dx * dx + dz * dz) || 1; dx /= l; dz /= l;
    var px = -dz, pz = dx, k = slot | 0, s = (k % 2 === 0 ? 1 : -1) * Math.ceil(k / 2) * 170;
    var x = sp.x + px * s, z = sp.z + pz * s, y = baseY + ((k % 3) - 1) * 55;
    var dir = new THREE.Vector3(dx, 0.015, dz);
    var speed = (a.def && a.def.speedMax) ? a.def.speedMax * 0.72 : 220;
    try { a.spawn(x, y, z, dir, speed); } catch (e) {}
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
      if (a) { placeAiAtTeamSpawn(a, team, have); assignAiName(a, team); }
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
    var slots = { A: 0, B: 0 };
    for (var k = 0; k < jobs.length; k++) {
      var job = jobs[k], a = null;
      try { a = (job.team === hostTeam) ? AC.Game.spawnAlly('wingman') : AC.Game.spawnEnemy(job.type); } catch (e) { a = null; }
      if (a) { placeAiAtTeamSpawn(a, job.team, slots[job.team]++); assignAiName(a, job.team); }
    }
    B.aiRespawnAt = { A: 0, B: 0 };
  }

  /* 第 186 轮：房主权威的两机机身碰撞。只用小半径球体包住机身，不按翼展判定；同归且做阵营规则。 */
  function collisionRadius(a) {
    if (a === AC.Player) return 4.2;
    if (a && a.mpProxy) return 5.2;
    var ms = (a && a.def && a.def.modelSize) || 12;
    return Math.max(3.2, Math.min(6.0, ms * 0.3));
  }
  function checkAircraftCollisions() {
    if (B.role !== 'host' || !AC.Game || !AC.Player) return;
    var S = sec(), G = AC.Game, acts = [];
    if (AC.Player.alive && !AC.Player.dying) acts.push({ key: 'host', a: AC.Player, x: AC.Player.pos.x, y: AC.Player.pos.y, z: AC.Player.pos.z, r: collisionRadius(AC.Player), team: myTeam(), pid: 'host', info: feedPlayer('host') });
    for (var id in B.proxies) if (Object.prototype.hasOwnProperty.call(B.proxies, id) && id.indexOf('npc_') !== 0) {
      var pa = B.proxies[id]; if (!pa || pa.alive === false || pa.dying || pa.health <= 0) continue;
      acts.push({ key: id, a: pa, x: pa.x, y: pa.y, z: pa.z, r: collisionRadius(pa), team: playerFaction(S, id), pid: id, info: feedPlayer(id) });
    }
    var pool = (G.allies || []).concat(G.enemies || []);
    for (var i = 0; i < pool.length; i++) {
      var a = pool[i]; if (!a || a.mpProxy || a.uid == null || !a.alive || a.dying) continue;
      acts.push({ key: 'npc_' + a.uid, a: a, x: a.x, y: a.y, z: a.z, r: collisionRadius(a), team: a._mpTeam || (a.isAlly ? 'A' : 'B'), pid: null, info: { n: a._mpAiName || 'AI', t: a._mpTeam || (a.isAlly ? 'A' : 'B') } });
    }
    for (var i = 0; i < acts.length; i++) for (var j = i + 1; j < acts.length; j++) {
      var A = acts[i], C = acts[j]; if (!A.a.alive || !C.a.alive || A.a.dying || C.a.dying) continue;
      var dx = A.x - C.x, dy = A.y - C.y, dz = A.z - C.z, rr = A.r + C.r;
      if (dx * dx + dy * dy + dz * dz > rr * rr) continue;
      var now = Date.now(), friendly = A.team === C.team;
      B._lastDeathAt[A.key] = now; B._lastDeathAt[C.key] = now; B._damageBy[A.key] = null; B._damageBy[C.key] = null;
      feedPush({ k: 'collision', ks: [{ n: A.info.n, t: A.info.t }, { n: C.info.n, t: C.info.t }], cause: 'collision' });
      /* 敌方互撞：双方玩家各记一个击杀并各得 100 分；友军相撞只记死亡，不计击杀/得分。 */
      if (!friendly) {
        for (var z = 0; z < 2; z++) {
          var w = z === 0 ? A : C; if (!w.pid) continue;
          if (w.pid === 'host') { G.kills = (G.kills || 0) + 1; G.score = (G.score || 0) + 100; B.killsBy.host = G.kills; B.scoreBy.host = G.score; }
          else { B.killsBy[w.pid] = (B.killsBy[w.pid] || 0) + 1; B.scoreBy[w.pid] = (B.scoreBy[w.pid] || 0) + 100; }
        }
      }
      for (var z2 = 0; z2 < 2; z2++) {
        var q = z2 === 0 ? A : C;
        try { q.a.applyDamage(1e9, q.x, q.y, q.z, 'collision'); } catch (e) {}
      }
      /* 本帧只允许每个存活对象参与一次碰撞，避免三机同点重复结算。 */
      break;
    }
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
    if (B.phase === 'loading') updateLoading();
    if (B.role === 'host' && B._deployAnnounced) announceDeploy();
    if (B.phase === 'deploy') updateDeployPage();
    if (B.phase === 'playing' && !B.spawnPlaced && AC.Game && AC.Game.state === 'playing' && AC.Player) { B.spawnPlaced = true; placeLocalSpawn(); }
    if (B.phase === 'playing' && !B.respawning) updateSupplyZone();
    if (B.role === 'host' && !B.aiSpawned && AC.Game && AC.Game.state === 'playing') spawnAiFromSettings(S);
    if (B.role === 'host') { initCiws(); }
    if (B.role === 'host' && B.aiSpawned) updateAiRespawn(S);
    if (B.role === 'host') updateCiws(dt);
    // 第 186 轮：访客失联/最小化超过 350ms，房主用最后速度前推权威代理，并标记需要姿态回同步。
    if (B.role === 'host') {
      var _nowEx = Date.now();
      for (var _exId in B.remotes) if (Object.prototype.hasOwnProperty.call(B.remotes, _exId)) {
        var _r = B.remotes[_exId]; if (!_r) continue;
        var _age = _nowEx - (_r._rxAt || _nowEx);
        if (_age > 350 && _r.alive && !(B.proxies[_exId] && (B.proxies[_exId].dying || B.proxies[_exId].health <= 0 || B.proxies[_exId].alive === false))) {
          if (!B._needResync[_exId]) B._needResync[_exId] = true;
          var _dtE = Math.min(0.1, (_nowEx - (_r._exAt || _nowEx)) / 1000); _r._exAt = _nowEx;
          if (_dtE > 0) { var _damp = Math.exp(-_dtE / 5); _r.vx = (_r.vx || 0) * _damp; _r.vy = (_r.vy || 0) * _damp; _r.vz = (_r.vz || 0) * _damp; _r.x += _r.vx * _dtE; _r.y += _r.vy * _dtE; _r.z += _r.vz * _dtE; _r.speed = Math.sqrt(_r.vx * _r.vx + _r.vy * _r.vy + _r.vz * _r.vz); }
        } else { _r._exAt = 0; }
      }
    }
    // 更新远端代理
    for (var id in B.remotes) if (Object.prototype.hasOwnProperty.call(B.remotes, id)) updateProxy(id, B.remotes[id], playerFaction(S, id));
    smoothProxies(dt);
    if (B.role === 'host' && B.phase === 'playing' && AC.Game && AC.Game.state === 'playing') checkAircraftCollisions();
    if (B.role === 'host') {
      for (var _did in B.proxies) if (Object.prototype.hasOwnProperty.call(B.proxies, _did) && _did.indexOf('npc_') !== 0) {
        var _da = B.proxies[_did]; if (!_da) continue;
        var _deadNow = (_da.health <= 0 || _da.dying || _da.alive === false);
        if (_deadNow && !_da._netDead) { _da._netDead = true; if (_da._mpEverAlive) { B.deathsBy[_did] = (B.deathsBy[_did] || 0) + 1; var _nowD = Date.now(); if (!B._lastDeathAt[_did] || _nowD - B._lastDeathAt[_did] > 1500) recordDeathEvent(_did, feedPlayer(_did), null, 'crash'); } }
        else if (!_deadNow && _da._netDead) { _da._netDead = false; }
      }
    }
    if (B.role === 'host' && AC.Game) {
      var _aiNow = {}, _allAiNow = (AC.Game.allies || []).concat(AC.Game.enemies || []);
      for (var _aix = 0; _aix < _allAiNow.length; _aix++) { var _aa = _allAiNow[_aix]; if (!_aa || _aa.mpProxy || _aa.uid == null) continue; if (_aa.alive && !_aa.dying) _aiNow['npc_' + _aa.uid] = { n: _aa._mpAiName || 'AI', t: _aa._mpTeam || (_aa.isAlly ? 'A' : 'B') }; }
      for (var _aik in B._aiMemo) if (Object.prototype.hasOwnProperty.call(B._aiMemo, _aik) && !_aiNow[_aik]) { var _old = B._aiMemo[_aik]; var _nd = Date.now(); if (!B._lastDeathAt[_aik] || _nd - B._lastDeathAt[_aik] > 1500) recordDeathEvent(_aik, _old, null, 'crash'); }
      B._aiMemo = _aiNow;
    }
    if (AC.MP.Tags) AC.MP.Tags.update(dt);
    B.sendAcc += dt;
    if (B.sendAcc >= 1 / 15) {
      B.sendAcc = 0;
      B.sent = (B.sent || 0) + 1;
      if (B.role === 'host') hostSendSnapshot();
      else if (S.hostLink && S.hostLink.fast && S.hostLink.fast.readyState === 'open') {
        try {
          var _gwl = collectLocalWeapons();
          var _gpt = collectPlayerThreatInfo();
          var _gcorr = B._needCorrAck ? 1 : 0; B._needCorrAck = false;
          S.hostLink.fast.send(JSON.stringify({ t: 'mpp', corr: _gcorr, st: playerState(), rv: B.rev, av: myAvatarUrl(), nm: myNickName(), idk: myIdentity(), shotsB: _gwl.b, shotsM: _gwl.m, shotsF: _gwl.f, lockId: _gpt.lockId, mslIds: _gpt.mslIds }));
        } catch (e) {}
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
    updateTimerHud(); updateThreatHud(); if (AC.MP && AC.MP.Feed) AC.MP.Feed.render();
    if (B.scoreboard) renderScoreboard();
    if (B.menuOpen) fillMenu();
  }

  /* 给原版 Game 的钩子用：原版暂停/死亡/回大厅在联机时的行为后续再细化。 */
  function isActive() { return !!B.active; }
  B.update = update;
  B.state = state;     /* 第 199 轮：原版 12-game 告警注入依赖 _mpBattle.state()；B 必须有此方法。 */   // 原版 Game._mpBattle = B 时能调用此方法
  B.onLocalDeath = onLocalDeath; B.onDeathTimer = onDeathTimer; B.onPointerLockLost = onPointerLockLost; B.onEnemyKilled = onEnemyKilled; B.onAllyKilled = onAllyKilled; B.noteAttacker = noteAttacker; B.noteGameDamage = noteGameDamage; B.noteDamageActor = noteDamageActor;
  AC.MP.Battle = {
    isActive: isActive, state: state, _applyHostWeaponVisuals: applyHostWeaponVisuals, _applyGhostFlares: applyHostFlareVisuals, startHost: startHost, startGuest: startGuest,
    update: update, leaveToRoom: leaveOriginalToRoom, onLocalDeath: onLocalDeath, onDeathTimer: onDeathTimer, onEndMessage: onEndMessage, onGuestLeft: onGuestLeft, onMidGuest: onMidGuest, onReturnToRoom: onReturnToRoom, onScuttle: onScuttle, onPointerLockLost: onPointerLockLost, maskCiwsBullets: maskCiwsBullets, isInputBlocked: isInputBlocked, onDeploySignal: onDeploySignal, onMenuKey: onMenuKey, applyGhostFlares: applyHostFlareVisuals, onEnemyKilled: onEnemyKilled, onAllyKilled: onAllyKilled, noteAttacker: noteAttacker
  };
})(window.AC = window.AC || {});
