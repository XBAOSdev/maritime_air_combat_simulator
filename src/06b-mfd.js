/* ============================================================================
 * MFD 仪表绘制层（src/06b-mfd.js）
 * ----------------------------------------------------------------------------
 * 座舱二层仪表台的五块屏改成现代战机 MFD 的视觉语言：
 *   近黑底 + 荧光绿 + 分块细框 + 黄/品红告警块 + 圆表。
 *
 * 【字号是这块的生死线】
 *   五块屏的物理高度都只有 0.090 m，飞行员眼点到台面约 0.55 m ——
 *   屏幕上 1 mm 高的字在 74° 视场里只有 1.2 像素。所以：
 *     · **主数值 = 屏高的 8.5%**（≈7.6 mm，画面上约 10 px，能读）
 *     · 标签 = 屏高的 4.2%，标题 4.6%
 *     · 每屏只放 6~10 项核心读数，不做"什么都塞"的密排
 *   ⚠ 曾经按"信息越密越好"写了 8~11 px 的小字（画布 384 高），
 *     投到座舱里只剩 1.3 px，五块屏糊成彩色色块。密度必须服从可读性。
 *
 * 风格只学排版语言（信息层级、色码、分块），内容全部是本项目自己的。
 * ========================================================================== */
(function (global) {
  'use strict';
  var AC = global.AC || (global.AC = {});

  var C = {
    bg: '#04070a',
    bgSoft: '#08120e',
    frame: '#1c3a2a',
    frameHi: '#2f6047',
    g: '#4ce07d',
    gDim: '#256b41',
    gSoft: '#9bf5b9',
    y: '#f5d94a',
    r: '#ff5535',
    m: '#e878de',
    w: '#e6f3ea',
    dim: '#4e6459',
    ink: '#08130d',
    /* —— 主面板（MFD 墙）专用 —— */
    scr: '#05090c',
    border: '#929ea6',
    blue: '#24639f',
    cyan: '#7fe3f0',
    mag: '#ff5ad9',
    amb: '#f2e33a'
  };

  var FONT = '"Source Han Sans SC","Noto Sans SC",monospace';

  /* ---------------- 基础工具箱 ---------------- */
  function fill(g, x, y, w, h, c) { g.fillStyle = c; g.fillRect(x, y, w, h); }

  function line(g, x1, y1, x2, y2, c, lw) {
    g.strokeStyle = c || C.g; g.lineWidth = lw || 2;
    g.beginPath(); g.moveTo(x1, y1); g.lineTo(x2, y2); g.stroke();
  }

  function sbox(g, x, y, w, h, c, lw) {
    g.strokeStyle = c || C.frameHi; g.lineWidth = lw || 2;
    g.strokeRect(x + 1, y + 1, w - 2, h - 2);
  }

  function txt(g, s, x, y, o) {
    o = o || {};
    g.fillStyle = o.color || C.g;
    g.font = (o.bold ? '700 ' : '400 ') + (o.size || 14) + 'px ' + FONT;
    g.textAlign = o.align || 'left';
    g.textBaseline = o.base || 'alphabetic';
    g.fillText(s, x, y);
  }

  /* 字号档位：全部由屏高推导，保证五块屏的字在**物理上一样大** */
  function FS(h) {
    return { value: h * 0.085, label: h * 0.042, title: h * 0.046, small: h * 0.036 };
  }

  /* 核心读数：小标签在上、大数值在下、单位跟在右 */
  function kv(g, x, y, label, value, unit, f, color) {
    txt(g, label, x, y, { size: f.label, color: C.dim });
    txt(g, String(value), x, y + f.value * 1.02, { size: f.value, color: color || C.w, bold: true });
    if (unit) {
      var wv = String(value).length * f.value * 0.58;
      txt(g, unit, x + wv, y + f.value * 1.02, { size: f.label, color: C.dim });
    }
  }

  function barH(g, x, y, w, h, frac, c) {
    fill(g, x, y, w, h, '#0c1a14');
    fill(g, x, y, w * Math.max(0, Math.min(1, frac || 0)), h, c || C.g);
    sbox(g, x, y, w, h, 'rgba(120,190,150,0.4)', 1.5);
  }

  /* 竖向刻度带：空速 / 高度 */
  function tape(g, x, y, w, h, val, span, step, f, color) {
    fill(g, x, y, w, h, C.bgSoft);
    sbox(g, x, y, w, h, 'rgba(70,130,100,0.5)', 1.5);
    var mid = y + h / 2;
    g.save();
    g.beginPath(); g.rect(x, y, w, h); g.clip();
    var pv = h / span;
    var first = Math.floor((val - span / 2) / step) * step;
    for (var v = first; v < val + span / 2 + step; v += step) {
      var yy = mid - (v - val) * pv;
      if (yy < y - 1 || yy > y + h + 1) continue;
      var major = Math.abs(v % (step * 2)) < 1e-6;
      line(g, x, yy, x + (major ? w * 0.26 : w * 0.15), yy,
        major ? C.g : 'rgba(76,224,125,0.4)', major ? 2 : 1.2);
      if (major) {
        txt(g, String(Math.round(v)), x + w * 0.96, yy + f.small * 0.34,
          { size: f.small, color: 'rgba(76,224,125,0.7)', align: 'right' });
      }
    }
    g.restore();
    var bh = f.value * 1.36;
    fill(g, x + 1, mid - bh / 2, w - 2, bh, '#0f3322');
    sbox(g, x + 1, mid - bh / 2, w - 2, bh, color || C.g, 2);
    txt(g, String(Math.round(val)), x + w / 2, mid + f.value * 0.36,
      { size: f.value, color: color || C.gSoft, align: 'center', bold: true });
  }

  function warn(g, x, y, w, h, s, c, f) {
    fill(g, x, y, w, h, c || C.y);
    txt(g, s, x + w / 2, y + h * 0.68,
      { size: f.label * 1.15, color: C.ink, align: 'center', bold: true });
  }

  /* ---------- 数据兜底：读不到就用默认值，绝不让仪表抛错 ---------- */
  function P() { return AC.Player || null; }
  function G() { return AC.Game || null; }
  function num(v, d) { return (typeof v === 'number' && isFinite(v)) ? v : d; }
  function clock() {
    var d = new Date(), p2 = function (n) { return (n < 10 ? '0' : '') + n; };
    return p2(d.getHours()) + p2(d.getMinutes()) + 'Z';
  }

  AC.MFD = AC.MFD || {};

  /* ======================================================== ① PFD 姿态 */
  AC.MFD.level = function (g, w, h, st) {
    var p = P(), f = FS(h);
    var pitch = 0, bank = 0;
    if (st && typeof st.pitch === 'number') { pitch = st.pitch * 57.2958; bank = st.bank * 57.2958; }
    else if (p && p.forward) {
      pitch = Math.asin(Math.max(-1, Math.min(1, p.forward.y))) * 57.2958;
      bank = Math.atan2(-(p.right ? p.right.y : 0), (p.up ? p.up.y : 1)) * 57.2958;
    }
    var kmh = p ? num(p.getSpeedKmh ? p.getSpeedKmh() : p.speed * 3.6, 0) : 0;
    var alt = p && p.pos ? p.pos.y : 0;
    var gLoad = num(p && p._gRead, 1);
    var hdg = (st && typeof st.heading === 'number') ? st.heading : 0;

    fill(g, 0, 0, w, h, C.bg);

    /* 顶部一行：模式 */
    fill(g, 0, 0, w, h * 0.075, '#0a1a13');
    txt(g, 'PFD', w * 0.03, h * 0.056, { size: f.label, color: C.gSoft, bold: true });
    txt(g, 'NAV', w * 0.66, h * 0.056, { size: f.label, color: C.dim });
    txt(g, clock(), w * 0.97, h * 0.056, { size: f.label, color: C.gDim, align: 'right' });

    /* 姿态窗 */
    var cx = w * 0.5, cy = h * 0.53, rw = w * 0.56, rh = h * 0.50;
    g.save();
    g.beginPath(); g.rect(cx - rw / 2, cy - rh / 2, rw, rh); g.clip();
    g.translate(cx, cy);
    g.rotate(-bank * Math.PI / 180);
    var ppu = rh / 34;
    var off = pitch * ppu;
    fill(g, -rw, -rh * 3 - off, rw * 2, rh * 3 + off, '#08231a');
    fill(g, -rw, off, rw * 2, rh * 3, '#251109');
    line(g, -rw, off, rw, off, C.gSoft, 2.4);
    for (var d = -25; d <= 25; d += 5) {
      if (!d) continue;
      var yy = (pitch - d) * ppu;
      if (yy < -rh / 2 || yy > rh / 2) continue;
      var len = (d % 10 === 0) ? rw * 0.22 : rw * 0.12;
      line(g, -len, yy, len, yy, 'rgba(155,245,185,0.55)', 1.6);
      if (d % 10 === 0) {
        txt(g, String(Math.abs(d)), -len - f.small * 0.4, yy + f.small * 0.34,
          { size: f.small, color: 'rgba(155,245,185,0.75)', align: 'right' });
        txt(g, String(Math.abs(d)), len + f.small * 0.4, yy + f.small * 0.34,
          { size: f.small, color: 'rgba(155,245,185,0.75)' });
      }
    }
    g.restore();

    /* 机位符号 */
    line(g, cx - rw * 0.26, cy, cx - rw * 0.06, cy, C.y, 3);
    line(g, cx + rw * 0.06, cy, cx + rw * 0.26, cy, C.y, 3);
    g.fillStyle = C.y;
    g.beginPath(); g.arc(cx, cy, f.small * 0.30, 0, Math.PI * 2); g.fill();

    /* 左空速 / 右高度 */
    var tw = w * 0.13;
    tape(g, w * 0.01, h * 0.17, tw, h * 0.62, kmh, 900, 100, f);
    tape(g, w - tw - w * 0.01, h * 0.17, tw, h * 0.62, alt, 2400, 200, f);

    /* 底部三项 */
    var by = h - h * 0.03;
    txt(g, 'HDG', w * 0.16, by - h * 0.085, { size: f.label, color: C.dim });
    txt(g, String(Math.round(hdg)).padStart(3, '0'), w * 0.16, by,
      { size: f.value * 0.9, color: C.gSoft, bold: true });

    txt(g, 'G', w * 0.42, by - h * 0.085, { size: f.label, color: C.dim });
    txt(g, gLoad.toFixed(1), w * 0.42, by,
      { size: f.value * 0.9, color: Math.abs(gLoad) > 7 ? C.y : C.gSoft, bold: true });

    txt(g, 'MACH', w * 0.64, by - h * 0.085, { size: f.label, color: C.dim });
    txt(g, (kmh / 1225).toFixed(2), w * 0.64, by,
      { size: f.value * 0.9, color: C.gSoft, bold: true });
  };

  /* ======================================================== ② RWR */
  AC.MFD.rwr = function (g, w, h) {
    var gm = G(), f = FS(h);
    fill(g, 0, 0, w, h, C.bg);

    fill(g, 0, 0, w, h * 0.10, '#0a1a13');
    txt(g, 'RWR', w * 0.03, h * 0.072, { size: f.label, color: C.gSoft, bold: true });
    txt(g, 'ECM AUTO', w * 0.98, h * 0.072, { size: f.label, color: C.dim, align: 'right' });

    var cx = w * 0.5, cy = h * 0.44, R = Math.min(w * 0.40, h * 0.34);

    g.strokeStyle = C.gDim; g.lineWidth = 2;
    g.beginPath(); g.arc(cx, cy, R, 0, Math.PI * 2); g.stroke();
    g.beginPath(); g.arc(cx, cy, R * 0.62, 0, Math.PI * 2); g.stroke();
    line(g, cx - R, cy, cx + R, cy, 'rgba(76,224,125,0.26)', 1.5);
    line(g, cx, cy - R, cx, cy + R, 'rgba(76,224,125,0.26)', 1.5);

    var CFG = (AC.CFG && AC.CFG.rwr) || { rSearch: 0.60, rTrack: 0.80, rMissile: 0.93 };
    var list = (gm && gm.threats) || [];
    var blink = (performance.now() % 900) < 560;
    var nS = 0, nT = 0, nM = 0;
    for (var i = 0; i < list.length && i < 20; i++) {
      var t = list[i];
      var rr = (t.kind === 2 ? CFG.rMissile : t.kind === 1 ? CFG.rTrack : CFG.rSearch) * R;
      var px = cx + Math.sin(t.brg) * rr;
      var py = cy - Math.cos(t.brg) * rr;
      if (t.kind === 0) {
        nS++;
        g.fillStyle = 'rgba(76,224,125,0.9)';
        g.beginPath(); g.arc(px, py, f.small * 0.26, 0, Math.PI * 2); g.fill();
      } else if (t.kind === 1) {
        nT++;
        g.fillStyle = C.y;
        g.fillRect(px - f.small * 0.3, py - f.small * 0.3, f.small * 0.6, f.small * 0.6);
      } else {
        nM++;
        if (!blink) continue;
        g.strokeStyle = C.r; g.lineWidth = 3;
        g.beginPath(); g.arc(px, py, f.small * 0.62, 0, Math.PI * 2); g.stroke();
        g.fillStyle = C.r;
        g.beginPath();
        g.moveTo(px, py - f.small * 0.7); g.lineTo(px + f.small * 0.45, py);
        g.lineTo(px, py + f.small * 0.7); g.lineTo(px - f.small * 0.45, py);
        g.closePath(); g.fill();
      }
    }

    g.fillStyle = C.w;
    g.beginPath();
    g.moveTo(cx, cy - f.small * 0.4); g.lineTo(cx - f.small * 0.3, cy + f.small * 0.3);
    g.lineTo(cx + f.small * 0.3, cy + f.small * 0.3);
    g.closePath(); g.fill();

    /* 底部：三个威胁计数（大字） */
    var by = h * 0.86;
    txt(g, 'SIG', w * 0.06, by, { size: f.label, color: C.dim });
    txt(g, String(nS), w * 0.06, by + f.value, { size: f.value, color: C.gSoft, bold: true });
    txt(g, 'TRK', w * 0.38, by, { size: f.label, color: C.dim });
    txt(g, String(nT), w * 0.38, by + f.value, { size: f.value, color: nT ? C.y : C.gSoft, bold: true });
    txt(g, 'MSL', w * 0.70, by, { size: f.label, color: C.dim });
    txt(g, String(nM), w * 0.70, by + f.value, { size: f.value, color: nM ? C.r : C.gSoft, bold: true });

    if (nM > 0) warn(g, 0, h * 0.10, w, h * 0.075, 'MISSILE', C.r, f);
    else if (nT > 0) warn(g, 0, h * 0.10, w, h * 0.075, 'TRACKING', C.y, f);
  };

  /* ======================================================== ③ 雷达 B 显 */
  AC.MFD.bscope = function (g, w, h, o) {
    o = o || {};
    var f = FS(h);
    fill(g, 0, 0, w, h, C.bg);

    fill(g, 0, 0, w, h * 0.10, '#0a1a13');
    txt(g, 'RDR', w * 0.03, h * 0.072, { size: f.label, color: C.gSoft, bold: true });
    txt(g, o.lockU != null ? 'STT' : 'SRCH', w * 0.52, h * 0.072,
      { size: f.label, color: o.lockU != null ? C.y : C.dim });
    txt(g, '6KM', w * 0.97, h * 0.072, { size: f.label, color: C.dim, align: 'right' });

    var top = h * 0.13, bot = h * 0.74;
    var px = w * 0.03, pw = w * 0.66, ph = bot - top;
    fill(g, px, top, pw, ph, '#06110d');
    sbox(g, px, top, pw, ph, 'rgba(70,130,100,0.5)', 1.5);

    for (var i = 0; i <= 4; i++) {
      var y = top + ph * i / 4;
      line(g, px, y, px + pw, y, 'rgba(37,107,65,0.5)', 1.2);
      txt(g, ((4 - i) * 1.5).toFixed(1) + 'K', px + pw * 0.02, y + f.small * 0.8,
        { size: f.small, color: 'rgba(76,224,125,0.5)' });
    }
    for (var j = 1; j < 6; j++) {
      line(g, px + pw * j / 6, top, px + pw * j / 6, bot, 'rgba(37,107,65,0.3)', 1);
    }

    var sx = px + pw * Math.max(0, Math.min(1, o.scan || 0));
    g.fillStyle = 'rgba(76,224,125,0.15)';
    g.fillRect(sx - 2, top, 4, ph);

    var list = o.bList || [];
    for (var k = 0; k < list.length; k++) {
      var b = list[k];
      var u = 0.5 + (b.brg / (Math.PI / 3)) * 0.5;
      var vv = Math.min(1, b.d / 6000);
      var bx = px + pw * u, by = top + ph * vv;
      g.fillStyle = b.lock ? C.r : C.gSoft;
      g.fillRect(bx - f.small * 0.22, by - f.small * 0.22, f.small * 0.44, f.small * 0.44);
      if (b.lock) {
        g.strokeStyle = C.r; g.lineWidth = 2.5;
        g.strokeRect(bx - f.small * 0.62, by - f.small * 0.62, f.small * 1.24, f.small * 1.24);
      }
    }

    /* 右侧：目标数与锁定 */
    var rx = w * 0.72;
    txt(g, 'TGT', rx, h * 0.24, { size: f.label, color: C.dim });
    txt(g, String(list.length), rx, h * 0.24 + f.value, { size: f.value, color: C.w, bold: true });

    var lock = null;
    for (var q = 0; q < list.length; q++) if (list[q].lock) { lock = list[q]; break; }
    txt(g, 'LKD', rx, h * 0.52, { size: f.label, color: C.dim });
    txt(g, lock ? 'YES' : 'NO', rx, h * 0.52 + f.value,
      { size: f.value, color: lock ? C.r : C.gDim, bold: true });

    txt(g, lock ? (lock.d / 1000).toFixed(1) + 'K' : '---', rx, h * 0.80,
      { size: f.label * 1.2, color: lock ? C.gSoft : C.gDim });

    txt(g, clock(), w * 0.97, h * 0.96, { size: f.small, color: C.gDim, align: 'right' });
  };

  /* ======================================================== ④ 机体状态 */
  AC.MFD.jet = function (g, w, h, o) {
    o = o || {};
    var f = FS(h);
    fill(g, 0, 0, w, h, C.bg);

    fill(g, 0, 0, w, h * 0.10, '#0a1a13');
    txt(g, 'FCS', w * 0.03, h * 0.072, { size: f.label, color: C.gSoft, bold: true });
    txt(g, o.dmg ? 'DAMAGE' : 'NORMAL', w * 0.97, h * 0.072,
      { size: f.label, color: o.dmg ? C.y : C.gSoft, align: 'right', bold: true });

    /* 俯视轮廓 */
    var cx = w * 0.28, cy = h * 0.50, S = Math.min(w * 0.20, h * 0.26);
    var dmg = o.jetDmg || [0, 0, 0, 0, 0];
    g.strokeStyle = C.g; g.lineWidth = 2.2;
    g.beginPath();
    g.moveTo(cx, cy - S);
    g.lineTo(cx + S * 0.16, cy - S * 0.5);
    g.lineTo(cx + S * 0.16, cy + S * 0.45);
    g.lineTo(cx, cy + S * 0.66);
    g.lineTo(cx - S * 0.16, cy + S * 0.45);
    g.lineTo(cx - S * 0.16, cy - S * 0.5);
    g.closePath(); g.stroke();
    g.beginPath();
    g.moveTo(cx - S * 0.14, cy - S * 0.26);
    g.lineTo(cx - S * 0.78, cy + S * 0.10);
    g.lineTo(cx - S * 0.74, cy + S * 0.26);
    g.lineTo(cx - S * 0.12, cy + S * 0.12);
    g.moveTo(cx + S * 0.14, cy - S * 0.26);
    g.lineTo(cx + S * 0.78, cy + S * 0.10);
    g.lineTo(cx + S * 0.74, cy + S * 0.26);
    g.lineTo(cx + S * 0.12, cy + S * 0.12);
    g.stroke();
    g.beginPath();
    g.moveTo(cx - S * 0.15, cy + S * 0.44); g.lineTo(cx - S * 0.42, cy + S * 0.68);
    g.moveTo(cx + S * 0.15, cy + S * 0.44); g.lineTo(cx + S * 0.42, cy + S * 0.68);
    g.stroke();

    g.fillStyle = 'rgba(255,85,53,0.38)';
    var rects = [
      [cx - S * 0.16, cy - S, S * 0.32, S * 0.48],
      [cx - S * 0.78, cy + S * 0.02, S * 0.64, S * 0.24],
      [cx + S * 0.14, cy + S * 0.02, S * 0.64, S * 0.24],
      [cx - S * 0.16, cy + S * 0.10, S * 0.32, S * 0.34],
      [cx - S * 0.42, cy + S * 0.44, S * 0.84, S * 0.26]
    ];
    for (var i = 0; i < 5; i++) if (dmg[i] > 0) g.fillRect.apply(g, rects[i]);

    /* 右侧：四个系统块（大字百分比） */
    var rx = w * 0.52, ry = h * 0.15, rh = (h * 0.62) / 4 - h * 0.02;
    var sys = [['ENG', 0.97], ['HYD', 0.93], ['FCS', 0.99], ['ELEC', 0.95]];
    for (var k = 0; k < sys.length; k++) {
      var y2 = ry + k * (rh + h * 0.027);
      sbox(g, rx, y2, w - rx - w * 0.03, rh, C.frame, 1.5);
      txt(g, sys[k][0], rx + w * 0.02, y2 + rh * 0.44, { size: f.label, color: C.dim });
      txt(g, Math.round(sys[k][1] * 100) + '%', rx + w * 0.02, y2 + rh * 0.90,
        { size: f.value * 0.82, color: C.gSoft, bold: true });
      barH(g, rx + w * 0.30, y2 + rh * 0.62, (w - rx - w * 0.33), rh * 0.16, sys[k][1], C.g);
    }

    /* 底部：挂弹 */
    txt(g, 'MSL', w * 0.03, h * 0.94, { size: f.label, color: C.dim });
    txt(g, (o.missiles || 0) + '/' + (o.missileMax || 8), w * 0.15, h * 0.94,
      { size: f.value, color: C.m, bold: true });
    txt(g, 'LGT', w * 0.60, h * 0.94, { size: f.label, color: C.dim });
    txt(g, o.lightsOn ? 'ON' : 'OFF', w * 0.72, h * 0.94,
      { size: f.value, color: o.lightsOn ? C.gSoft : C.gDim, bold: true });
  };

  /* ============================================ ④b 目标（STT 跟踪页）
     【第 106 轮·事件驱动切页】这块屏平时画 FCS（机体状态）；一旦锁定住
     一架敌机，06-cockpit 的 _page 状态机会把它切到这一页，显示被跟踪目标
     的距离 / 接近率 / 方位偏差 / 目标航向角 / 锁定质量。
     版式与其它四块屏严格一致（同一套 FS 字号、同一个标题条、同一列 kv），
     只换"内容"，不换"语言" —— 这是用户要的"整块样式保持一致"。
     o = { name, rng(km), vc(m/s 正=接近), ata(deg 机头到视线), asp(deg 目标航向角),
           hp(0..1), lock(0..1), msl, mslMax, flares } */
  AC.MFD.tgt = function (g, w, h, o) {
    o = o || {};
    var f = FS(h);
    fill(g, 0, 0, w, h, C.bg);
    fill(g, 0, 0, w, h * 0.10, '#1a0a0a');
    txt(g, 'TGT', w * 0.03, h * 0.072, { size: f.label, color: C.r, bold: true });
    txt(g, o.name || '---', w * 0.97, h * 0.072,
      { size: f.label, color: C.w, align: 'right', bold: true });

    /* ---- 左：跟踪框（四角括号 + 中央菱形 + 目标机型） ---- */
    var bx = w * 0.04, by = h * 0.20, bw = w * 0.35, bh = h * 0.48;
    sbox(g, bx, by, bw, bh, 'rgba(255,85,53,0.65)', 2);
    var ccx = bx + bw * 0.5, ccy = by + bh * 0.5, d = Math.min(bw, bh) * 0.20;
    g.strokeStyle = C.r; g.lineWidth = 2.4;
    g.beginPath();
    g.moveTo(ccx, ccy - d); g.lineTo(ccx + d, ccy);
    g.lineTo(ccx, ccy + d); g.lineTo(ccx - d, ccy);
    g.closePath(); g.stroke();
    /* 四角加粗（真机跟踪框的"角标"） */
    var cl = Math.min(bw, bh) * 0.16;
    g.lineWidth = 3.2;
    g.beginPath();
    g.moveTo(bx, by + cl); g.lineTo(bx, by); g.lineTo(bx + cl, by);
    g.moveTo(bx + bw - cl, by); g.lineTo(bx + bw, by); g.lineTo(bx + bw, by + cl);
    g.moveTo(bx, by + bh - cl); g.lineTo(bx, by + bh); g.lineTo(bx + cl, by + bh);
    g.moveTo(bx + bw - cl, by + bh); g.lineTo(bx + bw, by + bh); g.lineTo(bx + bw, by + bh - cl);
    g.stroke();

    txt(g, 'STT', bx, by + bh + f.label * 1.6, { size: f.label, color: C.r, bold: true });
    txt(g, '目标健康 ' + Math.round((o.hp === undefined ? 1 : o.hp) * 100) + '%',
      bx + bw, by + bh + f.label * 1.6, { size: f.label, color: C.dim, align: 'right' });

    /* ---- 右：四个核心读数（两列） ---- */
    var c1 = w * 0.46, c2 = w * 0.74;
    kv(g, c1, h * 0.20, '距离', (o.rng === undefined ? 0 : o.rng).toFixed(1), 'km', f, C.gSoft);
    kv(g, c2, h * 0.20, '方位偏差', Math.round(o.ata || 0), '°',
      f, (o.ata || 0) > 12 ? C.y : C.gSoft);
    kv(g, c1, h * 0.46, '接近率', Math.round(o.vc || 0), 'm/s', f,
      (o.vc || 0) > 0 ? C.m : C.gSoft);
    kv(g, c2, h * 0.46, '目标航向', Math.round(o.asp || 0), '°',
      f, (o.asp || 0) > 150 ? C.r : C.gSoft);

    /* ---- 底：锁定质量条 + 武器就绪 ---- */
    txt(g, 'LCK', w * 0.04, h * 0.83, { size: f.label, color: C.dim });
    barH(g, w * 0.12, h * 0.80, w * 0.46, h * 0.075, o.lock || 0,
      (o.lock || 0) >= 1 ? C.r : C.y);
    txt(g, o.lock >= 1 ? 'LOCK' : 'ACQ', w * 0.60, h * 0.86,
      { size: f.label, color: (o.lock || 0) >= 1 ? C.r : C.y, bold: true });
    txt(g, 'MSL ' + (o.msl || 0) + '/' + (o.mslMax || 8), w * 0.97, h * 0.86,
      { size: f.label, color: C.m, align: 'right', bold: true });
    txt(g, 'FLR ' + (o.flares || 0), w * 0.78, h * 0.86,
      { size: f.label, color: C.gSoft, align: 'right' });
  };

  /* ============================================ ④c 威胁（被锁定 / 来袭）
     【第 106 轮】与 TGT 页互斥：只要玩家被照射或已有导弹来袭，状态机就
     优先切到这一页（防御优先于进攻，真机也是这个次序）。
     o = { kind: 1|2, brg(deg, 右为正), rng(m), tti(s), nMiss, nLock, lvl(0..1) } */
  AC.MFD.threat = function (g, w, h, o) {
    o = o || {};
    var f = FS(h);
    var hot = o.kind >= 2;
    fill(g, 0, 0, w, h, C.bg);
    fill(g, 0, 0, w, h * 0.10, hot ? '#1c0a06' : '#1a1706');
    txt(g, 'THREAT', w * 0.03, h * 0.072,
      { size: f.label, color: hot ? C.r : C.y, bold: true });
    txt(g, hot ? 'MISSILE' : 'LOCK', w * 0.97, h * 0.072,
      { size: f.label, color: hot ? C.r : C.y, align: 'right', bold: true });

    /* ---- 左：被动测向罗盘（只画方位，不画距离环 —— 与 RWR 同一原则） ---- */
    var ccx = w * 0.22, ccy = h * 0.52, R = Math.min(w * 0.15, h * 0.30);
    g.strokeStyle = 'rgba(90,200,140,0.35)'; g.lineWidth = 1.6;
    g.beginPath(); g.arc(ccx, ccy, R, 0, Math.PI * 2); g.stroke();
    g.beginPath(); g.arc(ccx, ccy, R * 0.45, 0, Math.PI * 2); g.stroke();
    line(g, ccx - R, ccy, ccx + R, ccy, 'rgba(90,200,140,0.22)', 1.2);
    line(g, ccx, ccy - R, ccx, ccy + R, 'rgba(90,200,140,0.22)', 1.2);
    /* 威胁方位：从圆心指向该方位的楔形 */
    var a = (o.brg || 0) * Math.PI / 180 - Math.PI / 2;
    var tx = ccx + Math.cos(a) * R * 0.92, ty = ccy + Math.sin(a) * R * 0.92;
    g.strokeStyle = hot ? C.r : C.y; g.lineWidth = 3.4;
    g.beginPath(); g.moveTo(ccx, ccy); g.lineTo(tx, ty); g.stroke();
    g.beginPath(); g.arc(tx, ty, 5.5, 0, Math.PI * 2);
    g.fillStyle = hot ? C.r : C.y; g.fill();

    /* ---- 右：方位 / 距离 / 到达时间 ---- */
    kv(g, w * 0.46, h * 0.18, '方位', Math.round(o.brg || 0), '°', f, hot ? C.r : C.y);
    kv(g, w * 0.74, h * 0.18, '距离', ((o.rng || 0) / 1000).toFixed(1), 'km', f, C.gSoft);
    kv(g, w * 0.46, h * 0.42, '到达', (o.tti === undefined ? 99 : o.tti).toFixed(1), 's',
      f, (o.tti !== undefined && o.tti < 6) ? C.r : C.y);
    kv(g, w * 0.74, h * 0.42, '强度', Math.round((o.lvl || 0) * 100), '%', f,
      (o.lvl || 0) > 0.7 ? C.r : C.y);

    /* ---- 底：威胁计数 + 对抗提示 ---- */
    txt(g, '来袭 ' + (o.nMiss || 0) + '   照射 ' + (o.nLock || 0),
      w * 0.04, h * 0.86, { size: f.label, color: C.dim });
    warn(g, w * 0.46, h * 0.78, w * 0.51, h * 0.12,
      hot ? '释放干扰弹 / 破S 摆脱' : '机动脱离照射', hot ? C.r : C.y, f);
  };

  /* ======================================================== ⑤ 友机数据链 */
  AC.MFD.wing = function (g, w, h, o) {
    o = o || {};
    var f = FS(h);
    fill(g, 0, 0, w, h, C.bg);

    fill(g, 0, 0, w, h * 0.13, '#0a1a13');
    txt(g, 'DATALINK', w * 0.02, h * 0.093, { size: f.label, color: C.gSoft, bold: true });
    txt(g, 'WING ' + (o.count || 0), w * 0.97, h * 0.093,
      { size: f.label, color: C.dim, align: 'right' });

    if (o.blank) {
      txt(g, 'NO DATA', w / 2, h * 0.60, { size: f.value, color: C.gDim, align: 'center' });
      return;
    }
    var rows = o.rows || [];
    if (!rows.length) {
      txt(g, 'NO WINGMAN', w / 2, h * 0.60, { size: f.value * 0.8, color: C.gDim, align: 'center' });
      return;
    }

    var rowH = (h * 0.82) / Math.max(4, rows.length);
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      var y = h * 0.16 + i * rowH + rowH * 0.68;
      txt(g, r.no, w * 0.02, y, { size: f.value * 0.72, color: C.gSoft, bold: true });
      txt(g, r.name, w * 0.075, y, { size: f.label * 1.25, color: C.w });
      barH(g, w * 0.30, y - f.value * 0.62, w * 0.20, f.value * 0.62,
        r.hp, r.hp < 0.4 ? C.r : C.g);
      txt(g, Math.round(r.hp * 100) + '%', w * 0.51, y,
        { size: f.label * 1.15, color: C.gSoft });
      txt(g, 'M' + r.msl, w * 0.66, y, { size: f.label * 1.2, color: C.m });
      txt(g, r.rng, w * 0.80, y, { size: f.label * 1.2, color: C.gSoft });
      txt(g, r.status, w * 0.91, y, {
        size: f.label * 1.05, color: r.status === 'CLEAR' ? C.g : C.y
      });
      if (i < rows.length - 1) {
        line(g, w * 0.02, y + rowH * 0.30, w * 0.98, y + rowH * 0.30, C.frame, 1);
      }
    }
  };

  /* ======================================================== 主仪表板（MFD 化）
   * 这是座舱里**面积最大**的一块，也是玩家觉得"像游戏 UI"的主因：
   * 旧版是指针圆表 + 中文标签 + 进度条。现代战机这里全是数字 MFD。
   * 画布 1024×400，屏上约 400×156 px（缩放 0.39）⇒ 主数值取 56~64 px。
   * ------------------------------------------------------------------ */
  /* ======================================================== 主仪表板（MFD 墙）
   * 【本轮重做】版式照现代战机（F/A-18 一类）的 MFD 墙复刻：
   *   ① 顶部一条告警/通讯带：完好度小圆表 + 武器余量 + 黄色 CAUTION 块
   *      + 三路通讯频率 + 通道网格 + 状态码列
   *   ② 四块屏：NAV（战术显示 / 罗盘）· FCS（机体与舵面）·
   *      ENG（六圆表 + 液压）· FUEL（油箱图 + 应急开关）
   *   ③ 底边一条青色三角图例：TSD-1 / TFLIR / HUD / SMS / ICAWS / DAS / FCS / EFI
   *
   * 画布 1024×400，与仪表台平面 1.234×0.479（2.577:1）同比例 —— 表盘才是正圆。
   * 全部坐标按 1024×400 设计，入口处 scale 一次，改画布尺寸不用改任何一处坐标。
   * ------------------------------------------------------------------ */
  AC.MFD.panel = function (g, w, h, st) {
    st = st || {};
    var kx = w / 1024, ky = h / 400;
    g.save();
    g.scale(kx, ky);

    /* ---------------- 取值（一律 num 兜底，绝不让仪表抛错） ---------------- */
    var kmh = num(st.kmh, 0), alt = num(st.alt, 0), agl = num(st.agl, 0);
    var vsf = num(st.vs, 0) * 196.85;                       // m/s → ft/min
    var mach = num(st.mach, kmh / 1225);
    var gld = num(st.gLoad, 1);
    var thr = num(st.throttle, 0);
    var heat = num(st.heat, 0);
    var hull = num(st.health, 1);
    var fuel = num(st.energy, 1);
    var msl = num(st.missiles, 0), mslMax = num(st.missileMax, 8);
    /* 【第 107 轮·修】干扰弹余量的**分母**必须取真实上限（CFG.player.flare.max = 220），
       旧版这里写死 12 —— 于是 138 发时 flr/12 早就顶到 1，
       余量条一直满格，只有掉到 12 发以下才开始动（用户看到的"好像从最后几个才开始减条"）。 */
    var flr = num(st.flares, 0), flrMax = num(st.flareMax, 220);
    var hdg = num(st.heading, 0);
    var rng = num(st.radarRange, 4200);
    var wav = num(st.wave, 0), kil = num(st.kills, 0), sco = num(st.score, 0);

    function cl(v) { return !isFinite(v) ? 0 : (v < 0 ? 0 : (v > 1 ? 1 : v)); }
    function p3(n) {
      var s = String(Math.round(((n % 360) + 360) % 360));
      while (s.length < 3) s = '0' + s;
      return s;
    }
    function p2(n) { return (n < 10 ? '0' : '') + n; }

    thr = cl(thr); heat = cl(heat); hull = cl(hull); fuel = cl(fuel);

    /* ---------------- 底座：金属灰面板 ---------------- */
    var pg = g.createLinearGradient(0, 0, 0, 400);
    /* ⚠ 整块底板必须**很暗**：夜里 emissiveIntensity 拉到 1.0 时，
       面板底色也会一起发光 —— 底色一亮，夜航就成了一块灰板子。 */
    pg.addColorStop(0, '#0d1216');
    pg.addColorStop(0.45, '#090d11');
    pg.addColorStop(1, '#060a0d');
    fill(g, 0, 0, 1024, 400, pg);
    /* 屏与屏之间的分缝（让四块屏读成"嵌在面板里"） */
    var seams = [288, 458, 704];
    for (var si2 = 0; si2 < seams.length; si2++) {
      line(g, seams[si2], 44, seams[si2], 372, 'rgba(0,0,0,0.85)', 2.4);
      line(g, seams[si2] + 1.6, 44, seams[si2] + 1.6, 372, 'rgba(190,205,214,0.10)', 1);
    }
    line(g, 4, 44, 1020, 44, 'rgba(0,0,0,0.8)', 2);
    line(g, 4, 373.5, 1020, 373.5, 'rgba(0,0,0,0.8)', 2);

    /* ---------------- 基础件 ---------------- */
    var TAU = Math.PI * 2;

    function frame(x, y, ww, hh, l1, l2, rights) {
      fill(g, x, y, ww, hh, '#03060a');
      g.strokeStyle = 'rgba(146,158,166,0.85)'; g.lineWidth = 1.3;
      g.strokeRect(x + 0.7, y + 0.7, ww - 1.4, hh - 1.4);
      /* 内侧一圈黑边：屏"嵌"在框里，不是贴上去的 */
      g.strokeStyle = 'rgba(0,0,0,0.9)'; g.lineWidth = 3;
      g.strokeRect(x + 4, y + 4, ww - 8, hh - 8);
      txt(g, l1, x + 9, y + 13, { size: 9, color: C.g, bold: true });
      txt(g, l2, x + 9, y + 23, { size: 9, color: C.g, bold: true });
      if (rights) {
        for (var i = 0; i < rights.length; i++) {
          var it = rights[i];
          txt(g, it[0], x + ww * it[1], y + 13,
            { size: 8.5, color: it[2] || C.cyan, align: it[3] || 'left' });
        }
      }
    }

    /* 线框小盒（读数框） */
    function boxv(x, y, ww, hh, s, col, sz) {
      sbox(g, x, y, ww, hh, col || C.g, 1.4);
      txt(g, s, x + ww / 2, y + hh * 0.72,
        { size: sz || 10, color: col || C.gSoft, align: 'center', bold: true });
    }

    /* 黄黑斜纹应急框（参考图里 DUMP / MPSOV / EMER REFUEL 的样式） */
    function hazard(x, y, ww, hh, label) {
      fill(g, x, y, ww, hh, '#080a04');
      g.save();
      g.beginPath(); g.rect(x, y, ww, hh); g.clip();
      g.strokeStyle = C.amb; g.lineWidth = 5;
      for (var i = -hh; i < ww + hh; i += 12) {
        g.beginPath(); g.moveTo(x + i, y); g.lineTo(x + i + hh, y + hh); g.stroke();
      }
      g.restore();
      /* 中间挖空给文字 */
      var iw = ww - 22, ih = hh - 12;
      fill(g, x + 11, y + 6, iw, ih, '#080a04');
      var parts = String(label).split(' ');
      if (parts.length > 1 && iw < 62) {
        for (var pi = 0; pi < parts.length; pi++) {
          txt(g, parts[pi], x + ww / 2, y + hh / 2 - 2 + pi * 12,
            { size: 8.5, color: C.cyan, align: 'center', bold: true });
        }
      } else {
        txt(g, label, x + ww / 2, y + hh / 2 + 4,
          { size: iw < 58 ? 8 : 9, color: C.cyan, align: 'center', bold: true });
      }
    }

    /* 圆表：0..1 走 270°，右上红区 */
    function dial(cx, cy, r, frac, vTxt, label, redFrom) {
      g.strokeStyle = 'rgba(76,224,125,0.55)'; g.lineWidth = 1.5;
      g.beginPath(); g.arc(cx, cy, r, 0, TAU); g.stroke();
      var A0 = 135 * Math.PI / 180, A1 = 405 * Math.PI / 180;
      for (var i = 0; i <= 10; i++) {
        var a = A0 + (A1 - A0) * (i / 10);
        var r0 = r - (i % 5 === 0 ? 5 : 2.6), r1 = r - 0.5;
        line(g, cx + Math.cos(a) * r0, cy + Math.sin(a) * r0,
          cx + Math.cos(a) * r1, cy + Math.sin(a) * r1,
          'rgba(76,224,125,0.6)', 1);
      }
      if (redFrom !== undefined && redFrom < 1) {
        g.strokeStyle = '#ff4a3a'; g.lineWidth = 2.4;
        g.beginPath();
        g.arc(cx, cy, r - 2.5, A0 + (A1 - A0) * redFrom, A1);
        g.stroke();
      }
      var an = A0 + (A1 - A0) * cl(frac);
      line(g, cx, cy, cx + Math.cos(an) * (r - 4), cy + Math.sin(an) * (r - 4),
        C.gSoft, 1.6);
      g.fillStyle = C.g; g.beginPath(); g.arc(cx, cy, 1.8, 0, TAU); g.fill();
      txt(g, vTxt, cx, cy - r - 5, { size: 11, color: C.g, align: 'center', bold: true });
      txt(g, label, cx, cy + r + 12, { size: 8.5, color: C.g, align: 'center' });
    }

    /* 竖刻度带（高度 / 空速） */
    function vtape(x, y, ww, hh, val, span, step, unit) {
      fill(g, x, y, ww, hh, '#060c10');
      sbox(g, x, y, ww, hh, 'rgba(120,180,150,0.45)', 1.3);
      var mid = y + hh / 2, pv = hh / span;
      g.save();
      g.beginPath(); g.rect(x + 1, y + 1, ww - 2, hh - 2); g.clip();
      var first = Math.floor((val - span / 2) / step) * step;
      for (var v = first; v < val + span / 2 + step; v += step) {
        var yy = mid - (v - val) * pv;
        var major = Math.abs(v / (step * 5) - Math.round(v / (step * 5))) < 1e-6;
        line(g, x, yy, x + (major ? 9 : 5), yy,
          major ? 'rgba(76,224,125,0.85)' : 'rgba(76,224,125,0.35)', major ? 1.3 : 1);
        if (major) {
          txt(g, String(Math.round(v)), x + ww - 3, yy + 3,
            { size: 7.5, color: 'rgba(155,245,185,0.8)', align: 'right' });
        }
      }
      g.restore();
      fill(g, x + 1, mid - 9, ww - 2, 18, '#0d2a1b');
      sbox(g, x + 1, mid - 9, ww - 2, 18, C.g, 1.6);
      txt(g, String(Math.round(val)), x + ww / 2, mid + 5,
        { size: 10, color: C.gSoft, align: 'center', bold: true });
      if (unit) txt(g, unit, x + ww / 2, y + 9, { size: 7, color: C.dim, align: 'center' });
    }

    /* ---------- 蓝色战术显示（雷达）：白线网格 + 距标环 + 目标 ---------- */
    function radarPanel(x, y, ww, hh) {
      var gd = g.createLinearGradient(0, y, 0, y + hh);
      gd.addColorStop(0, '#2a6caa');
      gd.addColorStop(1, '#14456f');
      fill(g, x, y, ww, hh, gd);

      var cx = x + ww / 2, cy = y + hh / 2;
      var rr = Math.min(ww, hh) / 2 - 6;

      /* 白线网格（参考图那块蓝屏上的横线语言） */
      g.strokeStyle = 'rgba(255,255,255,0.14)'; g.lineWidth = 1;
      for (var i = 1; i < 4; i++) {
        line(g, x + 2, y + hh * i / 4, x + ww - 2, y + hh * i / 4, 'rgba(255,255,255,0.14)', 1);
      }
      for (var j = 1; j < 5; j++) {
        line(g, x + ww * j / 5, y + 2, x + ww * j / 5, y + hh - 2, 'rgba(255,255,255,0.10)', 1);
      }
      /* 距标环 */
      for (var k = 1; k <= 3; k++) {
        g.strokeStyle = k === 3 ? 'rgba(255,255,255,0.5)' : 'rgba(255,255,255,0.28)';
        g.lineWidth = 1.2;
        g.beginPath(); g.arc(cx, cy, rr * k / 3, 0, TAU); g.stroke();
      }
      /* 十字 + 本机符号 */
      line(g, cx - rr, cy, cx + rr, cy, 'rgba(255,255,255,0.22)', 1);
      line(g, cx, cy - rr, cx, cy + rr, 'rgba(255,255,255,0.22)', 1);
      g.strokeStyle = '#f2fbff'; g.lineWidth = 1.6;
      g.beginPath();
      g.moveTo(cx, cy + 5); g.lineTo(cx, cy - 3);
      g.moveTo(cx - 4, cy + 1); g.lineTo(cx, cy - 1); g.lineTo(cx + 4, cy + 1);
      g.stroke();

      /* 第 156 轮：实际玩家看到的主雷达是 06b-mfd 的 TAC 页；把空气墙（橙虚线）与两个补给圈（绿虚线）画在这里。 */
      if (AC.MP && AC.MP.Battle && AC.MP.Battle.isActive && AC.MP.Battle.isActive() && AC.Player) {
        var _mpP = AC.Player, _mpBs = AC.MP.Battle.state(), _mpR = Math.max(500, rng);
        var _fx = _mpP.forward.x, _fz = _mpP.forward.z, _fl = Math.sqrt(_fx * _fx + _fz * _fz) || 1; _fx /= _fl; _fz /= _fl;
        var _rx = -_fz, _rz = _fx;
        var _mpProj = function (wx, wz) { var dx = wx - _mpP.pos.x, dz = wz - _mpP.pos.z; return [cx + ((_rx * dx + _rz * dz) / _mpR) * rr, cy - ((_fx * dx + _fz * dz) / _mpR) * rr]; };
        g.save(); g.beginPath(); g.rect(x + 1, y + 1, ww - 2, hh - 2); g.clip();
        var _mpWall = (AC.CFG && AC.CFG.world && AC.CFG.world.softBoundary) || 0;
        if (_mpWall > 0) {
          var _wc = _mpProj(0, 0); g.strokeStyle = 'rgba(255,181,76,0.95)'; g.lineWidth = 1.5; g.setLineDash([4, 3]);
          g.beginPath(); g.arc(_wc[0], _wc[1], (_mpWall / _mpR) * rr, 0, TAU); g.stroke(); g.setLineDash([]);
        }
        var _mpZones = _mpBs.supplyZones || [], _mpZr = _mpBs.supplyRadius || 3600;
        g.strokeStyle = 'rgba(126,255,170,0.95)'; g.lineWidth = 1.35; g.setLineDash([3, 2]);
        for (var _mi = 0; _mi < _mpZones.length; _mi++) { var _zc = _mpProj(_mpZones[_mi].x, _mpZones[_mi].z); g.beginPath(); g.arc(_zc[0], _zc[1], (_mpZr / _mpR) * rr, 0, TAU); g.stroke(); }
        g.setLineDash([]);
        txt(g, '空域界橙 补给圈绿', x + 4, y + 22, { size: 7, color: '#d8f6e0' });
        g.restore();
      }

      /* 目标：航向向上。x=右向、z=前向，z 向上画 */
      var list = st.contacts || [];
      var R = Math.max(500, rng);
      for (var n = 0; n < list.length; n++) {
        var c = list[n];
        var px = cx + (c.x / R) * rr;
        var py = cy - (c.z / R) * rr;
        if (px < x + 2 || px > x + ww - 2 || py < y + 2 || py > y + hh - 2) continue;
        if (c.kind === 0) {            /* 敌机：黄三角 */
          g.fillStyle = '#ffe14a';
          g.beginPath();
          g.moveTo(px, py - 3.6); g.lineTo(px + 3.2, py + 2.6); g.lineTo(px - 3.2, py + 2.6);
          g.closePath(); g.fill();
          if (c.lock) {
            g.strokeStyle = '#ff5a3a'; g.lineWidth = 1.2;
            g.strokeRect(px - 6, py - 6, 12, 12);
          }
        } else if (c.kind === 2) {     /* 来袭导弹：红菱 */
          g.fillStyle = '#ff5a5a';
          g.beginPath();
          g.moveTo(px, py - 4); g.lineTo(px + 3, py); g.lineTo(px, py + 4); g.lineTo(px - 3, py);
          g.closePath(); g.fill();
        } else if (c.kind === 3 || c.kind === 5) {   /* 舰艇：方框 */
          g.strokeStyle = c.kind === 3 ? '#ffe14a' : '#9fe8ff'; g.lineWidth = 1.3;
          g.strokeRect(px - 3, py - 3, 6, 6);
        } else if (c.kind === 4) {     /* 母舰/补给点：十字 */
          line(g, px - 4, py, px + 4, py, '#9fe8ff', 1.6);
          line(g, px, py - 4, px, py + 4, '#9fe8ff', 1.6);
        } else {                       /* 友机：白圈 */
          g.strokeStyle = '#eaf6ff'; g.lineWidth = 1.3;
          g.beginPath(); g.arc(px, py, 2.6, 0, TAU); g.stroke();
        }
      }

      /* 角标 */
      txt(g, 'TAC', x + 4, y + 11, { size: 8, color: '#eaf6ff', bold: true });
      txt(g, 'TGT ' + num(st.contactCount, 0), x + 4, y + hh - 4,
        { size: 8, color: '#ffe14a' });
      txt(g, 'HOST ' + num(st.enemyCount, 0), x + ww - 4, y + hh - 4,
        { size: 8, color: '#ffe14a', align: 'right' });
      txt(g, String(Math.round(rng / 1000)) + 'KM', x + ww - 4, y + 11,
        { size: 8, color: '#eaf6ff', align: 'right' });
    }

    /* ---------- 罗盘玫瑰（HSI） ---------- */
    function compass(cx, cy, r, hd) {
      g.strokeStyle = 'rgba(120,220,150,0.5)'; g.lineWidth = 1.2;
      g.beginPath(); g.arc(cx, cy, r, 0, TAU); g.stroke();
      for (var a = 0; a < 360; a += 5) {
        var major = a % 30 === 0;
        var ang = (a - 90) * Math.PI / 180;
        var r0 = r - (major ? 7 : 3.5), r1 = r - 0.5;
        line(g, cx + Math.cos(ang) * r0, cy + Math.sin(ang) * r0,
          cx + Math.cos(ang) * r1, cy + Math.sin(ang) * r1,
          major ? C.g : 'rgba(76,224,125,0.4)', major ? 1.5 : 1);
        if (major) {
          /* 数字在环内（r-15）：放在环外会顶到屏幕边缘，也不像真机的罗盘卡 */
          txt(g, p2(a / 10), cx + Math.cos(ang) * (r - 15), cy + Math.sin(ang) * (r - 15) + 3,
            { size: 7.5, color: C.g, align: 'center' });
        } else if (a % 10 === 0) {
          g.fillStyle = 'rgba(155,245,185,0.55)';
          g.beginPath();
          g.arc(cx + Math.cos(ang) * (r - 25), cy + Math.sin(ang) * (r - 25), 1.1, 0, TAU);
          g.fill();
        }
      }
      /* 中心机位符号 */
      line(g, cx - 11, cy, cx + 11, cy, C.w, 1.8);
      line(g, cx, cy - 7, cx, cy + 11, C.w, 1.8);
      /* 航向指针（黄）+ 顶部固定基准线 */
      var ha = (hd - 90) * Math.PI / 180;
      var hx = cx + Math.cos(ha) * (r - 3), hy = cy + Math.sin(ha) * (r - 3);
      g.fillStyle = C.amb;
      g.beginPath();
      g.moveTo(cx + Math.cos(ha) * r, cy + Math.sin(ha) * r);
      g.lineTo(hx + Math.cos(ha + 1.9) * 8, hy + Math.sin(ha + 1.9) * 8);
      g.lineTo(hx + Math.cos(ha - 1.9) * 8, hy + Math.sin(ha - 1.9) * 8);
      g.closePath(); g.fill();
      line(g, cx, cy - r - 8, cx, cy - r, 'rgba(242,227,58,0.85)', 2);
    }

    /* ---------- 侧视 / 俯视机体线框 ---------- */
    function wireSide(cx, cy, s) {
      g.strokeStyle = 'rgba(228,240,232,0.85)'; g.lineWidth = 1.3;
      g.beginPath();
      g.moveTo(cx - 46 * s, cy + 6 * s);
      g.lineTo(cx - 30 * s, cy - 2 * s);
      g.lineTo(cx - 12 * s, cy - 4 * s);
      g.lineTo(cx + 2 * s, cy - 9 * s);
      g.lineTo(cx + 14 * s, cy - 4 * s);
      g.lineTo(cx + 40 * s, cy - 1 * s);
      g.lineTo(cx + 46 * s, cy + 5 * s);
      g.lineTo(cx + 8 * s, cy + 6 * s);
      g.lineTo(cx - 24 * s, cy + 7 * s);
      g.closePath();
      g.stroke();
      /* 垂尾 + 主翼根 */
      g.beginPath();
      g.moveTo(cx - 34 * s, cy - 2 * s); g.lineTo(cx - 44 * s, cy - 14 * s);
      g.lineTo(cx - 39 * s, cy - 14 * s); g.lineTo(cx - 30 * s, cy - 3 * s);
      g.stroke();
      g.beginPath();
      g.moveTo(cx - 6 * s, cy + 6 * s); g.lineTo(cx + 16 * s, cy + 11 * s);
      g.stroke();
    }

    function wireTop(cx, cy, s) {
      g.strokeStyle = 'rgba(232,244,236,0.9)'; g.lineWidth = 1.4;
      g.beginPath();
      g.moveTo(cx, cy - 64 * s);
      g.lineTo(cx + 4 * s, cy - 46 * s);
      g.lineTo(cx + 6 * s, cy - 22 * s);
      g.lineTo(cx + 30 * s, cy + 6 * s);
      g.lineTo(cx + 54 * s, cy + 22 * s);
      g.lineTo(cx + 52 * s, cy + 30 * s);
      g.lineTo(cx + 12 * s, cy + 24 * s);
      g.lineTo(cx + 8 * s, cy + 36 * s);
      g.lineTo(cx + 15 * s, cy + 50 * s);
      g.lineTo(cx + 12 * s, cy + 56 * s);
      g.lineTo(cx + 4 * s, cy + 50 * s);
      g.lineTo(cx - 4 * s, cy + 50 * s);
      g.lineTo(cx - 12 * s, cy + 56 * s);
      g.lineTo(cx - 15 * s, cy + 50 * s);
      g.lineTo(cx - 8 * s, cy + 36 * s);
      g.lineTo(cx - 12 * s, cy + 24 * s);
      g.lineTo(cx - 52 * s, cy + 30 * s);
      g.lineTo(cx - 54 * s, cy + 22 * s);
      g.lineTo(cx - 30 * s, cy + 6 * s);
      g.lineTo(cx - 6 * s, cy - 22 * s);
      g.lineTo(cx - 4 * s, cy - 46 * s);
      g.closePath();
      g.stroke();
      /* 鸭翼 */
      g.beginPath();
      g.moveTo(cx + 6 * s, cy - 20 * s); g.lineTo(cx + 24 * s, cy - 12 * s);
      g.lineTo(cx + 24 * s, cy - 7 * s); g.lineTo(cx + 6 * s, cy - 11 * s);
      g.stroke();
      g.beginPath();
      g.moveTo(cx - 6 * s, cy - 20 * s); g.lineTo(cx - 24 * s, cy - 12 * s);
      g.lineTo(cx - 24 * s, cy - 7 * s); g.lineTo(cx - 6 * s, cy - 11 * s);
      g.stroke();
      /* 分块健康度（绿→黄→红） */
      var col = hull > 0.5 ? C.g : (hull > 0.25 ? C.amb : '#ff4a3a');
      fill(g, cx - 16 * s, cy + 8 * s, 10 * s, 16 * s, col);
      fill(g, cx + 6 * s, cy + 8 * s, 10 * s, 16 * s, col);
      fill(g, cx - 3 * s, cy - 34 * s, 6 * s, 12 * s, col);
    }

    /* ---------- 底边图例（青色三角 + 梯形按键框） ---------- */
    function tri(x, y, dir, sz) {
      g.strokeStyle = 'rgba(127,227,240,0.9)'; g.lineWidth = 1.2;
      g.setLineDash([2.5, 2.5]);
      g.beginPath();
      if (dir > 0) { g.moveTo(x, y); g.lineTo(x + sz, y + sz * 0.72); g.lineTo(x - sz, y + sz * 0.72); }
      else { g.moveTo(x, y + sz * 0.72); g.lineTo(x + sz, y); g.lineTo(x - sz, y); }
      g.closePath(); g.stroke();
      g.setLineDash([]);
    }

    function legBtn(x, y, ww, label, on) {
      g.strokeStyle = 'rgba(150,163,172,0.65)'; g.lineWidth = 1;
      g.beginPath();
      g.moveTo(x + 4, y); g.lineTo(x + ww - 4, y);
      g.lineTo(x + ww, y + 16); g.lineTo(x, y + 16);
      g.closePath(); g.stroke();
      txt(g, label, x + ww / 2, y + 12,
        { size: 8.5, color: on ? C.gSoft : C.g, align: 'center' });
    }

    /* ==================== ① 顶部告警 / 通讯带 ==================== */
    fill(g, 0, 0, 1024, 42, '#0b0f13');
    line(g, 4, 41.5, 1020, 41.5, 'rgba(146,158,166,0.4)', 1);

    /* 完好度小圆表。
       ⚠ 不能带 label —— dial 的 label 画在 cy+r+12，会掉到屏幕标题上。 */
    dial(27, 21, 14, hull, String(Math.round(hull * 100)), '', 0.82);

    /* 四行状态 + 品红条（参考图左上那一叠） */
    var wRows = [
      ['HULL', String(Math.round(hull * 100)), hull, hull < 0.5 ? C.r : C.mag],
      ['MSL', msl + '/' + mslMax, msl / Math.max(1, mslMax), C.mag],
      ['GUN', String(Math.round((1 - heat) * 870)), 1 - heat, C.mag],
      ['FLR', String(flr), flr / Math.max(1, flrMax), C.mag]
    ];
    for (var i = 0; i < wRows.length; i++) {
      var ry = 9 + i * 10;
      txt(g, wRows[i][0], 48, ry + 3, { size: 8, color: C.g });
      txt(g, wRows[i][1], 76, ry + 3, { size: 8.5, color: C.w, bold: true });
      fill(g, 106, ry - 4, 60, 6, '#101820');
      fill(g, 106, ry - 4, 60 * cl(wRows[i][2]), 6, wRows[i][3]);
      sbox(g, 106, ry - 4, 60, 6, 'rgba(200,120,200,0.4)', 0.8);
    }

    /* 告警清单（黄块）+ CAUTION 大条 */
    var caut = [];
    if (st.lockWarn) caut.push('LOCK WARNING');
    if (st.missileWarn) caut.push('MISSILE LAUNCH');
    if (st.stall) caut.push('STALL');
    if (st.hullWarn) caut.push('HULL DAMAGE');
    if (st.overheat) caut.push('GUN OVERHEAT');
    if (agl < 220) caut.push('PULL UP');
    if (!caut.length) caut.push('NO CAUTION');

    var anyW = !!st.master || caut[0] !== 'NO CAUTION';
    if (anyW) {
      fill(g, 176, 4, 152, 34, C.amb);
      for (var ci = 0; ci < Math.min(3, caut.length); ci++) {
        txt(g, caut[ci], 180, 16 + ci * 10.5, { size: 8.5, color: '#101004', bold: true });
      }
    } else {
      fill(g, 176, 4, 152, 34, '#151303');
      sbox(g, 176, 4, 152, 34, 'rgba(242,227,58,0.3)', 1.2);
      txt(g, 'NO CAUTION', 180, 26, { size: 9, color: C.gDim, bold: true });
    }
    /* 参考图里这条 CAUTION 牌是亮黄的 —— 常态给稍暗的黄，
       有告警时拉到满亮，才不会"平时看不出是灯、出事才变脸"。 */
    fill(g, 332, 4, 188, 34, anyW ? C.amb : '#8a7c22');
    txt(g, 'CAUTION', 426, 30,
      { size: 22, color: anyW ? '#101004' : '#1a1704', align: 'center', bold: true });

    /* 通讯频率 */
    var coms = [['A', '251.000', 'COM1X'], ['B', '121.500', 'COM2'], ['C', '243.000', 'COM3']];
    for (var cj = 0; cj < coms.length; cj++) {
      var cy2 = 12 + cj * 12;
      txt(g, coms[cj][0], 530, cy2 + 2, { size: 8.5, color: C.g, bold: true });
      txt(g, 'V', 542, cy2 + 2, { size: 8, color: C.cyan });
      txt(g, coms[cj][1], 552, cy2 + 2, { size: 8.5, color: C.w });
      txt(g, coms[cj][2], 600, cy2 + 2, { size: 8, color: C.g });
    }
    txt(g, 'RECORD', 646, 13, { size: 7.5, color: C.cyan });
    sbox(g, 678, 6, 7, 7, C.cyan, 0.8);
    fill(g, 681, 8, 3, 3, C.cyan);
    txt(g, '>', 690, 13, { size: 8, color: C.cyan });

    /* 通道网格 */
    for (var gx = 0; gx < 5; gx++) {
      for (var gy = 0; gy < 4; gy++) {
        sbox(g, 676 + gx * 9, 6 + gy * 8, 8, 7, 'rgba(127,227,240,0.35)', 0.8);
      }
    }
    txt(g, 'MENU', 700, 38, { size: 7, color: C.cyan, align: 'center' });

    /* 状态码列 */
    txt(g, 'IFF', 736, 12, { size: 8, color: C.g }); txt(g, 'MAN', 756, 12, { size: 8, color: C.cyan });
    if (!(AC.Game && AC.Game._mpBattle)) { txt(g, 'WAVE', 736, 24, { size: 8, color: C.g }); txt(g, p2(wav), 776, 24, { size: 8.5, color: C.w }); }
    txt(g, 'KILL', 736, 36, { size: 8, color: C.g }); txt(g, p2(kil), 776, 36, { size: 8.5, color: C.w });

    txt(g, 'GCAS', 812, 12, { size: 8, color: C.g }); txt(g, 'AUTO', 840, 12, { size: 8, color: C.cyan });
    txt(g, 'ALOW', 812, 24, { size: 8, color: C.g });
    txt(g, String(Math.round(agl)).padStart(4, '0'), 840, 24, { size: 8.5, color: C.w });
    txt(g, 'WIND', 812, 36, { size: 8, color: C.g }); txt(g, '262/13', 840, 36, { size: 8, color: C.w });

    /* 时钟 / 得分 */
    txt(g, clock(), 1014, 12, { size: 9, color: C.w, align: 'right' });
    txt(g, 'SCORE ' + sco, 1014, 25, { size: 9, color: C.gSoft, align: 'right', bold: true });
    txt(g, 'SPD ' + Math.round(kmh), 1014, 37, { size: 8, color: C.dim, align: 'right' });

    /* ==================== ② NAV 屏 ==================== */
    var NX = 6, NW = 280, SY = 46, SH = 328;
    frame(NX, SY, NW, SH, 'EFI', 'NAV',
      [['JPALS', 0.55], ['ILS', 0.78], ['CNTL>', 0.99, C.cyan, 'right']]);

    /* 航向条 */
    var by = SY + 38;
    line(g, NX + 8, by, NX + NW - 8, by, 'rgba(120,200,150,0.5)', 1.2);
    for (var hi = -2; hi <= 2; hi++) {
      var hx = NX + NW / 2 + hi * 30;
      line(g, hx, by - (hi === 0 ? 8 : 4), hx, by, C.g, hi === 0 ? 1.6 : 1);
      if (hi === 0) {
        fill(g, hx - 15, by - 21, 30, 14, '#0d2a1b');
        sbox(g, hx - 15, by - 21, 30, 14, C.gSoft, 1.2);
        txt(g, p3(hdg), hx, by - 10.5, { size: 8.5, color: C.w, align: 'center', bold: true });
      } else {
        var hv = ((Math.round(hdg / 10) * 10 + hi * 10) % 360 + 360) % 360;
        txt(g, p2(Math.floor(hv / 10) % 36), hx, by - 8,
          { size: 8, color: 'rgba(155,245,185,0.75)', align: 'center' });
      }
    }

    /* 左列读数 */
    var lx = NX + 8, ly = SY + 58;
    txt(g, 'CDI', lx, ly, { size: 8, color: C.mag });
    txt(g, 'WPN', lx + 19, ly, { size: 8, color: msl > 0 ? C.g : C.dim });
    var navRows = [
      ['GS', String(Math.round(kmh))],
      ['M', mach.toFixed(2)],
      ['G', gld.toFixed(1)],
      ['FU', String(Math.round(fuel * 100))]
    ];
    for (var ni = 0; ni < navRows.length; ni++) {
      txt(g, navRows[ni][0], lx, ly + 20 + ni * 13, { size: 8, color: C.dim });
      txt(g, navRows[ni][1], lx + 19, ly + 20 + ni * 13,
        { size: 9.5, color: ni === 3 && fuel < 0.25 ? C.amb : C.gSoft, bold: true });
    }

    radarPanel(NX + 56, SY + 52, 168, 118);
    vtape(NX + 230, SY + 52, 42, 118, alt, 2400, 200, 'M');

    /* 罗盘 */
    compass(NX + NW / 2, SY + 236, 56, hdg);

    txt(g, 'HDG', NX + 8, SY + 300, { size: 8, color: C.dim });
    txt(g, p3(hdg), NX + 26, SY + 300, { size: 13, color: C.gSoft, bold: true });
    txt(g, clock(), NX + 8, SY + 318, { size: 8, color: C.dim });
    txt(g, 'WIND 262/13', NX + NW - 8, SY + 318, { size: 8, color: C.dim, align: 'right' });
    /* 升降率（放在罗盘右侧，避免与航向数字挤在一起） */
    txt(g, 'V/S', NX + NW - 8, SY + 300, { size: 8, color: C.dim, align: 'right' });
    txt(g, (vsf >= 0 ? '+' : '') + Math.round(vsf / 100) * 100, NX + NW - 26, SY + 300,
      { size: 9.5, color: C.gSoft, align: 'right', bold: true });

    /* ==================== ③ FCS 屏 ==================== */
    var FX = 290, FW = 166;
    frame(FX, SY, FW, SH, 'FCS', 'NAV', [['EXER', 0.70], ['MODE', 0.84]]);

    wireSide(FX + FW / 2, SY + 52, 1.0);

    txt(g, 'A/P', FX + 7, SY + 92, { size: 9, color: C.g });
    txt(g, 'ALT', FX + 7, SY + 146, { size: 9, color: C.g });
    txt(g, 'PA', FX + 7, SY + 158, { size: 9, color: C.cyan });
    txt(g, 'INTEG', FX + 7, SY + 214, { size: 8.5, color: C.g });
    txt(g, 'FCS', FX + 7, SY + 226, { size: 8.5, color: C.g });
    txt(g, 'FADEC', FX + 7, SY + 238, { size: 8.5, color: C.gDim });

    wireTop(FX + FW / 2, SY + 168, 1.0);
    txt(g, 'CG 24', FX + FW / 2 + 4, SY + 152, { size: 8, color: C.g });
    txt(g, (18 + Math.round((1 - hull) * 12)) + '°C', FX + FW / 2 + 4, SY + 164,
      { size: 7.5, color: C.g });
    txt(g, 'G-LIM ' + (Math.abs(gld) > 7 ? '!!' : '7.5'), FX + FW / 2 + 20, SY + 90,
      { size: 7.5, color: Math.abs(gld) > 7 ? C.amb : C.gDim });
    txt(g, 'GUT ' + Math.round(20 + hull * 15), FX + FW / 2 + 20, SY + 78,
      { size: 7.5, color: C.gDim });
    /* （参考图那排极小的刻度数字在 0.39 缩放下会糊成噪点，这里不放） */

    /* 舵面配平框 */
    sbox(g, FX + FW - 30, SY + 96, 22, 22, 'rgba(155,245,185,0.55)', 1.1);
    line(g, FX + FW - 19, SY + 100, FX + FW - 19, SY + 114, C.gDim, 1);
    line(g, FX + FW - 24, SY + 107, FX + FW - 14, SY + 107, C.gDim, 1);
    txt(g, 'R', FX + FW - 25, SY + 128, { size: 6.5, color: C.gDim });
    txt(g, 'TRIM', FX + FW - 8, SY + 190, { size: 8, color: C.g, align: 'right' });
    txt(g, 'RESET', FX + FW - 8, SY + 200, { size: 8, color: C.g, align: 'right' });

    /* 底部读数框 */
    boxv(FX + 6, SY + 252, 42, 16, String(Math.round(hull * 100)).padStart(2, '0'), C.g, 9);
    txt(g, 'HULL', FX + 52, SY + 263, { size: 8, color: C.dim });
    boxv(FX + 88, SY + 252, 38, 16, p2(msl), C.g, 9);
    txt(g, 'MSL', FX + 128, SY + 263, { size: 8, color: C.dim });

    sbox(g, FX + 6, SY + 274, 154, 18, C.g, 1.3);
    txt(g, msl > 0 ? 'AIM-9 ARMED' : 'NO WPN SELECTED',
      FX + 6 + 77, SY + 287, { size: 9, color: msl > 0 ? C.gSoft : C.g, align: 'center', bold: true });

    txt(g, 'HUD', FX + 22, SY + 318, { size: 8, color: C.g });
    txt(g, 'SMS', FX + 120, SY + 318, { size: 8, color: C.g });

    /* ==================== ④ ENG 屏 ==================== */
    var EX = 460, EW = 242;
    frame(EX, SY, EW, SH, 'ENG', 'NAV', [['A-ICE', 0.99, C.cyan, 'right']]);

    var thrustPct = Math.round(thr * 100);
    var egt = Math.round(380 + thr * 400 + heat * 160 + (st.burner ? 60 : 0));
    var noz = Math.round(st.burner ? 88 : 22 + thr * 12);
    var n1 = 55 + thr * 45, n2 = 62 + thr * 30, oil = 62 + hull * 12;
    var dxs = [EX + 44, EX + 122, EX + 200];
    dial(dxs[0], SY + 66, 21, thr, String(thrustPct), 'THRUST', 0.9);
    dial(dxs[1], SY + 66, 21, cl((egt - 380) / 800), String(egt), 'EGT', 0.86);
    dial(dxs[2], SY + 66, 21, noz / 100, String(noz), 'NOZZLE', 0.9);
    dial(dxs[0], SY + 160, 21, cl(n1 / 110), n1.toFixed(1), 'N1 RPM', 0.93);
    dial(dxs[1], SY + 160, 21, cl(n2 / 110), n2.toFixed(1), 'N2 RPM', 0.93);
    dial(dxs[2], SY + 160, 21, cl(oil / 100), oil.toFixed(1), 'OIL', 0.88);

    /* 中间一行：燃油流量 / 两套液压 */
    var midY = SY + 112;
    txt(g, 'FF', EX + 8, midY + 3, { size: 8, color: C.g });
    boxv(EX + 26, midY - 8, 40, 14, String(Math.round(1200 + thr * 3400)), C.g, 8.5);
    txt(g, 'HYD1', EX + 78, midY + 3, { size: 8, color: C.g });
    boxv(EX + 104, midY - 8, 34, 14, String(Math.round(3000 + hull * 700)), C.g, 8.5);
    txt(g, 'HYD2', EX + 148, midY + 3, { size: 8, color: C.g });
    boxv(EX + 176, midY - 8, 34, 14, String(Math.round(3000 + hull * 700)), C.g, 8.5);

    /* 左下：告警清单（黄块）；右下：NO IMAGE */
    if (anyW) {
      fill(g, EX + 6, SY + 214, 112, 96, C.amb);
      for (var ei = 0; ei < Math.min(5, caut.length); ei++) {
        /* ⚠ 基线从 SY+228 起、行距 16：5 行正好落在黄块（SY+214..310）内。
           早先写 +230/+18，第一行跑到了块顶之上、最后一行又溢出块底。 */
        txt(g, caut[ei], EX + 10, SY + 230 + ei * 16, { size: 7.5, color: '#101004', bold: true });
      }
    } else {
      sbox(g, EX + 6, SY + 214, 112, 96, 'rgba(242,227,58,0.3)', 1.2);
      txt(g, 'NO CAUTION', EX + 12, SY + 232, { size: 8, color: C.gDim });
    }
    /* NO IMAGE：放在黄块右边（参考图里它就是右下角的一块空屏） */
    txt(g, 'NO IMAGE', EX + 182, SY + 268, { size: 9.5, color: C.gSoft });

    txt(g, 'ICAWS', EX + 20, SY + 318, { size: 8, color: C.g });
    txt(g, 'DAS', EX + 170, SY + 318, { size: 8, color: C.g });

    /* ==================== ⑤ FUEL 屏 ==================== */
    var UX = 706, UW = 312;
    frame(UX, SY, UW, SH, 'FUEL', 'NAV', []);

    sbox(g, UX + 210, SY + 22, 96, 16, C.g, 1.2);
    txt(g, 'REFUEL SYSTEM', UX + 258, SY + 34,
      { size: 8, color: C.cyan, align: 'center', bold: true });

    /* TOT / INT / EXT 绿框（按剩余油量折算成"千磅"，EXT 恒 0） */
    sbox(g, UX + 230, SY + 44, 74, 58, C.g, 1.3);
    var fRows = [
      ['TOT', (fuel * 9.1), true],
      ['INT', (fuel * 9.1), true],
      ['EXT', 0, false]
    ];
    for (var fi = 0; fi < 3; fi++) {
      txt(g, fRows[fi][0] + ':', UX + 236, SY + 58 + fi * 16, { size: 8, color: C.g });
      txt(g, fRows[fi][1].toFixed(1), UX + 272, SY + 58 + fi * 16,
        { size: 9, color: fRows[fi][1] < 2 ? C.amb : C.gSoft, bold: true });
    }

    /* 油箱图：中列方箱 + 两侧翼油箱，品红液位 = 剩余油量。
       ⚠ 每格的标签必须画在**顶部未填充的暗区**上，落在品红上会读不出。 */
    function tank(x, y, ww, hh, lv, label, val) {
      fill(g, x, y, ww, hh, '#0a0d11');
      var fh = (hh - 2) * cl(lv);
      fill(g, x + 1, y + hh - 1 - fh, ww - 2, fh, C.mag);
      sbox(g, x, y, ww, hh, 'rgba(220,225,230,0.85)', 1.1);
      txt(g, label, x + 2.5, y + 7.5, { size: 6.5, color: '#d8e6dd' });
      txt(g, val, x + ww / 2, y + hh * 0.62,
        { size: 7.5, color: lv > 0.55 ? '#2a0a22' : '#e8f4ec', align: 'center', bold: true });
    }
    var TP = UX + 116;                 // 左列 x
    var TQ = TP + 36;                  // 右列 x
    tank(TP - 20, SY + 46, 92, 28, fuel, 'F1', String(Math.round(fuel * 1299)));
    tank(TP, SY + 82, 32, 28, fuel, 'F2L', String(Math.round(fuel * 649)));
    tank(TQ, SY + 82, 32, 28, fuel, 'F2R', String(Math.round(fuel * 649)));
    tank(TP, SY + 114, 32, 28, fuel, 'F3L', String(Math.round(fuel * 928)));
    tank(TQ, SY + 114, 32, 28, fuel, 'F3R', String(Math.round(fuel * 928)));
    txt(g, 'CG 24', UX + 152, SY + 152, { size: 7, color: C.g, align: 'center' });
    tank(TP, SY + 156, 32, 28, fuel, 'F4L', String(Math.round(fuel * 928)));
    tank(TQ, SY + 156, 32, 28, fuel, 'F4R', String(Math.round(fuel * 928)));
    tank(TP, SY + 188, 32, 28, fuel, 'F5L', String(Math.round(fuel * 649)));
    tank(TQ, SY + 188, 32, 28, fuel, 'F5R', String(Math.round(fuel * 649)));

    /* 两侧翼油箱（梯形 + 品红液位） */
    function wingTank(sx, cxTxt) {
      var y0 = SY + 100, y1 = SY + 196;
      g.beginPath();
      g.moveTo(sx, y0); g.lineTo(sx + 14, y0 + 18);
      g.lineTo(sx + 14, y1); g.lineTo(sx, y1 + 8);
      g.closePath();
      fill(g, sx, y0, 14, y1 - y0 + 8, '#0a0d11');
      g.save(); g.clip();
      var hgt = (y1 - y0 + 8) * cl(fuel);
      fill(g, sx, y1 + 8 - hgt, 16, hgt, C.mag);
      g.restore();
      g.strokeStyle = 'rgba(220,225,230,0.8)'; g.lineWidth = 1.1;
      g.beginPath();
      g.moveTo(sx, y0); g.lineTo(sx + 14, y0 + 18);
      g.lineTo(sx + 14, y1); g.lineTo(sx, y1 + 8);
      g.closePath(); g.stroke();
      txt(g, cxTxt, sx + 7, y1 + 22, { size: 6.5, color: '#2a0a22', align: 'center', bold: true });
    }
    wingTank(UX + 92, '722');
    wingTank(UX + 190, '733');
    txt(g, 'LW', UX + 92, SY + 96, { size: 6.5, color: '#d8e6dd' });
    txt(g, 'RW', UX + 190, SY + 96, { size: 6.5, color: '#d8e6dd' });

    /* 左：进油读数 + DUMP + 传输状态 */
    txt(g, 'GUI:', UX + 6, SY + 46, { size: 8, color: C.g });
    txt(g, '38.3', UX + 34, SY + 46, { size: 8, color: C.w });
    txt(g, 'INLET:', UX + 6, SY + 58, { size: 8, color: C.g });
    txt(g, '43', UX + 46, SY + 58, { size: 8, color: C.w });
    txt(g, 'FEED:', UX + 6, SY + 70, { size: 8, color: C.g });
    txt(g, String(Math.round(fuel * 60)), UX + 42, SY + 70, { size: 8, color: C.w });

    hazard(UX + 4, SY + 92, 64, 44, 'DUMP');
    txt(g, 'EXI', UX + 6, SY + 152, { size: 8, color: C.cyan });
    txt(g, 'FUEL', UX + 6, SY + 172, { size: 8, color: '#cfd8d2' });
    txt(g, 'XFER', UX + 6, SY + 182, { size: 8, color: '#cfd8d2' });
    txt(g, 'LEFT', UX + 6, SY + 192, { size: 8, color: '#cfd8d2' });

    /* 右：JOKER = 导弹余量、BINGO = 干扰弹余量（本项目里这两个词的正统用法） */
    txt(g, 'JOKER', UX + 230, SY + 108, { size: 8.5, color: C.g });
    txt(g, (msl + '/' + mslMax), UX + 230, SY + 130, { size: 15, color: C.w, bold: true });
    txt(g, 'BINGO', UX + 230, SY + 156, { size: 8.5, color: C.g });
    txt(g, String(flr), UX + 230, SY + 178, { size: 15, color: C.w, bold: true });
    txt(g, 'FUEL', UX + 226, SY + 208, { size: 7.5, color: '#cfd8d2' });
    txt(g, 'XFER', UX + 226, SY + 218, { size: 7.5, color: '#cfd8d2' });
    txt(g, 'RIGHT', UX + 226, SY + 228, { size: 7.5, color: '#cfd8d2' });

    hazard(UX + 4, SY + 254, 68, 44, 'MPSOV');
    hazard(UX + 226, SY + 254, 76, 44, 'EMER REFUEL');

    txt(g, 'FCS', UX + 40, SY + 318, { size: 8, color: C.g });
    txt(g, 'EFI', UX + 140, SY + 318, { size: 8, color: C.g });

    /* ==================== ⑥ 底边图例条 ==================== */
    tri(10, 376, 1, 9);
    tri(1014, 376, 1, 9);
    tri(286, 376, -1, 7);
    tri(456, 376, -1, 7);
    tri(702, 376, -1, 7);

    legBtn(38, 378, 60, 'TSD-1', false);
    legBtn(102, 378, 60, 'TFLIR', false);
    legBtn(300, 378, 42, 'HUD', false);
    legBtn(346, 378, 42, 'SMS', false);
    legBtn(470, 378, 58, 'ICAWS', anyW);
    legBtn(544, 378, 44, 'DAS', false);
    legBtn(716, 378, 42, 'FCS', hull < 0.5);
    legBtn(770, 378, 42, 'EFI', false);

    g.restore();
  };

  /* kv 只在需要"标签+数值+单位"三件套时用；保留导出以便扩展 */
  AC.MFD._kv = kv;

})(window);
