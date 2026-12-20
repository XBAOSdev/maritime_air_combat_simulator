/* ============================================================================
 * 21-mp-room.js —— 正式联机（第 135 轮第一版：入口 / 房间 / 邀请 / 设置同步）
 *
 * 范围：房主权威星型房间，最多 8 人（1 房主 + 7 访客）；手动复制 SDP 邀请码
 * （每个访客一份独立邀请，公共 STUN 辅助）。房间设置：对局时长、A/B 阵营
 * AI 数量、地图（海岸线）、昼夜。房主可调整所有人的阵营，访客只能改自己；
 * 访客的所有设置只读并实时同步。踢人先确认。admin 口令打开旧工程测试页。
 *
 * 注意：这一版先把「房间与配对」做通；开始战斗之后的联机地图 / 权威飞行
 * 与战斗在后续轮次接入（按钮目前会明确提示尚未接入，不会假装开局）。
 * 对外入口 AC.MP；网络层按以后可替换信令/ICE 的方式留了 STUN_URLS/配置位。
 * ========================================================================== */
(function (AC) {
  'use strict';

  var MAX_PLAYERS = 8;
  var AI_TOTAL_MAX = 16;
  var DEFAULT_AI_A = 4;
  var DEFAULT_AI_B = 4;
  var DURATIONS = [5, 10, 15, 'inf'];
  var GATHER_MS = 6000;
  /* 第 136 轮修复：手动交换应答码是人工步骤（聊天转发、复制粘贴）可能远超 25 秒，
     所以「等房主开始连接」不设短超时（只留 10 分钟清理长时间挂着的连接）；
     房主点「完成连接」后 / 访客开始建连后，才用 ICE 的连接超时 45 秒。 */
  var CONNECT_MS = 45000;
  var ANSWER_WAIT_MS = 600000;
  /* 第 198 轮：只使用 B 站 Toy 生态内的 STUN，不向其他第三方 STUN 发起联机地址发现请求。 */
  var STUN_URLS = [
    'stun:stun.chat.bilibili.com:3478'
  ];
  var INVITE_HINT = '点对点直连没有统一房间号，每位好友都需单独生成一份邀请码。请只把邀请码发给信任的个人或组织，请勿将邀请码暴露到任何公开领域。';

  var S = null;
  var els = null;
  var wired = false;
  var toastTimer = null;

  function $(id) { return document.getElementById(id); }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function isHost() { return !!S && S.role === 'host'; }
  function defaultSettings() {
    return { aiA: DEFAULT_AI_A, aiB: DEFAULT_AI_B, durationIndex: 1, map: 'bay', period: 'day' };
  }
  function newState(role) {
    return {
      role: role, selfId: role === 'host' ? 'host' : '', open: false, joined: role === 'host',
      room: { rev: 0, hostId: 'host', phase: 'lobby', settings: defaultSettings(), players: [] },
      links: {}, pending: null, hostLink: null, nextPid: 0, modal: null, aiToken: 0
    };
  }

  function myName() {
    var n = '';
    try { n = (AC.Toy && AC.Toy.nickname && AC.Toy.nickname()) || ''; } catch (e) {}
    n = String(n || '').trim();
    return n || '飞行员';
  }

  function safeAvatarUrl(u) { u = String(u || '').trim(); if (!u) return ''; if (AC.MP && AC.MP.Tags && AC.MP.Tags.safeAvatar) return AC.MP.Tags.safeAvatar(u); return (/^https?:\/\//i.test(u) || /^data:image\//i.test(u)) ? u : ''; }
  function defaultAvatarUrl(name) { try { if (AC.MP && AC.MP.Tags && AC.MP.Tags.defaultAvatar) return AC.MP.Tags.defaultAvatar(name || '飞行员'); } catch (e) {} return ''; }
  function myAvatar() { try { return safeAvatarUrl((AC.Toy && AC.Toy.avatar && AC.Toy.avatar()) || ''); } catch (e) { return ''; } }
  /* 第 201 轮：Toy 的昵称/头像可能在建房、连接建立之后才由授权回调返回；补发身份，不再永远停在飞行员。 */
  function syncSelfProfile() {
    if (!S || !S.open) return;
    if (S.role === 'host') {
      var hp = null; for (var i = 0; i < S.room.players.length; i++) if (S.room.players[i].id === 'host') { hp = S.room.players[i]; break; }
      if (!hp) return;
      var changed = false, nm = makeUniqueName(myName(), 'host'), av = myAvatar();
      if (hp.name !== nm) { hp.name = nm; changed = true; }
      if ((hp.avatar || '') !== av) { hp.avatar = av; changed = true; }
      if (changed) { S.room.rev++; broadcastRoom(); renderRoom(); }
    } else if (S.joined && S.hostLink) {
      sendCtrl(S.hostLink, { t: 'profile', name: myName(), avatar: myAvatar() });
    }
  }
  function primeProfile() {
    try {
      if (AC.Toy && AC.Toy.requestAuth) {
        var pr = AC.Toy.requestAuth(false);
        if (pr && pr.then) pr.then(function () { syncSelfProfile(); }, function () {});
      }
    } catch (e) {}
  }
  function toast(text) {
    if (!els || !els.toast) return;
    els.toast.textContent = text || '';
    els.toast.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { if (els && els.toast) els.toast.classList.remove('on'); }, 2600);
  }

  function modalMsg(text, cls) {
    if (!els || !els.modalMsg) return;
    els.modalMsg.textContent = text || '';
    els.modalMsg.className = 'mpm-msg' + (cls ? ' ' + cls : '');
  }

  /* ---------------------------------------------------- 内容安全检测（在线 Toy 强制；离线跳过） */
  function inOnlineToy() {
    if (window.AC_LOCAL) return false;
    try {
      if (location.protocol !== 'https:' && location.protocol !== 'http:') return false;
      if (!/(^|\.)bilibili\.com$/i.test(location.hostname)) return false;
      if (!/\/toy\//.test(location.pathname)) return false;
    } catch (e) { return false; }
    return !!(AC.Toy && AC.Toy.present && AC.Toy.present());
  }
  async function safetyCheck(text, scene) {
    if (!inOnlineToy()) return { ok: true };            // 离线包 / 本地测试不拦
    if (!AC.Toy || !AC.Toy.checkInputSafety) return { ok: false, msg: '内容安全检测不可用，请稍后再试' };
    try {
      var r = await AC.Toy.checkInputSafety(text, scene);
      if (r && r.passed === true) return { ok: true };
      if (r && r.status === 'rejected') return { ok: false, msg: '输入内容未通过内容安全检测，请修改后重试' };
      return { ok: false, msg: '内容安全检测暂时不可用，请稍后再试' };
    } catch (e) {
      if (e && e.code === 307044) return { ok: false, msg: '输入内容检测请求过于频繁，请稍后再试' };
      if (e && e.type === 'not_logged_in') return { ok: false, msg: '内容安全检测需要登录 B站 账号' };
      return { ok: false, msg: '内容安全检测失败，请稍后再试' };
    }
  }

  /* ---------------------------------------------------- WebRTC 基础 */
  function rtcCtor() { return window.RTCPeerConnection || window.webkitRTCPeerConnection || null; }
  function makePc() {
    var C = rtcCtor();
    if (!C) throw new Error('当前环境不支持 WebRTC');
    return new C({ iceServers: [{ urls: STUN_URLS.slice() }], iceCandidatePoolSize: 0 });
  }
  function gatherDone(pc, ms) {
    return new Promise(function (resolve) {
      if (pc.iceGatheringState === 'complete') return resolve(true);
      var done = false, settled = null, poll = null, softTimer = null, hardTimer = null;
      var startAt = Date.now(), softAt = startAt + (ms || GATHER_MS), hardAt = startAt + 15000;
      function cleanup() {
        clearTimeout(settled); clearTimeout(softTimer); clearTimeout(hardTimer); clearInterval(poll);
        try { pc.removeEventListener('icegatheringstatechange', onS); } catch (e) {}
        try { pc.removeEventListener('icecandidate', onC); } catch (e) {}
      }
      function finish(ok) { if (done) return; done = true; cleanup(); resolve(ok); }
      function types() { var s = (pc.localDescription && pc.localDescription.sdp) || ''; return { host: / typ host(\s|$)/.test(s), srflx: / typ srflx(\s|$)/.test(s) }; }
      function scheduleFinish() { if (!settled) settled = setTimeout(function () { finish(true); }, 250); }
      function evaluate() {
        if (done) return;
        var t = types();
        if (pc.iceGatheringState === 'complete') { finish(true); return; }
        if (t.host && t.srflx) { scheduleFinish(); return; }
        /* 第 196 轮：不再要求等到 iceGatheringState=complete。拿到 host+srflx 后 250ms
           就继续；只有 host 时最多等到软超时（6 秒）再走局域网直连；6 秒时一个候选
           都没有（高负载设备上候选事件可能晚到）则继续等到 15 秒硬上限，避免返回空码。 */
        if ((t.host || t.srflx) && Date.now() >= softAt) scheduleFinish();
      }
      function onS() { evaluate(); }
      function onC(ev) { if (!ev || !ev.candidate) { finish(true); return; } evaluate(); }
      softTimer = setTimeout(evaluate, Math.max(0, softAt - Date.now()));
      hardTimer = setTimeout(function () { var t = types(); finish(t.host || t.srflx || pc.iceGatheringState === 'complete'); }, Math.max(0, hardAt - Date.now()));
      poll = setInterval(evaluate, 300);
      try { pc.addEventListener('icegatheringstatechange', onS); pc.addEventListener('icecandidate', onC); } catch (e) { finish(false); }
      evaluate();
    });
  }
  function sendCtrl(link, msg) {
    if (!link || !link.ctrl || link.ctrl.readyState !== 'open') return false;
    try { link.ctrl.send(JSON.stringify(msg)); return true; } catch (e) { return false; }
  }
  function closeConn(c) {
    if (!c) return;
    c.closed = true;
    if (c.timer) { clearTimeout(c.timer); c.timer = null; }
    try { if (c.pc) c.pc.close(); } catch (e) {}
  }
  function cancelPending() {
    if (!S || !S.pending) return;
    var p = S.pending; S.pending = null; closeConn(p);
  }

  async function copyText(text) {
    text = String(text || '');
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (e) {}
    try {
      var ta = document.createElement('textarea');
      ta.value = text; ta.setAttribute('readonly', '');
      ta.style.position = 'fixed'; ta.style.left = '-9999px'; ta.style.top = '0';
      document.body.appendChild(ta); ta.focus(); ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
      if (ta.parentNode) ta.parentNode.removeChild(ta);
      return ok;
    } catch (e3) { return false; }
  }

  /* ==================================================== 房间状态 / 渲染 */
  function durationLabel(idx) {
    var v = DURATIONS[idx];
    return v === 'inf' ? '无限' : v + ' 分钟';
  }

  function settingsUI() {
    if (!S) return;
    var st = S.room.settings, h = isHost();
    if (document.activeElement !== els.duration) els.duration.value = String(st.durationIndex);
    els.durationVal.textContent = durationLabel(st.durationIndex);
    if (document.activeElement !== els.aiA) els.aiA.value = String(st.aiA);
    if (document.activeElement !== els.aiB) els.aiB.value = String(st.aiB);
    els.aiA.disabled = !h; els.aiB.disabled = !h; els.duration.disabled = !h;
    els.day.disabled = !h; els.night.disabled = !h;
    els.day.classList.toggle('on', st.period !== 'night');
    els.night.classList.toggle('on', st.period === 'night');
    var _cards = els.mapCards || []; for (var _ci = 0; _ci < _cards.length; _ci++) { var _cid = _cards[_ci].getAttribute('data-map'); var _ok = !AC.MapRegistry || AC.MapRegistry.enabled(_cid); _cards[_ci].style.display = _ok ? '' : 'none'; _cards[_ci].disabled = !h || !_ok; var _on = (st.map || 'bay') === _cid; _cards[_ci].classList.toggle('on', _on); _cards[_ci].setAttribute('aria-pressed', _on ? 'true' : 'false'); }
    els.aiHint.textContent = '当前 AI 合计 ' + (st.aiA + st.aiB) + ' / 16 架（两阵营 AI 合计最多 16 架）。没有独立的 PVP/PVE 开关：玩家与 AI 的阵营分配自然决定玩法。';
  }

  function renderPlayers() {
    var wrap = els.players;
    wrap.textContent = '';
    var players = S.room.players || [];
    if (!players.length) {
      var empty = document.createElement('p');
      empty.className = 'mpr-empty';
      empty.textContent = S.role === 'guest' && !S.joined ? '正在加入房间…' : '还没有其他玩家，点右上角「＋ 邀请玩家」邀请好友。';
      wrap.appendChild(empty);
      return;
    }
    var host = S.role === 'host';
    for (var i = 0; i < players.length; i++) {
      (function (p, idx) {
        var row = document.createElement('div');
        row.className = 'mpr-player' + (p.role === 'host' ? ' is-host' : '') + (p.id === S.selfId ? ' is-self' : '');
        var no = document.createElement('span'); no.className = 'mpr-pno'; no.textContent = String(idx + 1);
        var pAv = document.createElement('img'); pAv.className = 'mpr-pavatar'; pAv.alt = ''; pAv.draggable = false; var _pDef = defaultAvatarUrl(p.name); pAv.src = safeAvatarUrl(p.avatar || '') || _pDef; pAv.onerror = function () { this.onerror = null; if (_pDef && this.src !== _pDef) this.src = _pDef; };
        var nm = document.createElement('span'); nm.className = 'mpr-pname'; nm.textContent = p.name; nm.title = p.name;
        var badge = document.createElement('span'); badge.className = 'mpr-pbadge'; badge.textContent = p.role === 'host' ? '房主' : '访客';
        var sel = document.createElement('select'); sel.className = 'mpr-faction'; sel.setAttribute('aria-label', p.name + ' 的阵营');
        var oa = document.createElement('option'); oa.value = 'A'; oa.textContent = 'A 阵营';
        var ob = document.createElement('option'); ob.value = 'B'; ob.textContent = 'B 阵营';
        if (p.faction === 'B') ob.selected = true; else oa.selected = true;
        sel.appendChild(oa); sel.appendChild(ob);
        sel.disabled = !(host || p.id === S.selfId);
        sel.addEventListener('change', function () {
          var f = sel.value === 'B' ? 'B' : 'A';
          if (host) hostSetFaction(p.id, f);
          else if (p.id === S.selfId && S.hostLink) sendCtrl(S.hostLink, { t: 'faction', faction: f });
        });
        row.appendChild(no); row.appendChild(pAv); row.appendChild(nm); row.appendChild(badge); row.appendChild(sel);
        if (host && p.role !== 'host') {
          var kick = document.createElement('button');
          kick.type = 'button'; kick.className = 'mpr-kick'; kick.textContent = '移出';
          kick.addEventListener('click', function () { confirmKick(p.id, p.name); });
          row.appendChild(kick);
        }
        wrap.appendChild(row);
      })(players[i], i);
    }
  }

  function renderRoom() {
    if (!els || !els.room) return;
    if (!S) { els.room.classList.add('hidden'); return; }
    var host = isHost();
    var count = (S.room.players || []).length;
    els.count.textContent = count + '/' + MAX_PLAYERS + ' 人';
    els.role.textContent = host ? '房主' : (S.joined ? '访客' : '访客（连接中）');
    els.role.classList.toggle('is-host', host);
    els.leaveLabel.textContent = host ? '解散房间' : '离开房间';
    var leftCol = els.room.querySelector('.mpr-left');
    if (leftCol) leftCol.classList.toggle('is-guest', !host);
    els.invite.classList.toggle('hidden', !host || count >= MAX_PLAYERS);
    els.start.classList.toggle('hidden', !host);
    els.wait.classList.toggle('hidden', host);
    els.wait.textContent = S.joined ? '等待房主开始战斗' : '正在加入房间…';
    settingsUI();
    renderPlayers();
  }

  function broadcastRoom(exceptPid) {
    if (!S || S.role !== 'host') return;
    var room = clone(S.room);
    for (var pid in S.links) {
      if (!Object.prototype.hasOwnProperty.call(S.links, pid)) continue;
      if (pid === exceptPid) continue;
      sendCtrl(S.links[pid], { t: 'room', room: room });
    }
  }
  function sendRoomTo(link, pid) {
    if (!link || !S) return;
    sendCtrl(link, { t: 'room', room: clone(S.room), you: pid });
  }
  function bumpRoom() {
    if (!S || S.role !== 'host') return;
    S.room.rev++;
    broadcastRoom();
    renderRoom();
  }

  /* ==================================================== 房主：邀请 / 加入 / 踢人 */
  function hostSetFaction(pid, faction) {
    if (!S || S.role !== 'host' || (faction !== 'A' && faction !== 'B')) return;
    var arr = S.room.players;
    for (var i = 0; i < arr.length; i++) {
      if (arr[i].id === pid) {
        if (arr[i].faction !== faction) { arr[i].faction = faction; bumpRoom(); }
        return;
      }
    }
  }
  function makeUniqueName(base, exceptPid) {
    base = String(base || '').trim().slice(0, 32) || '飞行员';
    var names = {};
    for (var i = 0; i < S.room.players.length; i++) { if (exceptPid && S.room.players[i].id === exceptPid) continue; names[S.room.players[i].name] = true; }
    if (!names[base]) return base;
    for (var n = 2; n < 100; n++) { var c = base + '（' + n + '）'; if (!names[c]) return c; }
    return base + '（' + (S.room.players.length + 1) + '）';
  }
  function hostOnCtrl(p, ev) {
    if (!S || p.closed) return;
    var msg = null;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    if (!msg || !msg.t) return;
    if (!p.joined) {
      if (msg.t === 'hello') acceptGuest(p, msg);
      return;
    }
  if (msg.t === 'faction') { hostSetFaction(p.pid, msg.faction === 'B' ? 'B' : 'A'); return; }
  if (msg.t === 'profile') {
    if (!S || S.role !== 'host' || !p.joined) return;
    var entry = null; for (var _pi = 0; _pi < S.room.players.length; _pi++) if (S.room.players[_pi].id === p.pid) { entry = S.room.players[_pi]; break; }
    if (!entry) return;
    var _changed = false, _nm = String(msg.name || '').trim().slice(0, 32);
    if (_nm) { _nm = makeUniqueName(_nm, p.pid); if (entry.name !== _nm) { entry.name = _nm; p.name = _nm; _changed = true; } }
    var _av = safeAvatarUrl(msg.avatar || ''); if ((entry.avatar || '') !== _av) { entry.avatar = _av; p.avatar = _av; _changed = true; }
    if (_changed) { S.room.rev++; broadcastRoom(); renderRoom(); }
    return;
  }
  if (msg.t === 'mp-mid-team') {
    if (S.matchActive && S.midInvite) {
      var mf = msg.faction === 'B' ? 'B' : 'A';
      hostSetFaction(p.pid, mf);
      if (AC.MP && AC.MP.Battle && AC.MP.Battle.onMidGuest) AC.MP.Battle.onMidGuest(p.pid, mf);
      sendCtrl(p, { t: 'mp-mid-start', period: (AC.MP.Battle.state().period === 'night' ? 'night' : 'day'), faction: mf, mapId: AC.MP.Battle.state().mapId || 'coast' });
    }
    return;
  }
  if (AC.MP && AC.MP.Match && AC.MP.Match.isActive && AC.MP.Match.isActive()) AC.MP.Match.onHostMessage(p.pid, msg);
  }
  function attachHostChannel(p, label, ch) {
    try { ch.binaryType = 'arraybuffer'; } catch (e) {}
    ch.onopen = function () { /* 等待访客 hello；两条都打开后访客才发 */ };
    ch.onclose = function () { if (!p.closed) hostChannelGone(p); };
    ch.onerror = function () {};
    if (label === 'ctrl') ch.onmessage = function (ev) { hostOnCtrl(p, ev); };
  }
  function attachHostPc(p) {
    p.pc.onconnectionstatechange = function () {
      if (!S || p.closed) return;
      if (p.pc.connectionState === 'failed' || p.pc.connectionState === 'closed') hostChannelGone(p);
    };
    p.pc.oniceconnectionstatechange = function () {
      if (!S || p.closed) return;
      if (p.pc.iceConnectionState === 'failed') hostChannelGone(p);
    };
  }
  function hostChannelGone(p) {
    if (!S || p.closed) return;
    if (p.joined) { removeGuest(p.pid, '连接已断开'); return; }
    if (S.pending === p) {
      failInvite(p, '连接失败，请重新生成邀请码后再试。');
    }
  }
  function acceptGuest(p, msg) {
    if (!S || S.pending !== p || p.joined || (S.matchActive && !S.midInvite)) return;
    p.joined = true;
    if (p.timer) { clearTimeout(p.timer); p.timer = null; }
    p.name = makeUniqueName(msg.name || '飞行员');
    p.avatar = safeAvatarUrl(msg.avatar || '');
    var pid = p.pid;
    S.links[pid] = p;
    S.pending = null;
    S.room.players.push({ id: pid, name: p.name, avatar: p.avatar || '', role: 'guest', faction: 'A' });
    S.room.rev++;
    /* 先给新访客一份带 you 的完整快照，再给原有访客广播不含新人的旧列表？不，大家都要完整列表。 */
    sendRoomTo(p, pid);
    broadcastRoom(pid);
    /* 关闭弹窗（直接隐藏，不调用 closeModal，避免关掉刚加入的连接） */
    S.modal = null;
    els.modal.classList.add('hidden');
    els.modalBody.textContent = '';
    renderRoom();
    toast(p.name + ' 已加入房间');
    if (S.matchActive && S.midInvite) sendCtrl(p, { t: 'mp-mid' });
  }
  function removeGuest(pid, reason, kicked) {
    if (!S || S.role !== 'host') return;
    var p = S.links[pid];
    if (!p) return;
    delete S.links[pid];
    var arr = S.room.players, idx = -1;
    for (var i = 0; i < arr.length; i++) if (arr[i].id === pid) { idx = i; break; }
    if (idx >= 0) arr.splice(idx, 1);
    S.room.rev++;
    if (kicked) sendCtrl(p, { t: 'kicked' });
    closeConn(p);
    if (AC.MP && AC.MP.Battle && AC.MP.Battle.onGuestLeft) { try { AC.MP.Battle.onGuestLeft(pid); } catch (e) {} }
    broadcastRoom();
    renderRoom();
    if (idx >= 0) toast((kicked ? '已移出 ' : '') + (p.name || '访客') + (kicked ? '' : ' 已断开'));
  }
  var _confirmResolve = null;
  function settleConfirm(ok) { if (!_confirmResolve) return; var fn = _confirmResolve; _confirmResolve = null; var el = document.getElementById('mpConfirm'); if (el) el.classList.add('hidden'); fn(!!ok); }
  function confirmDialog(text) {
    if (_confirmResolve) settleConfirm(false);
    return new Promise(function (resolve) {
      _confirmResolve = resolve;
      var el = document.getElementById('mpConfirm');
      if (!el) {
        el = document.createElement('section'); el.id = 'mpConfirm'; el.className = 'mp-confirm';
        el.innerHTML = '<div class="mp-confirm-card"><p id="mpConfirmText"></p><div class="mp-confirm-btns"><button class="btn" id="mpConfirmCancel" type="button">取消</button><button class="btn primary" id="mpConfirmOk" type="button">确定</button></div></div>';
        document.body.appendChild(el);
        el.addEventListener('click', function (e) { if (e.target === el) settleConfirm(false); });
        document.getElementById('mpConfirmCancel').addEventListener('click', function () { settleConfirm(false); });
        document.getElementById('mpConfirmOk').addEventListener('click', function () { settleConfirm(true); });
      }
      document.getElementById('mpConfirmText').textContent = text || '';
      el.classList.remove('hidden');
    });
  }
  function confirmKick(pid, name) {
    if (!S || S.role !== 'host') return;
    confirmDialog('确定将「' + name + '」移出房间吗？').then(function (ok) { if (ok && S && S.role === 'host') removeGuest(pid, 'kicked', true); });
  }

  function createHostPending() {
    var pc = makePc();
    var p = { pc: pc, ctrl: null, fast: null, offer: '', pid: 'g' + (++S.nextPid), joined: false, closed: false, busy: false, timer: null };
    p.ctrl = pc.createDataChannel('ctrl', { ordered: true });
    p.fast = pc.createDataChannel('fast', { ordered: false, maxRetransmits: 0 });
    attachHostChannel(p, 'ctrl', p.ctrl);
    attachHostChannel(p, 'fast', p.fast);
    attachHostPc(p);
    return p;
  }

  function failInvite(p, message) {
    if (!S || S.pending !== p) return;
    p.busy = false;
    if (!S.modal) return;
    S.modal = Object.assign(S.modal, { step: 'invite-error', message: message || '连接失败，请重新生成邀请码。' });
    renderModal();
  }

  function openMatchInvite() { if (!S || S.role !== 'host' || !S.matchActive) return; if (S.room.players.length >= MAX_PLAYERS) { toast('房间已满 ' + MAX_PLAYERS + '/' + MAX_PLAYERS); return; } openInviteModal._mid = true; openInviteModal(); }
  async function openInviteModal() {
    if (!S || S.role !== 'host') return;
    if (S.matchActive && !openInviteModal._mid) { toast('对局已开始，房间已锁定，不能再邀请玩家'); return; }
    S.midInvite = !!openInviteModal._mid; openInviteModal._mid = false;
    if (S.room.players.length >= MAX_PLAYERS) { toast('房间已满 ' + MAX_PLAYERS + '/' + MAX_PLAYERS); return; }
    AC.Audio && AC.Audio.uiClick && AC.Audio.uiClick();
    cancelPending();
    var p;
    try { p = createHostPending(); } catch (e) { toast(e.message || '无法创建连接'); return; }
    S.pending = p;
    S.modal = { kind: 'invite', step: 'preparing' };
    renderModal();
    try {
      var offer = await p.pc.createOffer();
      await p.pc.setLocalDescription(offer);
      if (!S || S.pending !== p) return;
      await gatherDone(p.pc, GATHER_MS);
      if (!S || S.pending !== p) return;
      p.offer = (p.pc.localDescription && p.pc.localDescription.sdp) || '';
      if (S.modal && S.modal.kind === 'invite') { S.modal.copyFailed = false; S.modal.step = 'invite-ready'; renderModal(); }
    } catch (e) {
      failInvite(p, '生成邀请码失败：' + (e && e.message ? e.message : String(e)));
    }
  }

  async function onInviteConnect() {
    if (!S || !S.pending) return;
    var p = S.pending;
    var input = document.getElementById('mpmCodeInput');
    var rawIn = input ? input.value.replace(/\r/g, '').trim() : '';
    if (!rawIn) { modalMsg('请先粘贴好友回传的应答码', 'err'); return; }
    var raw = (AC.MPCode && AC.MPCode.decode) ? AC.MPCode.decode(rawIn) : rawIn;
    raw = raw.replace(/\r/g, '').trim();   /* 解码后的 SDP 可能带回 CRLF，统一为换行，和旧明文输入一致 */
    if (raw.indexOf('v=0') !== 0) { modalMsg('应答码不完整或不是有效的应答码，请重新复制完整内容', 'err'); return; }
    if (p.busy) return;
    p.busy = true;
    modalMsg('正在做内容安全检测…');
    var ck = await safetyCheck(raw, 'mp_answer');
    if (!S || S.pending !== p) return;
    if (!ck.ok) { p.busy = false; modalMsg(ck.msg, 'err'); return; }
    modalMsg('');
    try { await p.pc.setRemoteDescription({ type: 'answer', sdp: raw + '\n' }); }
    catch (e) { if (S && S.pending === p) { p.busy = false; modalMsg('应答码无效或已过期：' + (e && e.message ? e.message : '解析失败'), 'err'); } return; }
    if (!S || S.pending !== p) return;
    p.busy = false;
    if (S.modal) { S.modal.step = 'invite-waiting'; renderModal(); }
    /* 房主点了「完成连接」之后才开始计算连接超时（45 秒）；此前的发码/转发不限时。 */
    if (!p.timer) p.timer = setTimeout(function () {
      if (S && S.pending === p) failInvite(p, '连接超时，请重新生成邀请码后再试。');
    }, CONNECT_MS);
  }

  function openDevFromModal() {
    if (!S) return;
    leaveRoom();
    if (AC.modeView && AC.modeView.showDev) AC.modeView.showDev();
  }

  /* ==================================================== 访客：加入 */
  function guestMaybeHello(p) {
    if (!S || S.role !== 'guest' || p.closed || p.helloDone) return;
    if (!p.ctrl || !p.fast) return;
    if (p.ctrl.readyState !== 'open' || p.fast.readyState !== 'open') return;
    p.helloDone = true;
    sendCtrl(p, { t: 'hello', name: myName(), avatar: myAvatar(), proto: 1 });
  }
  function guestOnCtrl(p, ev) {
    if (!S || p.closed) return;
    var msg = null;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    if (!msg || !msg.t) return;
    if (msg.t === 'room') {
      if (S.role !== 'guest' || !msg.room) return;
      if (p !== S.pending && p !== S.hostLink) return;
      var incoming = msg.room;
      if (S.joined && incoming.rev < S.room.rev) return;
      if (S.pending === p) {
        /* 第一条 room 快照：正式加入成功 */
        p.everConnected = true;
        if (p.timer) { clearTimeout(p.timer); p.timer = null; }
        S.pending = null; S.hostLink = p; S.joined = true;
        if (msg.you) S.selfId = msg.you;
        S.room = clone(incoming);
        S.modal = null;
        els.modal.classList.add('hidden');
        els.modalBody.textContent = '';
        renderRoom();
        toast('已加入房间');
      } else {
        if (msg.you) S.selfId = msg.you;
        S.room = clone(incoming);
        renderRoom();
      }
    } else if (msg.t === 'kicked') {
      closeConn(p);
      if (AC.MP && (AC.MP.Battle && AC.MP.Battle.isActive && AC.MP.Battle.isActive())) AC.MP.Battle.leaveToRoom('你已被房主移出房间');
      else leaveRoom('你已被房主移出房间');
    } else if (msg.t === 'closed') {
      closeConn(p);
      if (AC.MP && (AC.MP.Battle && AC.MP.Battle.isActive && AC.MP.Battle.isActive())) AC.MP.Battle.leaveToRoom('房主已解散房间');
      else leaveRoom('房主已解散房间');
    } else if (msg.t === 'mp-mid') {
      showMidTeamPage();
    } else if (msg.t === 'mp-mid-start') {
      hideMidTeamPage();
      if (AC.MP && AC.MP.Battle && AC.MP.Battle.startGuest) AC.MP.Battle.startGuest(msg);
    } else if (msg.t === 'mp-deploy') {
      if (AC.MP && AC.MP.Battle && AC.MP.Battle.onDeploySignal) AC.MP.Battle.onDeploySignal(msg);
    } else if (msg.t === 'mp-end') {
      if (AC.MP && AC.MP.Battle && AC.MP.Battle.onEndMessage) AC.MP.Battle.onEndMessage(msg);
    } else if (msg.t === 'mp-start') {
      if (AC.MP && AC.MP.Battle && AC.MP.Battle.startGuest) AC.MP.Battle.startGuest(msg);
    } else if (msg.t === 'start') {
      if (AC.MP && AC.MP.Match && AC.MP.Match.startGuest) AC.MP.Match.startGuest(msg);
    } else if (msg.t === 'return-room') {
      if (AC.MP && AC.MP.Match && AC.MP.Match.onGuestMessage) AC.MP.Match.onGuestMessage(msg);
    } else if (AC.MP && AC.MP.Match && AC.MP.Match.isActive && AC.MP.Match.isActive()) {
      AC.MP.Match.onGuestMessage(msg);
    }
  }
  function guestConnGone(p) {
    if (!S || p.closed) return;
    if (p === S.hostLink) {
      if (AC.MP && (AC.MP.Battle && AC.MP.Battle.isActive && AC.MP.Battle.isActive())) AC.MP.Battle.leaveToRoom('与房主的连接已断开');
      else leaveRoom('与房主的连接已断开');
      return;
    }
    else if (p === S.pending) {
      closeConn(p); if (S && S.pending === p) S.pending = null;
      if (S && S.modal) { S.modal = Object.assign(S.modal, { step: 'join-error', message: '连接失败或等待超时，请点「重新加入」；如仍失败请让房主重新生成邀请码。' }); renderModal(); }
      else leaveRoom('与房主的连接已断开');
    }
  }
  function createGuestConn() {
    var pc = makePc();
    var p = { pc: pc, ctrl: null, fast: null, answer: '', closed: false, busy: false, helloDone: false, timer: null, everConnected: false };
    pc.ondatachannel = function (ev) {
      var ch = ev.channel;
      try { ch.binaryType = 'arraybuffer'; } catch (e) {}
      var isCtrl = ch.label === 'ctrl';
      if (isCtrl) { p.ctrl = ch; ch.onmessage = function (e) { guestOnCtrl(p, e); }; }
      else { p.fast = ch; }
      ch.onopen = function () { guestMaybeHello(p); };
      ch.onclose = function () {
        if (p.closed) return;
        /* 访客还在等房主粘贴应答码时（连接从未真正建立），通道/ICE 的 close/failed 都不算失败 */
        if (S && S.pending === p && !p.everConnected) return;
        guestConnGone(p);
      };
      ch.onerror = function () {};
      guestMaybeHello(p);
    };
    pc.onconnectionstatechange = function () {
      if (!S || p.closed) return;
      if (pc.connectionState === 'connected') p.everConnected = true;
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        /* 第 136 轮补修：访客生成应答码后、房主尚未点「完成连接」之前，
           访客端的 ICE 可能因为对端还没 setRemoteDescription 而先变成 failed / checking 超时。
           这不是最终失败 —— 此时不能关 PC、不能报超时，继续等房主粘贴并连接即可。 */
        if (S.pending === p && !p.everConnected) return;
        guestConnGone(p);
      }
    };
    pc.oniceconnectionstatechange = function () {
      if (!S || p.closed) return;
      if (pc.iceConnectionState === 'failed' && S.pending === p && !p.everConnected) return;
      if (pc.iceConnectionState === 'failed') guestConnGone(p);
    };
    return p;
  }
  /* 第 147 轮：局内邀请的中途加入临时选阵营页（不是等候房间）。 */
  function hideMidTeamPage() { var el = document.getElementById('mpMidTeam'); if (el) el.classList.add('hidden'); }
  function chooseMidTeam(f) {
    if (!S || S.role !== 'guest' || !S.hostLink) return;
    if (AC.Audio && AC.Audio.uiClick) AC.Audio.uiClick();
    hideMidTeamPage();
    sendCtrl(S.hostLink, { t: 'mp-mid-team', faction: f === 'B' ? 'B' : 'A' });
    toast('已选择 ' + (f === 'B' ? 'B' : 'A') + ' 阵营，正在加入对局…');
  }
  function showMidTeamPage() {
    if (!S) return;
    if (els.room) els.room.classList.add('hidden');
    var el = document.getElementById('mpMidTeam');
    if (!el) {
      el = document.createElement('section'); el.id = 'mpMidTeam'; el.className = 'mp-mid-team hidden';
      el.innerHTML = '<div class="mp-mid-card"><h2>请选择阵营</h2><div class="mp-mid-sub">中途加入 · 直接进入当前对局</div><div class="mp-mid-btns"><button id="mpMidA" class="btn primary" type="button"><b>A</b><span>陆上基地</span></button><button id="mpMidB" class="btn primary" type="button"><b>B</b><span>海上舰群</span></button></div></div>';
      (document.getElementById('ui') || document.body).appendChild(el);
      document.getElementById('mpMidA').addEventListener('click', function () { chooseMidTeam('A'); });
      document.getElementById('mpMidB').addEventListener('click', function () { chooseMidTeam('B'); });
    }
    el.classList.remove('hidden');
  }

  function openJoinModal() {
    if (!S || S.role !== 'guest' || S.joined) return;
    cancelPending();
    S.modal = { kind: 'join', step: 'join-input', copyFailed: false };
    renderModal();
  }
  async function onGuestGenerate() {
    if (!S || S.role !== 'guest' || S.pending || !S.modal) return;
    var input = document.getElementById('mpmCodeInput');
    var rawIn = input ? input.value.replace(/\r/g, '').trim() : '';
    if (!rawIn) { modalMsg('请先粘贴房主发来的邀请码', 'err'); return; }
    var raw = (AC.MPCode && AC.MPCode.decode) ? AC.MPCode.decode(rawIn) : rawIn;
    raw = raw.replace(/\r/g, '').trim();   /* 解码后的 SDP 可能带回 CRLF，统一为换行，和旧明文输入一致 */
    if (raw.indexOf('v=0') !== 0) { modalMsg('邀请码不完整或不是有效的邀请码，请重新复制完整内容', 'err'); return; }
    if (S.modal.busy) return;
    S.modal.busy = true;
    modalMsg('正在做内容安全检测…');
    var ck = await safetyCheck(raw, 'mp_invite');
    if (!S || S.modal === null || S.role !== 'guest') return;
    if (!ck.ok) { S.modal.busy = false; modalMsg(ck.msg, 'err'); return; }
    modalMsg('');
    var p;
    try { p = createGuestConn(); } catch (e) { S.modal.busy = false; modalMsg(e.message || '无法创建连接', 'err'); return; }
    S.pending = p;
    try {
      await p.pc.setRemoteDescription({ type: 'offer', sdp: raw + '\n' });
      var ans = await p.pc.createAnswer();
      await p.pc.setLocalDescription(ans);
    } catch (e3) {
      if (S && S.pending === p) { S.pending = null; closeConn(p); if (S.modal) S.modal.busy = false; modalMsg('邀请码无效或已过期：' + (e3 && e3.message ? e3.message : '解析失败'), 'err'); }
      return;
    }
    if (!S || S.pending !== p) return;
    if (S.modal) S.modal.busy = false;
    if (S.modal) { S.modal.step = 'join-gathering'; renderModal(); }
    await gatherDone(p.pc, GATHER_MS);
    if (!S || S.pending !== p) return;
    p.answer = (p.pc.localDescription && p.pc.localDescription.sdp) || '';
    if (S.modal) { S.modal.copyFailed = false; S.modal.step = 'join-answer'; renderModal(); }
    /* 第 136 轮：这里以前是 25 秒，从「应答码生成」就开始倒计时；
       但房主可能还在把应答码发到聊天 / 复制 / 粘贴，很容易先被访客端掐断。
       现在把人工转发等待放宽到 10 分钟（只作清理）；真正的建连超时由房主点
       完成连接后 45 秒 / 访客 ICE failed 事件决定。 */
    if (!p.timer) p.timer = setTimeout(function () { if (S && S.pending === p) guestConnGone(p); }, ANSWER_WAIT_MS);
  }

  /* ==================================================== 弹窗渲染（一次只做一步） */
  function setModal(patch) {
    if (!S || !S.modal) return;
    S.modal = Object.assign(S.modal, patch);
    renderModal();
  }
  /* 第 192 轮：弹窗右侧二维码/摄像头扫码区。保留左侧复制粘贴完整回退，PC 与手机走同一能力。 */
  function bindQrSender(payload) {
    var cv = $('mpmQrCanvas'), st = $('mpmQrStatus');
    if (!cv || !AC.MPQr) { if (st) st.textContent = '二维码组件不可用，请使用左侧复制邀请码'; return; }
    var res = AC.MPQr.startSender(cv, payload || '', function (info) {
      if (!st) return;
      st.textContent = info.total > 1 ? ('第 ' + (info.index + 1) + ' / ' + info.total + ' 帧 · 自动轮播') : ('单帧可扫 · ' + info.bytes + ' 字符');
    });
    if (!res || !res.total) { if (st) st.textContent = '请先生成邀请码'; }
  }
  function bindQrScanner(inputId, onDone) {
    var btn = $('mpmScanBtn'), video = $('mpmScanVideo'), status = $('mpmQrStatus');
    if (!btn || !video || !AC.MPQr) return;
    var scanning = false, busy = false, finished = false;
    var scanTip = $('mpmScanTip'), scanDots = $('mpmScanDots'), scanCount = $('mpmScanCount');
    var lastSession = null;
    function setStat(t) { if (status) status.textContent = t; }
    function clearDots() { if (scanDots) scanDots.innerHTML = ''; lastSession = null; }
    function resetProgress(msg) { clearDots(); if (scanCount) scanCount.textContent = msg || '等待第 1 张二维码…'; if (scanTip) scanTip.classList.add('hidden'); }
    function stopCamera() { try { AC.MPQr.stopScanner(); } catch (e) {} scanning = false; if (scanTip) scanTip.classList.add('hidden'); if (btn) { btn.disabled = false; btn.textContent = '打开摄像头扫码'; } }
    function drawDots(info) {
      if (!scanDots) return;
      if (lastSession !== info.id || scanDots.children.length !== info.total) {
        scanDots.innerHTML = ''; lastSession = info.id;
        for (var k = 0; k < info.total; k++) { var dot = document.createElement('i'); dot.className = 'mpm-scan-dot'; dot.setAttribute('aria-hidden', 'true'); scanDots.appendChild(dot); }
      }
      for (var j = 0; j < info.total; j++) { if (scanDots.children[j]) scanDots.children[j].classList.toggle('on', !!(info.seen && info.seen[j])); }
    }
    resetProgress();
    btn.addEventListener('click', function () {
      if (scanning) { stopCamera(); setStat('摄像头已关闭，可继续在左侧粘贴。'); return; }
      if (busy) return;
      busy = true; finished = false; btn.disabled = true; btn.textContent = '正在打开摄像头…';
      setStat('正在打开摄像头…'); resetProgress();
      var collector = AC.MPQr.createCollector(function (payload) {
        finished = true; stopCamera(); setStat('二维码识别成功，正在继续…');
        var inp = $(inputId); if (inp) inp.value = payload;
        if (typeof onDone === 'function') onDone(payload);
      }, function (info) {
        if (info.error) { setStat(info.error); clearDots(); if (scanCount) scanCount.textContent = '整包校验失败，请重新扫齐'; return; }
        drawDots(info);
        var missing = Math.max(0, info.total - info.got);
        if (scanCount) scanCount.textContent = info.total === 1 ? '已收到第 1 张，共 1 张' : ('已收 ' + info.got + '/' + info.total + ' · 还差 ' + missing + ' 张');
        if (info.total === 1) setStat('已识别二维码，正在校验…');
        else if (!info.fresh) setStat('第 ' + ((info.last || 0) + 1) + '/' + info.total + ' 张已收过，进度不变');
        else setStat('刚扫到第 ' + ((info.last || 0) + 1) + '/' + info.total + ' 张，已加入进度');
      });
      AC.MPQr.startScanner(video, function (text) {
        if (!AC.MPQr.parseFrame(text)) { setStat('这不是本游戏的连接码，请对准另一张二维码'); return; }
        collector.push(text);
      }, function (state) { if (state && !state.ok) setStat(state.msg || '无法打开摄像头'); }).then(function (ok) {
        busy = false;
        if (finished) return;
        if (ok) { scanning = true; btn.disabled = false; btn.textContent = '关闭摄像头'; setStat('正在扫描，请保持二维码在镜头内'); if (scanTip) scanTip.classList.remove('hidden'); }
        else { scanning = false; btn.disabled = false; btn.textContent = '重试扫码'; if (scanTip) scanTip.classList.add('hidden'); }
      });
    });
  }
  function renderModal() {
    if (!els || !els.modal) return;
    if (!S || !S.modal || !S.open) { els.modal.classList.add('hidden'); if (AC.MPQr) AC.MPQr.stopAll(); return; }
    if (AC.MPQr) AC.MPQr.stopAll();
    els.modal.classList.remove('hidden');
    modalMsg('');
    var m = S.modal, b = els.modalBody;
    function bind(id, fn) { var e = document.getElementById(id); if (e) e.addEventListener('click', fn); }
    function bindAdminInput() {
      var t = document.getElementById('mpmCodeInput');
      if (t) t.addEventListener('input', function () {
        if (this.value.trim().toLowerCase() === 'admin' && S) openDevFromModal();
      });
    }
    if (m.kind === 'invite') {
      els.modalTitle.textContent = '邀请玩家';
      if (m.step === 'preparing') {
        els.modalStep.textContent = '正在准备';
        b.innerHTML = '<div class="mpm-wait"><span class="mpm-spin"></span><span>正在生成邀请码（收集连接候选，通常几秒）…</span></div>';
      } else if (m.step === 'invite-ready') {
        els.modalStep.textContent = '第 1 步 / 共 2 步';
        b.innerHTML = '<div class="mpm-split"><div class="mpm-left"><p class="mpm-lead">复制或扫码，任选其一</p><p class="mpm-guide">复制下方的邀请码并发给你的好友，或者让好友扫描右侧的二维码，任选其一即可，二者等效。<br>邀请码将用于建立你和你的好友之间的点对点连接。请勿将你的邀请码发送给任何不受信任的个人或组织。请勿将你的邀请码暴露到任何公开领域。</p>' +
          '<textarea class="mpm-code" id="mpmCode" readonly spellcheck="false" autocomplete="off"></textarea>' +
          '<p class="mpm-hint">' + INVITE_HINT + ' 也可以让对方直接扫描右侧二维码。</p>' +
          '<div class="mpm-actions"><button class="btn primary mpm-primary" id="mpmCopy" type="button">复制邀请码</button><button class="btn mpm-secondary" id="mpmNext" type="button">好友已扫码，下一步</button></div></div>' +
          '<aside class="mpm-qr"><div class="mpm-qr-title">给访客扫的码</div><canvas id="mpmQrCanvas" class="mpm-qr-canvas"></canvas><div class="mpm-qr-status" id="mpmQrStatus">正在生成…</div></aside></div>';
        var codeEl = document.getElementById('mpmCode');
        /* 手动复制/粘贴的邀请码使用混淆文本；右侧二维码仍发送原始 SDP，扫描端自动识别两者。 */
        if (codeEl) codeEl.value = (S.pending && S.pending.offer) ? ((AC.MPCode && AC.MPCode.encode) ? AC.MPCode.encode(S.pending.offer) : S.pending.offer) : '';
        bind('mpmCopy', async function () {
          if (!S || !S.pending) return;
          var ok = await copyText((AC.MPCode && AC.MPCode.encode) ? AC.MPCode.encode(S.pending.offer) : S.pending.offer);
          if (!S || !S.modal) return;
          if (ok) { S.modal.copyFailed = false; setModal({ step: 'invite-answer' }); }
          else { S.modal.copyFailed = true; renderModal(); modalMsg('复制失败，请长按上面的邀请码全选复制。', 'err'); }
        });
        bind('mpmNext', function () { if (S && S.modal) { S.modal.copyFailed = false; setModal({ step: 'invite-answer' }); } });
        bindQrSender((S.pending && S.pending.offer) || '');
      } else if (m.step === 'invite-answer') {
        els.modalStep.textContent = '第 2 步 / 共 2 步';
        b.innerHTML = '<div class="mpm-split"><div class="mpm-left"><p class="mpm-lead">粘贴或扫码，任选其一</p><p class="mpm-guide">粘贴好友发回的应答码，或者点击右侧按钮打开摄像头扫描好友屏幕上的应答二维码，任选其一即可，二者等效。<br>应答码将用于建立你和你的好友之间的点对点连接。请勿使用来自任何不受信任的个人或组织的应答码。请勿将应答码暴露到任何公开领域。</p>' +
          '<textarea class="mpm-code" id="mpmCodeInput" spellcheck="false" autocomplete="off" placeholder="好友发回的应答码粘贴到这里"></textarea>' +
          '<div class="mpm-actions"><button class="btn primary mpm-primary" id="mpmConnect" type="button">完成连接</button>' +
          '<button class="mpm-link" id="mpmRegen" type="button">重新生成邀请码</button></div></div>' +
          '<aside class="mpm-qr mpm-qr-scan"><div class="mpm-qr-title">扫好友屏幕的应答码</div><div class="mpm-scan-stage"><video id="mpmScanVideo" class="mpm-scan-video" muted playsinline></video><div class="mpm-scan-tip hidden" id="mpmScanTip">请稳住别手抖</div></div><div class="mpm-qr-status" id="mpmQrStatus">点击下方按钮打开摄像头，对准访客屏幕上的应答二维码</div><div class="mpm-scan-progress"><div class="mpm-scan-dots" id="mpmScanDots"></div><div class="mpm-scan-count" id="mpmScanCount">等待第 1 张二维码…</div></div><button class="btn mpm-scan-btn" id="mpmScanBtn" type="button">打开摄像头扫码</button></aside></div>';
        bindAdminInput();
        bind('mpmConnect', function () { onInviteConnect(); });
        bind('mpmRegen', function () { if (S) { cancelPending(); openInviteModal(); } });
        bindQrScanner('mpmCodeInput', function () { onInviteConnect(); });
      } else if (m.step === 'invite-waiting') {
        els.modalStep.textContent = '等待连接';
        b.innerHTML = '<div class="mpm-wait"><span class="mpm-spin"></span><span>正在连接好友…请让好友把应答码发给你后等待连接建立。</span></div>';
      } else if (m.step === 'invite-error') {
        els.modalStep.textContent = '连接失败';
        b.innerHTML = '<p class="mpm-lead mpm-err">' + String(m.message || '连接失败') + '</p>' +
          '<div class="mpm-actions"><button class="btn primary mpm-primary" id="mpmRegen" type="button">重新生成邀请码</button></div>';
        bind('mpmRegen', function () { if (S) { cancelPending(); openInviteModal(); } });
      }
    } else if (m.kind === 'join') {
      els.modalTitle.textContent = '加入房间';
      if (m.step === 'join-input') {
        els.modalStep.textContent = '第 1 步 / 共 2 步';
        b.innerHTML = '<div class="mpm-split"><div class="mpm-left"><p class="mpm-lead">粘贴或扫码，任选其一</p><p class="mpm-guide">粘贴房主发来的邀请码，或者点击右侧按钮打开摄像头扫描房主屏幕上的邀请二维码，任选其一即可，二者等效。<br>邀请码将用于建立你和你的好友之间的点对点连接。请勿使用来自任何不受信任的个人或组织的邀请码。请勿将邀请码暴露到任何公开领域。</p>' +
          '<textarea class="mpm-code" id="mpmCodeInput" spellcheck="false" autocomplete="off" placeholder="房主发来的邀请码粘贴到这里"></textarea>' +
          '<div class="mpm-actions"><button class="btn primary mpm-primary" id="mpmGen" type="button">生成应答码</button></div></div>' +
          '<aside class="mpm-qr mpm-qr-scan"><div class="mpm-qr-title">扫房主屏幕的邀请码</div><div class="mpm-scan-stage"><video id="mpmScanVideo" class="mpm-scan-video" muted playsinline></video><div class="mpm-scan-tip hidden" id="mpmScanTip">请稳住别手抖</div></div><div class="mpm-qr-status" id="mpmQrStatus">点击下方按钮打开摄像头，对准房主屏幕上的邀请二维码</div><div class="mpm-scan-progress"><div class="mpm-scan-dots" id="mpmScanDots"></div><div class="mpm-scan-count" id="mpmScanCount">等待第 1 张二维码…</div></div><button class="btn mpm-scan-btn" id="mpmScanBtn" type="button">打开摄像头扫码</button></aside></div>';
        bindAdminInput();
        bind('mpmGen', function () { onGuestGenerate(); });
        bindQrScanner('mpmCodeInput', function () { onGuestGenerate(); });
      } else if (m.step === 'join-gathering') {
        els.modalStep.textContent = '正在准备';
        b.innerHTML = '<div class="mpm-wait"><span class="mpm-spin"></span><span>正在生成应答码（收集连接候选，通常几秒）…</span></div>';
      } else if (m.step === 'join-answer') {
        els.modalStep.textContent = '第 2 步 / 共 2 步';
        b.innerHTML = '<div class="mpm-split"><div class="mpm-left"><p class="mpm-lead">复制或让房主扫码，任选其一</p><p class="mpm-guide">复制下方的应答码并发给房主，或者让房主扫描右侧的二维码，任选其一即可，二者等效。<br>应答码将用于建立你和你的好友之间的点对点连接。请勿将你的应答码发送给任何不受信任的个人或组织。请勿将你的应答码暴露到任何公开领域。</p>' +
          '<textarea class="mpm-code" id="mpmCode" readonly spellcheck="false" autocomplete="off"></textarea>' +
          '<div class="mpm-actions"><button class="btn primary mpm-primary" id="mpmCopy" type="button">复制应答码</button>' +
          (m.copyFailed ? '<button class="mpm-link" id="mpmNext" type="button">我已复制，下一步</button>' : '') + '</div>' +
          '<p class="mpm-hint">房主粘贴或扫码输入你的应答码并点「完成连接」后，这里会自动进入房间。</p></div>' +
          '<aside class="mpm-qr"><div class="mpm-qr-title">给房主扫的码</div><canvas id="mpmQrCanvas" class="mpm-qr-canvas"></canvas><div class="mpm-qr-status" id="mpmQrStatus">正在生成…</div></aside></div>';
        var ac = document.getElementById('mpmCode'); if (ac) ac.value = (S.pending && S.pending.answer) ? ((AC.MPCode && AC.MPCode.encode) ? AC.MPCode.encode(S.pending.answer) : S.pending.answer) : '';
        bind('mpmCopy', async function () {
          if (!S || !S.pending) return;
          var ok = await copyText((AC.MPCode && AC.MPCode.encode) ? AC.MPCode.encode(S.pending.answer) : S.pending.answer);
          if (!S || !S.modal) return;
          if (ok) { S.modal.copyFailed = false; setModal({ step: 'join-waiting' }); }
          else { S.modal.copyFailed = true; renderModal(); modalMsg('复制失败，请长按上面的应答码全选复制。', 'err'); }
        });
        bind('mpmNext', function () { if (S && S.modal) { S.modal.copyFailed = false; setModal({ step: 'join-waiting' }); } });
        bindQrSender((S.pending && S.pending.answer) || '');
      } else if (m.step === 'join-waiting') {
        els.modalStep.textContent = '等待房主';
        b.innerHTML = '<div class="mpm-wait"><span class="mpm-spin"></span><span>已复制应答码。把它发给房主，等待房主点「完成连接」…（发码环节不限时，房主未点之前不会超时）</span></div>' +
          '<div class="mpm-actions"><button class="mpm-link" id="mpmRestart" type="button">收不到？重新开始</button></div>';
        bind('mpmRestart', function () { if (S) { cancelPending(); openJoinModal(); } });
      } else if (m.step === 'join-error') {
        els.modalStep.textContent = '连接失败';
        b.innerHTML = '<p class="mpm-lead mpm-err">' + String(m.message || '连接失败') + '</p>' +
          '<div class="mpm-actions"><button class="btn primary mpm-primary" id="mpmRestart" type="button">重新加入</button></div>';
        bind('mpmRestart', function () { if (S) { cancelPending(); openJoinModal(); } });
      }
    }
  }

  function closeModal() {
    if (!S || !S.modal) return;
    if (AC.MPQr) AC.MPQr.stopAll();
    var wasGuest = S.role === 'guest' && !S.joined;
    S.modal = null;
    if (S.pending) cancelPending();
    els.modal.classList.add('hidden');
    els.modalBody.textContent = '';
    if (wasGuest) { leaveRoom(); return; }
    renderRoom();
  }

  /* ==================================================== 设置（房主变更并广播） */
  async function onAiChange(which) {
    if (!S || S.role !== 'host') return;
    var el = which === 'aiA' ? els.aiA : els.aiB;
    var raw = String(el.value || '').trim();
    var v = Number(raw);
    var old = S.room.settings[which];
    if (raw === '' || !isFinite(v) || Math.floor(v) !== v || v < 0 || v > 16) {
      toast('AI 数量请输入 0~16 的整数'); el.value = String(old); return;
    }
    var other = which === 'aiA' ? S.room.settings.aiB : S.room.settings.aiA;
    if (v + other > AI_TOTAL_MAX) { toast('两阵营 AI 合计最多 ' + AI_TOTAL_MAX + ' 架'); el.value = String(old); return; }
    var token = ++S.aiToken;
    var ck = await safetyCheck(String(v), 'mp_ai_count');
    if (!S || S.role !== 'host' || token !== S.aiToken) return;
    if (!ck.ok) { toast(ck.msg || '输入内容未通过检测'); el.value = String(S.room.settings[which]); return; }
    if (S.room.settings[which] !== v) {
      S.room.settings[which] = v;
      S.room.rev++;
      broadcastRoom();
    }
    renderRoom();
  }
  function onDurationInput() {
    if (!S || S.role !== 'host') return;
    var v = Number(els.duration.value);
    if (!isFinite(v) || Math.floor(v) !== v || v < 0 || v > 3) return;
    els.durationVal.textContent = durationLabel(v);
    if (S.room.settings.durationIndex !== v) {
      S.room.settings.durationIndex = v; S.room.rev++; broadcastRoom();
    }
  }
  function setMap(id) {
    if (!S || S.role !== 'host') return;
    if (AC.MapRegistry && !AC.MapRegistry.enabled(id)) return;
    if (S.room.settings.map === id) return;
    S.room.settings.map = id; bumpRoom();
  }
  function setPeriod(p) {
    if (!S || S.role !== 'host' || (p !== 'day' && p !== 'night')) return;
    if (S.room.settings.period === p) return;
    S.room.settings.period = p; bumpRoom();
  }

  /* ==================================================== 生命周期 */
  function getEls() {
    return {
      room: $('mpRoom'), leave: $('mprLeave'), leaveLabel: $('mprLeaveLabel'), count: $('mprCount'), role: $('mprRole'),
      invite: $('mprInvite'), players: $('mprPlayers'), aiA: $('mprAiA'), aiB: $('mprAiB'), aiHint: $('mprAiHint'),
      duration: $('mprDuration'), durationVal: $('mprDurationVal'), day: $('mprDay'), night: $('mprNight'), mapCards: document.querySelectorAll('.mpr-mapcard[data-map]'),
      start: $('mprStart'), wait: $('mprWait'), modal: $('mpModal'), modalTitle: $('mpmTitle'), modalStep: $('mpmStep'),
      modalBody: $('mpmBody'), modalMsg: $('mpmMsg'), modalClose: $('mpmClose'), toast: $('mpToast')
    };
  }

  function createRoom() {
    AC.Audio && AC.Audio.uiClick && AC.Audio.uiClick();
    if (S) leaveRoom();
    S = newState('host'); S.open = true;
    S.room.players = [{ id: 'host', name: myName(), avatar: myAvatar(), role: 'host', faction: 'A' }];
    primeProfile();
    S.selfId = 'host';
    if (els.room) els.room.classList.remove('hidden');
    renderRoom();
    setTimeout(function () {
      if (S && S.role === 'host' && S.open && S.room.players.length === 1 && !S.modal) openInviteModal();
    }, 220);
  }
  function joinRoom() {
    AC.Audio && AC.Audio.uiClick && AC.Audio.uiClick();
    if (S) leaveRoom();
    S = newState('guest'); S.open = true;
    primeProfile();
    if (els.room) els.room.classList.remove('hidden');
    renderRoom();
    openJoinModal();
  }
  function leaveRoom(msg) {
    if (!S) return;
    /* 无论从哪条离开路径退出，都把摄像头/二维码定时器释放干净。 */
    try { if (AC.MPQr && AC.MPQr.stopAll) AC.MPQr.stopAll(); } catch (e0) {}
    var old = S; S = null;
    if (old.role === 'host') {
      for (var pid in old.links) {
        if (!Object.prototype.hasOwnProperty.call(old.links, pid)) continue;
        sendCtrl(old.links[pid], { t: 'closed' });
        closeConn(old.links[pid]);
      }
      old.links = {};
      if (old.pending) closeConn(old.pending);
    } else {
      if (old.pending) closeConn(old.pending);
      if (old.hostLink) closeConn(old.hostLink);
    }
    if (els) {
      if (els.modal) els.modal.classList.add('hidden');
      if (els.modalBody) els.modalBody.textContent = '';
      if (els.room) els.room.classList.add('hidden');
    }
    if (AC.modeView && AC.modeView.showHome) AC.modeView.showHome();
    if (msg) toast(msg);
  }
  function onLeaveClick() {
    if (!S) return;
    var host = S.role === 'host';
    var text = host ? '确定解散房间？所有访客都会断开。' : '确定离开房间？';
    confirmDialog(text).then(function (ok) {
      if (!ok || !S) return;
      var stillHost = S.role === 'host';
      leaveRoom(stillHost && S.room.players.length > 1 ? '房间已解散' : '');
    });
  }

  /* 第 137 轮：开局条件 —— 房主一个人也可以开局（本地房 + AI 测试），
     但 A、B 两边都必须至少有 1 架飞机：玩家数 + 该阵营 AI 数 >= 1。
     若所有玩家都在 A 而 B 的 AI=0 -> 对面是空的，不能开局。 */
  function sideCounts() {
    var c = { A: 0, B: 0 };
    if (!S) return c;
    var arr = S.room.players || [];
    for (var i = 0; i < arr.length; i++) c[arr[i].faction === 'B' ? 'B' : 'A']++;
    c.A += Number(S.room.settings.aiA) || 0;
    c.B += Number(S.room.settings.aiB) || 0;
    return c;
  }
  function canStartBattle() {
    var c = sideCounts();
    return c.A >= 1 && c.B >= 1;
  }

  function init() {
    if (wired) return;
    wired = true;
    if (AC.Toy && AC.Toy.onProfileChange) AC.Toy.onProfileChange(syncSelfProfile);
    els = getEls();
    if (!els.room) return;
    var bCreate = $('mpCreateRoom'), bJoin = $('mpJoinRoom'), bBack = $('ltBackHome');
    if (bCreate) bCreate.addEventListener('click', function (e) { e.preventDefault(); createRoom(); });
    if (bJoin) bJoin.addEventListener('click', function (e) { e.preventDefault(); joinRoom(); });
    if (bBack) bBack.addEventListener('click', function (e) {
      e.preventDefault();
      if (AC.LanTest && AC.LanTest.reset) AC.LanTest.reset();
      if (AC.modeView) AC.modeView.showHome();
    });
    els.leave.addEventListener('click', function (e) { e.preventDefault(); if (AC.Audio) AC.Audio.uiClick(); onLeaveClick(); });
    els.invite.addEventListener('click', function (e) { e.preventDefault(); openInviteModal(); });
    els.modalClose.addEventListener('click', function (e) { e.preventDefault(); if (AC.Audio) AC.Audio.uiClick(); closeModal(); });
    els.aiA.addEventListener('change', function () { onAiChange('aiA'); });
    els.aiB.addEventListener('change', function () { onAiChange('aiB'); });
    els.duration.addEventListener('input', onDurationInput);
    els.day.addEventListener('click', function () { if (AC.Audio) AC.Audio.uiClick(); setPeriod('day'); });
    els.night.addEventListener('click', function () { if (AC.Audio) AC.Audio.uiClick(); setPeriod('night'); });
    if (els.mapCards) for (var _mi = 0; _mi < els.mapCards.length; _mi++) (function (card) { card.addEventListener('click', function () { if (AC.Audio) AC.Audio.uiClick(); setMap(card.getAttribute('data-map')); }); })(els.mapCards[_mi]);
    els.start.addEventListener('click', function (e) {
      e.preventDefault();
      if (!isHost()) return;
      if (!canStartBattle()) {
        var sc = sideCounts();
        toast('两侧阵营都至少要有 1 架飞机（现在 A=' + sc.A + '，B=' + sc.B + '）。可把某位玩家换到另一边，或增加对面 AI 数量。');
        return;
      }
      if (AC.Audio) AC.Audio.uiConfirm && AC.Audio.uiConfirm();
      /* 第 138 轮：联机对局直接跑在原版 Game 上（Battle 桥接）。 */
      if (AC.MP.Battle && AC.MP.Battle.startHost) {
        var started = AC.MP.Battle.startHost();
        if (!started) toast('联机对局暂时无法启动，请稍候重试。');
      } else {
        toast('联机对局桥接模块尚未就绪');
      }
    });
    /* Esc：先关弹窗（弹窗关闭=取消本次邀请/加入），再离开房间 */
    window.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape' && e.code !== 'Escape') return;
      var _cf = document.getElementById('mpConfirm'); if (_cf && !_cf.classList.contains('hidden')) { e.preventDefault(); e.stopImmediatePropagation(); settleConfirm(false); return; }
      if (!S || !S.open) return;
      e.preventDefault(); e.stopImmediatePropagation();
      if (S.modal) closeModal(); else onLeaveClick();
    }, true);
  }

  function showRoomPage() { if (!S) return; els.room.classList.remove('hidden'); renderRoom(); }

  AC.MP = {
    init: init,
    isOpen: function () { return !!(S && S.open); },
    createRoom: createRoom,
    joinRoom: joinRoom,
    state: function () { return S; },
    _copyText: copyText,
    _safetyCheck: safetyCheck,
    canStartBattle: canStartBattle,
    sideCounts: sideCounts,
    showRoomPage: showRoomPage,
    openMatchInvite: openMatchInvite, confirm: confirmDialog,
    leaveRoom: function (msg) { leaveRoom(msg); },
    toast: toast,
    _sendToPeer: function (pid, msg) { if (S && S.links[pid]) return sendCtrl(S.links[pid], msg); return false; },
    _sendToHost: function (msg) { if (S && S.hostLink) return sendCtrl(S.hostLink, msg); return false; },
    config: { maxPlayers: MAX_PLAYERS, aiTotalMax: AI_TOTAL_MAX, defaultAiA: DEFAULT_AI_A, defaultAiB: DEFAULT_AI_B, durations: DURATIONS.slice(), stunUrls: STUN_URLS.slice(), inviteHint: INVITE_HINT }
  };
})(window.AC = window.AC || {});
