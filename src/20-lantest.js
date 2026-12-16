/* ============================================================================
 * 20-lantest.js —— 多人游戏页里的「纯前端局域网联机工程测试」（第 127 轮）
 *
 * 需求原话：不启动具体游戏，只测试局域网内能不能传内容；用最少的服务器
 * （零第三方服务器），只走浏览器 WebRTC DataChannel；连上后跑数据快速交换。
 * 这个测试不参与任何排行榜 / 存档，也不会启动战斗。
 *
 * 流程（没有信令服务器 → 手动交换 SDP 配对码）：
 *   主机：createOffer → 等 ICE 候选收集完 → 邀请码（整段 SDP）发给访客
 *   访客：粘贴邀请码 → createAnswer → 等 ICE 候选收集完 → 应答码发回主机
 *   主机：粘贴应答码 → setRemoteDescription → 两个 DataChannel 打开即连通
 *
 * 连上后的自动测试（双方同时跑）：
 *   1) 往返延迟：30 次 ping / pong（顺序，等上一个回包）
 *   2) 可靠有序：ctrl 通道连发 80 条编号消息，检查 80/80 且顺序正确
 *   3) 高速传输：ctrl 通道发 64 块 × 16 KB = 1 MiB，带背压、序号校验、ack、测 MB/s
 *   4) 模拟状态同步：fast 通道（unordered + maxRetransmits:0）30 Hz 发 75 个
 *      约 100 字节的游戏状态小包，统计收到数量 / 丢包率
 * 双方各自把测量结果通过 ctrl 的 report 发给对方，两边的判定都达标才显示通过。
 *
 * ⚠ 第 132 轮起：允许用公共 STUN（只用于问「我的公网映射地址是什么」，不中转数据），
 *   解决手机 WebView 解析不了 mDNS .local 主机候选的问题；不配置 TURN。
 *   getUserMedia 只在用户主动点「兼容模式：授权麦克风」时才调用（备用）。
 * ========================================================================== */
