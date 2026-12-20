/* 22-mp-qr.js —— 联机邀请/应答二维码传输（第 192 轮，纯本地、无外部服务器）
 * 依赖本地 lib/qrcode-generator.js（MIT）与 lib/jsQR.js（Apache-2.0）。
 * 把 SDP 原文按帧切成 QR 可承载的小块；支持单帧、自动多帧轮播和跨帧 CRC32 校验。
 */
(function (AC) {
  'use strict';
  var PREFIX = 'XBAOSQR1';
  var MAX_CHUNK = 160;
  var FRAME_MS = 1000;
  var send = { canvas: null, frames: [], index: 0, timer: null, onChange: null };
  var scan = { stream: null, video: null, timer: null, canvas: null, ctx: null, onText: null, onStatus: null, lastText: '', lastAt: 0, running: false, seq: 0 };

  function crc32(str) {
    str = String(str || '');
    var c = 0xFFFFFFFF;
    for (var i = 0; i < str.length; i++) {
      c ^= str.charCodeAt(i) & 0xFF;
      for (var k = 0; k < 8; k++) c = (c >>> 1) ^ ((c & 1) ? 0xEDB88320 : 0);
    }
    return ((c ^ 0xFFFFFFFF) >>> 0).toString(16).padStart(8, '0');
  }
  function newSessionId() {
    var s = Date.now().toString(36).slice(-4) + Math.floor(Math.random() * 46656).toString(36).padStart(3, '0');
    return s.slice(-6);
  }
  function splitFrames(payload) {
    payload = String(payload || '');
    var len = payload.length;
    var n = Math.max(1, Math.ceil(len / MAX_CHUNK));
    var chunk = Math.max(1, Math.ceil(len / n));
    var id = newSessionId(), crc = crc32(payload), frames = [];
    for (var i = 0; i < n; i++) frames.push(PREFIX + '|' + id + '|' + i + '|' + n + '|' + crc + '|' + payload.slice(i * chunk, (i + 1) * chunk));
    return frames;
  }
  function parseFrame(text) {
    text = String(text || '');
    if (text.slice(0, PREFIX.length + 1) !== PREFIX + '|') return null;
    var rest = text.slice(PREFIX.length + 1), fields = [];
    for (var k = 0; k < 4; k++) { var p = rest.indexOf('|'); if (p < 0) return null; fields.push(rest.slice(0, p)); rest = rest.slice(p + 1); }
    var id = fields[0], i = parseInt(fields[1], 10), n = parseInt(fields[2], 10), crc = fields[3];
    if (!id || id.length > 16 || !isFinite(i) || !isFinite(n) || i < 0 || i >= n || n < 1 || n > 60 || !/^[0-9a-f]{8}$/i.test(crc)) return null;
    return { id: id, i: i, n: n, crc: crc.toLowerCase(), data: rest };
  }
  function createCollector(onDone, onProgress) {
    var sessions = {};
    return {
      push: function (text) {
        var f = parseFrame(text); if (!f) return false;
        var c = sessions[f.id];
        if (!c || c.n !== f.n || c.crc !== f.crc) { c = { n: f.n, crc: f.crc, parts: new Array(f.n), got: 0 }; sessions[f.id] = c; }
        var fresh = c.parts[f.i] === undefined;
        if (fresh) { c.parts[f.i] = f.data; c.got++; }
        var seen = c.parts.map(function (v) { return v !== undefined; });
        if (onProgress) onProgress({ id: f.id, got: c.got, total: c.n, last: f.i, fresh: fresh, seen: seen, done: c.got === c.n, error: '' });
        if (c.got === c.n) {
          var payload = c.parts.join('');
          if (crc32(payload) !== f.crc) { delete sessions[f.id]; if (onProgress) onProgress({ id: f.id, got: 0, total: f.n, last: f.i, fresh: false, seen: [], done: false, error: '整包校验失败，请重新扫齐' }); return false; }
          delete sessions[f.id]; if (onDone) onDone(payload); return true;
        }
        return false;
      }
    };
  }
  function drawQR(canvas, text) {
    if (!canvas || !window.qrcode) return false;
    var qr = window.qrcode(0, 'M');
    qr.addData(text, 'Byte'); qr.make();
    var n = qr.getModuleCount(), quiet = 4, total = n + quiet * 2;
    var scale = Math.max(2, Math.floor(720 / total));
    var side = total * scale;
    if (canvas.width !== side || canvas.height !== side) { canvas.width = side; canvas.height = side; }
    var g = canvas.getContext('2d'); if (!g) return false;
    g.imageSmoothingEnabled = false;
    g.fillStyle = '#ffffff'; g.fillRect(0, 0, side, side);
    g.fillStyle = '#07110b';
    for (var r = 0; r < n; r++) for (var c = 0; c < n; c++) if (qr.isDark(r, c)) g.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
    return true;
  }
  function stopSender() {
    if (send.timer) { clearInterval(send.timer); send.timer = null; }
    send.canvas = null; send.frames = []; send.index = 0; send.onChange = null;
  }
  function startSender(canvas, payload, onChange) {
    stopSender();
    if (!canvas || !payload || !window.qrcode) return { total: 0 };
    var frames = splitFrames(payload);
    send.canvas = canvas; send.frames = frames; send.index = 0; send.onChange = onChange || null;
    function show(i) {
      if (!send.canvas || !send.frames.length) return;
      drawQR(send.canvas, send.frames[i]);
      if (send.onChange) send.onChange({ index: i, total: send.frames.length, bytes: String(payload).length });
    }
    show(0);
    if (frames.length > 1) send.timer = setInterval(function () { if (!send.canvas) return; send.index = (send.index + 1) % send.frames.length; show(send.index); }, FRAME_MS);
    return { total: frames.length };
  }
  function stopStream(stream) {
    if (!stream) return;
    /* B站 Toy 的 requestCamera 返回的流必须通过 toy.stopMedia(stream) 释放；只 stop track
       在部分宿主里摄像头系统指示灯不会熄灭。普通 getUserMedia 流仍走 track.stop 兜底。 */
    try { if (window.toy && typeof window.toy.stopMedia === 'function') window.toy.stopMedia(stream); } catch (e) {}
    try { stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e2) {} }); } catch (e) {}
  }
  function stopScanner() {
    scan.seq++;
    scan.running = false;
    if (scan.timer) { clearInterval(scan.timer); scan.timer = null; }
    if (scan.video) { try { scan.video.pause(); } catch (e) {} try { scan.video.srcObject = null; } catch (e2) {} }
    stopStream(scan.stream); scan.stream = null; scan.video = null; scan.onText = null; scan.onStatus = null;
  }
  function stopAll() { stopSender(); stopScanner(); }
  async function getCameraStream() {
    var errs = [];
    if (window.toy && typeof window.toy.requestCamera === 'function') {
      try { var s = await window.toy.requestCamera({ facingMode: 'environment' }); if (s) return s; } catch (e) { errs.push(e); }
      try { var s2 = await window.toy.requestCamera({ facingMode: 'user' }); if (s2) return s2; } catch (e2) { errs.push(e2); }
    }
    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
      try { return await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' } } }); } catch (e3) { errs.push(e3); }
      try { return await navigator.mediaDevices.getUserMedia({ audio: false, video: true }); } catch (e4) { errs.push(e4); }
    }
    throw (errs[0] || new Error('当前环境没有可用摄像头'));
  }
  async function startScanner(video, onText, onStatus) {
    stopScanner();
    if (!video) return false;
    var mySeq = scan.seq;
    scan.video = video; scan.onText = onText; scan.onStatus = onStatus;
    if (onStatus) onStatus({ ok: true, msg: '正在打开摄像头…' });
    try {
      var stream = await getCameraStream();
      if (mySeq !== scan.seq || scan.video !== video) { stopStream(stream); return false; }
      scan.stream = stream; video.srcObject = stream; video.muted = true; video.playsInline = true; video.setAttribute('playsinline', '');
      try { await video.play(); } catch (e) { try { await video.play(); } catch (e2) {} }
      if (mySeq !== scan.seq) { stopStream(stream); try { video.srcObject = null; } catch (e3) {} return false; }
      scan.running = true;
      if (!scan.canvas) scan.canvas = document.createElement('canvas');
      scan.timer = setInterval(function () {
        if (!scan.running || !scan.video || !scan.onText || !window.jsQR) return;
        var v = scan.video; if (v.readyState < 2 || !v.videoWidth || !v.videoHeight) return;
        var maxSide = 720, sc = Math.min(1, maxSide / Math.max(v.videoWidth, v.videoHeight));
        var cw = Math.max(1, Math.round(v.videoWidth * sc)), ch = Math.max(1, Math.round(v.videoHeight * sc));
        if (scan.canvas.width !== cw || scan.canvas.height !== ch) { scan.canvas.width = cw; scan.canvas.height = ch; }
        if (!scan.ctx) scan.ctx = scan.canvas.getContext('2d', { willReadFrequently: true });
        try {
          scan.ctx.drawImage(v, 0, 0, cw, ch);
          var img = scan.ctx.getImageData(0, 0, cw, ch);
          var res = window.jsQR(img.data, cw, ch, { inversionAttempts: 'attemptBoth' });
          if (res && res.data) {
            var now = (window.performance && performance.now()) || Date.now();
            if (res.data === scan.lastText && now - scan.lastAt < 360) return;
            scan.lastText = res.data; scan.lastAt = now; scan.onText(res.data);
          }
        } catch (e) { /* ignore frame errors */ }
      }, 120);
      if (onStatus) onStatus({ ok: true, msg: '正在扫描二维码，请对准右侧的码' });
      return true;
    } catch (e) {
      try { stopStream(stream); } catch (e2) {}
      try { if (video && video.srcObject) video.srcObject = null; } catch (e3) {}
      if (mySeq === scan.seq) { scan.running = false; scan.video = null; scan.stream = null; }
      if (onStatus) onStatus({ ok: false, msg: '无法打开摄像头：' + (e && e.message ? e.message : '没有权限或设备不可用') });
      return false;
    }
  }
  AC.MP = AC.MP || {};
  AC.MPQr = { splitFrames: splitFrames, parseFrame: parseFrame, createCollector: createCollector, drawQR: drawQR, startSender: startSender, stopSender: stopSender, startScanner: startScanner, stopScanner: stopScanner, stopAll: stopAll, crc32: crc32 };
})(window.AC = window.AC || {});