(function (AC) {
  'use strict';

  var CHUNK = 16 * 1024;
  var CHUNKS = 64;              // 64 × 16 KB = 1 MiB
  var PING_N = 30;
  var SEQ_N = 80;
  var GAME_HZ = 30;
  var GAME_N = 75;              // 2.5 s
  /* 第 132 轮：公共 STUN 候选（手机不解析 .local 的替代路径）。
     只做地址反射，不中转数据；不收任何费用、不需要自己买服务器。
     B站自家 STUN 优先，另加两个国内公共 STUN 作备用。 */
  var STUN_URLS = [
    'stun:stun.chat.bilibili.com:3478',
    'stun:stun.qq.com:3478',
    'stun:stun.miwifi.com:3478'
  ];
  /* STUN 需要等公网映射候选回来，手机网络慢一些；最多等 9 秒，通常 1~3 秒就 complete。 */
  var GATHER_MS = 9000;

  var els = null;
  var wired = false;
  var genCounter = 0;
  var S = null;

  function $(id) { return document.getElementById(id); }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function waitUntil(pred, ms) {
    return new Promise(function (resolve) {
      var t0 = performance.now();
      (function tick() {
        if (pred()) return resolve(true);
        if (performance.now() - t0 >= ms) return resolve(false);
        setTimeout(tick, 15);
      })();
    });
  }

  function newSession() {
    var s = {
      gen: ++genCounter,
      pc: null, ctrl: null, fast: null,
      role: null, phase: 'idle', connected: false, connectedAt: 0,
      t0: performance.now(),
      timer: null,
      candTotal: 0, candMdns: 0, candPlain: 0, candSrflx: 0,
      pendingPing: {},
      localReport: null, peerReport: null, verdictDone: false, testStarted: false,
      seqIn: { got: 0, last: 0, ordered: true },
      bulkIn: null,
      gameIn: { got: 0, uniq: 0, max: 0, dup: 0, bytes: 0, seen: new Uint8Array(GAME_N + 2) },
      bulkAckResolve: null,
      mediaStream: null, mediaFromToy: false,
      log: []
    };
    s.bulkAckPromise = new Promise(function (res) { s.bulkAckResolve = res; });
    return s;
  }

  function candSummary() {
    return '候选 ' + S.candTotal + ' 个（mDNS ' + S.candMdns + ' / 明文 ' + S.candPlain + ' / 公网srflx ' + S.candSrflx + '）';
  }

  /* ------------------------------------------------------------ 小 UI */
  function setStatus(text, cls) {
    if (!els) return;
    els.status.className = 'lt-status' + (cls ? ' ' + cls : '');
    els.statusText.textContent = text;
  }
  function pushLog(text) {
    if (!els || !S) return;
    var t = ((performance.now() - S.t0) / 1000).toFixed(2);
    S.log.push('[' + t + 's] ' + text);
    if (S.log.length > 60) S.log.shift();
    els.log.textContent = S.log.join('\n');
    els.log.scrollTop = els.log.scrollHeight;
  }
  function syncButtons() {
    if (!els || !S) return;
    var idle = S.phase === 'idle';
    var canApply = (S.phase === 'host-offer' || S.phase === 'guest-need-offer');
    els.host.disabled = !idle;
    els.join.disabled = !idle;
    els.apply.disabled = !canApply || !els.code2.value.trim();
    els.apply.textContent = S.phase === 'guest-need-offer' ? '生成应答码' : '连接';
    els.copy.disabled = !els.code1.value;
    els.code2.disabled = !canApply;
  }
  function resetUI() {
    if (!els) return;
    els.code1.value = '';
    els.code2.value = '';
    els.metrics.textContent = '';
    els.log.textContent = '';
    els.linkInfo.textContent = '';
    els.code1.placeholder = '点「创建连接（主机）」后在这里生成邀请码';
    els.code2.placeholder = '把对方发来的邀请码 / 应答码粘贴到这里';
    els.code1Title.textContent = '2 邀请码';
    els.code2Title.textContent = '3 对方的码';
    if (els.compat) {
      els.compat.disabled = !compatAvailable();
      els.compat.classList.remove('is-on');
      els.compat.textContent = '兼容模式：授权麦克风';
    }
    setStatus('未开始', '');
  }

  function compatAvailable() {
    if (window.toy && typeof window.toy.requestMicrophone === 'function') return true;
    return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  }

  function stopMediaStream(stream, fromToy) {
    if (!stream) return;
    if (fromToy && window.toy && typeof window.toy.stopMedia === 'function') {
      try { var p = window.toy.stopMedia(stream); if (p && p.catch) p.catch(function () {}); } catch (e) {}
    }
    try { stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e2) {}
  }

  /* ------------------------------------------------------------ 重置 */
  function reset(quiet) {
    if (!els) return;
    var old = S;
    if (old) {
      old.dead = true;
      if (old.timer) { clearTimeout(old.timer); old.timer = null; }
      try { Object.keys(old.pendingPing).forEach(function (k) {
        clearTimeout(old.pendingPing[k].timer); old.pendingPing[k].resolve(null);
      }); } catch (e) {}
      try { if (old.pc) { old.pc.onconnectionstatechange = null; old.pc.oniceconnectionstatechange = null; old.pc.ondatachannel = null; old.pc.onicecandidate = null; old.pc.close(); } } catch (e2) {}
      try { if (old.mediaStream) stopMediaStream(old.mediaStream, old.mediaFromToy); } catch (e3) {}
    }
    S = newSession();
    resetUI();
    if (!quiet) pushLog('工程测试就绪：不连接任何第三方服务器');
    syncButtons();
  }

  /* ------------------------------------------------------------ WebRTC */
  function rtcCtor() {
    return window.RTCPeerConnection || window.webkitRTCPeerConnection || null;
  }
  function hasRTC() { return typeof rtcCtor() === 'function'; }

  function gatherDone(pc, ms) {
    return new Promise(function (resolve) {
      if (pc.iceGatheringState === 'complete') return resolve(true);
      var done = false, timer = null;
      function finish(ok) {
        if (done) return; done = true;
        clearTimeout(timer);
        try { pc.removeEventListener('icegatheringstatechange', onS); } catch (e) {}
        resolve(ok);
      }
      function onS() { if (pc.iceGatheringState === 'complete') finish(true); }
      timer = setTimeout(function () { finish(pc.iceGatheringState === 'complete'); }, ms || GATHER_MS);
      try { pc.addEventListener('icegatheringstatechange', onS); } catch (e) { finish(false); }
    });
  }

  function fail(gen, msg) {
    if (!S || gen !== S.gen) return;
    if (S.phase === 'failed') return;
    S.phase = 'failed';
    setStatus('失败：' + msg, 's-bad');
    pushLog('失败：' + msg);
    syncButtons();
  }

  function makePc(role, gen) {
    var Ctor = rtcCtor();
    if (!Ctor) throw new Error('RTCPeerConnection 不可用');
    /* 第 132 轮：用公共 STUN；不配 TURN，游戏数据仍然点对点直连。 */
    var pc = new Ctor({ iceServers: [{ urls: STUN_URLS.slice() }], iceCandidatePoolSize: 0 });
    S.pc = pc;
    pc.onicecandidate = function (e) {
      if (gen !== S.gen) return;
      if (!e.candidate) { pushLog('ICE 候选收集完毕：' + candSummary()); return; }
      S.candTotal++;
      var ctype = e.candidate.type || 'host';
      if (/\.local/.test(e.candidate.candidate)) S.candMdns++;
      else if (ctype === 'host') S.candPlain++;
      else if (ctype === 'srflx' || ctype === 'prflx') S.candSrflx++;
      pushLog('候选 +1  ' + ctype + (/\s(udp|tcp)\s/i.test(e.candidate.candidate) ? (' ' + RegExp.$1.toUpperCase()) : ''));
    };
    pc.onconnectionstatechange = function () {
      if (gen !== S.gen) return;
      pushLog('connectionState: ' + pc.connectionState);
      if (pc.connectionState === 'failed' && !S.connected) {
        fail(gen, '点对点连接失败。双方要在同一个 Wi-Fi，且路由器没有开启 AP 隔离。');
      } else if (pc.connectionState === 'failed' && S.connected) {
        setStatus('连接已断开', 's-bad');
      }
    };
    pc.oniceconnectionstatechange = function () {
      if (gen !== S.gen) return;
      pushLog('iceConnectionState: ' + pc.iceConnectionState);
      if (pc.iceConnectionState === 'failed' && !S.connected) {
        fail(gen, 'ICE 未找到可用路径。确认两台设备在同一局域网。');
      }
    };
    pc.ondatachannel = function (ev) {
      if (gen !== S.gen) return;
      var ch = ev.channel;
      hookChannel(ch, ch.label === 'fast' ? 'fast' : 'ctrl', gen);
    };
    return pc;
  }

  function hookChannel(ch, label, gen) {
    try { ch.binaryType = 'arraybuffer'; } catch (e) {}
    ch.onopen = function () {
      if (gen !== S.gen) return;
      pushLog(label + ' 通道已打开');
      maybeConnected(gen);
    };
    ch.onclose = function () {
      if (gen !== S.gen) return;
      pushLog(label + ' 通道关闭');
      if (S.connected) setStatus('连接已断开', 's-bad');
    };
    ch.onerror = function () {
      if (gen !== S.gen) return;
      pushLog(label + ' 通道错误');
    };
    ch.onmessage = label === 'ctrl' ? onCtrlMsg : onFastMsg;
    if (label === 'ctrl') S.ctrl = ch; else S.fast = ch;
    if (ch.readyState === 'open') maybeConnected(gen);
  }

  function maybeConnected(gen) {
    if (gen !== S.gen || S.connected) return;
    if (!S.ctrl || !S.fast) return;
    if (S.ctrl.readyState !== 'open' || S.fast.readyState !== 'open') return;
    S.connected = true;
    S.connectedAt = performance.now();
    if (S.timer) { clearTimeout(S.timer); S.timer = null; }
    setStatus('已连接 · 开始数据交换测试…', 's-busy');
    pushLog('两条 DataChannel 已打开，点对点连接建立成功');
    probeLinkInfo(gen);
    setTimeout(function () { if (gen === S.gen) startTests(gen); }, 150);
  }

  function probeLinkInfo(gen) {
    try {
      if (!S.pc.getStats) return;
      S.pc.getStats().then(function (stats) {
        if (gen !== S.gen) return;
        var pair = null, lc = null, rc = null;
        stats.forEach(function (r) {
          if (r.type === 'candidate-pair' && r.state === 'succeeded') {
            if (!pair || r.nominated) pair = r;
          }
        });
        if (pair) {
          stats.forEach(function (r) {
            if (r.id === pair.localCandidateId) lc = r;
            if (r.id === pair.remoteCandidateId) rc = r;
          });
        }
        var txt = '';
        if (pair && lc && rc) {
          txt = '直连路径 ' + (lc.candidateType || '?') + '/' + (lc.protocol || '?') +
            ' ↔ ' + (rc.candidateType || '?') + '/' + (rc.protocol || '?');
          if (pair.currentRoundTripTime != null) txt += '   RTT ' + Math.round(pair.currentRoundTripTime * 1000) + ' ms';
        }
        els.linkInfo.textContent = (txt ? txt + '   ' : '') + candSummary();
      }).catch(function () {});
    } catch (e) {}
  }

  function sendCtrl(o) {
    if (!S.ctrl || S.ctrl.readyState !== 'open') return false;
    try { S.ctrl.send(JSON.stringify(o)); return true; } catch (e) { return false; }
  }

  function sendFast(o) {
    if (!S.fast || S.fast.readyState !== 'open') return false;
    try { S.fast.send(JSON.stringify(o)); return true; } catch (e) { return false; }
  }

  function onCtrlMsg(ev) {
    var d = ev.data;
    if (d instanceof ArrayBuffer || (d && typeof d === 'object' && typeof d.byteLength === 'number')) {
      onBulkChunk(d);
      return;
    }
    if (typeof d !== 'string') return;
    var m;
    try { m = JSON.parse(d); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'ping') { sendCtrl({ t: 'pong', seq: m.seq }); return; }
    if (m.t === 'pong') {
      var p = S.pendingPing[m.seq];
      if (p) {
        clearTimeout(p.timer);
        delete S.pendingPing[m.seq];
        p.resolve(Math.max(0, performance.now() - p.ts));
      }
      return;
    }
    if (m.t === 'seq') {
      var q = S.seqIn;
      q.got++;
      if (m.n === q.last + 1) q.last = m.n;
      else { q.ordered = false; if (m.n > q.last) q.last = m.n; }
      return;
    }
    if (m.t === 'bulk') {
      S.bulkIn = { expect: m.n | 0, got: 0, bytes: 0, first: 0, last: 0,
        seen: new Uint8Array(m.n | 0), corrupt: 0, dupes: 0, acked: false, dur: 0 };
      return;
    }
    if (m.t === 'bulk-ack') {
      if (S.bulkAckResolve) { var r = S.bulkAckResolve; S.bulkAckResolve = null; r(m); }
      return;
    }
    if (m.t === 'report') {
      S.peerReport = m.r;
      pushLog('收到对端测试报告');
      maybeVerdict();
      return;
    }
  }

  function onBulkChunk(data) {
    var u8 = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer || data);
    var b = S.bulkIn;
    if (!b) return;                        // 没有先收到 bulk 声明（理论不会发生）
    if (b.first === 0) b.first = performance.now();
    b.got++;
    b.bytes += u8.byteLength;
    b.last = performance.now();
    var idx = -1;
    try { idx = new DataView(u8.buffer, u8.byteOffset, 4).getUint32(0, true); } catch (e) {}
    if (u8.byteLength !== CHUNK) b.corrupt++;
    else if (idx >= 0 && idx < b.expect) {
      if (b.seen[idx]) b.dupes++;
      b.seen[idx] = 1;
    } else b.corrupt++;
    if (!b.acked && b.got >= b.expect) {
      b.acked = true;
      b.dur = b.last - b.first;
      var good = 0;
      for (var i = 0; i < b.seen.length; i++) good += b.seen[i];
      sendCtrl({ t: 'bulk-ack', chunks: b.got, good: good, bytes: b.bytes,
        corrupt: b.corrupt, dupes: b.dupes, ms: Math.round(b.dur) });
      pushLog('已收完高速数据：' + b.got + '/' + b.expect + ' 块，完整 ' + good + ' 块，用时 ' + Math.round(b.dur) + ' ms');
    }
    if (b.got > b.expect + 8) b.acked = true;   // 防止异常情况一直收
  }

  function onFastMsg(ev) {
    if (typeof ev.data !== 'string') return;
    var m;
    try { m = JSON.parse(ev.data); } catch (e) { return; }
    if (!m || m.t !== 'g') return;
    var q = S.gameIn;
    if (!q || typeof m.i !== 'number' || m.i < 0 || m.i > GAME_N) return;
    q.got++;
    if (m.i > q.max) q.max = m.i;
    if (!q.seen[m.i]) { q.seen[m.i] = 1; q.uniq++; } else q.dup++;
    q.bytes += ev.data.length;
  }

  /* ------------------------------------------------------------ 测试项 */
  function pingOnce(gen, seq) {
    return new Promise(function (resolve) {
      var rec = { ts: performance.now(), resolve: resolve, timer: null };
      rec.timer = setTimeout(function () {
        if (S && S.pendingPing[seq] === rec) {
          delete S.pendingPing[seq];
          resolve(null);
        }
      }, 1300);
      S.pendingPing[seq] = rec;
      sendCtrl({ t: 'ping', seq: seq });
    });
  }

  async function runPing(gen) {
    var i, r, arr = [];
    for (i = 1; i <= PING_N; i++) {
      if (gen !== S.gen) return null;
      r = await pingOnce(gen, i);
      if (r === null) break;              // 没有回包：立刻停下，不要白等 30 × 1.3 秒
      arr.push(r);
      await sleep(10);
    }
    if (gen !== S.gen) return null;
    var n = arr.length;
    var sorted = arr.slice().sort(function (a, b) { return a - b; });
    var med = n ? sorted[Math.floor((n - 1) / 2)] : 0;
    var p95 = n ? sorted[Math.min(n - 1, Math.floor(n * 0.95))] : 0;
    return { sent: PING_N, got: n, loss: 1 - n / PING_N, med: Math.round(med * 10) / 10,
      p95: Math.round(p95 * 10) / 10, rtts: arr.map(function (v) { return Math.round(v * 10) / 10; }) };
  }

  async function runOrdered(gen) {
    var i;
    for (i = 1; i <= SEQ_N; i++) {
      if (gen !== S.gen) return null;
      sendCtrl({ t: 'seq', n: i });
      if ((i & 7) === 0) await sleep(0);
    }
    await waitUntil(function () { return S.seqIn.got >= SEQ_N; }, 2500);
    if (gen !== S.gen) return null;
    var q = S.seqIn;
    return { sent: SEQ_N, got: q.got, ordered: q.ordered,
      ok: q.got === SEQ_N && q.ordered === true };
  }

  async function runBulk(gen) {
    var i, t0;
    sendCtrl({ t: 'bulk', n: CHUNKS, size: CHUNK });
    await sleep(15);
    if (gen !== S.gen) return null;
    t0 = performance.now();
    for (i = 0; i < CHUNKS; i++) {
      if (gen !== S.gen) return null;
      var buf = new ArrayBuffer(CHUNK);
      new DataView(buf).setUint32(0, i, true);
      var u8 = new Uint8Array(buf);
      for (var j = 4; j < CHUNK; j += 16) u8[j] = (i + (j >> 4)) & 0xff;   // 轻量填充，防全 0 被设备压缩
      try { S.ctrl.send(buf); } catch (e) { break; }
      while (S.ctrl.bufferedAmount > 256 * 1024) { await sleep(2); if (gen !== S.gen) return null; }
      if ((i & 7) === 7) await sleep(0);
    }
    var ack = await Promise.race([
      S.bulkAckPromise,
      sleep(8000).then(function () { return null; })
    ]);
    await waitUntil(function () { return !!(S.bulkIn && S.bulkIn.acked); }, 8000);
    if (gen !== S.gen) return null;
    var b = S.bulkIn;
    var good = 0;
    if (b) for (var k = 0; k < b.seen.length; k++) good += b.seen[k];
    var elapsed = performance.now() - t0;
    var mbps = ack && elapsed > 0 ? (CHUNKS * CHUNK) / (elapsed / 1000) / 1048576 : 0;
    return {
      ack: !!ack, ms: Math.round(elapsed), mbps: Math.round(mbps * 10) / 10,
      rxGot: b ? b.got : 0, rxExpect: b ? b.expect : 0, rxGood: good,
      rxCorrupt: b ? b.corrupt : 0, rxDupes: b ? b.dupes : 0, rxMs: b ? Math.round(b.dur) : 0,
      ok: !!ack && ack.good === CHUNKS && ack.chunks === CHUNKS && ack.corrupt === 0 && ack.dupes === 0 &&
        !!b && b.acked && b.got === CHUNKS && good === CHUNKS && b.corrupt === 0 && b.dupes === 0
    };
  }

  async function runGame(gen) {
    var sent = 0;
    for (var i = 1; i <= GAME_N; i++) {
      if (gen !== S.gen) return null;
      var pkt = { t: 'g', i: i, ts: Math.round(performance.now()),
        p: [Math.sin(i * 0.1) * 2500, 3000 + (i % 7) * 10, Math.cos(i * 0.1) * 2500],
        v: [120, -4, 96], q: [1, 0, 0, 0], hp: 100, s: 1 };
      if (sendFast(pkt)) sent++;
      await sleep(1000 / GAME_HZ);
    }
    return { sent: sent };
  }

  async function startTests(gen) {
    if (gen !== S.gen || S.testStarted) return;
    S.testStarted = true;
    S.phase = 'testing';
    S.pingRtts = [];
    syncButtons();

    setStatus('测试 1/4 · 往返延迟…', 's-busy');
    var ping = null;
    try { ping = await runPing(gen); } catch (e) { pushLog('ping 异常: ' + e.message); }
    if (gen !== S.gen) return;
    pushLog('往返延迟：中位 ' + (ping ? ping.med : '?') + ' ms，收到 ' + (ping ? ping.got : 0) + '/' + PING_N);

    setStatus('测试 2/4 · 可靠有序…', 's-busy');
    var seq = null;
    try { seq = await runOrdered(gen); } catch (e2) { pushLog('seq 异常: ' + e2.message); }
    if (gen !== S.gen) return;
    pushLog('有序测试：' + (seq ? seq.got : 0) + '/' + SEQ_N + (seq && seq.ordered ? ' 顺序正确' : ' 顺序错误/不完整'));

    setStatus('测试 3/4 · 高速传输 1 MiB…', 's-busy');
    var bulk = null;
    try { bulk = await runBulk(gen); } catch (e3) { pushLog('bulk 异常: ' + e3.message); }
    if (gen !== S.gen) return;
    pushLog('高速传输：' + (bulk ? (bulk.ack ? bulk.mbps + ' MB/s' : '无 ack') : '未完成'));

    setStatus('测试 4/4 · 模拟 30 Hz 状态包…', 's-busy');
    var game = null;
    try { game = await runGame(gen); } catch (e4) { pushLog('game 异常: ' + e4.message); }
    if (gen !== S.gen) return;
    await sleep(320);
    if (gen !== S.gen) return;

    var q = S.gameIn;
    setStatus('等待对端结果…', 's-busy');

    var pingOk = !!ping && ping.got >= PING_N * 0.9 && ping.med < 250;
    var seqRec = seq || { ok: false, got: 0 };
    var bulkRec = bulk || { ok: false, mbps: 0, ms: 0, rxGot: 0, rxExpect: 0, rxGood: 0, rxCorrupt: 0, rxDupes: 0, rxMs: 0 };
    S.localReport = {
      v: 1,
      ping: { ok: pingOk, sent: PING_N, got: ping ? ping.got : 0, med: ping ? ping.med : 0, p95: ping ? ping.p95 : 0 },
      seq: { ok: !!(seq && seq.ok), sent: SEQ_N, got: seq ? seq.got : 0, ordered: !!(seq && seq.ordered) },
      bulk: { ok: !!bulkRec.ok, mbps: bulkRec.mbps, ms: bulkRec.ms, rxGot: bulkRec.rxGot, rxExpect: bulkRec.rxExpect,
        rxGood: bulkRec.rxGood, rxCorrupt: bulkRec.rxCorrupt, rxDupes: bulkRec.rxDupes, rxMs: bulkRec.rxMs },
      game: { sent: game ? game.sent : 0, recv: q.uniq, got: q.got, dup: q.dup, bytes: q.bytes }
    };
    sendCtrl({ t: 'report', r: S.localReport });
    pushLog('本机测试完成，已把报告发给对端');
    maybeVerdict();
  }

  /* ------------------------------------------------------------ 判定与显示 */
  function maybeVerdict() {
    if (!S || S.verdictDone) return;
    if (!S.localReport || !S.peerReport) return;
    S.verdictDone = true;
    var lo = S.localReport, pe = S.peerReport;
    var pingOk = !!(lo.ping.ok && pe.ping.ok);
    var seqOk = !!(lo.seq.ok && pe.seq.ok);
    var bulkOk = !!(lo.bulk.ok && pe.bulk.ok && lo.bulk.mbps >= 0.2 && pe.bulk.mbps >= 0.2);
    var lossA = lo.game.sent > 0 ? Math.max(0, 1 - pe.game.recv / lo.game.sent) : 1;   // 本机→对端
    var lossB = pe.game.sent > 0 ? Math.max(0, 1 - lo.game.recv / pe.game.sent) : 1;   // 对端→本机
    var gameOk = lossesOk(lossA) && lossesOk(lossB) && lo.game.sent === GAME_N && pe.game.sent === GAME_N;
    var pass = pingOk && seqOk && bulkOk && gameOk;

    function pct(v) { return (v * 100).toFixed(1) + '%'; }
    function lossesOk(v) { return v <= 0.15; }
    function lossFor(fromReportSent, otherGot) { return fromReportSent > 0 ? Math.max(0, 1 - otherGot / fromReportSent) : 1; }

    /* 表格：列 = 本机测得 / 对端测得 / 判定 */
    var tbl = document.createElement('table');
    tbl.className = 'lt-mtable';
    var thead = document.createElement('thead');
    var hr = document.createElement('tr');
    ['项目', '本机测得', '对端测得', '判定'].forEach(function (t) {
      var th = document.createElement('th'); th.textContent = t; hr.appendChild(th);
    });
    thead.appendChild(hr); tbl.appendChild(thead);
    var tb = document.createElement('tbody');
    function addRow(name, a, b, ok) {
      var tr = document.createElement('tr');
      var c0 = document.createElement('td'); c0.textContent = name;
      var c1 = document.createElement('td'); c1.textContent = a;
      var c2 = document.createElement('td'); c2.textContent = b;
      var c3 = document.createElement('td'); c3.textContent = ok ? 'OK' : 'NG';
      c3.className = ok ? 'ok' : 'bad';
      tr.appendChild(c0); tr.appendChild(c1); tr.appendChild(c2); tr.appendChild(c3);
      tb.appendChild(tr);
    }
    addRow('往返延迟 中位 / p95',
      lo.ping.med + ' / ' + lo.ping.p95 + ' ms  (' + lo.ping.got + '/' + lo.ping.sent + ')',
      pe.ping.med + ' / ' + pe.ping.p95 + ' ms  (' + pe.ping.got + '/' + pe.ping.sent + ')', pingOk);
    addRow('可靠有序 80 包',
      lo.seq.got + '/' + lo.seq.sent + (lo.seq.ordered ? ' 有序' : ' 乱序/缺包'),
      pe.seq.got + '/' + pe.seq.sent + (pe.seq.ordered ? ' 有序' : ' 乱序/缺包'), seqOk);
    addRow('高速传输 1 MiB',
      lo.bulk.mbps + ' MB/s · 收 ' + lo.bulk.rxGood + '/' + lo.bulk.rxExpect,
      pe.bulk.mbps + ' MB/s · 收 ' + pe.bulk.rxGood + '/' + pe.bulk.rxExpect, bulkOk);
    addRow('模拟状态 30Hz × 75',
      '收 ' + lo.game.recv + '/' + pe.game.sent + '  丢 ' + pct(lossB),
      '收 ' + pe.game.recv + '/' + lo.game.sent + '  丢 ' + pct(lossA), gameOk);
    tbl.appendChild(tb);
    els.metrics.textContent = '';
    els.metrics.appendChild(tbl);

    if (pass) {
      setStatus('测试通过 · 局域网点对点可用', 's-ok');
      pushLog('判定：通过（延迟 / 有序 / 高速 / 状态包 全部达标）');
    } else {
      var bad = [];
      if (!pingOk) bad.push('延迟');
      if (!seqOk) bad.push('有序');
      if (!bulkOk) bad.push('高速');
      if (!gameOk) bad.push('状态包');
      setStatus('连接成功，但测试未达标：' + bad.join(' / '), 's-bad');
      pushLog('判定：未达标（' + bad.join(' / ') + '）');
    }
  }

  /* ------------------------------------------------------------ 复制 */
  function copyCode1() {
    var text = els.code1.value;
    if (!text) return;
    var ok = function () { pushLog('已复制 ' + text.length + ' 字节'); };
    var fallback = function () {
      try {
        els.code1.focus(); els.code1.select(); els.code1.setSelectionRange(0, text.length);
        document.execCommand('copy');
        pushLog('已选中并复制；如果没复制成功请长按手动复制');
      } catch (e) { pushLog('请长按全选手动复制'); }
    };
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(ok, fallback);
      } else fallback();
    } catch (e2) { fallback(); }
  }

  /* ------------------------------------------------------------ 交互入口 */
  async function onHost() {
    if (!S || S.phase !== 'idle') return;
    if (!hasRTC()) { fail(S.gen, '当前 WebView 没有 RTCPeerConnection（WebRTC），无法进行此测试'); return; }
    var gen = S.gen;
    S.role = 'host';
    S.phase = 'host-making';
    syncButtons();
    setStatus('正在生成邀请码（收集候选）…', 's-busy');
    pushLog('主机：创建 RTCPeerConnection（STUN×' + STUN_URLS.length + '，无 TURN）');
    var pc;
    try { pc = makePc('host', gen); } catch (e) { fail(gen, '创建 RTCPeerConnection 失败：' + e.message); return; }
    var ctrl, fast;
    try {
      ctrl = pc.createDataChannel('ctrl', { ordered: true });
      fast = pc.createDataChannel('fast', { ordered: false, maxRetransmits: 0 });
      hookChannel(ctrl, 'ctrl', gen);
      hookChannel(fast, 'fast', gen);
    } catch (e2) { fail(gen, '创建 DataChannel 失败：' + e2.message); return; }
    var offer;
    try {
      offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
    } catch (e3) { fail(gen, '生成邀请码失败：' + e3.message); return; }
    if (gen !== S.gen) return;
    setStatus('正在收集连接候选（STUN 最多 ' + Math.round(GATHER_MS / 1000) + ' 秒）…', 's-busy');
    await gatherDone(pc, GATHER_MS);
    if (gen !== S.gen) return;
    S.phase = 'host-offer';
    els.code1.value = pc.localDescription.sdp;
    els.code1Title.textContent = '2 邀请码（发给访客）';
    els.code2Title.textContent = '3 粘贴访客的应答码';
    els.code2.placeholder = '把访客发回的应答码粘贴到这里，再点「连接」';
    els.code1.placeholder = '';
    if (S.candTotal === 0) {
      setStatus('邀请码已生成，但没有收集到任何候选（WebView 可能禁用了 WebRTC / STUN）。可重置后点「兼容模式：授权麦克风」再试。', 's-bad');
    } else {
      setStatus('邀请码已生成：发给访客，再把访客的应答码粘进来点「连接」', '');
    }
    pushLog('邀请码已生成（' + els.code1.value.length + ' 字节），' + candSummary());
    syncButtons();
  }

  function onJoin() {
    if (!S || S.phase !== 'idle') return;
    if (!hasRTC()) { fail(S.gen, '当前 WebView 没有 RTCPeerConnection（WebRTC），无法进行此测试'); return; }
    var gen = S.gen;
    S.role = 'guest';
    try { makePc('guest', gen); } catch (e) { fail(gen, '创建 RTCPeerConnection 失败：' + e.message); return; }
    S.phase = 'guest-need-offer';
    els.code1Title.textContent = '3 应答码（生成后发回主机）';
    els.code2Title.textContent = '2 粘贴主机发来的邀请码';
    els.code2.placeholder = '把主机发来的邀请码整段粘贴到这里，再点「生成应答码」';
    setStatus('访客：粘贴主机的邀请码，然后点「生成应答码」', '');
    pushLog('访客：等待粘贴主机邀请码');
    syncButtons();
    els.code2.focus();
  }

  /* Toy 平台 2026-12-16 公告：自由输入框必须接入 toy.checkInputSafety。
     只在玩家点「连接 / 生成应答码」提交时调用一次（不要每次 input 调，省配额）。
     · 本地 file:// 没有 Toy SDK → 直接放行（本地开发自己的测试）；
     · Toy 环境：passed === true 才继续；rejected / unavailable / 限流 → 一律拦截。 */
  /* 只有「真正的线上 Toy 页面」才强制内容安全检测。
     本地 file://、localhost、局域网 http、B站 App 里打开离线包（file:// 且即使 window.toy 被注入）
     等线下环境一律跳过 —— 否则没有登录态 / 连不到检测服务时根本走不通。
     线上 Toy 的地址形如 https://www.bilibili.com/toy/<slug>/index.html。 */
  function inOnlineToy() {
    if (window.AC_LOCAL) return false;
    try {
      if (location.protocol !== 'https:' && location.protocol !== 'http:') return false;
      if (!/(^|\.)bilibili\.com$/i.test(location.hostname)) return false;
      if (!/\/toy\//.test(location.pathname)) return false;
    } catch (e) { return false; }
    return !!(AC.Toy && AC.Toy.present && AC.Toy.present());
  }

  async function checkPastedCode(gen, text) {
    var isToy = inOnlineToy();
    if (!isToy) {
      if (!S.skipSafetyLogged) {
        S.skipSafetyLogged = true;
        pushLog('非线上 Toy 环境（本地 / 离线测试）：跳过输入内容安全检测');
      }
      return true;
    }
    if (!AC.Toy.checkInputSafety) {
      setStatus('当前环境没有内容安全检测能力，无法提交', 's-bad');
      pushLog('缺少 AC.Toy.checkInputSafety');
      return false;
    }
    setStatus('正在做输入内容安全检测…', 's-busy');
    var res;
    try { res = await AC.Toy.checkInputSafety(text, 'lan_pairing'); }
    catch (e) {
      if (gen !== S.gen) return false;
      if (e && e.code === 307044) {
        setStatus('输入内容检测请求过于频繁，请稍后再试', 's-bad');
        pushLog('内容检测被限流 (307044)');
      } else if (e && e.type === 'not_logged_in') {
        setStatus('内容安全检测需要登录 B站 账号后重试', 's-bad');
        pushLog('内容检测：未登录');
      } else {
        setStatus('内容安全检测失败，请稍后再试', 's-bad');
        pushLog('内容检测异常：' + (e && (e.message || e.type) || String(e)));
      }
      return false;
    }
    if (gen !== S.gen) return false;
    if (res && res.passed === true) { pushLog('输入内容安全检测通过'); return true; }
    if (res && res.status === 'rejected') {
      setStatus('粘贴的内容未通过内容安全检测，请检查后重试', 's-bad');
      pushLog('内容检测：rejected');
    } else {
      setStatus('内容安全检测暂时不可用，请稍后再试', 's-bad');
      pushLog('内容检测：' + (res && res.status || 'unavailable'));
    }
    return false;
  }

  async function onApply() {
    if (!S) return;
    var gen = S.gen;
    /* ⚠ 粘贴进来的 SDP 要保留行尾：Chromium 的 SDP 解析器要求最后一行
       也带换行（旧版 trim() 把末尾的 \n 去掉后，会报
       "a=max-message-size:262144 Invalid SDP line."）。 */
    var sdp = els.code2.value.replace(/\r/g, '').trim();
    if (!sdp) return;
    if (S.phase !== 'host-offer' && S.phase !== 'guest-need-offer') return;
    if (sdp.indexOf('v=0') !== 0) {
      setStatus('配对码不完整：应以 v=0 开头', 's-bad');
      return;
    }
    /* Toy 要求：先用 checkInputSafety 检测粘贴的文本，通过后才可以使用。 */
    var safe = await checkPastedCode(gen, sdp);
    if (gen !== S.gen || !safe) return;
    sdp += '\n';

    if (S.phase === 'host-offer') {
      try { await S.pc.setRemoteDescription({ type: 'answer', sdp: sdp }); }
      catch (e) { fail(gen, '应答码无效或已过期：' + e.message); return; }
      if (gen !== S.gen) return;
      S.phase = 'host-wait';
      setStatus('正在建立点对点连接（最多 20 秒）…', 's-busy');
      pushLog('主机：已设置应答码，等待 DataChannel 打开');
      syncButtons();
      armTimeout(gen, 20000);
      return;
    }

    if (S.phase === 'guest-need-offer') {
      try { await S.pc.setRemoteDescription({ type: 'offer', sdp: sdp }); }
      catch (e2) { fail(gen, '邀请码无效或已过期：' + e2.message); return; }
      if (gen !== S.gen) return;
      var ans;
      try {
        ans = await S.pc.createAnswer();
        await S.pc.setLocalDescription(ans);
      } catch (e3) { fail(gen, '生成应答码失败：' + e3.message); return; }
      if (gen !== S.gen) return;
      S.phase = 'guest-answer';
      setStatus('正在收集连接候选（STUN 最多 ' + Math.round(GATHER_MS / 1000) + ' 秒）…', 's-busy');
      await gatherDone(S.pc, GATHER_MS);
      if (gen !== S.gen) return;
      els.code1.value = S.pc.localDescription.sdp;
      els.code1Title.textContent = '3 应答码（发回主机）';
      els.code2Title.textContent = '2 邀请码（已使用）';
      els.code2.disabled = true;
      setStatus('应答码已生成：发回主机；等待主机粘贴并点「连接」', 's-busy');
      pushLog('应答码已生成（' + els.code1.value.length + ' 字节），' + candSummary());
      syncButtons();
      armTimeout(gen, 30000);
      return;
    }
  }

  function armTimeout(gen, ms) {
    if (S.timer) clearTimeout(S.timer);
    S.timer = setTimeout(function () {
      if (gen === S.gen && !S.connected) {
        fail(gen, '连接超时。确认两台设备在同一个 Wi-Fi（不是访客网络），路由器未开 AP 隔离并支持 NAT 回环；手机端可以先点「兼容模式：授权麦克风」再重试。');
      }
    }, ms);
  }

  /* 手机端兼容尝试（不改默认流程）。很多手机 WebView / iOS 在未授予媒体权限时，
     WebRTC 的 host 候选只有 mDNS 的 .local 名字；如果 WebView 不解析 .local
     （iOS 本地网络权限 / Android 17 本地网络权限 / B站 App WebView），设备就连不上。
     Chromium 与 WebKit 都曾按「是否拿到媒体权限」决定是否隐藏内网 IP：拿到后
     host 候选会直接出现 192.168.x.x。这里申请麦克风（Toy 环境走 toy.requestMicrophone），
     只保留 MediaStream 不采集、不上传；reset 时停掉。 */
  async function onCompat() {
    if (!S) return;
    var gen = S.gen;
    if (S.mediaStream) return;
    if (els.compat) els.compat.disabled = true;
    setStatus('正在申请麦克风权限（兼容模式）…', 's-busy');
    try {
      var stream = null;
      if (window.toy && typeof window.toy.requestMicrophone === 'function') {
        stream = await window.toy.requestMicrophone();
        S.mediaFromToy = true;
      } else if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        S.mediaFromToy = false;
      } else {
        throw new Error('这个环境没有麦克风授权接口');
      }
      if (gen !== S.gen) {
        try { stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e0) {}
        return;
      }
      S.mediaStream = stream;
      if (els.compat) {
        els.compat.textContent = '已授权麦克风（可重试连接）';
        els.compat.classList.add('is-on');
        els.compat.disabled = true;
      }
      pushLog('兼容模式：已拿到麦克风 MediaStream（只用于让浏览器显示真实内网 IP 候选，不采集不上传）');
      setStatus('已授权麦克风 · 请先点「重置」，再点「创建连接（主机）」或「加入连接（访客）」重试', '');
    } catch (e) {
      if (gen !== S.gen) return;
      if (els.compat) els.compat.disabled = false;
      setStatus('兼容模式授权失败：' + (e && (e.message || e.type) || '用户拒绝 / 不支持'), 's-bad');
      pushLog('兼容模式授权失败：' + (e && (e.message || e.type) || String(e)));
    }
  }

  /* ------------------------------------------------------------ 初始化 */
  function init() {
    if (wired) return;
    wired = true;
    els = {
      root: $('lanTest'), host: $('ltHost'), join: $('ltJoin'), resetBtn: $('ltReset'),
      code1: $('ltCode1'), code2: $('ltCode2'), code1Title: $('ltCode1Title'), code2Title: $('ltCode2Title'),
      copy: $('ltCopyBtn'), apply: $('ltApplyBtn'), status: $('ltStatus'), statusText: $('ltStatusText'),
      linkInfo: $('ltLinkInfo'), metrics: $('ltMetrics'), log: $('ltLog'), compat: $('ltCompat')
    };
    if (!els.root || !els.host) return;       // DOM 版本不对（旧缓存）时静默
    S = newSession();
    els.host.addEventListener('click', function () { AC.Audio && AC.Audio.uiClick && AC.Audio.uiClick(); onHost(); });
    els.join.addEventListener('click', function () { AC.Audio && AC.Audio.uiClick && AC.Audio.uiClick(); onJoin(); });
    els.resetBtn.addEventListener('click', function () { AC.Audio && AC.Audio.uiClick && AC.Audio.uiClick(); reset(); });
    els.copy.addEventListener('click', copyCode1);
    els.apply.addEventListener('click', function () { AC.Audio && AC.Audio.uiClick && AC.Audio.uiClick(); onApply(); });
    els.code2.addEventListener('input', syncButtons);
    if (els.compat) els.compat.addEventListener('click', function () { AC.Audio && AC.Audio.uiClick && AC.Audio.uiClick(); onCompat(); });
    resetUI();
    pushLog('工程测试就绪：不连接任何第三方服务器');
    pushLog('环境: WebRTC=' + (hasRTC() ? '有' : '无') + ' / DataChannel=' +
      (hasRTC() && typeof rtcCtor().prototype.createDataChannel === 'function' ? '有' : '无') +
      ' / Toy=' + (window.toy ? '有' : '无') + ' / mic=' + (compatAvailable() ? '有' : '无') + ' / STUN=' + STUN_URLS.length);
    pushLog('UA: ' + String(navigator.userAgent || '').slice(0, 140));
    syncButtons();
  }

  AC.LanTest = {
    init: init,
    reset: function () { if (wired) reset(); },
    onTab: function (tab) { if (wired && tab !== 'multi') reset(true); },
    state: function () { return S; }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else init();

})(window.AC = window.AC || {});
