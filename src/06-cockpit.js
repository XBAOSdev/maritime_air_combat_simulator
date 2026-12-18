/* ============================================================================
 * 06-cockpit.js —— 座舱模型（第一视角）
 *
 * 坐标系：机体前向 = -Z，上 = +Y，右 = +X，原点位于座舱地板中心。
 * 眼位 (0, 0.86, -0.10)，因此座舱各部件都围绕这个视点布置：
 *   · 一整张气泡舱盖玻璃（顶部无骨架）  → 建立"我在舱内"的框景
 *   · 带**实时仪表画面**的主仪表板      → 视线下方的信息锚点
 *   · HUD 组合玻璃 + 底座               → 中央飞行参考的"画框"
 *   · 会随操纵输入实时动作的驾驶杆     → 最直接的输入反馈
 *   · 延伸出去的机头与空速管           → 提供俯仰/偏航的空间参照
 *
 * 【本轮（弧面化 / 仪表台正对眼位 / HUD 调细调低 / 机尾翼身融合）关键改动】
 *  1) 舱体从"四只 Box 拼的方盒"换成**沿 Z 扫掠的一整张圆角截面蒙皮**
 *     （cockpitShell：竖直侧壁 + 四分之一圆角 + 平地板，绕行连续），
 *     前端收窄、后端放宽，圆角半径沿 z 从 0.10 长到 0.185 —— 舱内再无一个直角。
 *     旧版的地板 / 左右侧壁 / 后隔板已全部删除；膝板与直 Box 坐圈随之删除
 *     （它们存在的唯一理由是堵住旧拼法的缝，而缝已从根上不存在），
 *     取代物是三道环向框架 + 一条跟着壳体收放的圆管坐圈。
 *  2) 仪表台 **正对眼位**：rotation.x = −atan2(dy, dz)，法线与"面板→眼位"
 *     点积 0.99998（旧版 +0.25 的法线朝下，偏 39.5°，整块仪表被压扁 23%，
 *     圆形表盘在屏幕上成了扁椭圆）。面板重定尺寸 1.234×0.479（宽高比 2.58
 *     = 画布 2.56，屏幕上实测 2.553 → 表盘是正圆），并补上台体与遮光罩。
 *  3) HUD：玻璃边框 0.014 → 0.0075；玻璃中心 0.88 → 0.80；底座总高
 *     0.12 → 0.042；底座垫板宽度 0.28 → 0.40（= 玻璃宽度）。显示区由
 *     getHudGlassRect 每帧反投影跟随，实测 x 0.415~0.585 / y 0.366~0.605。
 *  4) 后视飞机：机身 / 短舱 / 主翼 / 平尾 / 整流罩全部换成旋成体
 *     （loftBody），翼面根部从 x=−0.10 起（越过中线埋进机身）——
 *     旧版主翼内缘停在 x=0.825、机身只有 ±0.51，那 31cm 空档就是
 *     "翅膀飘在半空中"；同时机背面板缝、格栅、放电刷都改贴曲面。
 *
 * 【上一轮关键改动】
 *  1) 侧挡板上沿 / 仪表台遮光罩 / 舱盖坐圈统一到一条腰线 SILL = 0.54。
 *  2) 仪表板不再是纯贴图：改成一块 1024×400 的 CanvasTexture，以 20Hz
 *     重绘实时内容（空速 / 高度 / 雷达 / 告警灯 / 弹药），贴图只画静态底纹。
 * ========================================================================== */
(function (AC) {
  'use strict';

  const U = AC.U;
  const TAU = Math.PI * 2;

  /* Canvas 与 HTML 层统一字体：思源黑体优先（未安装时按回退栈降级） */
  const FONT = '"Noto Sans SC", "Source Han Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif';

  /* 机尾只分两档：流畅（旧骨架）/ 精致（细分 + 细节）。
     「极致」材质的目标是山与云，机尾沿用精致模型 —— 白名单之外的
     任何值（含 ultra、旧存档里删掉的档名）一律落到 fine。 */
  function normTailQuality(mode) {
    return mode === 'smooth' ? 'smooth' : 'fine';
  }

  function strut(a, b, thickness, mat, thicknessY) {
    const dir = new THREE.Vector3().subVectors(b, a);
    const len = dir.length();
    const geo = new THREE.BoxGeometry(thickness, thicknessY || thickness, len);
    const m = new THREE.Mesh(geo, mat);
    m.position.copy(a).addScaledVector(dir, 0.5);
    m.lookAt(b);
    return m;
  }

  function box(w, h, d, mat, pos, rot) {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
    if (pos) m.position.set(pos[0], pos[1], pos[2]);
    if (rot) m.rotation.set(rot[0], rot[1], rot[2]);
    return m;
  }

  /* ---- 通用旋成体：把一条**闭合**的超椭圆截面沿本体的 +Z 扫掠成一张连续曲面 ----
     sec(t) → { hw, hh, cx, cy, n }（t：0 → z0，1 → z1）
       · n = 2   → 椭圆截面。机身 / 短舱 / 主翼这类"有曲面的机体"都用它；
       · n = 3~4 → 圆角矩形截面，需要"方一点"的舱体时用。
     opts.caps 为真时前后各封一个三角扇端盖（否则两头是开口的圆环）。

     【为什么后视飞机要整个换掉】旧版是 18 只 Box / Cylinder 硬拼的：
     机身是一块方板、机翼是一块方板、平尾又是一块方板，板与板之间
     既没有过渡也没有连接 —— 于是读起来就是"方块拼的"，而且主翼 / 平尾
     的内缘都停在机身之外，中间空着一条缝，这就是"翅膀飘在半空中"。
     改成旋成体之后：所有机体都是**一张连续曲面**，翼根直接穿进机身里，
     缝从几何上就不存在了。 */
  function loftBody(z0, z1, uSeg, vSeg, sec, mat, caps) {
    const row = vSeg + 1;
    const pos = [], uv = [], idx = [];
    const push = function (x, y, z, u, w) {
      pos.push(x, y, z); uv.push(u, w);
      return pos.length / 3 - 1;
    };
    for (let i = 0; i <= uSeg; i++) {
      const t = i / uSeg;
      const z = z0 + (z1 - z0) * t;
      const s = sec(t);
      const nn = s.n || 2;
      for (let j = 0; j <= vSeg; j++) {
        const th = (j / vSeg) * Math.PI * 2;
        const c = Math.cos(th), sn = Math.sin(th);
        const d = Math.pow(
          Math.pow(Math.abs(c), nn) + Math.pow(Math.abs(sn), nn), 1 / nn) || 1;
        push((s.cx || 0) + (c / d) * s.hw,
             (s.cy || 0) + (sn / d) * s.hh, z, t, j / vSeg);
      }
    }
    for (let i = 0; i < uSeg; i++) {
      for (let j = 0; j < vSeg; j++) {
        const a = i * row + j, b = a + 1, c = a + row, d = c + 1;
        idx.push(a, b, c, b, d, c);
      }
    }
    if (caps) {
      const s0 = sec(0), s1 = sec(1);
      const c0 = push(s0.cx || 0, s0.cy || 0, z0, 0.5, 0.5);
      const last = uSeg * row;
      for (let j = 0; j < vSeg; j++) idx.push(c0, j + 1, j);      // 前端盖：法线 -Z
      const c1 = push(s1.cx || 0, s1.cy || 0, z1, 0.5, 0.5);
      for (let j = 0; j < vSeg; j++) idx.push(c1, last + j, last + j + 1);  // 后端盖：+Z
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(uv), 2));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    /* 接缝法线取均值：闭合截面的第 0 列与第 vSeg 列位置重合，但分属两组
       顶点，computeVertexNormals 会各算各的 → 侧面会浮出一条竖着的亮线。
       手工把两列法线平均一次，缝就彻底消失了。 */
    const na = geo.attributes.normal;
    for (let i = 0; i <= uSeg; i++) {
      const a = i * row, b = a + vSeg;
      let nx = na.getX(a) + na.getX(b);
      let ny = na.getY(a) + na.getY(b);
      let nz = na.getZ(a) + na.getZ(b);
      const L = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
      nx /= L; ny /= L; nz /= L;
      na.setXYZ(a, nx, ny, nz); na.setXYZ(b, nx, ny, nz);
    }
    na.needsUpdate = true;
    return new THREE.Mesh(geo, mat);
  }

  /* 机尾所有"有后掠的板"共用同一个形变：局部 +Z 是尾端，越高越向后收
     （后掠）、顶端变薄。垂尾、方向舵都套这一个函数，所以两者的后缘曲线
     严格平行 —— 舵面才会"贴着垂尾长出来"，而不是另贴了一片板。
     形变是线性的，网格越密只是把同一条直线切得更碎（外形不变），
     但平滑着色下侧面就从"一块斜板"变成连续曲面。 */
  /* 垂尾形变：上窄、后掠、后缘再切一刀。
     【本轮】接第二参数 h（垂尾高度）—— 原来把 1.55 写死在里面，
     双垂尾改成 1.32 之后 t 永远到不了 1，形变会"半途而废"：
     垂直尾看上去还是一块斜板。所有比例量都按 h/1.55 缩放。 */
  /* 垂尾 / 方向舵共用的形变：越高越向后收（后掠）、越窄、顶端变薄。
     h = **垂尾的实际高度（米）**，不是弦长比 —— 传错会让形变只走一半
     （t 从 0.5 起算，根梢全被压扁），这就是上一版"顶端灯和天线悬在
     空气里"的根因：垂尾顶端的后缘实际停在 z≈4.15，而灯摆在 4.26。
     【本轮·方向修正】原来写的是 `v.z - t*0.62*k`，**减号把顶端往前推**，
     于是前缘是竖直的、后缘反而往前收 —— 那不是后掠翼，是"倒着长的"。
     改成加号之后：前缘从根部 −0.71 一路斜到顶端 +0.69（≈44° 后掠），
     后缘 0.71 → 1.23（轻微后掠），这才是战斗机垂尾的平面形状。 */
  function sweepFin(geo, h) {
    const H = h || 1.55;
    const k = H / 1.55;
    const half = H * 0.5;
    const pos = geo.attributes.position;
    const v = new THREE.Vector3();
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i);
      const t = U.clamp01((v.y + half) / H);          // 0 根 1 顶
      /* 弦长按高度收到 38%（根 1.42 → 顶 0.54），段心随高度后移 1.02·k */
      const zc = v.z * (1 - t * 0.62);
      pos.setXYZ(
        i,
        v.x * (1 - t * 0.55),
        v.y,
        zc + t * 1.02 * k
      );
    }
    geo.computeVertexNormals();
    return geo;
  }

  /* ---- 座舱蒙皮的截面：圆角矩形（不是超椭圆）----
     竖直的侧壁 + 四分之一圆角 + 平地板 —— 这才是座舱该有的剖面。
     绕行参数 v ∈ [0,1] 从"左上沿"出发，经 左壁 → 左圆角 → 地板 →
     右圆角 → 右壁，在"右上沿"结束（不闭合，顶上留给舱盖玻璃）。
     四段按**弧长**比例分配取样点，圆角处才不会因为取样不足变成折线。 */
  function shellSection(v, hw, yl, yh, r) {
    const rr = Math.max(0, Math.min(r, hw * 0.85, (yh - yl) * 0.5));
    const wallH = Math.max(0, yh - yl - rr);
    const floorW = Math.max(0, 2 * (hw - rr));
    const arc = Math.PI * 0.5 * rr;
    const total = (2 * wallH + 2 * arc + floorW) || 1;
    let s = v * total;
    if (s <= wallH) return [-hw, yh - s];                    // 左壁（自上而下）
    s -= wallH;
    if (s <= arc) {
      const a = (s / (arc || 1)) * Math.PI * 0.5;
      return [-hw + rr - rr * Math.cos(a), yl + rr - rr * Math.sin(a)];
    }
    s -= arc;
    if (s <= floorW) return [-hw + rr + s, yl];              // 地板
    s -= floorW;
    if (s <= arc) {
      const a = (s / (arc || 1)) * Math.PI * 0.5;
      return [hw - rr + rr * Math.sin(a), yl + rr - rr * Math.cos(a)];
    }
    s -= arc;
    return [hw, yl + rr + Math.min(s, wallH)];               // 右壁（自下而上）
  }

  /* ---- 沿 Z 扫掠的座舱内壳 ----
     sec 提供 hw(t)/yl(t)/yh(t)/r(t)（t：0 前端 → 1 后端）。
     **一整张连续曲面**：地板与两侧壁是同一个网格，没有一条接缝，
     也没有一个直角 —— 旧版那"四只 Box 拼出来的方盒子"就是这么消失的。
     截面尺寸沿 z 连续变化（前窄后宽、前低后高），所以舱体是收窄的桶形。 */
  function cockpitShell(sec, mat) {
    const uSeg = sec.uSeg || 30;
    const vSeg = sec.vSeg || 48;
    const row = vSeg + 1;
    const pos = new Float32Array((uSeg + 1) * row * 3);
    /* UV 必须手算：BufferGeometry 不会自己生成，缺 uv 属性时
       MeshPhongMaterial 的 map 会被采样到同一个纹素上 —— 整张壳体
       退化成一块纯色，内饰贴图（软包 / 面板分缝）全部丢掉。
       u 走 z、v 走截面周长；贴图自身的 repeat(3,3) 负责铺开密度。 */
    const uv = new Float32Array((uSeg + 1) * row * 2);
    const idx = [];
    let p = 0, q2 = 0;
    for (let i = 0; i <= uSeg; i++) {
      const t = i / uSeg;
      const z = sec.z0 + (sec.z1 - sec.z0) * t;
      const hw = sec.hw(t), yl = sec.yl(t), yh = sec.yh(t), r = sec.r(t);
      for (let j = 0; j <= vSeg; j++) {
        const jf = j / vSeg;
        const q = shellSection(jf, hw, yl, yh, r);
        pos[p++] = q[0]; pos[p++] = q[1]; pos[p++] = z;
        uv[q2++] = t; uv[q2++] = jf;
      }
    }
    for (let i = 0; i < uSeg; i++) {
      for (let j = 0; j < vSeg; j++) {
        const a = i * row + j, b = a + 1, c = a + row, d = c + 1;
        idx.push(a, c, b, b, c, d);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    const m = new THREE.Mesh(geo, mat);
    m.name = 'cockpitShell';
    return m;
  }

  /* 任意四点面片（两个三角形）。
     座舱顶棚 / 肩板 / 眉板都是"斜切面"：用 Box 拼会留下明显缝隙，
     用四点面片可以精确贴合四个角点，缝一条都不会漏。 */
  function quad(a, b, c, d, mat) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
      a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2],
      a[0], a[1], a[2], c[0], c[1], c[2], d[0], d[1], d[2]
    ]), 3));
    geo.computeVertexNormals();
    return new THREE.Mesh(geo, mat);
  }

  /* ====================================================== 仪表画面绘制 ====
   * 全部是"读数"，不是装饰：指针角度直接由飞行状态算出，告警灯直接由
   * 状态位点亮。玩家低头看一眼就能拿到速度和高度，不必只依赖 HUD。 */
  const C_GREEN = '#8dff9f';
  const C_DIM = 'rgba(150, 200, 168, 0.55)';
  const C_AMBER = '#ffc247';
  const C_RED = '#ff5b46';
  const C_CYAN = '#7fe6ff';

  /* --------------------------------------------------------- 绘制原语 --
   * 信息分级的落点就在这里：整套仪表只有两种文字角色 ——
   *   标签 caption：小、暗、不抢注意力，回答"这是什么"
   *   数值 value  ：大、亮、随状态变色，回答"现在多少"
   * 两者字号至少差一档，于是"扫一眼"与"读一下"变成两种不同的视觉动作，
   * 不会再出现"标签、数值、刻度糊成一片"的情况。
   */
  function caption(g, text, x, y, color, align, size) {
    g.fillStyle = color || C_DIM;
    g.font = '500 ' + (size || 17) + 'px ' + FONT;
    g.textAlign = align || 'left';
    g.fillText(text, x, y);
  }

  function value(g, text, x, y, color, align, size) {
    g.fillStyle = color;
    g.font = '700 ' + (size || 20) + 'px ' + FONT;
    g.textAlign = align || 'left';
    g.fillText(text, x, y);
  }

  /* 水平量条：底槽 → 填充 → 刻度 → 外框。
     所有"连续型"读数（油门 / 加力 / 机炮热量 / 干扰弹）共用这一个函数，
     于是它们的长度可以直接横向比较 —— 一眼就能看出哪一项最吃紧。 */
  function bar(g, x, y, w, h, ratio, color, opt) {
    opt = opt || {};
    const r = U.clamp01(ratio);
    g.fillStyle = 'rgba(10,16,20,0.88)';
    g.fillRect(x, y, w, h);
    if (r > 0.001) {
      g.fillStyle = color;
      g.fillRect(x + 2, y + 2, (w - 4) * r, h - 4);
    }
    if (opt.ticks > 1) {
      g.strokeStyle = 'rgba(0,0,0,0.5)';
      g.lineWidth = 1;
      for (let i = 1; i < opt.ticks; i++) {
        const tx = Math.round(x + (w * i) / opt.ticks) + 0.5;
        g.beginPath(); g.moveTo(tx, y + 2); g.lineTo(tx, y + h - 2); g.stroke();
      }
    }
    g.strokeStyle = opt.frame || '#5a646e';
    g.lineWidth = 2;
    g.strokeRect(x, y, w, h);
  }

  /* 离散格子（导弹余量专用）。
     导弹是"打一发少一发"的资源，连续量条读不出"还剩几发"；
     8 个格子一眼就能数清，空格子本身就是"打光了"的提示。 */
  function pipsRow(g, x, y, count, filled, unitW, gap, color, off) {
    for (let i = 0; i < count; i++) {
      const px = x + i * (unitW + gap);
      const on = i < filled;
      g.fillStyle = on ? color : (off || 'rgba(64,74,82,0.55)');
      g.fillRect(px, y, unitW, 16);
      g.strokeStyle = on ? 'rgba(255,255,255,0.30)' : 'rgba(120,132,142,0.35)';
      g.lineWidth = 1;
      g.strokeRect(px + 0.5, y + 0.5, unitW - 1, 15);
    }
  }

  /* ============================================ G 载荷表（竖直条带） ====
   * G 值是**带正负的一维量**，所以用竖条而不是圆盘：
   *   上 = 正 G（拉杆/盘旋，把人压进座椅）
   *   下 = 负 G（推杆/倒飞，把人吊在安全带）
   *   中 = 0G（失重）
   * 指针是一条水平游标，随 G 值在刻度带上滑动。
   *
   * 【为什么把"1G"单独画一条基线】
   * 平飞就是 1G —— 那是"常态"，不是零点。玩家要能一眼看出
   * "我现在比常态重多少"，所以 1G 处有一条常显的白色基线，
   * 它同时也是判定"过载"的心理参照。
   *
   * 刻度到 blackFrom / redFrom 之外就转成告警色，
   * 和屏幕四周的黑/红视形成"仪表先报警、视野再变暗"的先后关系。
   */
  function gmeter(g, box, gval) {
    const GC = CFG.player.gLoad;
    const x = box.x, y = box.y, w = box.w, h = box.h;

    /* ---- 量程：上到 blackFull、下到 redFull ----
       用"满量程"而不是"当前值"定刻度，指针位置才有绝对含义。 */
    const gHi = GC.blackFull, gLo = -GC.redFull;
    const zOf = function (gv) {
      /* 线性映射：gLo → 底边，gHi → 顶边 */
      return U.clamp01((gv - gLo) / (gHi - gLo));
    };

    g.fillStyle = '#0b1015';
    g.fillRect(x, y, w, h);

    /* ---- 刻度带（内缩一圈给指针和数字让位）---- */
    const bx = x + 8, bw = w - 16;
    const by = y + 22, bh = h - 46;            // 上留标签、下留读数
    const py = function (gv) { return by + bh * (1 - zOf(gv)); };

    /* 底槽 */
    g.fillStyle = 'rgba(8,14,18,0.92)';
    g.fillRect(bx, by, bw, bh);

    /* 分区着色：负 G 段（下）偏红、正 G 段（上）偏暗，
       把"哪头是红的、哪头是黑的"直接写在带上。 */
    const y0 = py(0);
    g.fillStyle = 'rgba(120, 26, 30, 0.30)';   // 0G 以下：负 G 区
    g.fillRect(bx, y0, bw, (by + bh) - y0);
    g.fillStyle = 'rgba(20, 26, 32, 0.55)';    // 0G 以上：正 G 区
    g.fillRect(bx, by, bw, y0 - by);

    /* 刻度线：每 1G 一格，整 2G 加长 */
    g.strokeStyle = 'rgba(160,175,188,0.55)';
    for (let gv = Math.ceil(gLo); gv <= Math.floor(gHi); gv++) {
      if (gv === 0) continue;
      const yy = Math.round(py(gv)) + 0.5;
      if (yy < by || yy > by + bh) continue;
      const major = gv % 2 === 0;
      g.lineWidth = major ? 2 : 1;
      g.beginPath();
      g.moveTo(bx + 2, yy);
      g.lineTo(bx + (major ? 12 : 7), yy);
      g.stroke();
      if (major) {
        g.fillStyle = 'rgba(170,186,198,0.75)';
        g.font = '500 13px ' + FONT;
        g.textAlign = 'left';
        g.fillText(String(Math.abs(gv)), bx + 15, yy + 5);
      }
    }

    /* 0G 线（失重基准）：青色细线 */
    const yZero = Math.round(py(0)) + 0.5;
    g.strokeStyle = 'rgba(120, 210, 230, 0.75)';
    g.lineWidth = 2;
    g.beginPath(); g.moveTo(bx, yZero); g.lineTo(bx + bw, yZero); g.stroke();

    /* 1G 线（平飞常态）：白色基线 —— 最容易被忽略但最重要的一条参照 */
    const yOne = Math.round(py(1)) + 0.5;
    g.strokeStyle = 'rgba(235,245,250,0.65)';
    g.lineWidth = 2;
    g.setLineDash && g.setLineDash([4, 3]);
    g.beginPath(); g.moveTo(bx, yOne); g.lineTo(bx + bw, yOne); g.stroke();
    g.setLineDash && g.setLineDash([]);

    /* ---- 游标：一条横贯的指针 + 右侧小三角 ---- */
    const gv = U.clamp(isFinite(gval) ? gval : 1, gLo, gHi);
    const yy = Math.round(py(gv)) + 0.5;

    /* 颜色：进告警区就转色，与黑/红视的门槛严格同源 */
    let col = C_GREEN;
    if (gv >= GC.blackFrom || gv <= -GC.redFrom) col = C_RED;
    else if (gv >= GC.blackFrom * 0.72 || gv <= -GC.redFrom * 0.72) col = C_AMBER;

    g.strokeStyle = col;
    g.lineWidth = 3;
    g.beginPath(); g.moveTo(bx, yy); g.lineTo(bx + bw, yy); g.stroke();

    /* 右缘的小三角（朝内） */
    g.fillStyle = col;
    g.beginPath();
    g.moveTo(x + w - 3, yy);
    g.lineTo(x + w - 11, yy - 6);
    g.lineTo(x + w - 11, yy + 6);
    g.closePath(); g.fill();

    /* 外框 */
    g.strokeStyle = '#5a646e';
    g.lineWidth = 2;
    g.strokeRect(x, y, w, h);

    /* ---- 标签（上） + 读数（下）---- */
    g.textAlign = 'center';
    g.fillStyle = C_DIM;
    g.font = '500 15px ' + FONT;
    g.fillText('过载', x + w / 2, y + 16);

    g.fillStyle = col;
    g.font = '700 26px ' + FONT;
    const txt = (gv >= 0 ? '+' : '−') + Math.abs(gv).toFixed(1);
    g.fillText(txt, x + w / 2, y + h - 8);
    g.font = '500 14px ' + FONT;
    g.fillText('G', x + w / 2 + 30, y + h - 9);
  }

  /* 圆形表盘。
     刻度占 240°（不是整圈）：正下方留出 120° 的空档放数字读数，
     指针无论摆到哪都不会压到数字上 —— 旧版占 270° 且零位在左侧，
     指针扫到下半圈时会横穿读数行（这就是"文字和界面重叠"的一处来源）。 */
  function dial(g, cx, cy, r, ratio, label, val, unit, danger) {
    g.fillStyle = '#0d1116';
    g.beginPath(); g.arc(cx, cy, r, 0, TAU); g.fill();
    g.strokeStyle = '#5d6873';
    g.lineWidth = 4;
    g.beginPath(); g.arc(cx, cy, r, 0, TAU); g.stroke();

    const a0 = -Math.PI * 7 / 6, span = Math.PI * 4 / 3;
    for (let i = 0; i <= 20; i++) {
      const a = a0 + span * (i / 20);
      const major = i % 5 === 0;
      const inner = major ? r * 0.70 : r * 0.82;
      const t = i / 20;
      const inDanger = !!(danger && t >= danger.from && t <= danger.to);
      g.strokeStyle = inDanger ? C_RED : (major ? '#c9d4de' : '#8e99a4');
      g.lineWidth = major ? 4 : 2;
      g.beginPath();
      g.moveTo(cx + Math.cos(a) * inner, cy + Math.sin(a) * inner);
      g.lineTo(cx + Math.cos(a) * r * 0.94, cy + Math.sin(a) * r * 0.94);
      g.stroke();
    }

    // 指针（比旧版略短：把盘内正下方让给数字读数）
    const na = a0 + span * U.clamp01(ratio);
    g.strokeStyle = '#ffffff';
    g.lineWidth = 5;
    g.lineCap = 'round';
    g.beginPath();
    g.moveTo(cx - Math.cos(na) * r * 0.14, cy - Math.sin(na) * r * 0.14);
    g.lineTo(cx + Math.cos(na) * r * 0.64, cy + Math.sin(na) * r * 0.64);
    g.stroke();
    g.lineCap = 'butt';
    g.fillStyle = '#dfe8f0';
    g.beginPath(); g.arc(cx, cy, 6, 0, TAU); g.fill();

    // 数字读数（盘内正下方）
    g.textAlign = 'center';
    g.fillStyle = C_GREEN;
    g.font = '700 34px ' + FONT;
    g.fillText(val, cx, cy + r * 0.52);

    // 标签 + 单位：整行放在盘外上方，不占盘内任何空间
    g.fillStyle = danger ? C_RED : C_DIM;
    g.font = '500 17px ' + FONT;
    g.fillText(label + '  ' + unit, cx, cy - r - 6);
  }

   /* ============================================ 主仪表板（1024×400） ====
   * 版式是**三段式**，纵向切三刀，每段只放一类信息：
   *   ① 状态与告警（y 12 ~ 86）   ：完好度 + 5 个告警灯 —— 决定"打还是走"
   *   ② 飞行仪表（y 98 ~ 322）    ：空速盘 / 态势雷达 / 高度盘 —— 决定"怎么飞"
   *   ③ 动力·武器·战果（y 330 ~ 394）：油门 加力 / 导弹 干扰弹 / 热量 战果
   * 三段的字号、条宽、元素高度各成一档，所以"信息分级"不靠颜色，
   * 靠位置与尺寸就能一眼读出来。
   *
   * 【版式表 PL】所有块的矩形与关键坐标都集中在这一个对象里，绘制代码只引用它。
   * 这么做是为了让"文字压到别的元素上"这件事**可计算**：探针可以直接对 PL 里
   * 任意两块做矩形相交检查（tests/probe-round5.js 的 A 组），以后谁把某块挪进
   * 别人的地盘，测试就立刻红 —— 而不是靠人盯着截图看。
   */
  const PL = {
    w: 1024, h: 400,
    /* 三段之间的分隔线。上界 90 给"告警灯块底边 86"留 4px，
       下界 322 给"雷达读数行 310"留 12px、给第三段首行 330 留 8px。 */
    band: { y0: 90, y1: 322 },
    hull: { x: 14, y: 12, w: 292, h: 74 },
    lamp: { x: 322, y: 12, w: 134, h: 74, gap: 4, count: 5 },
    radar: { x: 330, y: 98, w: 364, h: 192, pad: 20 },
    /* 表盘：cy/r 由 200/88 微调到 204/84 —— 让盘外上方那行标签
       （基线 = cy − r − 6 = 114，字顶约 97）整行落到分隔线 90 以下；
       同时盘底 288 与"盘下读数行"（基线 314、字顶约 296）留出 8px 净空。 */
    dialL: { cx: 150, cy: 204, r: 84, gap: 6, readout: 0.52 },
    dialR: { cx: 874, cy: 204, r: 84, gap: 6, readout: 0.52 },
    /* G 载荷表：**竖直条带**，落在"雷达右缘 694 ↔ 高度盘左缘 790"这条 96px 空档里。
       为什么不做成第三个圆盘：96px 宽塞不下直径 168 的盘（会咬住左右两块），
       而竖直条带正好把"G 值是个带正负的一维量"这件事画对 ——
       0G 在中间、正 G 往上、负 G 往下，一眼看出方向。
       主题上也顺：左→右 = 空速 / 态势 / **载荷** / 高度。 */
    gmeter: { x: 704, y: 106, w: 76, h: 176, pad: 10 },
    rowA: 330,                       // 第三段：第一行基线
    rowB: 360,                       // 第三段：第二行基线
    colL: { x: 14, w: 292 },
    colM: { x: 322, x1: 700 },
    colR: { x: 716, x1: 1010 }
  };

  /* 双发喷口：**唯一真值**。
     机尾建模（_buildTailInto 的喷口/内壁/收敛锥/加力环）与玩家尾焰粒子的
     发射点都读这一组坐标 —— 以前尾焰从 `Player.pos`（机体中心）发射，
     后视里相机就在机体中心后面 10cm，粒子直接在镜头前炸开，
     做机动时看起来就是"尾焰跑到机头前面去了"。
     z = 5.34：喷口出口平面 5.30 向后 4cm，正好在收敛锥与加力环之前。 */
  const NOZ_X = 0.38, NOZ_Y = -0.26, NOZ_Z = 5.34;
  const NOZZLES = [
    { x: -NOZ_X, y: NOZ_Y, z: NOZ_Z },
    { x: NOZ_X, y: NOZ_Y, z: NOZ_Z }
  ];

  /* PL.cell —— 每件元素"允许占用的那一格"，全部由 PL 里已有的数字推导，
     不重复写第二遍坐标（否则改一处忘一处）。
     它与 PL 的矩形块有一个区别：格要**宽松到刚好包住元素的外沿**
     （描边、圆角、字体下伸都得算进去），同时格与格之间必须留缝。
     用途见 tests/probe-round5.js A 组：任何元素的渲染像素必须完整落在
     **一格之内**；只要它越界，就说明"文字压到邻居身上了" —— 测试立刻红。 */
  PL.cell = (function () {
    const P = PL, c = {}, PAD = 3;
    c.hull = { x: P.hull.x - PAD, y: P.hull.y - PAD,
               w: P.hull.w + PAD * 2, h: P.hull.h + PAD * 2 };
    /* 告警灯格用 2px 内缩：灯与灯的间距只有 4px，按 PAD=3 展开会自己咬到自己 */
    c.lamps = [];
    for (let i = 0; i < P.lamp.count; i++) {
      c.lamps.push({
        x: P.lamp.x + i * (P.lamp.w + P.lamp.gap) - 2, y: P.lamp.y - PAD,
        w: P.lamp.w + 4, h: P.lamp.h + PAD * 2
      });
    }
    /* 雷达格向下含住它那一行读数（读数基线在 ry0+rh+pad） */
    c.radar = { x: P.radar.x - PAD, y: P.radar.y - PAD,
                w: P.radar.w + PAD * 2, h: P.radar.h + P.radar.pad + 10 };
    /* 表盘格：上边界含住盘外标签（基线 cy−r−gap，字顶再上 20px），
       下边界含住盘内正下方的数字读数（基线 cy+r×readout，34px 字号）。 */
    const dialCell = function (d) {
      const top = d.cy - d.r - d.gap - 20;
      const bot = d.cy + d.r * d.readout + 24;
      return { x: d.cx - d.r - PAD, y: top, w: d.r * 2 + PAD * 2, h: bot - top };
    };
    c.dialL = dialCell(P.dialL);
    c.dialR = dialCell(P.dialR);
    /* G 表格：竖直条带，上下留 PAD，左右也留 PAD ——
       它夹在雷达格与高度盘格之间，两边都只有十几像素，必须严格贴住自己的范围。 */
    c.gmeter = {
      x: P.gmeter.x - PAD, y: P.gmeter.y - PAD,
      w: P.gmeter.w + PAD * 2, h: P.gmeter.h + PAD * 2
    };
    c.readL = { x: P.dialL.cx - 96, y: 292, w: 192, h: 28 };
    c.readR = { x: P.dialR.cx - 96, y: 292, w: 192, h: 28 };
    /* 第三段的一格 = 一行（高 28）。两格之间必须留缝：
       rowA=330 / rowB=360 只差 30，格高一旦取 30 以上就会自己咬住自己。 */
    const colCell = function (col, yy) {
      return { x: col.x - PAD, y: yy - 2,
               w: (col.x1 || (col.x + col.w)) - col.x + PAD * 2, h: 28 };
    };
    c.colL = [colCell(P.colL, P.rowA), colCell(P.colL, P.rowB)];
    c.colM = [colCell(P.colM, P.rowA), colCell(P.colM, P.rowB)];
    c.colR = [colCell(P.colR, P.rowA), colCell(P.colR, P.rowB)];
    c.all = [c.hull].concat(c.lamps,
      [c.radar, c.dialL, c.dialR, c.gmeter, c.readL, c.readR], c.colL, c.colM, c.colR);
    return c;
  })();

  function drawInstruments(g, w, h, st) {
    // ---- 0. 底板：深灰金属，压暗到不会在正午光下反白
    const bg = g.createLinearGradient(0, 0, 0, h);
    bg.addColorStop(0, '#3a424b');
    bg.addColorStop(0.5, '#272d35');
    bg.addColorStop(1, '#161b21');
    g.fillStyle = bg;
    g.fillRect(0, 0, w, h);

    // 面板分缝 + 铆钉（静态细节：靠它读出"这是一块仪表板"）
    g.strokeStyle = 'rgba(255,255,255,0.06)';
    g.lineWidth = 3;
    for (let i = 1; i < 8; i++) {
      g.beginPath(); g.moveTo((w / 8) * i, 6); g.lineTo((w / 8) * i, h - 6); g.stroke();
    }
    g.fillStyle = 'rgba(0,0,0,0.42)';
    for (let i = 0; i < 26; i++) {
      const px = (i + 0.5) * (w / 26);
      g.beginPath(); g.arc(px, 10, 2.2, 0, TAU); g.fill();
      g.beginPath(); g.arc(px, h - 10, 2.2, 0, TAU); g.fill();
    }

    // 分区分隔线：很淡（alpha 0.10），存在感只够让人读出"这里换了一段"
    g.strokeStyle = 'rgba(220,235,245,0.10)';
    g.lineWidth = 2;
    for (const yy of [PL.band.y0, PL.band.y1]) {
      g.beginPath(); g.moveTo(14, yy + 0.5); g.lineTo(w - 14, yy + 0.5); g.stroke();
    }

    /* ============ 第 1 段：状态与告警 ============ */

    /* ---- 完好度：整块面板上**最大的一级信息** ----
       其它读数都在回答"我现在能做什么"，只有它回答"我还能撑多久" ——
       它决定的是"继续打"还是"脱离"。所以：最大的数字 + 最宽的条 +
       一圈随状态变色的外框（就等于这块面板自己的主告警灯）。 */
    const HX = PL.hull.x, HY = PL.hull.y, HW = PL.hull.w, HH = PL.hull.h;
    const hp = U.clamp01(st.health);
    const hpCol = st.hullWarn ? C_RED : (hp < 0.6 ? C_AMBER : C_GREEN);

    g.fillStyle = 'rgba(8,12,16,0.55)';
    g.fillRect(HX, HY, HW, HH);
    g.strokeStyle = hpCol;
    g.lineWidth = 3;
    if (st.hullWarn) g.globalAlpha = 0.55 + Math.abs(Math.sin(st.time * 7)) * 0.45;
    g.strokeRect(HX, HY, HW, HH);
    g.globalAlpha = 1;

    caption(g, '机体完好度', HX + 14, HY + 26, hp === 1 ? C_DIM : hpCol);
    value(g, Math.round(hp * 100) + '%', HX + HW - 14, HY + 30, hpCol, 'right', 30);
    bar(g, HX + 14, HY + 40, HW - 28, 22, hp, hpCol, { frame: 'rgba(150,165,175,0.5)' });

    /* ---- 5 个告警灯：指示灯窗 + 常显标签 ----
       标签**常亮**（不只在告警时才出现）：告警灯得先能读出"这里是什么"，
       亮起才有意义；只有亮起才看得见标签的面板，等于没有标签。 */
    const lamps = [
      ['主警告', st.master, C_RED],
      ['机炮过热', st.overheat, C_AMBER],
      ['导弹来袭', st.missileWarn, C_RED],
      ['失速', st.stall, C_AMBER],
      ['机体受损', st.hullWarn, C_AMBER]
    ];
    const LX = PL.lamp.x, LW = PL.lamp.w, LG = PL.lamp.gap;
    const LY = PL.lamp.y, LH = PL.lamp.h;
    for (let i = 0; i < lamps.length; i++) {
      const x0 = LX + i * (LW + LG);
      const on = !!lamps[i][1];
      const col = lamps[i][2];

      g.fillStyle = 'rgba(8,12,16,0.50)';
      g.fillRect(x0, LY, LW, LH);

      g.fillStyle = on ? col : '#2b323a';
      if (on) g.globalAlpha = 0.62 + Math.abs(Math.sin(st.time * 9)) * 0.38;
      g.fillRect(x0 + 10, LY + 10, LW - 20, 26);
      g.globalAlpha = 1;
      g.strokeStyle = on ? 'rgba(255,255,255,0.38)' : '#5a646e';
      g.lineWidth = 2;
      g.strokeRect(x0 + 10, LY + 10, LW - 20, 26);

      caption(g, lamps[i][0], x0 + LW / 2, LY + 62,
        on ? '#ffffff' : '#93a0ac', 'center', 18);
    }

    /* ============ 第 2 段：飞行仪表 ============ */
    const DX = PL.dialL.cx, DXR = PL.dialR.cx;
    const DCY = PL.dialL.cy, DR = PL.dialL.r;

    dial(g, DX, DCY, DR,
      U.clamp01((st.kmh - 150) / (st.maxKmh - 150)),
      '空速', String(Math.round(st.kmh)), '千米/时',
      st.kmh < 230 ? { from: 0, to: 0.18 } : null);

    dial(g, DXR, DCY, DR,
      U.clamp01(st.alt / 6000),
      '气压高度', String(Math.round(st.alt / 10) * 10), '米',
      st.agl < 260 ? { from: 0, to: 0.05 } : null);

    /* G 载荷表：夹在雷达与高度盘之间的竖直条带 */
    gmeter(g, PL.gmeter, st.gLoad);

    // 盘下：升降率 / 离地高度（各占自己那一格，不与任何元素共行）
    const vs = st.vs;
    value(g, (vs >= 0 ? '▲ 上升 ' : '▼ 下降 ') + Math.abs(Math.round(vs)) + ' 米/秒',
      DX, 314, vs >= 0 ? C_GREEN : C_AMBER, 'center', 18);
    const aglCol = st.agl < 150 ? C_RED : (st.agl < 320 ? C_AMBER : C_GREEN);
    value(g, '离地 ' + Math.max(0, Math.round(st.agl)) + ' 米',
      DXR, 314, aglCol, 'center', 18);

    /* ---- 中央：态势雷达 ----
       航向向上（heading-up）：中心 = 本机，上 = 机头方向，右 = 机体右侧。
       敌机 = 实心三角（被导弹锁定 = 红色 + 方框）、友机 = 空心圆、
       来袭导弹 = 红菱 —— 靠形状区分类型，不依赖颜色（色弱/日光下都可读）。 */
    /* ---- 中央：态势雷达 ----
       【低帧率】盘面走离屏 canvas，3Hz 重绘一次后 blit 回来 —— 
       主面板其余读数（空速/高度/弹药）仍然 20Hz，只有雷达"卡"。
       `st.radarImg` 为空时（首帧 / 快照导出）退回直接画。 */
    const rx0 = PL.radar.x, ry0 = PL.radar.y, rw = PL.radar.w, rh = PL.radar.h;
    if (st.radarImg) {
      g.drawImage(st.radarImg, rx0, ry0, rw, rh);
    } else {
      drawRadarFace(g, rw, rh, st, rx0, ry0);
    }

    // 雷达下方读数行：友 / 敌 / 来袭导弹 收在同一行（有导弹才显示"弹"）
    const cr = st.radarRange || (AC.Radar ? AC.Radar.range() : 4200);
    caption(g, '雷达 ' + (AC.Radar ? AC.Radar.text(cr) : (cr / 1000).toFixed(1) + ' 千米'),
      rx0 + 8, ry0 + rh + PL.radar.pad);
    value(g, '友 ' + st.allyCount + '  敌 ' + st.enemyCount +
      (st.missileCount > 0 ? '  弹 ' + st.missileCount : ''),
      rx0 + rw - 8, ry0 + rh + PL.radar.pad, C_CYAN, 'right', 18);

    /* ============ 第 3 段：动力 / 武器 / 战果 ============ */
    const BY1 = PL.rowA, BY2 = PL.rowB;

    /* ---- 左：油门 / 加力 ---- */
    const BX = PL.colL.x, BW = PL.colL.w;
    caption(g, '油门', BX + 12, BY1 + 22);
    bar(g, BX + 62, BY1 + 6, 150, 16, st.throttle,
      st.burner ? C_AMBER : C_GREEN, { ticks: 4 });
    value(g, Math.round(st.throttle * 100) + '%', BX + BW - 10, BY1 + 22,
      st.burner ? C_AMBER : C_GREEN, 'right', 19);

    caption(g, '加力', BX + 12, BY2 + 22);
    bar(g, BX + 62, BY2 + 6, 150, 16, st.energy,
      st.energy < 0.2 ? C_AMBER : C_CYAN, { ticks: 4 });
    value(g, Math.round(st.energy * 100) + '%', BX + BW - 10, BY2 + 22,
      st.energy < 0.2 ? C_AMBER : C_CYAN, 'right', 19);

    /* ---- 中：武器 ---- */
    const CX0 = PL.colM.x, CX1 = PL.colM.x1;
    const mMax = st.missileMax || 8;
    const mCol = st.missiles > 0 ? C_GREEN : C_RED;

    caption(g, '导弹', CX0 + 4, BY1 + 22);
    pipsRow(g, CX0 + 64, BY1 + 6, mMax, st.missiles, 22, 6, mCol);
    value(g, String(st.missiles), CX1 - 6, BY1 + 22, mCol, 'right', 19);

    caption(g, '干扰弹', CX0 + 4, BY2 + 22);
    const fMax = st.flareMax || 1;
    const fCol = st.flares > fMax * 0.18 ? C_GREEN : (st.flares > 0 ? C_AMBER : C_RED);
    bar(g, CX0 + 76, BY2 + 6, 220, 16, st.flares / fMax, fCol, { ticks: 11 });
    value(g, String(st.flares), CX1 - 6, BY2 + 22, fCol, 'right', 19);

    /* ---- 右：机炮热量 / 本轮战果 ---- */
    const RX0 = PL.colR.x, RX1 = PL.colR.x1;
    caption(g, '机炮热量', RX0 + 4, BY1 + 22, st.overheat ? C_RED : C_DIM);
    bar(g, RX0 + 86, BY1 + 6, 150, 16, st.heat,
      st.overheat ? C_RED : (st.heat > 0.7 ? C_AMBER : C_GREEN),
      { ticks: 4, frame: st.overheat ? C_RED : '#5a646e' });
    value(g, Math.round(st.heat * 100) + '%', RX1 - 6, BY1 + 22,
      st.overheat ? C_RED : C_DIM, 'right', 19);

    if (!(AC.Game && AC.Game._mpBattle)) caption(g, '第 ' + U.pad(Math.max(1, st.wave || 1), 2) + ' 波', RX0 + 4, BY2 + 22);
    caption(g, '击落 ' + st.kills, RX0 + 100, BY2 + 22);
    value(g, st.score + ' 分', RX1 - 6, BY2 + 22, C_GREEN, 'right', 19);
  }

  /* ==================================== 二层台面的下显条（drawUpperTier）
     画布 1024 × 94 对应台面凹槽 1.214 × 0.112，横纵都是 ≈843 px/m，
     所以画在这上面的圆是圆的、方是方的，不会被拉扁。

     版面按凹槽里"看得见 / 看不见"切成五段：
         0 ~ 345    飞行数据（航向 / 马赫 / 过载）
       345 ~ 451    水平仪表壳（3D 挡住）
       451 ~ 552    两表之间的窄缝 —— 唯一露出来的中段
       552 ~ 679    NAV 表壳（3D 挡住）
       679 ~ 1024   目标数据（距离 / 接近率 / 高差）

     为什么选这六项：主仪表板（第 1~3 段）回答"我还剩多少、还能飞多快"，
     HUD 回答"往哪飞、能不能打"；而**"现在这个目标该怎么打"** 与
     **"我的能量什么状态"** 这两件事，此前在舱内没有任何读数 ——
     它们恰好要在看 HUD 的同时用余光扫，所以放这儿最合理。
     ⚠ 中段只有 101px 宽，只够一格，留给编队数（指挥系统的入口）。 */
  function drawUpperTier(g, w, h, st) {
    g.fillStyle = '#141c23';
    g.fillRect(0, 0, w, h);

    /* 极淡的网格：给五块屏一个"装在同一块台面上"的底 */
    g.strokeStyle = 'rgba(120,170,210,0.045)';
    g.lineWidth = 1;
    for (let x = 0; x < w; x += 32) {
      g.beginPath(); g.moveTo(x + 0.5, 0); g.lineTo(x + 0.5, h); g.stroke();
    }

    /* 屏与屏之间的分缝：位置与 3D 里 SCR_GAP 一一对应（0.158/0.315/0.525/0.698）。
       ⚠ 这四个数是从 scrX 推出来的，改屏宽要跟着改；它们只负责"视觉上
       分块"，对不齐也不会报错，只会看起来像屏浮在台面上。 */
    g.strokeStyle = 'rgba(0,0,0,0.62)';
    g.lineWidth = 4;
    const seams = [0.158, 0.315, 0.525, 0.698];
    for (let i = 0; i < seams.length; i++) {
      const x = seams[i] * w;
      g.beginPath(); g.moveTo(x, 0); g.lineTo(x, h); g.stroke();
    }
    /* 台面上下各一道收边高光（1px），让凹槽读起来有"深度" */
    g.strokeStyle = 'rgba(150,190,220,0.10)';
    g.lineWidth = 1;
    g.beginPath(); g.moveTo(0, 0.5); g.lineTo(w, 0.5); g.stroke();
    g.beginPath(); g.moveTo(0, h - 0.5); g.lineTo(w, h - 0.5); g.stroke();
  }

  /* ============================== B 型显示器（drawBScope）
     横轴 = 相对方位（±60°），纵轴 = 距离（0 ~ 6km，远端在顶部）。
     一条竖线左右来回扫：
       · 搜索态 —— 扫过整幅；
       · 跟踪态 —— 扫幅收窄到锁定目标左右各 10% 屏宽，
         表示雷达已经"把波束压在一架飞机上"（这是最有辨识度的一件事）。
     回波亮度按"距扫描线的远近"算：扫到的一瞬最亮，远处只剩一点底噪。
     ⚠ 这块屏 3Hz 刷新，扫描线是**跳**的 —— 这正是要的"老式雷达"手感，
       不要为了顺滑改成逐帧插值。 */
  function drawBScope(g, w, h, st) {
    const RANGE = 6000, HALF = Math.PI / 3;
    g.fillStyle = '#04120a';
    g.fillRect(0, 0, w, h);

    /* 网格：4 条距离线 + 5 条方位线，都压到 barely-visible */
    g.strokeStyle = 'rgba(90,200,130,0.15)';
    g.lineWidth = 1;
    for (let i = 1; i <= 4; i++) {
      const y = h - (h * i) / 4;
      g.beginPath(); g.moveTo(0, y + 0.5); g.lineTo(w, y + 0.5); g.stroke();
    }
    for (let i = 1; i < 6; i++) {
      const x = (w * i) / 6;
      g.beginPath(); g.moveTo(x + 0.5, 0); g.lineTo(x + 0.5, h); g.stroke();
    }
    /* 边界与中心线稍亮 */
    g.strokeStyle = 'rgba(90,200,130,0.34)';
    g.lineWidth = 2;
    g.strokeRect(1, 1, w - 2, h - 2);
    g.beginPath(); g.moveTo(w * 0.5, 0); g.lineTo(w * 0.5, h); g.stroke();

    /* 扫描线（含左侧拖尾）
       ⚠ 线宽按"屏幕像素"倒推：192 的画布在画面上只有 ~70px（0.36 倍），
       2px 的线缩完是 0.7px —— 等于没画。5px 才是屏幕上的一条 2px 亮线。 */
    const sx = w * st.scan;
    const grd = g.createLinearGradient(sx - 40, 0, sx, 0);
    grd.addColorStop(0, 'rgba(80,255,150,0)');
    grd.addColorStop(1, 'rgba(120,255,180,0.34)');
    g.fillStyle = grd;
    g.fillRect(Math.max(0, sx - 40), 0, Math.min(40, sx), h);
    g.fillStyle = 'rgba(170,255,205,1)';
    g.fillRect(sx - 2.5, 0, 5, h);

    /* 回波 */
    const list = st.bList || [];
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      if (c.d > RANGE) continue;
      const u = 0.5 + (c.brg / HALF) * 0.5;
      if (u < 0 || u > 1) continue;
      const y = h - (c.d / RANGE) * h;
      /* 被扫描线扫到时最亮；离开 28% 屏宽就只剩底噪 0.22 */
      const k = Math.max(0.22, 1 - Math.abs(u - st.scan) / 0.28);
      const isLock = c.lock;
      const col = isLock
        ? 'rgba(255,90,70,' + (0.55 + 0.45 * k) + ')'
        : 'rgba(150,255,190,' + k + ')';
      const s = isLock ? 8 : 6;
      g.fillStyle = col;
      g.fillRect(u * w - s * 0.5, y - s * 0.5, s, s);
      if (isLock) {
        g.strokeStyle = 'rgba(255,90,70,0.9)';
        g.lineWidth = 2.5;
        g.strokeRect(u * w - 11, y - 11, 22, 22);
      }
    }

    /* 左下角的距离刻度（3 / 6 km）—— 只两条短杠，不写数字 */
    g.fillStyle = 'rgba(90,200,130,0.48)';
    g.fillRect(3, h * 0.5 - 1, 5, 2);
    g.fillRect(3, 3, 5, 2);
    /* 扫描态指示：跟踪时顶边中点亮一颗红点（"火控在照"） */
    if (st.lockU !== null && st.lockU !== undefined) {
      g.fillStyle = 'rgba(255,90,70,0.9)';
      g.fillRect(w * 0.5 - 2, 0, 4, 3);
    }
  }

  /* ========================== 机体状态（drawJetState）
     俯视简笔轮廓，切成五块：机头 / 左翼 / 右翼 / 机身 / 尾段。
     每块颜色 = 正常暗绿 ↔ 受损红，按 _jetDmg[i] 在 10 秒内线性退回去。
     挂点画 8 个（每翼 4 个）：导弹还在就是亮块，打出去变暗。
     三处灯（左翼红 / 右翼绿 / 垂尾橙）跟着 lightsOn 亮灭，**不闪**。 */
  function drawJetState(g, w, h, st) {
    g.fillStyle = '#060b09';
    g.fillRect(0, 0, w, h);
    const cx = w * 0.5;
    const dmg = st.jetDmg || [0, 0, 0, 0, 0];
    /* 正常 = 暗绿；受损 = 红。中间按剩余时间插值 */
    const colOf = function (i) {
      const k = U.clamp01(dmg[i] / 10);
      const r = Math.round(40 + 195 * k);
      const gg = Math.round(170 - 110 * k);
      const bb = Math.round(110 - 60 * k);
      return 'rgb(' + r + ',' + gg + ',' + bb + ')';
    };
    const stroke = 'rgba(120,200,150,0.28)';

    /* 168 的画布在画面上只有 ~65px（0.39 倍）：1.4 的描边缩完是 0.5px。
       2.6 才读得出"这是一架飞机的轮廓"。 */
    g.lineWidth = 2.6;
    g.strokeStyle = stroke;

    /* 【本轮·鸭翼双垂尾】俯视简笔的全部形状语言就三条：
         · 机头后、主翼前的一对小鸭翼；
         · 半展很大的三角主翼（后缘是一条直斜线）；
         · 尾部两片外八字垂尾（俯视看是两条斜条）。
       五块染色区不变（机头 / 左翼 / 右翼 / 机身 / 尾段），
       这样"挨打哪块变红"的判据一行都不用改。 */

    /* 【本轮·对齐真机】轮廓必须画成**玩家此刻在开的那架飞机**：
         小机头 + 三角鸭翼 + 大三角主翼（翼尖基本是尖的、后缘一条直线）
         + 收进去的后机身 + 两片**外八字**垂尾。
         上一版的形状语言是"客机"：主翼近乎梯形、翼尖是一段宽平的切口、
         鸭翼画成了方条、垂尾画成了两片大三角 —— 和驾驶舱外看到的那架
         完全对不上。下面每个点都按机体参数反算（主翼半展 5.20 对根弦 3.50
         ⇒ 画布上 ±68 对 32）。
         五块染色区不变（机头 0 / 左翼 1 / 右翼 2 / 机身 3 / 尾段 4），
         "挨打哪块变红"的判据一行都不用改。 */

    /* --- 机身：从机头到机尾的窄条（后段略收） --- */
    g.fillStyle = colOf(3);
    g.beginPath();
    g.moveTo(cx, 5);
    g.lineTo(cx + 6, 18);
    g.lineTo(cx + 9, 76);
    g.lineTo(cx + 6, 94);
    g.lineTo(cx + 4, 96);
    g.lineTo(cx - 4, 96);
    g.lineTo(cx - 6, 94);
    g.lineTo(cx - 9, 76);
    g.lineTo(cx - 6, 18);
    g.closePath();
    g.fill(); g.stroke();

    /* --- 机头锥（独立染色：迎头挨打时能看出来） --- */
    g.fillStyle = colOf(0);
    g.beginPath();
    g.moveTo(cx, 4);
    g.lineTo(cx + 6, 18);
    g.lineTo(cx - 6, 18);
    g.closePath();
    g.fill();

    /* --- 鸭翼：**三角**（切尖），根部埋在机身里，位置在主翼之前 --- */
    g.fillStyle = colOf(3);
    for (const sx of [-1, 1]) {
      g.beginPath();
      g.moveTo(cx + sx * 5, 21);
      g.lineTo(cx + sx * 28, 26);
      g.lineTo(cx + sx * 28, 29);
      g.lineTo(cx + sx * 5, 29);
      g.closePath();
      g.fill(); g.stroke();
    }

    /* --- 主翼：大三角翼。前缘从 (9,36) 斜到 (66,72)（≈33°），
           翼尖弦 3px（"基本是尖的、只留一点平"），后缘 76 → 75，
           几乎是一条直线 —— 这两条是"三角翼"和"平直翼"唯一的分界线。 --- */
    g.fillStyle = colOf(1);
    g.beginPath();
    g.moveTo(cx - 9, 36); g.lineTo(cx - 66, 72);
    g.lineTo(cx - 66, 75); g.lineTo(cx - 11, 76);
    g.closePath();
    g.fill(); g.stroke();

    g.fillStyle = colOf(2);
    g.beginPath();
    g.moveTo(cx + 9, 36); g.lineTo(cx + 66, 72);
    g.lineTo(cx + 66, 75); g.lineTo(cx + 11, 76);
    g.closePath();
    g.fill(); g.stroke();

    /* --- 尾段：后机身收口 + 两个喷口 --- */
    g.fillStyle = colOf(4);
    g.beginPath();
    g.moveTo(cx - 10, 76); g.lineTo(cx - 7, 88);
    g.lineTo(cx - 5, 96); g.lineTo(cx + 5, 96);
    g.lineTo(cx + 7, 88); g.lineTo(cx + 10, 76);
    g.closePath();
    g.fill(); g.stroke();
    g.fillStyle = 'rgba(20,26,24,0.9)';
    for (const sx of [-1, 1]) {
      g.beginPath();
      g.arc(cx + sx * 4.5, 94, 3.0, 0, Math.PI * 2);
      g.fill();
    }

    /* --- 双垂尾：俯视是**两条外八字的细斜条**（向外张，和真机一致）。
           上一版画成两片大三角，读起来像平尾；真机这两片是竖直的，
           俯视只剩一条窄条 + 外倾带来的几像素外移。 --- */
    for (const sx of [-1, 1]) {
      g.beginPath();
      g.moveTo(cx + sx * 4, 78);
      g.lineTo(cx + sx * 14, 93);
      g.lineTo(cx + sx * 11, 93);
      g.lineTo(cx + sx * 2, 79);
      g.closePath();
      g.fill(); g.stroke();
    }

    /* --- 8 个挂点：每翼 4 个，沿三角翼后缘内侧排 --- */
    const maxM = st.missileMax || 8;
    const mNow = st.missiles || 0;
    const perSide = Math.ceil(maxM / 2);
    let idx = 0;
    for (let side = -1; side <= 1; side += 2) {
      for (let i = 0; i < perSide; i++) {
        if (idx >= maxM) break;
        const t = perSide === 1 ? 0.5 : i / (perSide - 1);
        const px = cx + side * (16 + t * 34);
        /* 挂点落在**新三角翼的弦心**上：x=16 处弦心 ≈59，x=50 处 ≈69。
           往内收 8px 是因为最外那发原来落在翼尖弦只有 3px 的地方，
           看上去像一支插在翼尖外面的白柱子。 */
        const py = 57 + t * 13;
        const live = idx < mNow;
        g.fillStyle = live ? 'rgba(215,240,225,0.95)' : 'rgba(70,88,80,0.55)';
        g.fillRect(px - 2.5, py - 7, 5, 12);
        g.fillStyle = live ? 'rgba(235,252,242,0.92)' : 'rgba(70,88,80,0.55)';
        g.fillRect(px - 5, py + 3, 10, 4);
        idx++;
      }
    }

    /* --- 五处灯：左翼红 / 右翼绿 / 两片垂尾顶各一颗 --- */
    const on = !!st.lightsOn;
    const lamp = function (px, py, r, g2, b2, rad) {
      g.fillStyle = on ? 'rgb(' + r + ',' + g2 + ',' + b2 + ')'
        : 'rgba(60,70,66,0.55)';
      g.beginPath(); g.arc(px, py, rad, 0, Math.PI * 2); g.fill();
      if (on) {
        g.fillStyle = 'rgba(' + r + ',' + g2 + ',' + b2 + ',0.22)';
        g.beginPath(); g.arc(px, py, rad * 2.1, 0, Math.PI * 2); g.fill();
      }
    };
    lamp(cx - 66, 73, 255, 80, 70, 2.6);
    lamp(cx + 66, 73, 95, 210, 125, 2.6);
    lamp(cx - 13, 92, 255, 110, 75, 2.2);
    lamp(cx + 13, 92, 255, 110, 75, 2.2);
  }

  /* ============================ 友机状态（drawWingman）
     一块屏只显示**一架**：5 秒轮换，切换时整屏黑 0.3 秒（继电器换台感）。
     能用图形的绝不写字：血量是条、导弹是小竖条、干扰弹是圆点、
     威胁是三角、方位是一个小罗盘。只有编号是数字。 */
  function drawWingman(g, w, h, st) {
    if (st.blank) {
      g.fillStyle = '#000';
      g.fillRect(0, 0, w, h);
      return;
    }
    g.fillStyle = '#060b09';
    g.fillRect(0, 0, w, h);

    if (!st.hasAlly) {
      g.fillStyle = 'rgba(140,215,175,0.85)';
      g.font = '26px monospace';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText('无 僚 机', w * 0.5, h * 0.5);
      g.textBaseline = 'alphabetic';
      return;
    }

    const CY = 'rgba(150,235,185,0.92)';
    const DIM = 'rgba(90,140,115,0.55)';

    /* --- 编号（唯一的文字） --- */
    g.fillStyle = CY;
    g.font = '34px monospace';
    g.textAlign = 'left';
    g.textBaseline = 'alphabetic';
    g.fillText(st.no, 10, 44);
    g.fillStyle = DIM;
    g.font = '13px monospace';
    g.fillText('僚机', 10, 62);

    /* 竖分隔线 */
    g.strokeStyle = 'rgba(90,190,130,0.30)';
    g.lineWidth = 1.5;
    g.beginPath(); g.moveTo(72, 10); g.lineTo(72, h - 10); g.stroke();

    /* --- 血条：横向长条 + 一个刻度缺口 --- */
    const bx = 84, bw = 96, bh = 14, by = 22;
    g.strokeStyle = 'rgba(90,190,130,0.45)';
    g.lineWidth = 1.5;
    g.strokeRect(bx, by, bw, bh);
    const hp = U.clamp01(st.hp || 0);
    g.fillStyle = hp > 0.5 ? 'rgba(120,225,150,0.85)'
      : (hp > 0.25 ? 'rgba(235,185,70,0.9)' : 'rgba(240,80,65,0.95)');
    g.fillRect(bx + 2, by + 2, (bw - 4) * hp, bh - 4);

    /* --- 导弹：8 个小竖条，射掉变暗 --- */
    const mMax = st.missileMax || 8, mNow = st.missiles || 0;
    for (let i = 0; i < mMax; i++) {
      const px = bx + i * 12;
      const live = i < mNow;
      g.fillStyle = live ? CY : 'rgba(70,95,84,0.45)';
      g.fillRect(px, 46, 4, 12);
      g.fillStyle = live ? CY : 'rgba(70,95,84,0.45)';
      g.fillRect(px - 1, 56, 6, 2);
    }

    /* --- 干扰弹：一排圆点 --- */
    const fMax = st.flareMax || 8, fNow = st.flares || 0;
    for (let i = 0; i < fMax; i++) {
      g.fillStyle = i < fNow ? 'rgba(235,185,70,0.9)' : 'rgba(70,95,84,0.42)';
      g.beginPath(); g.arc(bx + 3 + i * 12, 74, 3.2, 0, Math.PI * 2); g.fill();
    }

    /* --- 威胁程度：三角 + 圈数表示等级（0 无 / 1 被扫 / 2 被锁） --- */
    const tx = 246, ty = 26;
    const lv = st.threat || 0;
    g.strokeStyle = lv >= 2 ? 'rgba(255,90,70,0.95)'
      : (lv === 1 ? 'rgba(235,185,70,0.95)' : 'rgba(90,140,115,0.5)');
    g.lineWidth = 2;
    for (let i = 0; i < Math.max(1, lv); i++) {
      g.beginPath(); g.arc(tx, ty, 6 + i * 5, 0, Math.PI * 2); g.stroke();
    }
    g.fillStyle = 'rgba(200,230,215,0.9)';
    g.beginPath();
    g.moveTo(tx, ty - 5); g.lineTo(tx + 5, ty + 3); g.lineTo(tx - 5, ty + 3);
    g.closePath(); g.fill();

    /* --- 相对方位：小罗盘，机头朝上；圆点 = 僚机在哪个方向 --- */
    const rx = 262, ry = 68, rr = 22;
    g.strokeStyle = 'rgba(90,190,130,0.38)';
    g.lineWidth = 1.5;
    g.beginPath(); g.arc(rx, ry, rr, 0, Math.PI * 2); g.stroke();
    /* 屏上的"上"永远是小队的前方（玩家机头方向） */
    const ang = st.relBrg || 0;    // 0 = 正前，顺时针
    const px = rx + Math.sin(ang) * rr * 0.82;
    const py = ry - Math.cos(ang) * rr * 0.82;
    g.fillStyle = CY;
    g.beginPath(); g.arc(px, py, 3.6, 0, Math.PI * 2); g.fill();
    /* 本机符号（中心小三角） */
    g.fillStyle = 'rgba(150,235,185,0.6)';
    g.beginPath();
    g.moveTo(rx, ry - 5); g.lineTo(rx + 3.4, ry + 3); g.lineTo(rx - 3.4, ry + 3);
    g.closePath(); g.fill();
  }


  /* ============================ 态势雷达盘面（drawRadarFace）
     航向向上（heading-up）：中心 = 本机，上 = 机头方向，右 = 机体右侧。
     敌机 = 实心三角（被锁定 = 红色 + 方框）、友机 = 空心圆、来袭导弹 = 红菱
     —— 靠形状区分类型，不依赖颜色（色弱 / 日光下都可读）。
     (ox, oy) 是落点：离屏画时传 0，直接画时传 PL.radar 的左上角。 */
  function drawRadarFace(g, w, h, st, ox, oy) {
    ox = ox || 0; oy = oy || 0;
    g.fillStyle = '#05140b';
    g.fillRect(ox, oy, w, h);
    g.strokeStyle = '#4a9c5f';
    g.lineWidth = 4;
    g.strokeRect(ox, oy, w, h);

    const rcx = ox + w / 2, rcy = oy + h / 2, rr = Math.min(w, h) * 0.44;
    g.strokeStyle = 'rgba(110,230,150,0.30)';
    g.lineWidth = 2;
    for (let i = 1; i <= 3; i++) {
      g.beginPath(); g.arc(rcx, rcy, rr * (i / 3), 0, TAU); g.stroke();
    }
    g.beginPath();
    g.moveTo(rcx - rr, rcy); g.lineTo(rcx + rr, rcy);
    g.moveTo(rcx, rcy - rr); g.lineTo(rcx, rcy + rr);
    g.stroke();
    // 机头朝向箭头刻在盘顶，提醒"上 = 机头"
    g.beginPath();
    g.moveTo(rcx, oy + 8); g.lineTo(rcx - 5, oy + 18); g.lineTo(rcx + 5, oy + 18);
    g.closePath();
    g.fillStyle = 'rgba(110,230,150,0.55)';
    g.fill();
    // 前向视野扇形
    g.beginPath();
    g.moveTo(rcx, rcy);
    g.arc(rcx, rcy, rr, -Math.PI / 2 - Math.PI / 3, -Math.PI / 2 + Math.PI / 3);
    g.closePath();
    g.fillStyle = 'rgba(110,230,150,0.07)';
    g.fill();

    const cr = st.radarRange || (AC.Radar ? AC.Radar.range() : 4200);
    /* 第 152 轮：联机模式在仪表台左侧主雷达盘面上画出世界固定的空气墙与两个补给圈。
       原 contacts 已采用“航向向上”的右/前坐标；这里把世界坐标差做同样投影，再裁在圆盘内。 */
    if (AC.MP && AC.MP.Battle && AC.MP.Battle.isActive && AC.MP.Battle.isActive() && AC.Player) {
      const _P = AC.Player, _bs = AC.MP.Battle.state();
      let _fx = _P.forward.x, _fz = _P.forward.z; const _fl = Math.sqrt(_fx * _fx + _fz * _fz) || 1; _fx /= _fl; _fz /= _fl;
      const _rx = -_fz, _rz = _fx;
      const _proj = function (wx, wz) { const dx = wx - _P.pos.x, dz = wz - _P.pos.z; return [rcx + ((_rx * dx + _rz * dz) / cr) * rr, rcy - ((_fx * dx + _fz * dz) / cr) * rr]; };
      g.save(); g.beginPath(); g.arc(rcx, rcy, rr, 0, TAU); g.clip();
      const _wall = (CFG.world && CFG.world.softBoundary) || 0;
      if (_wall > 0) { const wp = _proj(0, 0); g.setLineDash([5, 4]); g.strokeStyle = 'rgba(255,188,95,0.95)'; g.lineWidth = 2.2; g.beginPath(); g.arc(wp[0], wp[1], (_wall / cr) * rr, 0, TAU); g.stroke(); g.setLineDash([]); }
      g.font = 'bold 11px sans-serif'; g.textAlign = 'center'; g.fillStyle = 'rgba(255,205,130,0.95)'; g.fillText('空域界', rcx, oy + 13);
      const _zones = _bs.supplyZones || [], _zrad = _bs.supplyRadius || 3600;
      g.setLineDash([4, 3]); g.strokeStyle = 'rgba(126,226,152,0.88)'; g.lineWidth = 1.8;
      for (let _zi = 0; _zi < _zones.length; _zi++) { const zp = _proj(_zones[_zi].x, _zones[_zi].z); const zr = (_zrad / cr) * rr; g.beginPath(); g.arc(zp[0], zp[1], zr, 0, TAU); g.stroke(); if (_zi === 0) { g.setLineDash([]); g.fillStyle = 'rgba(160,245,190,0.95)'; g.fillText('补给圈', rcx, oy + h - 11); g.setLineDash([4, 3]); } }
      g.setLineDash([]); g.restore();
    }
    const contacts = st.contacts || [];
    for (let i = 0; i < st.contactCount; i++) {
      const c = contacts[i];
      if (!c) continue;
      let px = rcx + (c.x / cr) * rr;
      let py = rcy - (c.z / cr) * rr;
      /* 补给点是"航向参考"，超出量程也要看得见 —— 贴到盘边 */
      if (c.kind === 4) {
        const dx = px - rcx, dy = py - rcy;
        const dd = Math.sqrt(dx * dx + dy * dy);
        if (dd > rr * 0.94) {
          const k = (rr * 0.94) / dd;
          px = rcx + dx * k;
          py = rcy + dy * k;
        }
      } else if (Math.abs(px - rcx) > rr || Math.abs(py - rcy) > rr) continue;
      if (c.kind === 3) {                     // 舰艇：方框（航母更大）
        g.strokeStyle = c.lock ? C_RED : '#cfd8cf';
        g.lineWidth = 2.4;
        const s2 = (c.big ? 9 : 7);
        g.strokeRect(px - s2, py - s2, s2 * 2, s2 * 2);
      } else if (c.kind === 5) {              // 我舰：青色小方框
        g.strokeStyle = C_CYAN;
        g.lineWidth = 2;
        g.strokeRect(px - 6, py - 6, 12, 12);
      } else if (c.kind === 4) {              // 补给点：青色菱形
        g.fillStyle = C_CYAN;
        g.save();
        g.translate(px, py);
        g.rotate(Math.PI / 4);
        g.fillRect(-5, -5, 10, 10);
        g.restore();
      } else if (c.kind === 2) {                     // 来袭导弹：小红菱
        g.fillStyle = '#ff5b46';
        g.save();
        g.translate(px, py);
        g.rotate(Math.PI / 4);
        g.fillRect(-4.5, -4.5, 9, 9);
        g.restore();
      } else if (c.kind === 0) {              // 敌机：实心三角
        g.fillStyle = c.lock ? C_RED : '#ff7a58';
        g.save();
        g.translate(px, py);
        if (c.lock) {
          g.strokeStyle = C_RED;
          g.lineWidth = 2;
          g.strokeRect(-11, -11, 22, 22);
        }
        g.beginPath();
        g.moveTo(0, -7); g.lineTo(6, 6); g.lineTo(-6, 6);
        g.closePath(); g.fill();
        g.restore();
      } else {                                // 友机：空心圆
        g.strokeStyle = C_CYAN;
        g.lineWidth = 2.6;
        g.beginPath(); g.arc(px, py, 6.5, 0, TAU); g.stroke();
      }
    }
    // 本机
    g.fillStyle = C_GREEN;
    g.beginPath();
    g.moveTo(rcx, rcy - 9);
    g.lineTo(rcx + 7, rcy + 7);
    g.lineTo(rcx, rcy + 3);
    g.lineTo(rcx - 7, rcy + 7);
    g.closePath(); g.fill();

    /* 量程档位：盘面右上角三颗点。
       亮的颗数 = 当前放大倍率（1 颗 = 4.2 km 最广，3 颗 = 1.05 km 最放大）。
       画在**盘面**里而不是 DOM：雷达是 3Hz 离屏快照，点数必须跟盘面
       一起刷新，否则会出现"点变了、目标还按旧量程画"的半帧错误。 */
    const nd = (AC.Radar ? AC.Radar.dots() : (st.radarDots || 1));
    for (let i = 0; i < 3; i++) {
      const dx = ox + w - 16 - (2 - i) * 13;
      g.beginPath();
      g.arc(dx, oy + 15, 4.6, 0, TAU);
      g.fillStyle = i < nd ? '#7ee298' : 'rgba(110,230,150,0.16)';
      g.fill();
      if (i < nd) {
        g.strokeStyle = 'rgba(210,255,220,0.55)';
        g.lineWidth = 1.2;
        g.stroke();
      }
    }
  }

  /* 版式表挂到函数上，便于外部（探针）读取；同时在 Cockpit 上留一份引用。 */
  drawInstruments.layout = PL;

  /* ======================================================== 水平仪（姿态仪）
   * 仪表台上、HUD 左侧的一只小方块：**屏幕是圆的**，蓝天在上、红地在下，
   * 数字与标线**统一白色**。只吃 pitch / bank 两个角，与世界无关。
   *
   * 【符号约定必须与 HUD 一致】pitch = asin(forward.y)（抬头为正）、
   * bank = atan2(−right.y, up.y)（右滚为正）—— 和 11-hud.js 的
   * _drawAttitude 用的是同一组角。两边一旦不同号，玩家会看到"HUD 说在
   * 右滚、水平仪说在左滚"，比不显示还糟。
   *
   * 【屏幕内的画法】天地球整体绕圆心转 −bank、再按 pitch 平移，地平线
   * 因此与舱外真地平线同向；固定机符号、滚转刻度不随姿态动，只有滚转
   * **指针**随 bank 走 —— 这是姿态仪最省读的排法。
   * canvas 的 rotate 正角是顺时针（y 轴向下），而右滚为正，所以指针用 +bank。
   */
  function drawLevelIndicator(ctx, size, st) {
    const R = size * 0.5;
    const rr = R * 0.84;                    // 圆形屏半径（外面留一圈边框）
    const pitch = st.pitch || 0;            // 弧度，抬头为正
    const bank = st.bank || 0;              // 弧度，右滚为正
    const DEG = 180 / Math.PI;
    const DPP = rr / 34;                    // 每度像素：±34° 刚好铺满半径

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, size, size);

    // 表壳底色（屏幕之外的方框区域）
    ctx.fillStyle = '#12181c';
    ctx.beginPath();
    ctx.arc(R, R, R, 0, TAU);
    ctx.fill();

    /* ---- 天与地 ---- */
    ctx.save();
    ctx.beginPath();
    ctx.arc(R, R, rr, 0, TAU);
    ctx.clip();
    ctx.translate(R, R);
    ctx.rotate(-bank);
    ctx.translate(0, pitch * DEG * DPP);
    ctx.fillStyle = '#1f6fd0';              // 天（蓝）
    ctx.fillRect(-rr * 2, -rr * 2, rr * 4, rr * 2);
    ctx.fillStyle = '#b8332a';              // 地（红）
    ctx.fillRect(-rr * 2, 0, rr * 4, rr * 2);

    /* ---- 俯仰刻度：每 10° 一条白线，±20/±30 带白色数字 ---- */
    ctx.strokeStyle = '#ffffff';
    ctx.fillStyle = '#ffffff';
    ctx.font = '700 ' + Math.round(size * 0.082) + 'px ' + FONT;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let d = -30; d <= 30; d += 10) {
      if (d === 0) continue;
      const y = -d * DPP;                   // 抬头 → 刻度向下走（与地平线同向）
      const half = (d % 20 === 0) ? rr * 0.28 : rr * 0.16;
      ctx.lineWidth = Math.max(1, size * 0.0085);
      ctx.beginPath();
      ctx.moveTo(-half, y);
      ctx.lineTo(half, y);
      ctx.stroke();
      if (d % 20 === 0) {
        ctx.fillText(String(Math.abs(d)), half + size * 0.093, y);
        ctx.fillText(String(Math.abs(d)), -half - size * 0.093, y);
      }
    }
    /* ---- 地平线：最粗的一条白线 ---- */
    ctx.lineWidth = Math.max(1.5, size * 0.014);
    ctx.beginPath();
    ctx.moveTo(-rr * 1.5, 0);
    ctx.lineTo(rr * 1.5, 0);
    ctx.stroke();
    ctx.restore();

    /* ---- 固定机符号（白）：左右小翼 + 中心点，不随姿态动 ---- */
    ctx.strokeStyle = '#ffffff';
    ctx.fillStyle = '#ffffff';
    ctx.lineWidth = Math.max(1.4, size * 0.016);
    ctx.beginPath();
    ctx.moveTo(R - rr * 0.50, R);
    ctx.lineTo(R - rr * 0.17, R);
    ctx.moveTo(R + rr * 0.17, R);
    ctx.lineTo(R + rr * 0.50, R);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(R, R, Math.max(1.2, size * 0.015), 0, TAU);
    ctx.fill();

    /* ---- 滚转刻度（固定）+ 指针（随 bank 转） ---- */
    ctx.save();
    ctx.translate(R, R);
    ctx.strokeStyle = '#ffffff';
    ctx.fillStyle = '#ffffff';
    ctx.font = '700 ' + Math.round(size * 0.066) + 'px ' + FONT;
    for (let a = -60; a <= 60; a += 15) {
      const rad = (-90 + a) / DEG;
      const c = Math.cos(rad), s = Math.sin(rad);
      const major = (a === 0 || Math.abs(a) === 30 || Math.abs(a) === 60);
      const len = major ? rr * 0.16 : rr * 0.09;
      ctx.lineWidth = Math.max(1, size * (a === 0 ? 0.012 : 0.0085));
      ctx.beginPath();
      ctx.moveTo(c * rr * 0.965, s * rr * 0.965);
      ctx.lineTo(c * (rr * 0.965 - len), s * (rr * 0.965 - len));
      ctx.stroke();
      if (Math.abs(a) === 30 || Math.abs(a) === 60) {
        ctx.fillText(String(Math.abs(a)),
          c * rr * 0.66, s * rr * 0.66);
      }
    }
    ctx.rotate(bank);                       // 右滚 → 指针指向右侧刻度
    ctx.beginPath();
    ctx.moveTo(0, -rr * 0.90);
    ctx.lineTo(-size * 0.027, -rr * 0.70);
    ctx.lineTo(size * 0.027, -rr * 0.70);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

 /* ============================================================ Cockpit */
  const Cockpit = {

    group: null,
    stick: null,
    /* 驾驶杆底座：**中置**（x=0，两腿之间）。
       真实战斗机（F-15 / F/A-18 / Su-27 / 米格-29）的杆都在腿间正中；
       F-16 那种侧杆是少数派，旧版放在右侧的 0.44 属于侧杆布局，
       与"座舱第一视角"的直觉不符。
       z = -0.60（旧 -0.72）：同样高的一根杆，越靠近眼睛、投影俯角越大，
       越能"藏"进画面最下缘 —— 于是既留出一截看得见的握把，又完全不遮挡
       仪表板（握把顶 0.429 → 俯角 35.0°，落在仪表板底边 34.0° 与画面下缘
       37° 之间那条可见带里）。 */
    /* 驾驶杆底座：**中置**（x=0，两腿之间）+ 从中央台面长出来。
       第 106 轮：中央台顶面在 0.135，杆座必须在台面上（旧值 y=0.02 会埋进台体）。 */
    _stickBase: new THREE.Vector3(0, 0.135, -0.60),

    /* ---------------------------------------------------- 壳体截面参数
       【为什么提到对象上】build() 里原本是 `const SH_Z0 / shHW = function...`，
       只活在 build 的局部作用域里。而 A3 的油门滑块要在 **updateStick()**
       里每帧按 `hw(z)` 重算贴墙 x —— 跨方法，局部 const 够不着。
       提到对象上之后，"壳体几何"只有一个真源：build() 造壳、
       updateStick() 贴墙，两边调的是同一条 shHW，不会各写一份而走偏。
       壳体本身仍只在 build() 里被扫掠一次，没有额外开销。 */
    SH_Z0: -1.30,
    SH_Z1: 1.30,
    SILL: 0.54,
    /* 半宽：前窄（0.648）→ 中后段渐宽（最大 ~0.784），收腰桶形 */
    shHW: function (t) { return 0.648 + 0.075 * Math.sin(t * Math.PI * 0.80) + 0.085 * t; },
    /* 地板高度：**基本水平**（−0.02 ~ −0.035）。
       【第 106 轮·改回平地板】第 104 轮曾把前段下沉到 −0.30 做"脚窝"，
       但那条从座椅到踏板的连续斜坡在真机上并不存在 —— 真机的地板是平的，
       脚踩在方向舵踏板上、膝盖两侧是**立起来的侧操纵台**，凹下去的感觉
       来自"侧台高、地板低"，而不是地板自己斜下去。
       所以这里恢复平地板，腿的空间由侧台（A7）与中央台（A6）围出来。 */
    shYL: function (t) {
      return -0.02 - 0.015 * Math.sin(t * Math.PI * 0.90);
    },
    shYH: function () { return 0.54; },
    shR: function (t) { return 0.10 + 0.085 * t; },
    /* z → 侧壁内表面 |x|（正值）。全项目**唯一**的"贴墙取 x"入口。 */
    wallXAt: function (z) {
      return this.shHW((z - this.SH_Z0) / (this.SH_Z1 - this.SH_Z0));
    },

    /* 动态仪表板 */
    /* ---- 台面五块屏的状态（**必须在这里给默认值**）----
       build() 会在重建时重新赋值，但 12-game 每帧都会调 updateInstruments，
       包括"还没 build"和"正在重建"的那些帧。字段只写在 build 里的话，
       那几帧会撞上 undefined（本轮实测：大厅 → 开局的一瞬 _jetDmg.length 抛错）。 */
    _bT: 0,
    _jetDmg: [0, 0, 0, 0, 0],
    _hitSeq: -1,
    /* ---- 台面第 4 块屏的"事件驱动切页"（第 106 轮）----
       平时画 FCS（机体状态）；锁定敌机 → TGT；被照射/被导弹锁定 → THREAT。
       三个状态之间的**唯一入口**是 _updatePage()，带着滞回与最小驻留，
       不允许多个事件各自抢这块屏（那会变成闪烁的屏幕）。 */
    _page: 'fcs',        // 'fcs' | 'tgt' | 'threat'
    _pageWant: null,     // 正在等待进入的候选页
    _pageT: 0,           // 候选页已持续多久（秒）
    _pageDwell: 0,       // 当前页已驻留多久（秒）
    _pageFade: 0,        // 切页黑场的剩余时间
    _jetT: 0,            // 这块屏的重绘节拍（10Hz）
    _wgT: 0,
    _wgIdx: 0,
    _wgBlank: 0,
    _panelCanvas: null,
    _panelCtx: null,
    _panelTex: null,
    _panelW: 1024,
    _panelH: 400,
    _panelTimer: 0,
    _instState: null,
    _contacts: [],
    _contactCount: 0,

    /* 主仪表板版式表。放在对象上是为了让探针能直接做
       "任意两块矩形是否相交"的检查 —— 于是"文字压到别的元素上"
       从"靠眼睛看"变成可计算、可回归的（tests/probe-round5.js A 组）。 */
    panelLayout: PL,

    /* -------------------------------------------------------------- build */
    build() {
      const g = new THREE.Group();
      g.name = 'cockpit';

      /* ---- 材质 ---- */
      const matFrame = new THREE.MeshPhongMaterial({
        // 镜面压到很低：舱架离眼不到 1m，一旦高光偏亮，肋条/大梁会在画面两侧
        // 变成两道刺眼的亮灰竖条，反而比内饰本体更抢眼。
        color: 0x2c3138, specular: 0x3a4048, shininess: 22, flatShading: true
      });
      const matHull = new THREE.MeshPhongMaterial({
        map: AC.TX.cloneRepeat(AC.TX.hull(), 3, 3),
        color: 0x8e959e, specular: 0x2e3238, shininess: 26
      });
      /* 开关板专用材质。
         旧版这几块小方盒直接复用了整块仪表板贴图（罗盘 + 雷达屏 + 告警灯），
         0.2×0.5 m 的小板被缩印成一团噪声，看起来像"贴歪的仪表盘"。
         现在换成 drawSwitchPanel：只有拨动开关、指示灯与铭牌短线 ——
         元素尺度与板子尺寸匹配，缩小后仍然读得出"这是开关板"。 */
      const matSwitch = new THREE.MeshPhongMaterial({
        map: AC.TX.swpanel(), specular: 0x1b2026, shininess: 30
      });
      const matDark = new THREE.MeshPhongMaterial({
        color: 0x14171b, specular: 0x22262a, shininess: 12
      });
      /* 【30 轮：去折射去反光】座舱玻璃不再玩"反光感"——高光全关
         （specular 0 / shininess 0），透明度降到 0.06，只剩"这里有块玻璃"
         的最低存在感。视线里不会再有扫过的高光条纹与折射亮斑。 */
      const matGlass = new THREE.MeshPhongMaterial({
        color: 0x9fd2e8, specular: 0x000000, shininess: 0,
        transparent: true, opacity: 0.06, side: THREE.DoubleSide, depthWrite: false
      });
      const matTrim = new THREE.MeshBasicMaterial({ color: 0x5fb0d0 });

      /* ---- 内饰软包材质 ----
         所有"从舱内看得到"的面都用它：程序化软包贴图 + 一点自发光。
         自发光是关键 —— 顶棚的底面朝下，只吃得到半球光的"地面色"，
         纯靠光照会黑成一团，等于没贴内饰。

         颜色必须**压得很暗**：座舱内饰离眼只有 0.9~1.2m，占的可视角度极大，
         一旦偏亮就变成两块大板子压在画面两侧（实测 0x9ba398 在正午光下会
         亮到接近舱外天空，视觉上像"坐在一个绿盒子里"）。真实的战斗机座舱
         是哑光深灰绿，所以这里直接降到 0x3f453f 量级，只留极弱自发光。 */
      const cabinTex = AC.TX.cloneRepeat(AC.TX.cabin(), 3, 3);
      cabinTex.needsUpdate = true;
      /* 【本轮换色】内饰从"灰绿软包"换成"冷灰金属面板"（贴图同步重绘）——
         灰绿色系在暖光下读作"木头"，冷灰蓝才是航电机柜的颜色语言。 */
      const matInner = new THREE.MeshPhongMaterial({
        map: cabinTex,
        color: 0x47505a,          // 哑光冷灰：内饰是"框"，绝不与舱外天空争亮度
        emissive: 0x0a0d10,       // 极弱自发光，保证阴影里仍能辨认出材质
        specular: 0x10141a,
        shininess: 10,
        side: THREE.DoubleSide
      });

      /* 舱壁上的加强结构（肋条 / 上沿扶手）单配一个"内饰系"材质。

         【A8 · 明度分层重构】旧版这里是 0x39414b，比壁板 0x47505a **更暗**，
         两者只差 8% —— 在暗舱里视觉上根本分不开，于是"有肋条"等于"没肋条"。
         现在把肋条**改亮**（0x5a6470），让几何靠"折面 + 色差"双重手段被看见；
         但**仍远低于 matFrame**（0x2c3138，反照率是内饰的 5 倍），
         不会退化成 27 轮那种"刺眼亮灰竖条"。

         这是零几何成本的观感提升：A1 的侧壁肋条能不能"显影"全靠这一条。
         整舱明度台阶（暗 → 亮）：
           顶棚/背板 0x39414b → 侧壁板 0x47505a → 肋条 0x5a6470
           → 开关板/仪表框 0x6b7480 → 高光小件 matTrim 青（面积极小）
         铁律：内饰绝不可接近舱外天空亮度，否则又变成"坐在亮盒子里"。 */
      const matRib = new THREE.MeshPhongMaterial({
        map: cabinTex,
        color: 0x5a6470,
        emissive: 0x0a0e12,
        specular: 0x151a21,
        shininess: 14,
        flatShading: true
      });

      /* ---- A8 新增：三种"内饰系"材质，把上表的台阶补齐 ----
         1) matTop    顶棚 / 大面积背板：比侧壁再暗一档，退成背景；
         2) matMetal  开关板外框 / 面板边框：比肋条再亮一档，"金属件"的语言；
         3) matRubber 橡胶件（线束护套 / 踏板胶面）：近黑哑光，用来分隔色块。
         都复用同一张 cabinTex，保证纹路语言统一（不会出现两种贴图风格打架）。 */
      const matTop = new THREE.MeshPhongMaterial({
        map: cabinTex,
        color: 0x39414b,
        emissive: 0x06090c,
        specular: 0x0c1014,
        shininess: 8,
        side: THREE.DoubleSide
      });
      const matMetal = new THREE.MeshPhongMaterial({
        map: cabinTex,
        color: 0x6b7480,
        emissive: 0x0b0f13,
        specular: 0x1d232b,
        shininess: 30,
        flatShading: true
      });
      const matRubber = new THREE.MeshPhongMaterial({
        color: 0x14181c,
        emissive: 0x030406,
        specular: 0x0a0d10,
        shininess: 6
      });

      /* ---- 座舱壳体：**一整张连续内壳**（取代旧版"四只 Box 拼的方盒"）----
         【为什么必须换】旧版地板是一块 1.8×2.4 的平板、左右各一块 0.16 厚的
         竖板、后面再顶一块平板 —— 四件 Box 相交处全是 90° 直角，端面还互相
         穿插，于是舱内读起来就是"坐在一个纸箱里"。这正是"四四方方"的来源。
         现在改成**沿 Z 扫掠的一整张圆角截面蒙皮**：
           · 截面 = 竖直侧壁 + 四分之一圆角 + 平地板，绕行一圈连续无折角；
           · 前端窄（0.648）→ 中后段渐宽（最大 0.784），是收腰的桶形，
             和真机"前窄后宽"的肩舱一致；
           · 圆角半径沿 z 从 0.10 长到 0.185，前段紧凑、后段舒展。
         截面顶端仍停在 SILL，把上方整片留给舱盖玻璃。
         【对齐线 SILL】侧壁上沿 / 舱盖坐圈 / 仪表台遮光罩统一到 0.54 这一条
         腰线 —— 从舱内看过去是一条连续的座舱边界，不再是几段各走各的切线。
         【单真源】这四个函数与 SH_Z0/Z1 已提到 **Cockpit 对象上**（见该处注释），
         这里只做局部别名，不再另写一份 —— A3 的油门滑块要在 updateStick()
         里用同一条 shHW 贴墙，两边必须是同一个函数。 */
      const SILL = this.SILL;
      const SH_Z0 = this.SH_Z0, SH_Z1 = this.SH_Z1;
      const shHW = this.shHW;
      const shYL = this.shYL;
      const shYH = this.shYH;
      const shR = this.shR;
      g.add(cockpitShell({
        z0: SH_Z0, z1: SH_Z1, uSeg: 26, vSeg: 40,
        hw: shHW, yl: shYL, yh: shYH, r: shR
      }, matInner));

      /* 环向框架：三道，比内壳内缩一点 → 凸进舱内的一道箍。
         真机座舱就是一节一节框段拼起来的，这三道箍把"光滑的桶"重新
         读成"有结构的机身"。做法仍是同一条扫掠曲面，只是尺寸收紧，
         所以它们和壳体严格同心，不会像直板那样切进墙面。

         【A1 补记 · 可见带】`diag-sidewall-visible` 实测：不动头时只有
         **z ∈ [−1.30, −0.65]（t ≤ 0.25）** 在视野内，三道箍里只有 t=0.22
         那一道看得见（t=0.48 / 0.74 落在眼位平面之后）。
         所以"两侧光秃秃"的真相是：**结构都堆在看不见的地方**。
         A1/A2/A3/A6 的全部零件因此只布置在 t ∈ [0.0, 0.28] 这一带。 */
      for (const rt of [0.22, 0.48, 0.74]) {
        const rz = SH_Z0 + (SH_Z1 - SH_Z0) * rt;
        g.add(cockpitShell({
          z0: rz - 0.028, z1: rz + 0.028, uSeg: 2, vSeg: 34,
          hw: function (t) { return shHW(rt) - 0.013 + t * 0.0; },
          yl: function () { return shYL(rt) + 0.007; },
          yh: function () { return SILL; },
          r: function () { return shR(rt) - 0.010; }
        }, matRib));
      }

      /* ==================================================================
       * A1 / A2 / A3 / A6 · 侧壁内饰装饰组
       *
       * 【统一做法】侧壁在 x = ±hw(t) 上是一张**竖直平面**（壳体截面就是
       * 竖直侧壁 + 圆角 + 地板），所以贴在侧壁上的零件只要让 x 取
       * `±(hw(t) − 内缩)` 就严格贴合曲面，不需要再放样。
       * 唯一要小心的是**不要用等宽 Box 去贴收腰的墙**（27 轮坐圈踩过：
       * 一头扎进墙里、一头浮空）—— 这里每个零件都按自身 z 位置**单独取
       * hw(t)**，即"一件一算"，于是多短都不会错位。
       *
       * 【可见带】全部零件限制在 t ∈ [0.02, 0.28]（z ≈ −1.24 ~ −0.55）、
       * y ∈ [0.10, 0.50]：正好是 diag 探针量出来的可视区。
       * 不进入 HUD / 仪表台的投影范围（那两块在正前方，侧壁偏到 xNDC>0.36）。
       * ================================================================== */
      /* ---- 第 108 轮：台面 / 开关的专用材质与实例化缓冲 ----
         matPanelPlate：台面板（深色哑光铝，替代原来平铺的开关板贴图）
         matCaps      ：开关帽（浅灰金属 —— 参考图里最显眼的细节）
         swCaps / swLevers / swBreakers：几何开关的变换队列，
         最后统一建成 InstancedMesh（整舱 3 个 draw call，不按件堆 Mesh）。 */
      /* 【第 123 轮】台面板加程序化纹理：深色铝板 + 细噪点 + 横向拉丝 + 细划痕。
         原来是一张纯色（0x242a30），大块面板就是一片死板 —— 有纹理之后
         近看才有"金属板"的质感。 */
      const matPanelPlate = (function () {
        const cv = document.createElement('canvas');
        cv.width = cv.height = 256;
        const g = cv.getContext('2d');
        g.fillStyle = '#242a30'; g.fillRect(0, 0, 256, 256);
        let sd = 987654321;
        const rnd = () => (sd = (sd * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
        for (let i = 0; i < 2600; i++) {
          g.fillStyle = rnd() < 0.5 ? 'rgba(255,255,255,0.045)' : 'rgba(0,0,0,0.07)';
          g.fillRect(rnd() * 256, rnd() * 256, 1, 1);
        }
        for (let i = 0; i < 90; i++) {          // 横向拉丝
          const y = rnd() * 256;
          g.fillStyle = 'rgba(255,255,255,0.025)';
          g.fillRect(0, y, 256, 1);
        }
        for (let i = 0; i < 10; i++) {          // 细划痕
          g.strokeStyle = 'rgba(200,210,215,0.08)'; g.lineWidth = 1;
          const x = rnd() * 256, y = rnd() * 256, l = 20 + rnd() * 60;
          g.beginPath(); g.moveTo(x, y); g.lineTo(x + l, y + (rnd() - 0.5) * 6); g.stroke();
        }
        const t = new THREE.CanvasTexture(cv);
        t.wrapS = t.wrapT = THREE.RepeatWrapping;
        t.repeat.set(2, 2);
        return new THREE.MeshPhongMaterial({
          color: 0xffffff, map: t, specular: 0x171b20, shininess: 24
        });
      })();
      const matCaps = new THREE.MeshPhongMaterial({
        color: 0xc2cace, specular: 0x60686e, shininess: 48, flatShading: true
      });
      const swCaps = [], swRedCaps = [], swYellowCaps = [], swLevers = [], swBreakers = [];

      /* ==================================================================
       * 【第 125 轮】开关硬件 / 铭牌 / 台面装饰的实例化基建
       *
       * 用户反馈："仪表板以下（侧台、中央台、驾驶杆、油门、座椅）依旧非常简单"。
       * 一查基准面就明白了一半：台面板上表面在 y=0.169，而第 108 轮把开关帽
       * 摆在 y=0.165（高 12mm）—— 只有最上面 2mm 露在板外，远看就是"一排白点"。
       * 本轮先把基准面对齐（CON_DECK / SW_DECK），再把真机上那些"小五金"
       * 补起来：六角锁紧螺母、衬套、真正倾斜的拨杆 + 球头、带指针刻度的旋钮、
       * 断路器锁环与色带、红/黄护盖、U 形护框、凸起嵌板与金属压条、螺钉、
       * 还有一批各不相同的小帆布铭牌。
       *
       * 性能：下面所有重复件都先 push 进 ckInst 的"批次"，最后由 ckFlush()
       * 一次性生成 InstancedMesh —— 十几类零件只花十几个 draw call。
       * 命名一律 ck* 前缀，避免混进 probe-cockpit-decor 的旧件包围盒检查。
       * ================================================================== */
      const matHw = new THREE.MeshPhongMaterial({
        color: 0x8d97a1, specular: 0x545e68, shininess: 52, flatShading: true
      });
      const matHwDark = new THREE.MeshPhongMaterial({
        color: 0x2c3238, specular: 0x3a424a, shininess: 34, flatShading: true
      });
      const matGuardY = new THREE.MeshPhongMaterial({
        color: 0xc0952b, emissive: 0x120c02, specular: 0x4a3a14, shininess: 36, flatShading: true
      });
      const matPaintW = new THREE.MeshPhongMaterial({
        color: 0xd2d6d6, emissive: 0x1a1d1f, specular: 0x3c4146, shininess: 24, flatShading: true
      });
      const matKnob = new THREE.MeshPhongMaterial({
        color: 0x1c2126, specular: 0x4a525a, shininess: 44, flatShading: true
      });
      /* 指示灯透镜：绿 / 琥珀 / 红（自发光很克制，只做点缀，不做霓虹灯） */
      const matLampG = new THREE.MeshPhongMaterial({
        color: 0x1d4a34, emissive: 0x2f7d52, specular: 0x9fb7ac, shininess: 70
      });
      const matLampA = new THREE.MeshPhongMaterial({
        color: 0x4a3a16, emissive: 0x9a6a1a, specular: 0xb7a680, shininess: 70
      });
      const matLampR = new THREE.MeshPhongMaterial({
        color: 0x4a1e1a, emissive: 0x8a251c, specular: 0xb79c99, shininess: 70
      });
      const ckInst = {};
      const ckGeo = {
        box: new THREE.BoxGeometry(1, 1, 1),
        cyl: new THREE.CylinderGeometry(1, 1, 1, 12),
        hex: new THREE.CylinderGeometry(1, 1, 1, 6),
        sph: new THREE.SphereGeometry(1, 10, 8),
        arch: new THREE.TorusGeometry(1, 0.115, 5, 14, Math.PI),
        flap: (function () {
          const f = new THREE.BoxGeometry(1, 1, 1);
          f.translate(0, 0, 0.5);       // 铰链在 −Z 端，绕 X 一抬就"掀"起来
          return f;
        })()
      };
      const ckPut = function (batch, geo, mat, x, y, z, sx, sy, sz, rx, ry, rz) {
        let b = ckInst[batch];
        if (!b) b = ckInst[batch] = { geo: ckGeo[geo], mat: mat, items: [] };
        b.items.push([x, y, z, sx, sy, sz, rx || 0, ry || 0, rz || 0]);
      };

      /* ---- 铭牌图集：4×16 = 64 张各不相同的暗底白字（少量黄字/警示条）----
         每格 384×64（6:1），贴到台面上的四边形也按 6:1 取尺寸，字就不会被拉扁。 */
      const CK_LABEL_LIST = [
        'ENG MASTER', 'FLT CONTROL', 'AVIONICS', 'DATA LINK',
        'ECM', 'TRIM', 'COMM', 'NAV',
        'LIGHTING', 'ANTI-SKID', 'LANDING GEAR', 'MASTER ARM',
        'SAFE', 'ARM', 'JETTISON', 'EPU',
        'HYD PRESS', 'FUEL QTY', 'ALT FLAPS', 'PARK BRAKE',
        'ENG FEED', 'AIR REFUEL', 'TAXI LIGHT', 'FORM LIGHT',
        'RADAR', 'RWR', 'MFD', 'UHF',
        'VHF', 'IFF', 'TACAN', 'FLOOD',
        'INST', 'TEST', 'EMER', 'AB RESET',
        'GEAR', 'FLAPS', 'SPEED BRAKE', 'NWS',
        'WING FOLD', 'HOOK', 'CATAPULT', 'ARREST',
        'LAUNCH BAR', 'BRAKE', 'PULL', 'CIRCUIT BREAKERS',
        'ON', 'OFF', 'RESET', 'CAUTION',
        'WARNING', 'DO NOT PUSH', 'HOT MIC', 'PTT',
        'VOL', 'SQL', 'CHAN', 'BRT',
        'DIM', 'MODE', 'EJECTION', 'F-16C  BLOCK 52'
      ];
      const ckLabelAtlas = (function () {
        const cols = 4, rows = 16, cw = 384, ch = 64;
        const cv = document.createElement('canvas');
        cv.width = cols * cw; cv.height = rows * ch;
        const c2 = cv.getContext('2d');
        c2.fillStyle = '#0c0f12'; c2.fillRect(0, 0, cv.width, cv.height);
        let sd = 13572468;
        const rnd = function () { sd = (sd * 1664525 + 1013904223) >>> 0; return sd / 4294967296; };
        const YELLOW = { 11: 1, 14: 1, 34: 1, 51: 1, 52: 1, 53: 1, 62: 1 };
        const HAZ = { 11: 1, 14: 1, 62: 1 };
        const FONT = '700 %spx "Arial Narrow", Arial, Helvetica, sans-serif';
        for (let i = 0; i < cols * rows; i++) {
          const X = (i % cols) * cw, Y = ((i / cols) | 0) * ch;
          c2.save();
          c2.beginPath(); c2.rect(X, Y, cw, ch); c2.clip();
          c2.fillStyle = '#0b0e11'; c2.fillRect(X, Y, cw, ch);
          /* 板边：外圈一道亮倒角 + 内圈一道暗槽 */
          c2.strokeStyle = 'rgba(150,160,168,0.42)'; c2.lineWidth = 2;
          c2.strokeRect(X + 2.5, Y + 2.5, cw - 5, ch - 5);
          c2.strokeStyle = 'rgba(0,0,0,0.65)'; c2.lineWidth = 1.5;
          c2.strokeRect(X + 5, Y + 5, cw - 10, ch - 10);
          let tx0 = X + 16, tx1 = X + cw - 16;
          if (HAZ[i]) {
            /* 黄黑警示条（左端） */
            c2.save(); c2.beginPath(); c2.rect(X + 5, Y + 5, 26, ch - 10); c2.clip();
            c2.fillStyle = '#d1a52b'; c2.fillRect(X + 5, Y + 5, 26, ch - 10);
            c2.fillStyle = '#0d1013';
            for (let k = -2; k < 7; k++) {
              c2.beginPath();
              c2.moveTo(X + 5, Y + 14 + k * 16); c2.lineTo(X + 31, Y + k * 16);
              c2.lineTo(X + 31, Y + 8 + k * 16); c2.lineTo(X + 5, Y + 22 + k * 16);
              c2.closePath(); c2.fill();
            }
            c2.restore();
            tx0 = X + 44;
          }
          const txt = CK_LABEL_LIST[i];
          let fs = 38;
          c2.font = FONT.replace('%s', fs);
          let tw = c2.measureText(txt).width;
          const maxTw = (tx1 - tx0) - 16;
          if (tw > maxTw) {
            fs = Math.max(17, Math.floor(fs * maxTw / tw));
            c2.font = FONT.replace('%s', fs);
            tw = c2.measureText(txt).width;
          }
          c2.textAlign = 'center'; c2.textBaseline = 'middle';
          /* 先压一行暗影 → 读起来像蚀刻/丝印在板面上的字 */
          c2.fillStyle = 'rgba(0,0,0,0.75)';
          c2.fillText(txt, (tx0 + tx1) / 2 + 1, Y + ch / 2 + 3);
          c2.fillStyle = YELLOW[i] ? '#ffd24a' : '#eef0ef';
          c2.fillText(txt, (tx0 + tx1) / 2, Y + ch / 2 + 2);
          /* 轻度磨损：细噪点 + 一道划痕 */
          for (let k = 0; k < 46; k++) {
            c2.fillStyle = rnd() < 0.5 ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.18)';
            c2.fillRect(X + rnd() * cw, Y + rnd() * ch, 1 + rnd() * 1.5, 1);
          }
          c2.strokeStyle = 'rgba(200,210,214,0.10)'; c2.lineWidth = 1;
          const sx0 = X + rnd() * cw * 0.7, sy0 = Y + 8 + rnd() * (ch - 16);
          c2.beginPath(); c2.moveTo(sx0, sy0);
          c2.lineTo(sx0 + 20 + rnd() * 40, sy0 + (rnd() - 0.5) * 4); c2.stroke();
          c2.restore();
        }
        const tex = new THREE.CanvasTexture(cv);
        tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.generateMipmaps = true;
        tex.anisotropy = 4;
        if ('colorSpace' in tex && THREE.NoColorSpace) tex.colorSpace = THREE.NoColorSpace;
        return { tex: tex, cols: cols, rows: rows, cw: cw, ch: ch, W: cv.width, H: cv.height };
      })();
      const matCkLabel = new THREE.MeshPhongMaterial({
        map: ckLabelAtlas.tex, emissive: 0xffffff, emissiveMap: ckLabelAtlas.tex,
        emissiveIntensity: 0.40, specular: 0x1a1e22, shininess: 14,
        polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2
      });
      const ckLabelBuf = { pos: [], uv: [], idx: [] };
      const ckLabelUV = function (id) {
        const col = id % ckLabelAtlas.cols, row = (id / ckLabelAtlas.cols) | 0;
        const pad = 1.5;
        /* UV：v=1 是画布顶边（CanvasTexture flipY 默认成立）。uv[1] 给四边形
           的"文字底边"，uv[3] 给"文字顶边" —— 弄反了整张字就上下颠倒。 */
        return [(col * ckLabelAtlas.cw + pad) / ckLabelAtlas.W,
          1 - ((row + 1) * ckLabelAtlas.ch - pad) / ckLabelAtlas.H,
          ((col + 1) * ckLabelAtlas.cw - pad) / ckLabelAtlas.W,
          1 - (row * ckLabelAtlas.ch + pad) / ckLabelAtlas.H];
      };
      /* 朝上的铭牌（+Y 法线，贴在台面上）：文字顶朝机头（−Z） */
      const ckLabelUp = function (id, x, y, z, w, d) {
        const b = ckLabelBuf, base = b.pos.length / 3, uv = ckLabelUV(id);
        b.pos.push(x - w / 2, y, z + d / 2, x + w / 2, y, z + d / 2,
          x - w / 2, y, z - d / 2, x + w / 2, y, z - d / 2);
        b.uv.push(uv[0], uv[1], uv[2], uv[1], uv[0], uv[3], uv[2], uv[3]);
        b.idx.push(base, base + 1, base + 3, base, base + 3, base + 2);
      };
      /* 竖铭牌：默认 +Z 法线（贴在台体后壁等朝飞行员的面上，座位在 z 更小的一侧）；
         flip=true 时把绕序翻过来 → 法线 −Z（贴在椅背正面 —— 飞行员回头时从 −Z 侧看它）。
         tiltX 非 0 时整块铭牌绕 X 倾斜，贴斜靠背用。 */
      const ckLabelBack = function (id, x, y, z, w, h, tiltX, flip) {
        const b = ckLabelBuf, base = b.pos.length / 3, uv = ckLabelUV(id);
        const ct = Math.cos(tiltX || 0), st = Math.sin(tiltX || 0);
        const yb = y - h / 2 * ct, yt = y + h / 2 * ct;
        const zb = z - h / 2 * st, zt = z + h / 2 * st;
        b.pos.push(x - w / 2, yb, zb, x + w / 2, yb, zb,
          x - w / 2, yt, zt, x + w / 2, yt, zt);
        /* flip 时从 −Z 侧看：世界 +X 落在屏幕左侧，所以 u 也要左右对调，字才不反 */
        const U0 = flip ? uv[2] : uv[0], U1 = flip ? uv[0] : uv[2];
        b.uv.push(U0, uv[1], U1, uv[1], U0, uv[3], U1, uv[3]);
        if (flip) b.idx.push(base, base + 3, base + 1, base, base + 2, base + 3);
        else b.idx.push(base, base + 1, base + 3, base, base + 3, base + 2);
      };
      /* 一次性把 ckInst 的批次变成 InstancedMesh + 铭牌合并网格（在 build 末尾调用） */
      const ckFlush = function (parent) {
        const m4 = new THREE.Matrix4(), p = new THREE.Vector3(), q = new THREE.Quaternion(),
          eu = new THREE.Euler(), sv = new THREE.Vector3();
        for (const name in ckInst) {
          const b = ckInst[name];
          if (!b.items.length) continue;
          const im = new THREE.InstancedMesh(b.geo, b.mat, b.items.length);
          for (let i = 0; i < b.items.length; i++) {
            const it = b.items[i];
            p.set(it[0], it[1], it[2]);
            eu.set(it[6], it[7], it[8]); q.setFromEuler(eu);
            sv.set(it[3], it[4], it[5]);
            m4.compose(p, q, sv);
            im.setMatrixAt(i, m4);
          }
          im.name = name;
          im.instanceMatrix.needsUpdate = true;
          im.frustumCulled = false;
          parent.add(im);
        }
        if (ckLabelBuf.idx.length) {
          const bg = new THREE.BufferGeometry();
          bg.setAttribute('position', new THREE.Float32BufferAttribute(ckLabelBuf.pos, 3));
          bg.setAttribute('uv', new THREE.Float32BufferAttribute(ckLabelBuf.uv, 2));
          bg.setIndex(ckLabelBuf.idx);
          bg.computeVertexNormals();
          const bm = new THREE.Mesh(bg, matCkLabel);
          bm.name = 'ckPlacards';
          bm.frustumCulled = false;
          parent.add(bm);
        }
      };

      /* 把若干 BufferGeometry 压成一张非索引几何体（同材质零件 -> 1 个 draw call）。
         只合并 position / normal / uv 三个属性；三个数组长度对不上就丢弃 uv。 */
      const ckMerge = function (list) {
        const pos = [], nor = [], uv = [];
        for (const g0 of list) {
          const gg = g0.index ? g0.toNonIndexed() : g0;
          const pa = gg.attributes.position.array;
          for (let i = 0; i < pa.length; i++) pos.push(pa[i]);
          if (gg.attributes.normal) {
            const na = gg.attributes.normal.array;
            for (let i = 0; i < na.length; i++) nor.push(na[i]);
          }
          if (gg.attributes.uv) {
            const ua = gg.attributes.uv.array;
            for (let i = 0; i < ua.length; i++) uv.push(ua[i]);
          }
        }
        const out = new THREE.BufferGeometry();
        out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
        if (nor.length === pos.length) out.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
        else out.computeVertexNormals();
        if (uv.length * 3 === pos.length * 2) out.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
        return out;
      };

      /* 带刻度的旋钮：底盘 + 12 边旋钮体 + 顶帽 + 白漆指针 + 5 道刻度。
         全部进实例批次（ckBushings / ckKnobs / ckPaint），不新增 draw call 类型。 */
      const ckRotary = function (x, deck, z, r, h, ang) {
        ckPut('ckBushings', 'cyl', matHwDark, x, deck + 0.0015, z, r * 1.60, 0.003, r * 1.60);
        ckPut('ckKnobs', 'cyl', matKnob, x, deck + 0.003 + h * 0.5, z, r, h, r, 0, ang, 0);
        ckPut('ckBushings', 'cyl', matHw, x, deck + 0.003 + h + 0.0006, z,
          r * 0.70, 0.0018, r * 0.70);
        const px = Math.sin(ang), pz = Math.cos(ang);
        ckPut('ckPaint', 'box', matPaintW, x + px * r * 0.50, deck + 0.003 + h + 0.0017,
          z + pz * r * 0.50, 0.0024, 0.0012, r * 0.72, 0, ang, 0);
        for (let i = -2; i <= 2; i++) {
          const a = ang + i * 0.46, rr = r * 1.30;
          ckPut('ckPaint', 'box', matPaintW, x + Math.sin(a) * rr, deck + 0.0034,
            z + Math.cos(a) * rr, 0.0017, 0.0007, i === 0 ? r * 0.38 : r * 0.26, 0, a, 0);
        }
      };

      /* 指示小灯：深色灯座 + 一枚椭球透镜（三色各自一批实例） */
      const ckLamp = function (x, deck, z, kind) {
        ckPut('ckBushings', 'cyl', matHwDark, x, deck + 0.0015, z, 0.0062, 0.003, 0.0062);
        const nm = kind === 'a' ? 'ckLampAmber' : (kind === 'r' ? 'ckLampRed' : 'ckLampGreen');
        const mm = kind === 'a' ? matLampA : (kind === 'r' ? matLampR : matLampG);
        ckPut(nm, 'sph', mm, x, deck + 0.0034, z, 0.0042, 0.0028, 0.0042);
      };

      (function sideWallDecor() {
        /* z → t 的反查（t = (z − z0) / (z1 − z0)） */
        const tOf = function (z) { return (z - SH_Z0) / (SH_Z1 - SH_Z0); };
        /* 某 z 处的侧壁内表面 x（正数） */
        const wallX = function (z) { return shHW(tOf(z)); };
        /* 局部系：Z 沿机体前向 -Z，零件厚度沿 ±X */
        const D = 0.030;                       // 零件凸进舱内的厚度基准
        /* 【穿模修正 · 全组通用】零件**朝舱内的那一面**离墙面留多少。
           旧式 `wallX(z) − d*0.5 + 0.004` 是把"中心"摆到"墙面 − d/2 + 4mm"，
           于是朝舱内的面落在 `wallX + d/2 + 4mm` —— **厚度越大埋得越深**
           （d=0.020 埋 4mm、d=0.030 埋 9mm）。这正是"细看有零件从墙里穿出来"
           的根因，且不止油门滑块一处，是全组的系统性错误。
           现在改成**以朝舱内的面为基准**：
               中心 |x| = wallX − WALL_GAP − d/2
           ⇒ 朝舱内的面恒为 `wallX − WALL_GAP`（永远在墙内 3mm），
             朝墙的面为 `wallX − WALL_GAP − d`（稳稳埋在墙里，不漏缝）。
           两个面都不会跑到墙**外**去，厚度取多少都不会穿。 */
        const WALL_GAP = 0.003;

        /* ---- 通用：贴合侧壁的"板" ----
           w = 沿 z 的宽度，h = 高度，d = 凸出墙面的厚度。
           位置用 (z, y)，x 自动按墙算 —— 这是本组唯一允许的贴墙方式。

           【第三个参数之外：倾斜板的额外内缩】
           板一旦绕 Y 轴微倾（如开关板的 9°），它的**四角会沿 X 摆出去**
           `(w/2)·sin(tilt)`。板宽 0.26、倾 9° ⇒ 角点外摆 20.7mm，
           远超 WALL_GAP，于是"板中心还贴在墙上、两个角已经捅穿"。
           传 tilt 进来，这里按同样的三角关系把整块板**再往里推**这么多，
           保证倾斜后仍然是"角点贴墙、中心略离墙"，而非中心贴墙、角点穿墙。 */
        const plate = function (sx, z, y, w, h, d, mat, tilt) {
          const m = new THREE.Mesh(new THREE.BoxGeometry(d, h, w), mat);
          const swing = tilt ? (w * 0.5) * Math.abs(Math.sin(tilt)) : 0;
          m.position.set(sx * (wallX(z) - WALL_GAP - swing - d * 0.5), y, z);
          return m;
        };
        /* ---- 通用：贴合侧壁的细长导轨/肋（同样一件一算 x） ---- */
        const strip = function (sx, z, y, w, h, d, mat) {
          return plate(sx, z, y, w, h, d, mat);
        };
        /* ---- 通用：圆柱小件（旋钮 / 断路器 / 铆钉）----
           轴向沿 X（法向朝舱内），所以转 90°。 */
        const knob = function (sx, z, y, r, len, mat) {
          const g2 = new THREE.Mesh(new THREE.CylinderGeometry(r, r, len, 10), mat);
          g2.rotation.z = Math.PI * 0.5;
          /* 同样以"朝舱内的端面"为基准（圆柱无半球帽，len 就是总长） */
          g2.position.set(sx * (wallX(z) - WALL_GAP - len * 0.5), y, z);
          return g2;
        };

        for (const sx of [-1, 1]) {
          const side = sx > 0 ? 'R' : 'L';
          const grp = new THREE.Group();
          grp.name = 'sideDecor' + side;
          const add2 = function (m, name) { m.name = name; grp.add(m); return m; };

          /* ---------- A1 · 纵向短筋（环向箍之间）+ 检修口边框 ----------
             环向箍已有三道（但只有 t=0.22 可见），这里沿**纵向**补 3 条
             不通长的短筋，制造"壁板由多块拼成"的横向分隔。 */
          const ribZ = [-1.18, -0.98, -0.78];
          for (let i = 0; i < ribZ.length; i++) {
            add2(strip(sx, ribZ[i], 0.30, 0.022, 0.34, 0.014, matRib),
              'sideRibY' + side + i);
          }
          /* 检修口：一块略薄的方形盖板 + 四角螺钉。
             盖板用普通 plate（内面贴墙、往外凸 10mm），视觉上是一块
             "盖在壁板上的检修盖板"。
             【螺钉修正】旧版螺钉放在 `hx + 0.008`（hx = 墙面），
             也就是**比墙面还往外 8mm** —— 直接埋进墙里，一颗都看不见。
             现在改放到盖板的**朝舱内的那一面**再往外一点：
               |x| = wallX − WALL_GAP − 10mm − 4mm
             正好骑在盖板面上，半球露出来当铆钉。 */
          const hatchZ = -0.88;
          add2(plate(sx, hatchZ, 0.20, 0.16, 0.16, 0.010, matTop),
            'sideHatch' + side);
          const hatchFace = wallX(hatchZ) - WALL_GAP - 0.010;
          for (const dz of [-0.055, 0.055]) {
            for (const dy of [-0.055, 0.055]) {
              const s = new THREE.Mesh(new THREE.SphereGeometry(0.006, 6, 5), matMetal);
              s.position.set(sx * (hatchFace - 0.004), 0.20 + dy, hatchZ + dz);
              add2(s, 'sideHatchBolt' + side);
            }
          }

          /* ---------- A2 · 开关板 + 断路器排 ----------
             开关板用**现成的** matSwitch / TX.swpanel()：那块贴图本来就是
             为"缩小后仍读得出是开关板"画的，此前在舱内一直没被用上。
             tilt：绕 Y 轴 9° 朝飞行员微倾（真实面板朝向）。 */
          const swZ = -1.06, swY = 0.30;
          const swW = 0.26, swH = 0.30, swD = 0.020;
          const swTilt = 0.16;
          const sw = plate(sx, swZ, swY, swW, swH, swD, matSwitch, swTilt);
          sw.rotation.y = -sx * swTilt;        // 微倾：面板法线朝舱内偏转
          add2(sw, 'swPanel' + side);
          /* 外框（比板再亮一档的金属框）：比板略大，所以也按它的**外框宽度**
             算摆幅（0.26 + 0.022），否则框的角会比板先捅穿。 */
          const fr = plate(sx, swZ, swY, swW + 0.022, swH + 0.022,
            swD * 0.6, matMetal, swTilt);
          fr.rotation.y = -sx * swTilt;
          add2(fr, 'swFrame' + side);

          /* 断路器排：两行 × 5 个 = 10 个（板下方） */
          const cbZ = -1.06, cbTop = 0.105, cbGapY = 0.038, cbGapZ = 0.042;
          for (let row = 0; row < 2; row++) {
            for (let col = 0; col < 5; col++) {
              const cz = cbZ - 0.084 + col * cbGapZ;
              const cy = cbTop - row * cbGapY;
              add2(knob(sx, cz, cy, 0.010, 0.026, matRubber), 'cbRow' + side + row + col);
              /* 顶端一点青色指示（面积极小，只做点缀） */
              const tip = knob(sx, cz, cy, 0.0045, 0.031, matTrim);
              add2(tip, 'cbTip' + side + row + col);
            }
          }

﻿          /* ---------- A3 · 右：侧壁操纵台面板 ----------
             【第 108 轮】左边那条"墙上油门轨 + 滑块"整段删除：油门已经搬到
             侧台台面上的油门台（见 A7 的 throttleQuadrant），墙上再来一条
             就是两台油门，而且它用的仍是"贴图重复"的老做法。
             右舷这块副面板（3 拨杆 + 配平轮）保留 —— 位置与参考图右侧的
             控制盒一致。 */
          if (sx > 0) {
            /* 操纵台：一块副面板 + 3 个拨杆 + 一个配平轮 */
            const cpZ = -0.92, cpY = 0.21;
            add2(plate(sx, cpZ, cpY, 0.22, 0.20, 0.024, matMetal), 'consoleR');
            add2(plate(sx, cpZ, cpY, 0.17, 0.15, 0.030, matDark), 'consoleInsetR');
            /* 拨杆 ×3 */
            for (let i = 0; i < 3; i++) {
              const lz = cpZ - 0.05 + i * 0.05;
              const lever = new THREE.Mesh(new THREE.CylinderGeometry(0.006, 0.009, 0.048, 8), matFrame);
              lever.rotation.z = Math.PI * 0.5;
              lever.rotation.x = -0.35;
              lever.position.set(sx * (wallX(lz) - 0.038), cpY + 0.055, lz);
              add2(lever, 'leverR' + i);
              const ball = new THREE.Mesh(new THREE.SphereGeometry(0.010, 8, 6), matRubber);
              ball.position.set(sx * (wallX(lz) - 0.048), cpY + 0.072, lz);
              add2(ball, 'leverBallR' + i);
            }
            /* 配平轮：环 + 6 根辐条 */
            const wZ = cpZ, wY = 0.115, wR = 0.055;
            const rim = new THREE.Mesh(new THREE.TorusGeometry(wR, 0.008, 8, 24), matFrame);
            rim.rotation.y = Math.PI * 0.5;
            rim.position.set(sx * (wallX(wZ) - 0.030), wY, wZ);
            add2(rim, 'trimWheelR');
            for (let i = 0; i < 6; i++) {
              const a = (i / 6) * TAU;
              const sp = new THREE.Mesh(new THREE.CylinderGeometry(0.0035, 0.0035, wR, 5), matMetal);
              sp.rotation.z = Math.PI * 0.5;
              sp.rotation.y = a;
              sp.position.set(sx * (wallX(wZ) - 0.030),
                wY + Math.cos(a) * wR * 0.5, wZ + Math.sin(a) * wR * 0.5);
              sp.rotation.x = -a;
              add2(sp, 'trimSpokeR' + i);
            }
            const hub = knob(sx, wZ, wY, 0.014, 0.020, matMetal);
            add2(hub, 'trimHubR');
          }

          /* ---------- A5-lite · 线束护套（顺带做，成本极低）----------
             沿侧壁上沿下方走一条橡胶护套 + 3 个卡箍，给"墙面"补上
             一条连续的、有节奏的横向线条。 */
          const hz = -0.90;
          add2(strip(sx, hz, 0.455, 0.42, 0.020, 0.016, matRubber), 'harness' + side);
          for (let i = 0; i < 3; i++) {
            add2(strip(sx, hz - 0.13 + i * 0.13, 0.455, 0.018, 0.028, 0.024, matMetal),
              'harnessClip' + side + i);
          }

          /* ---------- A7 · 侧操纵台（第 108 轮·按参考图重建）----------
             【为什么重做】旧版台面是"一块开关板贴图平铺在 4 段台体上"——
             同一张 1024×256 的贴图重复四次，放大看就是一排排白条，
             用户原话："同一个贴图被重复应用了好几次，完全没有美感"。
             参考图（F-16 座舱）里台面是：**深色哑光铝板 + 成排的实体开关 +
             断路器 + 少量护盖开关 + 台面边缘的金属压条**，开关是立体的。
             所以这里改成"几何开关"：开关帽 / 拨杆 / 断路器各归一个
             InstancedMesh（整舱共 3 个 draw call），不再用任何贴图。
             台体仍沿 z 切 4 段、每段各取 wallX（贴收腰侧壁）。 */
          const CON_TOP = 0.155;
          const CON_Z0 = -0.99, CON_Z1 = 0.32;
          const CON_XIN = 0.345;
          const CON_SEG = 4;
          const segLen = (CON_Z1 - CON_Z0) / CON_SEG;
          /* 【第 125 轮】三个基准面 —— 之前把开关摆在 CON_TOP+0.010，而台面板
             上表面在 CON_TOP+0.014，开关帽只露出 2mm，"一排白点"的根因。
             现在一次算清：
               CON_DECK：台面板上表面（0.169）
               SW_DECK ：抬高的开关嵌板上表面（0.172），所有开关五金都从这里起
               IN_X/IN_W：嵌板中心与宽度 —— 旧嵌板 0.245 宽从 x=0.3325 起，
                          比台面内沿（0.349）还往里伸 16mm；现在收到 0.348…0.576。 */
          const CON_DECK = CON_TOP + 0.014;
          const IN_X = 0.462, IN_W = 0.228;
          const SW_DECK = CON_DECK + 0.003;
          for (let i = 0; i < CON_SEG; i++) {
            const c0 = CON_Z0 + segLen * i;
            const cz = c0 + segLen * 0.5;
            const xOut = wallX(cz) - 0.012;
            const wX = xOut - CON_XIN;
            if (wX <= 0.04) continue;
            /* 台体：从地板立到台面 */
            const body = new THREE.Mesh(
              new THREE.BoxGeometry(wX, CON_TOP + 0.035, segLen - 0.004), matInner);
            body.position.set(sx * (CON_XIN + wX * 0.5), (CON_TOP - 0.035) * 0.5, cz);
            add2(body, 'sideConsole' + side + i);
            /* 台面板：深色哑光铝板（不是贴图），比台体亮一档 */
            const top = new THREE.Mesh(
              new THREE.BoxGeometry(wX - 0.008, 0.014, segLen - 0.012), matPanelPlate);
            top.position.set(sx * (CON_XIN + wX * 0.5), CON_TOP + 0.007, cz);
            add2(top, 'sideConsoleTop' + side + i);
            /* 外侧金属压条：一条细亮边，把"一整块深色"收出口 */
            const trim = new THREE.Mesh(
              new THREE.BoxGeometry(0.010, 0.012, segLen - 0.012), matMetal);
            /* 【第 125 轮】台面板外沿两颗沉头螺钉（每段 2 颗） */
            for (const dz of [-1, 1]) {
              ckPut('ckScrews', 'sph', matHw, sx * (xOut - 0.034), CON_DECK - 0.0004,
                cz + dz * (segLen * 0.5 - 0.030), 0.0030, 0.0022, 0.0030);
            }
            trim.position.set(sx * (xOut - 0.011), CON_TOP + 0.010, cz);
            add2(trim, 'conTrim' + side + i);
            /* 【第 125 轮】内侧 45° 倒角压条：把"切开的方块"收成有倒角的台沿 */
            ckPut('ckSteel', 'box', matMetal, sx * (CON_XIN + 0.0045), CON_TOP + 0.013, cz,
              0.0086, 0.0086, segLen - 0.020, 0, 0, Math.PI * 0.25);
            /* 每段台面之间的缝：一条更深的凹槽（真机是一块块拼的） */
            if (i > 0) {
              const seam = new THREE.Mesh(
                new THREE.BoxGeometry(wX - 0.020, 0.004, 0.006), matDark);
              seam.position.set(sx * (CON_XIN + wX * 0.5), CON_TOP + 0.016, c0 - 0.002);
              add2(seam, 'conSeam' + side + i);
            }
          }

          /* ---- 凸起嵌板 ×2 + 金属压框 + 四角沉头螺钉（第 125 轮）----
             旧嵌板被压在台面板里面（顶面 0.1605 < 台面 0.169）；现在抬到
             SW_DECK 上，四周加一圈高出 2mm 的金属压框，四角各一颗螺钉。 */
          const ckInsetPanel = function (cz, len, name) {
            add2(new THREE.Mesh(
              new THREE.BoxGeometry(IN_W, 0.003, len), matDark)
              .translateX(sx * IN_X).translateY(SW_DECK - 0.0015).translateZ(cz), name);
            for (const dx of [-1, 1]) {
              ckPut('ckSteel', 'box', matMetal,
                sx * IN_X + dx * (IN_W * 0.5 + 0.003), SW_DECK - 0.0012, cz,
                0.0065, 0.0048, len + 0.013);
            }
            for (const dz of [-1, 1]) {
              ckPut('ckSteel', 'box', matMetal,
                sx * IN_X, SW_DECK - 0.0012, cz + dz * (len * 0.5 + 0.003),
                IN_W + 0.013, 0.0048, 0.0065);
            }
            for (const dx of [-1, 1]) for (const dz of [-1, 1]) {
              ckPut('ckScrews', 'sph', matHw,
                sx * IN_X + dx * (IN_W * 0.5 - 0.008), SW_DECK - 0.0004,
                cz + dz * (len * 0.5 - 0.008), 0.0028, 0.0022, 0.0028);
            }
          };
          ckInsetPanel(-0.765, 0.415, 'conInsetPanel' + side);
          ckInsetPanel(0.126, 0.385, 'conBreakerPanel' + side);

          /* ---- 开关阵列（几何）----
             两排开关 × 6 + 两排断路器 × 6：x 固定两条线，沿 z 排布。
             每个开关带自己的 tilt（相邻位置上下交替）与 big（大拨杆）标志，
             最后统一在 flushSwitchGeometry 里变成：六角锁母 / 衬套 / 倾斜拨杆。 */
          for (let r = 0; r < 2; r++) {
            for (let k = 0; k < 6; k++) {
              const cz = -0.945 + k * 0.073;
              const cx = sx * (0.404 + r * 0.104);
              const big = ((k + r) % 3 === 0);
              const tilt = (((k + r * 2) % 2) ? -1 : 1) * (big ? 0.50 : 0.40);
              swCaps.push({ x: cx, y: SW_DECK, z: cz, tilt: tilt, big: big });
              /* 每三个开关里有一个是加大拨杆（真机不会排成同一种）；
                 左右台各挑两个护盖开关：左红（武器/应急），右黄（燃油/发动机） */
              if (big) swLevers.push({ x: cx, y: SW_DECK, z: cz, tilt: tilt });
              if (r === 0 && (k === 1 || k === 4)) {
                if (sx < 0) swRedCaps.push({ x: cx, y: SW_DECK, z: cz });
                else swYellowCaps.push({ x: cx, y: SW_DECK, z: cz });
              }
            }
          }
          for (let r = 0; r < 2; r++) {
            for (let k = 0; k < 6; k++) {
              swBreakers.push({
                x: sx * (0.404 + r * 0.104),
                y: SW_DECK,
                z: -0.055 + k * 0.061
              });
            }
          }

          /* ---- 铭牌 + 带刻度的旋钮（第 125 轮）----
             两排嵌板之间那块空台面（z −0.5575…−0.23）以前什么都没有，
             现在放标题铭牌与两只旋钮：左台 ENG MASTER / FLT CONTROL，
             右台 AVIONICS（右台旋钮靠前，错开 conBoxR）。 */
          const topLabY = CON_DECK + 0.0009;
          if (sx < 0) {
            ckLabelUp(0, sx * IN_X, topLabY, -0.512, 0.21, 0.035);      // ENG MASTER
            ckLabelUp(1, sx * IN_X, topLabY, -0.335, 0.20, 0.0333);     // FLT CONTROL
            ckRotary(sx * 0.404, CON_DECK, -0.405, 0.0165, 0.024, 0.55);
            ckRotary(sx * 0.512, CON_DECK, -0.405, 0.0165, 0.024, -0.75);
          } else {
            ckLabelUp(2, sx * IN_X, topLabY, -0.512, 0.21, 0.035);      // AVIONICS
            ckRotary(sx * 0.404, CON_DECK, -0.452, 0.0150, 0.022, -0.35);
            ckRotary(sx * 0.512, CON_DECK, -0.452, 0.0150, 0.022, 0.80);
          }
          /* 断路器面板后缘的标题（最后一行 z=0.250 + 半径 0.012 → 标题放 0.288） */
          ckLabelUp(47, sx * IN_X, SW_DECK + 0.0009, 0.288, 0.20, 0.0333);
          /* 三枚并排的指示灯（标题条外侧的台面空位）：左台绿/琥珀/绿，右台绿/琥珀/琥珀 */
          if (sx < 0) {
            ckLamp(-0.600, CON_DECK, -0.512, 'g');
            ckLamp(-0.636, CON_DECK, -0.512, 'a');
            ckLamp(-0.672, CON_DECK, -0.512, 'g');
          } else {
            ckLamp(0.600, CON_DECK, -0.512, 'g');
            ckLamp(0.636, CON_DECK, -0.512, 'a');
            ckLamp(0.672, CON_DECK, -0.512, 'a');
          }

          /* ---- 左右差异（真机的左右完全不同，不是镜像）---- */
          if (sx < 0) {
            /* 左：油门台（quadrant）—— 一块抬高的箱体 + 一根可动拉杆。
               这是参考图里左台最显眼的那个黑疙瘩，也是本作用的"油门"实体。 */
            /* 位置往后挪到「胯侧」（z ≈ −0.10）：真机的油门台在飞行员左手边，
               不是在台面中段。 */
            const qz = -0.10, qx = -(CON_XIN + 0.072);
            const QRY = 0.012;   // 整组抬到台面上表面（旧底座埋进台面板 14mm）
            add2(new THREE.Mesh(new THREE.BoxGeometry(0.125, 0.058, 0.26), matDark)
              .translateX(qx).translateY(CON_TOP + 0.029 + QRY).translateZ(qz), 'throttleQuadrant');
            add2(new THREE.Mesh(new THREE.BoxGeometry(0.026, 0.030, 0.185), matRubber)
              .translateX(qx).translateY(CON_TOP + 0.058 + QRY).translateZ(qz), 'throttleSlot');
            /* 台体顶面的两道金属行程导轨 + 刻度 + 摩擦旋钮（第 125 轮） */
            const qTop = CON_TOP + 0.058 + QRY;
            for (const dx of [-1, 1]) {
              ckPut('ckSteel', 'box', matMetal, qx + dx * 0.036, qTop - 0.001, qz,
                0.0065, 0.020, 0.212);
            }
            ckPut('ckSteel', 'box', matMetal, qx, qTop - 0.001, qz - 0.108, 0.078, 0.020, 0.007);
            ckPut('ckSteel', 'box', matMetal, qx, qTop - 0.001, qz + 0.108, 0.078, 0.020, 0.007);
            for (let t = 0; t < 6; t++) {
              ckPut('ckPaint', 'box', matPaintW, qx + 0.047, qTop + 0.0006, qz - 0.075 + t * 0.030,
                t === 4 ? 0.016 : 0.010, 0.0006, 0.0022);
            }
            ckPut('ckBushings', 'cyl', matHwDark, qx - 0.052, qTop + 0.0016, qz - 0.092,
              0.0135, 0.003, 0.0135);
            ckPut('ckKnobs', 'cyl', matKnob, qx - 0.052, qTop + 0.0115, qz - 0.092,
              0.0105, 0.017, 0.0105, 0, 0.4, 0);
            const lever = new THREE.Group();
            lever.name = 'throttleLever';
            lever.position.set(qx, CON_TOP + 0.052 + QRY, qz + 0.078);
            const rod = new THREE.Mesh(new THREE.CylinderGeometry(0.009, 0.012, 0.125, 8), matMetal);
            rod.position.y = 0.055;
            lever.add(rod);
            const grip = new THREE.Mesh(new THREE.CapsuleGeometry(0.031, 0.058, 4, 10), matRubber);
            grip.position.set(0, 0.130, -0.014);
            lever.add(grip);
            const thumb = new THREE.Mesh(new THREE.BoxGeometry(0.022, 0.018, 0.034), matMetal);
            thumb.position.set(0, 0.132, 0.024);
            lever.add(thumb);
            add2(new THREE.Mesh(new THREE.BoxGeometry(0.030, 0.012, 0.030), matMetal)
              .translateX(qx).translateY(CON_TOP + 0.060 + QRY).translateZ(qz - 0.100),
              'throttleStop');
            lever.rotation.x = -0.55;
            this._throttleLever = lever;
            grp.add(lever);
          } else {
            /* 右：控制盒 + 两个大旋钮（参考图右台那只是"数据链/无线电"盒） */
            const bz = -0.32, bx = (CON_XIN + 0.082);
            const RRY = 0.012;   // 同上：抬到台面上表面
            add2(new THREE.Mesh(new THREE.BoxGeometry(0.128, 0.040, 0.175), matDark)
              .translateX(bx).translateY(CON_TOP + 0.020 + RRY).translateZ(bz), 'conBoxR');
            add2(new THREE.Mesh(new THREE.BoxGeometry(0.104, 0.006, 0.150), matPanelPlate)
              .translateX(bx).translateY(CON_TOP + 0.042 + RRY).translateZ(bz), 'conBoxFaceR');
            const faceTop = CON_TOP + 0.045 + RRY;
            for (const dx of [-1, 1]) for (const dz of [-1, 1]) {
              ckPut('ckScrews', 'sph', matHw, bx + dx * 0.046, faceTop - 0.0003,
                bz + dz * 0.0685, 0.0024, 0.0019, 0.0024);
            }
            for (let k = 0; k < 2; k++) {
              const kx = bx + (k ? 0.030 : -0.030), kz = bz + 0.045;
              const kn = new THREE.Mesh(new THREE.CylinderGeometry(0.0115, 0.0155, 0.018, 14), matKnob);
              kn.position.set(kx, faceTop + 0.009, kz);
              kn.rotation.y = 0.25 + k * 0.9;
              add2(kn, 'conBoxKnobR' + k);
              ckPut('ckBushings', 'cyl', matHwDark, kx, faceTop + 0.0015, kz, 0.021, 0.003, 0.021);
              const ka = k ? -0.75 : 0.55;
              ckPut('ckPaint', 'box', matPaintW, kx + Math.sin(ka) * 0.005, faceTop + 0.0186,
                kz + Math.cos(ka) * 0.005, 0.0020, 0.0010, 0.009, 0, ka, 0);
              for (let t = -2; t <= 2; t++) {
                const aa = ka + t * 0.46, rr = 0.0165;
                ckPut('ckPaint', 'box', matPaintW, kx + Math.sin(aa) * rr, faceTop + 0.0012,
                  kz + Math.cos(aa) * rr, 0.0015, 0.0007, t === 0 ? 0.0056 : 0.0038, 0, aa, 0);
              }
            }
            ckLabelUp(6, bx, faceTop + 0.0009, bz - 0.049, 0.096, 0.016);   // COMM
            /* 后段一个敞口储物槽（真机右台后面就是放头盔/手套的地方）
               【第 125 轮】旧位置 (x≈0.42, z≈0.23) 正压在断路器面板最后两行上
               （断路器最高到 0.20，储物槽顶 0.197 —— 会从盒顶穿出来），
               现在挪到嵌板外侧那条台面空带 (x≈0.66)，并用金属压条围出槽口。 */
            add2(new THREE.Mesh(new THREE.BoxGeometry(0.100, 0.030, 0.110), matDark)
              .translateX(0.662).translateY(CON_DECK + 0.015).translateZ(0.235),
              'conStowR');
            for (const dz2 of [-1, 1]) {
              ckPut('ckSteel', 'box', matMetal, 0.662, CON_DECK + 0.030, 0.235 + dz2 * 0.052,
                0.104, 0.008, 0.005);
            }
            for (const dx2 of [-1, 1]) {
              ckPut('ckSteel', 'box', matMetal, 0.662 + dx2 * 0.0495, CON_DECK + 0.030, 0.235,
                0.005, 0.008, 0.108);
            }
          }

          /* 【第 108 轮】台面内侧那条青色灯带**删除**：
             它在暗舱里是画面里最亮的一根东西，读起来像霓虹灯管，
             参考图的台面上根本没有这种发光条。台面照明由开关帽的高光承担。 */

          /* 台体内侧的检修板（朝腿的一面）：深色凹面 + 4 颗螺钉 */
          const inset = new THREE.Mesh(
            new THREE.BoxGeometry(0.012, 0.10, 0.52), matDark);
          inset.position.set(sx * (CON_XIN + 0.002), 0.078, -0.62);
          add2(inset, 'conInset' + side);
          for (const dz of [-0.20, 0.20]) {
            for (const dy of [-0.032, 0.032]) {
              const sc = new THREE.Mesh(new THREE.SphereGeometry(0.005, 6, 5), matMetal);
              sc.position.set(sx * (CON_XIN + 0.010), 0.078 + dy, -0.62 + dz);
              add2(sc, 'conScrew' + side);
            }
          }

          /* 前端的抓握把手（进出座舱时扶的那一根） */
          const grab = new THREE.Mesh(new THREE.CylinderGeometry(0.011, 0.011, 0.16, 8), matMetal);
          grab.rotation.x = Math.PI * 0.5;
          grab.position.set(sx * 0.47, CON_TOP + 0.055, -0.90);
          add2(grab, 'conGrab' + side);
          for (const dz of [-0.06, 0.06]) {
            const post = new THREE.Mesh(new THREE.CylinderGeometry(0.008, 0.008, 0.05, 6), matMetal);
            post.position.set(sx * 0.47, CON_TOP + 0.030, -0.90 + dz);
            add2(post, 'conGrabPost' + side);
          }

          /* ---------- A8 · 上沿肩垫 + 侧向小件（第 104 轮）----------
             ① 肩垫：贴着坐圈内侧的一条软包。它是"转头时肩膀会蹭到"的那一条，
                也是把上沿从"一根光管"变成"有软包的结构"的关键；
             ② 右舷：一只地图袋 + 一盏小地图灯；
             ③ 左舷：氧气软管接头 + 一段下垂的软管（自由视角转到侧后方
                最先看到的就是它，是"座舱里有人的痕迹"最便宜的一件道具）。 */
          /* 肩垫：贴在上沿内侧的软包。
             ⚠ 别做成"薄片"（0.03 高 × 0.05 深）：侧看就是墙上浮着两条薄板。
             现在加厚到 0.055×0.075，读起来才是"一条软包"。 */
          for (const sz of [-0.86, -0.50]) {
            add2(strip(sx, sz, 0.478, 0.34, 0.055, 0.075, matRubber),
              'sillPad' + side + (sz > -0.6 ? 'B' : 'A'));
          }
          if (sx > 0) {
            add2(plate(sx, -0.66, 0.36, 0.20, 0.15, 0.035, matInner), 'mapPocketR');
            const lamp = knob(sx, -0.54, 0.415, 0.012, 0.045, matMetal);
            add2(lamp, 'mapLampR');
            add2(knob(sx, -0.54, 0.415, 0.006, 0.049, matTrim), 'mapLampLensR');
          } else {
            add2(knob(sx, -0.70, 0.34, 0.020, 0.040, matMetal), 'oxyPortL');
            /* 氧气软管：从接头往下一段（贴墙的短管，不要做成悬空的圆环 ——
               第一版用 TorusGeometry 做了个 3/4 圆，在侧下方视角里读成
               "墙上挂着一只黑色的钩子"，反而更假）。 */
            const hose = new THREE.Mesh(
              new THREE.CylinderGeometry(0.012, 0.012, 0.13, 8), matRubber);
            hose.position.set(sx * (wallX(-0.70) - 0.055), 0.265, -0.70);
            hose.rotation.z = sx * 0.16;
            add2(hose, 'oxyHoseL');
            add2(strip(sx, -0.66, 0.315, 0.05, 0.030, 0.035, matMetal), 'oxyClipL');
          }

          g.add(grp);
        }

        /* ---------- A6 · 脚舱：方向舵踏板（平地板） ----------
           【第 106 轮】地板恢复水平，踏板回到地板上：滑轨 + 两端挡块 + 胶面。
           原来那套"脚跟托 / 支撑臂 / 脚垫"是给下沉地板配的，一并去掉。 */
        for (const sx of [-1, 1]) {
          const px = 0.21 * sx;
          /* 滑轨（踏板下方的一段细长条） */
          const railG = new THREE.Mesh(new THREE.BoxGeometry(0.030, 0.016, 0.34), matMetal);
          railG.position.set(px, 0.008, -1.02);
          railG.name = 'pedalRail' + (sx > 0 ? 'R' : 'L');
          g.add(railG);
          /* 滑轨两端挡块 */
          for (const dz of [-0.17, 0.17]) {
            const stop = new THREE.Mesh(new THREE.BoxGeometry(0.042, 0.030, 0.022), matFrame);
            stop.position.set(px, 0.014, -1.02 + dz);
            stop.name = 'pedalStop' + (sx > 0 ? 'R' : 'L');
            g.add(stop);
          }
          /* 踏板胶面（压在踏板顶面上，加一点橡胶质感） */
          const pad = new THREE.Mesh(new THREE.BoxGeometry(0.115, 0.012, 0.20), matRubber);
          pad.position.set(px, 0.042, -1.04);
          pad.rotation.x = -0.30;
          pad.name = 'pedalPad' + (sx > 0 ? 'R' : 'L');
          g.add(pad);
        }
        /* ---------- 中央操纵台（pedestal）----------
           【第 106 轮·按真机重做】真机的中央台是两腿之间一个**长方体台**：
           从地板立到坐垫略低的高度，前面接仪表台、后面收到座椅前缘，
           顶面是一整块开关面板，驾驶杆从台面的后端长出来。
           旧版（第 104 轮）把它做成了"从 −0.30 立到 +0.06"的深井台 ——
           那是为了配合下沉地板，地板改平之后它必须重做。
           ⚠ 前端停在 z = −1.16：仪表板平面最低点在 z = −1.171，
             再往前就会从面板背面穿出去。 */
        const PED_TOP = 0.135, PED_W = 0.30;
        const PED_DECK = PED_TOP + 0.016;      // 台面板上表面 0.151（开关新基准）
        const ped = new THREE.Mesh(new THREE.BoxGeometry(PED_W, 0.175, 0.76), matInner);
        ped.position.set(0, PED_TOP - 0.0875, -0.78);   // 从 −0.035 立到 0.135
        ped.name = 'centerPedestal';
        g.add(ped);
        /* 台面板：深色哑光铝（第 108 轮：不再铺开关板贴图 —— 那是"同一张图
           重复用"的另一处；开关全部改成几何件，见下面 push 进 swCaps 的那批） */
        const pedDeck = new THREE.Mesh(
          new THREE.BoxGeometry(PED_W - 0.014, 0.016, 0.72), matPanelPlate);
        pedDeck.position.set(0, PED_TOP + 0.008, -0.78);
        pedDeck.name = 'centerDeck';
        g.add(pedDeck);
        /* 两条边条：给台面收口（没有它，台面读起来就是一块切开的方块） */
        for (const sx of [-1, 1]) {
          const edge = new THREE.Mesh(
            new THREE.BoxGeometry(0.012, 0.010, 0.72), matMetal);
          edge.position.set(sx * (PED_W * 0.5 - 0.006), PED_TOP + 0.019, -0.78);
          edge.name = 'centerEdge' + (sx > 0 ? 'R' : 'L');
          g.add(edge);
        }
        /* 台面上的旋钮：后排 3 只主旋钮 + 前排 2 只小旋钮。
           【第 125 轮】旧版是两根裸露的圆柱（8 边）；现在换成 12/14 边带锥度的
           旋钮体，并在台面上补底盘、白漆指针与刻度 —— 位置仍按 probe 认的名字。 */
        for (let i = 0; i < 3; i++) {
          const kx = -0.075 + i * 0.075, kz = -0.52;
          const kb = new THREE.Mesh(new THREE.CylinderGeometry(0.0105, 0.0138, 0.022, 14), matKnob);
          kb.position.set(kx, PED_DECK + 0.011, kz);
          kb.rotation.y = 0.5 + i * 1.1;
          kb.name = 'centerKnob' + i;
          g.add(kb);
          ckPut('ckBushings', 'cyl', matHwDark, kx, PED_DECK + 0.0015, kz, 0.023, 0.003, 0.023);
          const ang = -0.85 + i * 0.62;
          ckPut('ckPaint', 'box', matPaintW, kx + Math.sin(ang) * 0.005, PED_DECK + 0.0226,
            kz + Math.cos(ang) * 0.005, 0.0022, 0.0012, 0.010, 0, ang, 0);
          for (let t2 = -2; t2 <= 2; t2++) {
            const aa = ang + t2 * 0.42, rr = 0.0188;
            ckPut('ckPaint', 'box', matPaintW, kx + Math.sin(aa) * rr, PED_DECK + 0.0034,
              kz + Math.cos(aa) * rr, 0.0016, 0.0007, t2 === 0 ? 0.0062 : 0.0042, 0, aa, 0);
          }
        }
        for (let i = 0; i < 2; i++) {
          const kx = -0.038 + i * 0.076, kz = -0.98;
          const kb = new THREE.Mesh(new THREE.CylinderGeometry(0.0095, 0.0118, 0.020, 12), matHwDark);
          kb.position.set(kx, PED_DECK + 0.010, kz);
          kb.name = 'centerKnobB' + i;
          g.add(kb);
          ckPut('ckBushings', 'cyl', matHwDark, kx, PED_DECK + 0.0014, kz, 0.018, 0.0028, 0.018);
          ckPut('ckPaint', 'box', matPaintW, kx + Math.sin(i ? 0.7 : -0.5) * 0.0045,
            PED_DECK + 0.0206, kz + Math.cos(i ? 0.7 : -0.5) * 0.0045,
            0.0018, 0.0010, 0.0085, 0, i ? 0.7 : -0.5, 0);
        }
        /* 中央台两侧各一排开关（几何件，与侧台共用实例化缓冲）：
           每列 4 只，k=1/3 是大拨杆；k=0/2 的开关外再套一只 U 形护框。 */
        for (let r = 0; r < 2; r++) {
          for (let k = 0; k < 4; k++) {
            const cx = r ? 0.098 : -0.098;
            const cz = -0.90 + k * 0.085;
            const big = (k === 1 || k === 3);
            const tilt = (((k + r) % 2) ? -1 : 1) * (big ? 0.50 : 0.40);
            swCaps.push({ x: cx, y: PED_DECK, z: cz, tilt: tilt, big: big });
            if (big) swLevers.push({ x: cx, y: PED_DECK, z: cz, tilt: tilt });
            if (k === 0 || k === 2) {
              ckPut('ckGuardArches', 'arch', matHw, cx, PED_DECK, cz, 0.0205, 0.0205, 0.0205);
            }
          }
        }
        /* 中央台铭牌：前缘标题、两列开关之间的功能条、旋钮条、后缘，以及
           朝飞行员的竖直数据铭牌（"F-16C BLOCK 52"）。 */
        const pedLabY = PED_DECK + 0.0009;
        ckLabelUp(1, 0, pedLabY, -1.072, 0.21, 0.035);             // FLT CONTROL
        ckLabelUp(16, 0, pedLabY, -1.018, 0.15, 0.025);            // HYD PRESS
        ckLabelUp(20, 0, pedLabY, -0.858, 0.142, 0.02367);         // ENG FEED
        ckLabelUp(5, 0, pedLabY, -0.695, 0.142, 0.02367);          // TRIM
        ckLabelUp(8, 0, pedLabY, -0.462, 0.16, 0.02667);           // LIGHTING
        ckLabelBack(63, 0, 0.092, -0.4192, 0.19, 0.0317);          // F-16C  BLOCK 52
        /* 前缘三枚小灯（绿 / 绿 / 琥珀） */
        ckLamp(-0.040, PED_DECK, -1.112, 'g');
        ckLamp(0.000, PED_DECK, -1.112, 'g');
        ckLamp(0.040, PED_DECK, -1.112, 'a');
        /* ---------- 几何开关统一实例化 ----------
           【第 125 轮重写】第 108 轮那批"白色小方块"换成真五金：
             consoleSwitchBases  六角锁母（原用名）
             ckSwitchBushings    圆衬套
             consoleSwitches     倾斜拨杆本体（CapsuleGeometry，交替上下）
             ckSwitchTips        小拨杆的球头
             consoleLevers       大拨杆杆端的滚花帽
             consoleRedSwitches / ckYellowGuards  红色 / 黄色掀盖护盖
             consoleBreakers + ckBreakerNuts/Bands/Caps  断路器 + 锁环 + 色带 + 顶帽
           全部从一个基准面（c.y = 台面）长出来。 */
        (function flushSwitchGeometry() {
          const m4 = new THREE.Matrix4();
          const q = new THREE.Quaternion();
          const eu = new THREE.Euler();
          const p = new THREE.Vector3();
          const s1 = new THREE.Vector3(1, 1, 1);
          const sTmp = new THREE.Vector3(1, 1, 1);
          if (swCaps.length) {
            /* ① 六角锁母：贴在嵌板上的六边形柱体（名称沿用 consoleSwitchBases） */
            const bases = new THREE.InstancedMesh(
              new THREE.CylinderGeometry(0.0116, 0.0124, 0.0046, 6), matHw, swCaps.length);
            for (let i = 0; i < swCaps.length; i++) {
              const c = swCaps[i];
              p.set(c.x, c.y + 0.0023, c.z); q.identity();
              m4.compose(p, q, s1);
              bases.setMatrixAt(i, m4);
            }
            bases.name = 'consoleSwitchBases';
            bases.instanceMatrix.needsUpdate = true;
            g.add(bases);
            /* ② 圆衬套：深色钢，高出锁母 3mm */
            const bush = new THREE.InstancedMesh(
              new THREE.CylinderGeometry(0.0062, 0.0076, 0.007, 12), matHwDark, swCaps.length);
            for (let i = 0; i < swCaps.length; i++) {
              const c = swCaps[i];
              p.set(c.x, c.y + 0.0046, c.z); q.identity();
              m4.compose(p, q, s1);
              bush.setMatrixAt(i, m4);
            }
            bush.name = 'ckSwitchBushings';
            bush.instanceMatrix.needsUpdate = true;
            g.add(bush);
            /* ③ 拨杆：CapsuleGeometry(1,1,..) 总高 3 个单位；sy = 总长/3，sx=sz=半径。
               杆根从台面 +3.5mm 处起，绕 X 倾 ±0.4~0.5 rad（相邻位置上下交替）。 */
            const leverGeo = new THREE.CapsuleGeometry(1, 1, 3, 8);
            const levers = new THREE.InstancedMesh(leverGeo, matCaps, swCaps.length);
            const tips = [];
            for (let i = 0; i < swCaps.length; i++) {
              const c = swCaps[i];
              const a = c.tilt || 0.42;
              const rad = c.big ? 0.0030 : 0.0021;
              const total = c.big ? 0.031 : 0.0205;
              const py = c.y + 0.0035;
              p.set(c.x, py + Math.cos(a) * total * 0.5, c.z + Math.sin(a) * total * 0.5);
              eu.set(a, 0, 0); q.setFromEuler(eu);
              sTmp.set(rad, total / 3, rad);
              m4.compose(p, q, sTmp);
              levers.setMatrixAt(i, m4);
              if (!c.big) {
                tips.push([c.x, py + Math.cos(a) * (total - 0.0025),
                  c.z + Math.sin(a) * (total - 0.0025)]);
              }
            }
            levers.name = 'consoleSwitches';
            levers.instanceMatrix.needsUpdate = true;
            g.add(levers);
            /* ④ 小拨杆的球头 */
            if (tips.length) {
              const tipMesh = new THREE.InstancedMesh(
                new THREE.SphereGeometry(1, 10, 8), matCaps, tips.length);
              for (let i = 0; i < tips.length; i++) {
                p.set(tips[i][0], tips[i][1], tips[i][2]); q.identity();
                sTmp.set(0.0042, 0.0042, 0.0042);
                m4.compose(p, q, sTmp);
                tipMesh.setMatrixAt(i, m4);
              }
              tipMesh.name = 'ckSwitchTips';
              tipMesh.instanceMatrix.needsUpdate = true;
              g.add(tipMesh);
            }
          }
          if (swLevers.length) {
            /* 大拨杆杆端的滚花帽（杆本体已在 consoleSwitches 里） */
            const mesh = new THREE.InstancedMesh(
              new THREE.CylinderGeometry(0.0062, 0.0052, 0.0125, 10), matHwDark, swLevers.length);
            for (let i = 0; i < swLevers.length; i++) {
              const c = swLevers[i];
              const a = c.tilt || 0.5;
              const along = 0.0035 + 0.031 * 0.80;
              p.set(c.x, c.y + along * Math.cos(a), c.z + along * Math.sin(a));
              eu.set(a, 0, 0); q.setFromEuler(eu);
              m4.compose(p, q, s1);
              mesh.setMatrixAt(i, m4);
            }
            mesh.name = 'consoleLevers';
            mesh.instanceMatrix.needsUpdate = true;
            g.add(mesh);
          }
          /* ---- 护盖：红（左台）/ 黄（右台）翻盖 —— 铰链在前、尾端掀起 42° ---- */
          const ckGuardFlap = function (list, rm, nm) {
            if (!list.length) return;
            const mesh = new THREE.InstancedMesh(ckGeo.flap, rm, list.length);
            for (let i = 0; i < list.length; i++) {
              const c = list[i];
              p.set(c.x, c.y + 0.004, c.z - 0.022);
              eu.set(-0.74, 0, 0); q.setFromEuler(eu);
              sTmp.set(0.030, 0.005, 0.042);
              m4.compose(p, q, sTmp);
              mesh.setMatrixAt(i, m4);
              ckPut('ckSteel', 'box', matMetal, c.x, c.y + 0.002, c.z - 0.022,
                0.032, 0.004, 0.008);
            }
            mesh.name = nm;
            mesh.instanceMatrix.needsUpdate = true;
            g.add(mesh);
          };
          if (swRedCaps.length) {
            ckGuardFlap(swRedCaps, new THREE.MeshPhongMaterial({
              color: 0xb03026, emissive: 0x1c0705, specular: 0x4a1712, shininess: 38, flatShading: true
            }), 'consoleRedSwitches');
          }
          if (swYellowCaps.length) {
            ckGuardFlap(swYellowCaps, matGuardY, 'ckYellowGuards');
          }
          /* ---- 断路器：六角锁环 + 锥柱体 + 白漆色带 + 顶帽；每 7 只拔出一只 ---- */
          if (swBreakers.length) {
            const nut = new THREE.InstancedMesh(
              new THREE.CylinderGeometry(0.0106, 0.0116, 0.0042, 6), matHw, swBreakers.length);
            const body = new THREE.InstancedMesh(
              new THREE.CylinderGeometry(0.0062, 0.0074, 0.022, 10), matRubber, swBreakers.length);
            const band = new THREE.InstancedMesh(
              new THREE.CylinderGeometry(0.0066, 0.0068, 0.0030, 10), matPaintW, swBreakers.length);
            const cap = new THREE.InstancedMesh(
              new THREE.CylinderGeometry(0.0040, 0.0044, 0.0040, 10), matHwDark, swBreakers.length);
            for (let i = 0; i < swBreakers.length; i++) {
              const c = swBreakers[i];
              const pull = (i % 7 === 3) ? 0.0055 : 0;
              p.set(c.x, c.y + 0.0021, c.z); q.identity();
              m4.compose(p, q, s1); nut.setMatrixAt(i, m4);
              p.set(c.x, c.y + 0.014 + pull, c.z);
              m4.compose(p, q, s1); body.setMatrixAt(i, m4);
              p.set(c.x, c.y + 0.019 + pull, c.z);
              m4.compose(p, q, s1); band.setMatrixAt(i, m4);
              p.set(c.x, c.y + 0.0265 + pull, c.z);
              m4.compose(p, q, s1); cap.setMatrixAt(i, m4);
            }
            nut.name = 'ckBreakerNuts'; body.name = 'consoleBreakers';
            band.name = 'ckBreakerBands'; cap.name = 'ckBreakerCaps';
            nut.instanceMatrix.needsUpdate = true;
            body.instanceMatrix.needsUpdate = true;
            band.instanceMatrix.needsUpdate = true;
            cap.instanceMatrix.needsUpdate = true;
            g.add(nut); g.add(body); g.add(band); g.add(cap);
          }
        })();
      }).call(this);

      /* 上沿坐圈：一条**跟着壳体收放走的圆管**，不是直板。
         旧版是用一根等宽 Box 从 z=-1.24 拉到 0.94，而壳体是收腰的，
         直板必然一头扎进墙里、一头浮在半空。这里沿"截面右上沿"采样成
         曲线再放样成管，于是坐圈严格贴在同一条腰线上。 */
      for (const sx of [-1, 1]) {
        const pts = [];
        for (let i = 0; i <= 10; i++) {
          const t = i / 10;
          pts.push(new THREE.Vector3(
            sx * shHW(t), SILL, SH_Z0 + (SH_Z1 - SH_Z0) * t));
        }
        const rail = new THREE.Mesh(
          new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), 40, 0.023, 6, false),
          matRib);
        rail.name = 'cockpitRail';
        g.add(rail);
      }

      /* ---- 座舱后隔板 + 头枕 ----
         隔板用**圆角矩形轮廓**（ShapeGeometry）而不是方板：它是舱内唯一
         一块大面积平板，四个直角最容易被一眼看出"这是盒子"。
         位置仍在 z=1.31，只在后视/回头时才可能进入画面。 */
      const bulkShape = new THREE.Shape();
      (function () {
        const w = 0.82, hTop = 1.45, hBot = -0.10, cr = 0.20;
        bulkShape.moveTo(-w + cr, hTop);
        bulkShape.lineTo(w - cr, hTop);
        bulkShape.quadraticCurveTo(w, hTop, w, hTop - cr);
        bulkShape.lineTo(w, hBot + cr);
        bulkShape.quadraticCurveTo(w, hBot, w - cr, hBot);
        bulkShape.lineTo(-w + cr, hBot);
        bulkShape.quadraticCurveTo(-w, hBot, -w, hBot + cr);
        bulkShape.lineTo(-w, hTop - cr);
        bulkShape.quadraticCurveTo(-w, hTop, -w + cr, hTop);
      })();
      const bulkhead = new THREE.Mesh(new THREE.ShapeGeometry(bulkShape, 8), matInner);
      bulkhead.name = 'cockpitBulkhead';
      bulkhead.position.set(0, 0, 1.31);
      g.add(bulkhead);
      // 头枕
      g.add(box(0.36, 0.22, 0.14, matFrame, [0, 1.06, 1.12]));

      /* ---- 前风挡：【本轮整组删除】 ----
         【明确要求：移除机舱上方的机舱盖结构，就当机舱上方全部都是玻璃】
         旧版这里有 A 柱 ×2 / 前上横梁 / 前上角框 ×2，加上后面的 3 道拱形框
         与 2 道侧纵梁，把气泡舱盖框成了"鸟笼"。现在这些骨架**全部拆掉**，
         头顶只剩一整张连续的气泡玻璃（canopyGlass）与前风挡玻璃
         （windshieldGlass）—— 视线里不再有任何竖在玻璃前的框条。
         保留的只有两样：舱盖坐圈（侧窗下沿，与 SILL 对齐）和玻璃本身。 */

      /* 【本轮删除】旧版"舱盖坐圈"是一根等宽直 Box（z 从 -1.24 拉到 0.94）。
         壳体改成收腰之后，直板必然一头埋进墙里、一头悬在窗外，
         已由上面那条**跟着壳体收放走的圆管坐圈**（cockpitRail）整条取代。 */

      /* ================= 气泡式舱盖（本轮：只剩玻璃） =================
         曲面按**椭圆截面**生成：y = rail + (apex − rail)·√(1 − v²)，
         于是任何仰角的光线都会在 3m 内打到它 —— 这正是"玻璃盖子"该有的
         性质。逐点连续的曲面不可能有缝。

         【本轮删除了全部骨架】原版的 3 道拱形框（bowTube）与 2 道侧纵梁
         全部拆掉 —— 按"机舱上方全部都是玻璃"的要求，玻璃之外不留任何
         舱盖结构。前拱也不再需要与"风挡上梁"对齐（那根梁已删），
         apex 曲线的前端顺势降到 1.34，与前风挡玻璃的上沿平顺相接。 */
      const CAN = {
        z0: -1.30,
        z1: 1.26,
        rail: 1.34,   // 侧纵梁高度 = 玻璃的下边界
        apex: [[0, 1.34], [0.10, 1.50], [0.30, 1.62], [0.55, 1.60], [0.80, 1.52], [1, 1.44]],
        half: [[0, 0.50], [0.25, 0.53], [0.60, 0.53], [0.85, 0.50], [1, 0.46]]
      };

      const keyAt = function (keys, u) {
        for (let i = 1; i < keys.length; i++) {
          if (u <= keys[i][0]) {
            const a = keys[i - 1], k = keys[i];
            const t = (u - a[0]) / ((k[0] - a[0]) || 1);
            return a[1] + (k[1] - a[1]) * t;
          }
        }
        return keys[keys.length - 1][1];
      };

      // v ∈ [-1, 1]：-1 = 左纵梁，0 = 拱顶，+1 = 右纵梁
      const canopyPoint = function (u, v) {
        const z = CAN.z0 + (CAN.z1 - CAN.z0) * u;
        const ya = keyAt(CAN.apex, u);
        const hw = keyAt(CAN.half, u);
        const y = CAN.rail + (ya - CAN.rail) * Math.sqrt(Math.max(0, 1 - v * v));
        return [hw * v, y, z];
      };

      // 参数化网格（索引化，法线由 computeVertexNormals 求）
      const sheet = function (uSeg, vSeg, fn, mat) {
        const pos = [], idx = [];
        for (let i = 0; i <= uSeg; i++) {
          for (let j = 0; j <= vSeg; j++) {
            const p = fn(i / uSeg, -1 + (2 * j) / vSeg);
            pos.push(p[0], p[1], p[2]);
          }
        }
        const row = vSeg + 1;
        for (let i = 0; i < uSeg; i++) {
          for (let j = 0; j < vSeg; j++) {
            const a = i * row + j, b = a + 1, c = a + row, d = c + 1;
            idx.push(a, c, b, b, c, d);
          }
        }
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
        geo.setIndex(idx);
        geo.computeVertexNormals();
        return new THREE.Mesh(geo, mat);
      };

      /* 【第 78 轮 · 移除】这里原来挂着一张 14×12 的椭圆截面"气泡玻璃"
         （canopyGlass，opacity 0.06）。它在玩家眼里就是"头顶一块半透明的板"：
           · 分段太少（14×12），边缘是折线，看着像平面而不是弧面；
           · 透明度是**常数** 0.06，没有菲涅尔、没有高光、没有厚度感，
             所以它不"像玻璃"，只像一层灰；
           · 双重副作用：它挡在相机前，会把上方的天空整体压暗一档。
         已按用户要求移除。canopyPoint / CAN 曲线**保留**（那是舱盖的真实
         外形数据，将来做正式舱盖玻璃时直接用），只是暂时不往场景里加网格。 */
      /* 【第 81 轮 · 整块删除】舱盖玻璃试了三版，用户判定"不要" —— 全部拆掉：
           · 第 78 轮：14×12 的薄片（常数 6% 不透明度）⇒ 像一块灰板；
           · 第 79 轮：44×30 弧面 + 菲涅尔 + 高光 ⇒ 仍是"头顶一块弧板"；
           · 第 80 轮：从舱壁到舱壁的整片罩 + 天空反射 ⇒ 依然多一层膜。
         结论：在"不用环境贴图 / 不做屏幕空间反射"的约束下（file:// 零资源），
         真正像玻璃的观感做不出来，硬做只会挡视线。**按用户要求整体移除**，
         连同 `setWetness`（水珠）一起撤掉 —— 没有玻璃就不该有水珠。
         `CAN` / `canopyPoint` 曲线保留：那是舱盖的真实外形数据，
         将来若改用环境贴图（或导入烘焙的反射贴图），可以直接拿来重建。 */

      /* 【27 轮删除】拱形框（bowTube）与侧纵梁（canopyRail）——
         机舱上方只留玻璃。canopyPoint 保留供舱盖曲线取形。
         【31 轮】唯一重新引入的骨架是下方那条 180° 接合金属拱（canopyArch）。 */

      /* 【本轮删除】左右膝板（侧控制台）与其开关板。
         它们存在的唯一理由是"把仪表台左右两侧那条直通的缝堵住"——
         而那条缝正是旧版"地板 + 两块竖板"拼不拢留下的。现在舱体是一张
         连续内壳，侧壁与地板之间连一条折角都没有，缝从根上不存在了；
         再留着这两块直板，反而会一头扎进收腰的墙里、一头浮在墙内，
         变成新的穿模。 */

      /* ---- 前风挡玻璃【30 轮删除】----
         旧版这块 1.06×0.80 的斜面是专门"制造真实反光感"的：matGlass 一改，
         它的反射亮斑就是视线里最扎眼的"玻璃痕迹"。按本轮要求整块删除；
         座舱盖与前挡的衔接改由下面的**半圆金属条**（canopyArch）承担。 */

      /* ---- 舱盖-风挡接合金属条（30 轮二版：**180° 全舱半圆拱**）----
         【明确要求】从座舱**左挡板**出发、绕过 HUD 上方、到**右挡板**
         收尾的一道 180° 半圆弧 —— 上一版的小椭圆拱（只罩舱盖前唇）
         悬在半空，已废。
         【几何】直接用 TorusGeometry 的上半圆（arc=π）：
           · 圆心 (0, SILL, ARCH_Z)：两脚精确落在左右舱壁的上沿
             （SILL = 0.54 正是侧挡板顶边的高度）；
           · 半径 0.68：该站位（z −1.10）舱壁半宽 ≈ 0.669，两脚各埋进
             壁内约 1cm —— 视觉上"从挡板里长出来"，不悬空；
           · 拱顶 y = 0.54 + 0.68 = 1.22，低于舱盖玻璃下沿
             （CAN.rail = 1.34）12cm —— 不穿盖；
           · 绕过 HUD：在 HUD 玻璃顶缘的高度（y 0.98）拱身位于
             x ±0.52，而玻璃半宽只有 0.24 —— 中央视野完全让开；
           · 站位 ARCH_Z = −1.10：在飞行员与 HUD 玻璃（−1.22）之间，
             正好是"前挡与舱盖交界"该在的位置。 */
      const ARCH_Z = -1.10;
      const arch = new THREE.Mesh(
        new THREE.TorusGeometry(0.68, 0.024, 10, 48, Math.PI), matFrame);
      arch.name = 'canopyArch';
      arch.position.set(0, SILL, ARCH_Z);
      g.add(arch);
      /* ---- 拱框铆钉（第 117 轮）----
         座舱拱框原来是一根光溜的圆管。真机的框缘是一排铆钉/螺钉 ——
         沿拱每 9° 一颗，半径略大于管面（0.68 + 0.024），
         用 InstancedMesh 一次画完（1 个 draw call，不堆 21 个 Mesh）。 */
      {
        const nR = 21;
        const riv = new THREE.InstancedMesh(
          new THREE.SphereGeometry(0.0085, 6, 5), matMetal, nR);
        const m4 = new THREE.Matrix4(), q = new THREE.Quaternion();
        const pv = new THREE.Vector3(), s1 = new THREE.Vector3(1, 1, 1);
        for (let i = 0; i < nR; i++) {
          const th = (i / (nR - 1)) * Math.PI;
          pv.set(Math.cos(th) * 0.704, SILL + Math.sin(th) * 0.704, ARCH_Z);
          m4.compose(pv, q, s1);
          riv.setMatrixAt(i, m4);
        }
        riv.name = 'canopyArchRivets';
        riv.instanceMatrix.needsUpdate = true;
        g.add(riv);
      }

      /* ---- 主仪表板：实时画面 ----
         尺寸与位置沿用上一轮的结论（整块上移 0.08 后底边视线俯角 34.0°，
         已让开"地板前缘"与"方向舵踏板"两个遮挡锥）。 */
      this._panelCanvas = document.createElement('canvas');
      this._panelCanvas.width = this._panelW;
      this._panelCanvas.height = this._panelH;
      this._panelCtx = this._panelCanvas.getContext('2d');
      this._instState = {
        time: 0, kmh: 0, maxKmh: 520, alt: 0, agl: 0, vs: 0,
        /* gLoad：**带符号**的 G 读数（+ = 正 G 压座椅，− = 负 G 吊安全带）。
           仪表盘要画出方向，所以这里传符号值而不是 Player.gLoad（那个是模长）。 */
        gLoad: 1,
        throttle: 0, burner: false, heat: 0, overheat: false,
        missiles: 0, missileMax: CFG.player.missile.count,
        flares: 0, flareMax: CFG.player.flare.max,
        health: 1,
        energy: 1, wave: 0, kills: 0, score: 0,
        master: false, missileWarn: false, stall: false, hullWarn: false,
        radarRange: 4200, radarDots: 1, contactCount: 0,
        /* 水平仪用的姿态角（弧度）：抬头为正、右滚为正 —— 与 11-hud.js 的
           _drawAttitude 同号，见 drawLevelIndicator 的注释。 */
        pitch: 0, bank: 0,
        enemyCount: 0, allyCount: 0, missileCount: 0, contacts: this._contacts
      };
      this._panelTex = new THREE.CanvasTexture(this._panelCanvas);
      this._panelTex.wrapS = this._panelTex.wrapT = THREE.ClampToEdgeWrapping;
      this._panelTex.minFilter = THREE.LinearMipmapLinearFilter;
      this._panelTex.generateMipmaps = true;
      if ('colorSpace' in this._panelTex && THREE.NoColorSpace) {
        this._panelTex.colorSpace = THREE.NoColorSpace;
      }
      /* 【本轮·夜间灯火】仪表盘必须**自己发光**。
         做法是把同一张 canvas 再挂一次当 emissiveMap：白天 intensity 0.34
         （保住 Phong 的高光手感、又不会发灰），夜里拉到 1.0 —— 此时外部
         环境光只剩 0.165，屏幕就是画面上唯一亮的东西，正是真实夜航的样子。
         颜色与纹理是同一份，所以"亮"的是**读数本身**，不是整块面板泛白。 */
      const matPanelDyn = new THREE.MeshPhongMaterial({
        map: this._panelTex, specular: 0x181c20, shininess: 26,
        emissive: 0xffffff, emissiveMap: this._panelTex,
        emissiveIntensity: (CFG.mode && CFG.mode.cockpitEmissive)
          ? CFG.mode.cockpitEmissive.day : 0.34
      });
      this._matPanelDyn = matPanelDyn;
      AC.MFD.panel(this._panelCtx, this._panelW, this._panelH, this._instState);

      /* ---- 主仪表台：**整台正对眼位** ----
         【明确要求】仪表台应当正面朝向摄像机；内容一个像素都不能被遮挡。

         【旧版的错在哪】旧面板 rotation.x = +0.25 —— 这个角度的法线是
         (0, −0.247, +0.969)，也就是"朝下、朝后"，正对着飞行员的**膝盖**。
         与"面板→眼位"的方向 (0, 0.426, 0.905) 相差 39.5°，等于整块仪表被
         纵向压扁了 23% —— 画成圆形的空速表/高度表在屏幕上成了扁椭圆，
         这正是"倾斜角度不对"的观感来源。

         【现在怎么定角度】把面板平面直接摆成**垂直于"面板→眼位"这条射线**：
         rotation.x = −atan2(dy, dz)，于是面板法线严格指向眼位，纵向不再
         有任何透视压缩，表盘回到正圆。

         【尺寸为什么略小、位置为什么后移】面板正对眼位之后，它的上下边缘
         在屏幕上的俯角变成"中心俯角 ± 半张角"，不再像斜置时那样被压扁。
         要让整块面板同时满足：
           上边 ≥ 眼位到 HUD 底座前下角的那条射线（否则底座会压住告警灯行）
           下边 ≤ 35°（否则驾驶杆握把会切进最下一行读数，且画面下缘会切掉底边）
         就只能把面板的**张角**收到 21°：0.479 高、1.234 宽，中心后移到
         z=−1.28。宽高比 1.234:0.479 = 2.58，与 1024×400 的画布一致 ——
         表盘因此是正圆，读数反而比旧版更清楚（旧版被压扁 23%）。 */
      const EYE = { y: 0.86, z: -0.10 };          // 与 CFG.player.camera.offset 一致
      const DASH_C = new THREE.Vector3(0, 0.2546, -1.28);
      const DASH_RX = -Math.atan2(EYE.y - DASH_C.y, EYE.z - DASH_C.z);
      const DASH_W = 1.234, DASH_H = 0.479;

      const dash = new THREE.Group();
      dash.name = 'dashUnit';
      dash.position.copy(DASH_C);
      dash.rotation.x = DASH_RX;

      const panel = new THREE.Mesh(new THREE.PlaneGeometry(DASH_W, DASH_H), matPanelDyn);
      panel.name = 'dashPanel';
      panel.position.z = 0.001;
      dash.add(panel);

      /* 台体：面板背后一块略大的机体，给仪表板"厚度"。
         旧版是一张悬空的 Plane，侧面看过去没有厚度，是"四四方方"之外
         第二处明显的假。10cm 进深 + 四周各留 1.8cm 边框，读起来就是
         "仪表盘装在仪表台上"，而不是"贴了一张图"。 */
      dash.add(box(DASH_W + 0.036, DASH_H + 0.021, 0.10, matInner, [0, 0, -0.054]));

      /* 遮光罩：从面板顶边朝飞行员方向伸出的一道窄唇。
         它是"仪表台"三个字里最像真机的零件 —— 真机一定有它，
         而且它必须**朝天平的、正对飞行员**，不是斜着贴在面板上。 */
      dash.add(box(DASH_W + 0.036, 0.024, 0.12, matFrame, [0, DASH_H * 0.5 + 0.012, 0.055]));
      // 遮光罩前沿的青色描边（点亮座舱的关键细节，刻意做细做暗）
      dash.add(box(DASH_W - 0.044, 0.010, 0.016, matTrim, [0, DASH_H * 0.5 + 0.014, 0.116]));

      g.add(dash);

      /* ---- 方向舵踏板（脚舱） ----
         踏板在 z=-1.04，比仪表板平面更靠近眼位，所以它顶面在画面里会先于
         仪表板底边出现。高度压在 0.02（顶面 ≈0.078）：完全落到仪表板底边的
         视线以下，既保住"脚底下有踏板"的舱内感，也不再切读数。
         【第 104 轮】随地板下沉到 −0.30：踏板跟着降到 −0.08（顶面 −0.06），
         与脚舱前壁上的支撑臂、脚跟托连成一套"脚真的踩在这里"的机构。 */
      g.add(box(0.13, 0.04, 0.22, matFrame, [-0.21, -0.08, -1.04], [-0.30, 0, 0]));
      g.add(box(0.13, 0.04, 0.22, matFrame, [0.21, -0.08, -1.04], [-0.30, 0, 0]));

      /* ---- 驾驶杆：**中置 + 短杆** ----
         【位置】x=0：真实战斗机的杆在**两腿之间**（F-15 / F/A-18 / Su-27
         都是中置杆；F-16 那种侧杆是少数派），旧版放在右侧属于侧杆布局，
         与"座舱第一视角"的直觉不符。z 从 -0.72 前伸到 -0.60，落到腿间。
         【长度】刻意只有约 0.41m。这不是偷懒，是几何约束：
         眼位 0.78、仪表板底边视线俯角 34.0°，而画面下缘只到 37°
         （垂直 FOV 74°）—— 杆一旦长到让握把升过 34°，就必然切进仪表板。
         前伸到 0.60 也是同一个道理：同样高的一根杆，越靠近眼睛、
         投影俯角越大，越能"藏"进画面最下缘。于是既留出一截看得见的握把，
         又完全不遮挡仪表板（握把顶 0.429 → 俯角 35.0°，落在 34°~37° 的
         那条可见带里）。 */
      /* ---- 驾驶杆：**中置 + 从中央台面长出来** ----
         【第 106 轮·按真机重做】旧版是"地板上一个方底座 + 一根光杆 + 一颗球"，
         读起来像街机摇杆。真机的中央杆是这样：台面上一圈**橡胶防尘套**
         （波纹锥），杆身很细，握把是一个略向前倾的**手枪式握把** ——
         上面有扳机（机炮）、拇指帽形开关（配平/雷达）、顶端的红色投放按钮。
         【高度约束】握把顶端必须低于"眼位到仪表板底边"的那条视线：
         眼位 0.86、z = −0.60、面板底边俯角 34° ⇒ 允许的最高点约 0.525。
         这里杆顶取 0.135 + 0.30 = 0.435，留了 9 cm 余量。 */
      const stick = new THREE.Group();
      stick.name = 'stick';
      stick.position.copy(this._stickBase);

      /* 防尘套：下粗上细的锥，压在台面上 */
      const boot = new THREE.Mesh(new THREE.CylinderGeometry(0.030, 0.062, 0.075, 12), matRubber);
      boot.position.y = 0.038;
      stick.add(boot);
      /* 【第 125 轮】杆座金属压环（静态件，进 ckSteel 实例批次，不新增 draw call）
         + 防尘套四道波纹（合并成 1 个 Mesh） */
      ckPut('ckSteel', 'cyl', matMetal, 0, 0.155, -0.60, 0.080, 0.008, 0.080);
      (function () {
        const parts = [];
        const ring = [[0.022, 0.0532], [0.036, 0.0472], [0.050, 0.0412], [0.064, 0.0352]];
        for (const rr of ring) {
          const tg = new THREE.TorusGeometry(rr[1], 0.0040, 6, 20);
          tg.rotateX(Math.PI * 0.5); tg.translate(0, rr[0], 0);
          parts.push(tg);
        }
        const m = new THREE.Mesh(ckMerge(parts), matRubber);
        m.name = 'ckStickBellows';
        stick.add(m);
      })();
      /* 杆身 */
      const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.020, 0.16, 10), matFrame);
      stem.position.y = 0.155;
      stick.add(stem);
      /* 握把：略前倾（−Z 是机头，向前倾 12°），用一个组承载细节 */
      const gripG = new THREE.Group();
      gripG.position.y = 0.255;
      gripG.rotation.x = -0.21;
      const grip = new THREE.Mesh(new THREE.BoxGeometry(0.058, 0.135, 0.062), matDark);
      grip.position.y = 0.052;
      gripG.add(grip);
      /* 【第 125 轮】握把前面的四道指槽凸棱（合并成 1 个 Mesh，随握把一起动） */
      (function () {
        const parts = [];
        for (const gy of [0.014, 0.032, 0.050, 0.068]) {
          const cg = new THREE.CapsuleGeometry(0.0058, 0.040, 3, 8);
          cg.rotateZ(Math.PI * 0.5); cg.translate(0, gy, -0.030);
          parts.push(cg);
        }
        const m = new THREE.Mesh(ckMerge(parts), matRubber);
        m.name = 'ckStickGripRidges';
        gripG.add(m);
      })();
      /* 握把顶端：圆头 + 红色投放按钮 */
      const top = new THREE.Mesh(new THREE.SphereGeometry(0.033, 12, 8), matDark);
      top.scale.set(1, 0.72, 1);
      top.position.y = 0.122;
      gripG.add(top);
      const pickle = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.014, 0.012, 10),
        new THREE.MeshBasicMaterial({ color: 0xd8452e }));
      pickle.position.set(0, 0.138, 0.004);
      gripG.add(pickle);
      /* 拇指帽形开关（左上方） */
      const hat = new THREE.Mesh(new THREE.CylinderGeometry(0.013, 0.013, 0.018, 8), matMetal);
      hat.rotation.z = 0.5;
      hat.position.set(-0.028, 0.104, -0.006);
      gripG.add(hat);
      /* 扳机（朝机头的一面）+ 护圈 */
      const trig = new THREE.Mesh(new THREE.BoxGeometry(0.018, 0.030, 0.012), matMetal);
      trig.position.set(0, 0.062, -0.038);
      trig.rotation.x = 0.25;
      gripG.add(trig);
      const guard = new THREE.Mesh(new THREE.TorusGeometry(0.024, 0.004, 6, 12, Math.PI), matFrame);
      guard.position.set(0, 0.052, -0.040);
      guard.rotation.x = Math.PI * 0.5;
      guard.rotation.z = Math.PI;
      gripG.add(guard);
      /* 手掌托（握把下沿的凸缘） */
      const heel = new THREE.Mesh(new THREE.BoxGeometry(0.070, 0.022, 0.052), matFrame);
      heel.position.y = -0.014;
      gripG.add(heel);
      stick.add(gripG);

      g.add(stick);
      this.stick = stick;

      /* ---- 油门杆（左侧）：**第 104 轮删除** ----
         旧版在左腿前方立着一根带球头的杆（x −0.34、z −0.62），
         和中央驾驶杆高度相近、又正好挡在左脚窝里，读起来是"两台操纵杆"。
         真实的油门在左侧台（左舷操纵台）上，就是 sideDecorL 那一组
         throttleRailL / throttleGripL —— 那一条会跟着油门实时滑动，
         信息量比一根静态摆件大得多。所以这里只保留台面上的油门轨。 */

      /* ---- 机头 ----
         【本轮：整组抬高 0.18】
         机头是姿态参照里最直观的一件，但旧版它的顶面一路压在仪表板
         顶边以下（后端顶面 0.27，视线俯角 21° > 仪表台顶边 14.1°），
         所以第一视角里完全看不见。
         抬高 0.18 之后：机头尖端顶面 0.159（俯角 8.2°）、后端顶面 0.45
         （俯角 14.0°，正好被仪表台顶边挡掉），于是**机头脊背整条**
         落在 8.2°~13.3° 这一段可见带里 —— 就是"看得到一点机头"的效果，
         而且它的后断面仍然藏在仪表台后面，看不到那个"切面"。
         （剩下那道 12.7°~14.0° 的窄缝由遮光罩唇口填住。） */
      const nose = this._makeNose(matHull, matFrame);
      g.add(nose);
      /* ---- 翼根（座舱左右下方的一小段，增强"坐在机体里"的感觉） ---- */
      g.add(box(1.5, 0.14, 1.9, matHull, [-1.62, -0.30, -0.30], [0, 0, 0.05]));
      g.add(box(1.5, 0.14, 1.9, matHull, [1.62, -0.30, -0.30], [0, 0, -0.05]));

      /* ---- 中控台（舱内布局优化）----
         两膝之间、驾驶杆之前的一只窄台，顶面铺开关板贴图。
         【本轮压低 + 后移】旧版顶面前缘俯角只有 27.4°，正好压住
         仪表板 27.4°~34.0° 的底段（第 3 段读数行）。现在顶面压在 0.10、
         前缘 z=-1.05 → 俯角 35.6°，落回仪表板底边（34.0°）之下，
         只补足"仪表台下缘到地板"的空档，一个仪表像素都不挡。 */
      g.add(box(0.34, 0.11, 0.52, matInner, [0, 0.045, -0.79]));
      g.add(box(0.26, 0.015, 0.40, matSwitch, [0, 0.107, -0.75]));

      /* ---- HUD：组合玻璃 + 底座 ----
         【29 轮在 28 轮基础上的四条微调】
           ① 镀膜**泛绿可见**：color 0xa9f2c4 → **0x7ef0a2**、
              opacity 0.11 → **0.20** —— 一眼看出"这块玻璃是绿的"；
           ② 顶部圆角 → **平直切角**：切角起点 = 侧边框顶端（侧梁收头处），
              终点向玻璃中央收进 HUD_CH=0.075，顶边完整保留在原高度 GHH；
           ③ 边框**只留两侧竖梁**：顶梁与两段圆角弧全部删除 ——
              真机组合玻璃的"边框"其实只有两侧的压条；
           ④ 2D 层那圈绿色描边框删除（见 11-hud.js _drawGlassFrame），
              显示边界还在（裁剪路径不变），只是不再画线。
         【位置 / 倾角 / 底座 / 遮挡约束沿用 28 轮】玻璃中心 (0, 0.780, −1.22)、
         向飞行员倾 20°（HUD_TILT=+0.349）、底座 + 安装柱坐在遮光罩里，
         仪表台一个像素都不挡。 */
      /* 【本轮·布局重排】玻璃**上移 0.115**（0.780 → 0.895）。
         现实里的 HUD 组合玻璃是"悬在视线正前方偏上"的一块，
         左右两侧不该再挂仪表 —— 那既挡侧向视野，也不像真机。
         上移之后玻璃下缘从 0.5925 抬到 0.707，让出 0.49~0.70 这一条
         完整的安装带，水平仪与 NAV 屏从左右**搬到玻璃正下方**，
         中央只留一根细安装柱（见下面 hudUnit 的组装）。
         玻璃本身的尺寸不动：HUD 的可读面积一分都不减。 */
      const HUD_W = 0.48, HUD_H = 0.40, HUD_CH = 0.075;
      const HUD_TILT = 0.349;                      // ≈20°：顶缘向飞行员倾
      /* 【本轮·后移】CZ −1.22 → −1.275：玻璃往机头方向退了 5.5cm。
         原来它几乎贴在眼位正前方，读起来是"挂在脸上的一块板"；
         退到二层台上方之后才像"从仪表台里升起来"。
         复核过的两条约束：
           · 下缘 (0, 0.684, −1.343) 仍落在台体顶框的局部范围内
             （局部 y 0.0708 ∈ [0.056, 0.080]）⇒ 玻璃还是插在台里的；
           · 相机到玻璃 1.17m → 1.23m，角尺寸缩小 ~4.5%，
             HUD 的显示区由 getHudGlassRect 实时反投影，会自动跟着缩。 */
      const HUD_CY = 0.872, HUD_CZ = -1.275;       // 玻璃中心（眼位 0.86 之上一掌高）
      const GHW = HUD_W * 0.5, GHH = HUD_H * 0.5;

      const matHudGlass = new THREE.MeshPhongMaterial({
        color: 0x7ef0a2, specular: 0xccffdd, shininess: 140,
        transparent: true, opacity: 0.20, side: THREE.DoubleSide, depthWrite: false
      });

      /* 玻璃轮廓：矩形 + 顶部两个**平直切角**（底部保持直角）。
         从左下角起、顺时针绕一圈：底边 → 右侧 → 右上切角 → 顶边 →
         左上切角 → 左侧。 */
      const glassShape = new THREE.Shape();
      glassShape.moveTo(-GHW, -GHH);
      glassShape.lineTo(GHW, -GHH);
      glassShape.lineTo(GHW, GHH - HUD_CH);
      glassShape.lineTo(GHW - HUD_CH, GHH);
      glassShape.lineTo(-GHW + HUD_CH, GHH);
      glassShape.lineTo(-GHW, GHH - HUD_CH);
      glassShape.lineTo(-GHW, -GHH);

      const hudUnit = new THREE.Group();
      hudUnit.name = 'hudUnit';
      /* 【本轮·玻璃直接插进二层台】檐板与中央安装柱一并作废 ——
         玻璃下缘（0.684）比二层台顶（0.694）低 1cm，等于**插在台体里**，
         从任何角度看都是一块玻璃从台面长出来，而不是"悬空的玻璃 + 一根柱子"。
         这也正是"HUD 下方不许是空心"的落点：台体把玻璃、水平仪、NAV 屏
         三者连成一件东西（台体本身在 levelUnit 那一段构建）。 */
      const hudGlass = new THREE.Mesh(new THREE.ShapeGeometry(glassShape, 12), matHudGlass);
      hudGlass.name = 'hudGlass';
      hudGlass.position.set(0, HUD_CY, HUD_CZ);
      hudGlass.rotation.x = HUD_TILT;
      /* 半宽 / 半高 / 切角占比挂在 userData 上：getHudGlassRect 每帧反投影
         四个角时直接读它 —— 以后改玻璃尺寸只需改上面那一行常量。 */
      hudGlass.userData.hw = GHW;
      hudGlass.userData.hh = GHH;
      hudGlass.userData.chX = HUD_CH / HUD_W;   // 切角水平收进占宽比
      hudGlass.userData.chY = HUD_CH / HUD_H;   // 切角垂直收进占高比
      hudUnit.add(hudGlass);
      this._hudGlass = hudGlass;   // 供 getHudGlassRect 每帧反投影用

      /* 玻璃边框：**只留两侧竖梁**（0.0075 细料）—— 29 轮去掉顶梁与
         顶部圆角/切角件。侧梁从底边走到切角起点（高度 = HUD_H − CH），
         上端正好是切角的起点。 */
      const hudFrame = new THREE.Group();
      hudFrame.position.copy(hudGlass.position);
      hudFrame.rotation.x = HUD_TILT;
      const RIB = 0.0075;
      const sideH = HUD_H - HUD_CH;
      hudFrame.add(box(RIB, sideH, RIB, matDark, [-GHW, -GHH + sideH * 0.5, 0]));
      hudFrame.add(box(RIB, sideH, RIB, matDark, [GHW, -GHH + sideH * 0.5, 0]));
      /* 【第 117 轮】玻璃下角两只金属压块（真机 HUD 玻璃夹在底座上） */
      for (const sx of [-1, 1]) {
        hudFrame.add(box(0.024, 0.016, 0.018, matMetal,
          [sx * (GHW - 0.004), -GHH + 0.006, 0]));
      }
      hudUnit.add(hudFrame);
      g.add(hudUnit);

      /* ---- 水平仪（姿态仪）：HUD **正下方**、檐板左端的一只小方块 ----
         【明确要求】整体是个小方块，但**屏幕是圆的**；蓝色代表天空、
         红色代表陆地、数字与标线统一白色；随游戏数据实时变化；不要大。

         【位置怎么定的·本轮重排】旧版把它挂在 HUD 左缘之外（x −0.36），
         等于在侧向视野里凭空多出一块牌子 —— 真机 HUD 左右是空的。
         现在它落在**玻璃下缘之下**的安装檐板左端，屏幕面竖直朝飞行员，
         右侧对称位置是 NAV 屏。两表连成一条"仪表带"，
         上不压 HUD 玻璃（顶 0.678 < 玻璃下缘 0.707），
         下不压主仪表板（底 0.558，视线俯角 10.8° < 仪表台顶边 14.1°）。 */
      /* ============================================ 二层仪表台
         【它是什么】主仪表台台体向上延伸出来的一层**窄条台面**：
         HUD 组合玻璃从它的上檐插进去，两台小显示器嵌在台面的凹槽里。
         从眼位看，玻璃 → 二层台 → 遮光罩 → 主仪表板是一条连续的斜带，
         中间没有一处能看见机头蒙皮 —— 这就是"HUD 下方不许空心"。

         【高度 0.168 是算出来的，不是估的】眼位 (0, 0.86, −0.10)，
         在 z = −1.30 这个截面上：
             · 玻璃下缘 0.684 → 俯角 8.4°     ← 台顶不能高过它，否则顶框切玻璃
             · 遮光罩后缘 0.514 → 俯角 15.7°  ← 台底要低到这里，才被遮光罩接住
         可用竖直空间只有 8.4°~15.7°，**0.158m** —— 台体取 0.168，
         其中 4mm 是**故意埋进玻璃下缘**的（玻璃不能悬在台面上方 1px）。
         上一版给 0.245 是错的：多出来的 8.7cm 全部伸到遮光罩**前方**，
         于是台底一路盖住主仪表板顶上那三行（用户反馈"挡住一层台"）。
         收到 0.160 之后，台底前缘俯角 15.5° 比遮光罩前沿 16.4° 更高（更靠上），
         遮光罩于是把台底的切口完整挡住 —— 视觉上无缝，也不用靠安装柱硬撑。

         【宽度 1.27 = 遮光罩宽度 DASH_W + 0.036】
         上一版取 0.94，左右两端比遮光罩窄 16cm，于是遮光罩两端与侧壁上沿
         （SILL 0.54）从台体两侧**伸出来**，看起来像"台子插进了侧壁" ——
         就是截图里左右那两块灰白色的斜块。做平之后，二层台就是主台台体的
         上延段：四个面都在同一条线上，没有可以看进去的缝。

         【深度 0.13】后背超出侧壁后端（SH_Z0 −1.30）13cm，与主台台体一样
         藏在机头后面，机头后断面接住它，看不到"背面"。
         台面前沿比遮光罩前沿退 2cm —— 抬头看 HUD 时碰不到下巴。 */
      /* ⚠ HUD 玻璃后移之后（36 轮），台顶必须跟着抬 8mm：
         台顶在 z −1.32、玻璃下缘在 z −1.343，**更远的点在屏幕上更靠上** ——
         同样的世界高度会让台顶看起来比玻璃下缘低 3px（玻璃悬空）。 */
      const TIER_W = 1.27, TIER_H = 0.184, TIER_D = 0.130;
      const TIER_C = new THREE.Vector3(0, 0.610, -1.30);
      const TIER_RX = -Math.atan2(EYE.y - TIER_C.y, EYE.z - TIER_C.z);
      const TIER_HW = TIER_W * 0.5;
      const TIER_IN_H = TIER_H - 0.048;          // 凹槽净高 0.112
      const TIER_IN_W = TIER_W - 0.056;          // 凹槽净宽 1.214
      const tier = new THREE.Group();
      tier.name = 'upperTier';
      tier.position.copy(TIER_C);
      tier.rotation.x = TIER_RX;
      /* 外框：上 / 下 / 左 / 右 四条（Box 挖不了洞，所以台体本身是"框"） */
      tier.add(box(TIER_W, 0.024, TIER_D, matFrame, [0, TIER_H * 0.5 - 0.012, -TIER_D * 0.5]));
      tier.add(box(TIER_W, 0.024, TIER_D, matFrame, [0, -TIER_H * 0.5 + 0.012, -TIER_D * 0.5]));
      for (let sx = -1; sx <= 1; sx += 2) {
        tier.add(box(0.028, TIER_IN_H, TIER_D, matFrame,
          [sx * (TIER_HW - 0.014), 0, -TIER_D * 0.5]));
      }
      /* 上檐的黄铜细亮线：全台唯一一条亮线，给"这是块台面"一个收口 */
      tier.add(box(TIER_W - 0.024, 0.006, 0.012, matTrim,
        [0, TIER_H * 0.5 - 0.003, 0.004]));
      /* 背板：凹槽的底 */
      tier.add(box(TIER_IN_W, TIER_IN_H, 0.008, matDark, [0, 0, -0.116]));

      /* ---- 台面下显条：把两只表左右那两条空档用起来 ----
         一整条 canvas（1024×94，比例与凹槽 1.214:0.112 严格一致）铺在凹槽里，
         左右各画一块读数；中间被两只表盖住的部分照画不误（看不见而已），
         这样表与框之间哪怕有 2mm 缝也不会露出"没画东西"的底色。
         成本：一个 Plane + 一张贴图，20Hz 重绘，与主面板同一节拍。 */
      const TIER_PX_W = 1024, TIER_PX_H = 114;   // 与凹槽 1.214 × 0.136 同比例（8.93）
      this._tierCv = document.createElement('canvas');
      this._tierCv.width = TIER_PX_W;
      this._tierCv.height = TIER_PX_H;
      this._tierCtx = this._tierCv.getContext('2d');
      this._tierTex = new THREE.CanvasTexture(this._tierCv);
      this._tierTex.wrapS = this._tierTex.wrapT = THREE.ClampToEdgeWrapping;
      this._tierTex.minFilter = THREE.LinearMipmapLinearFilter;
      this._tierTex.generateMipmaps = true;
      if ('colorSpace' in this._tierTex && THREE.NoColorSpace) {
        this._tierTex.colorSpace = THREE.NoColorSpace;
      }
      this._matTierDyn = new THREE.MeshPhongMaterial({
        map: this._tierTex, specular: 0x14181c, shininess: 18,
        emissive: 0xffffff, emissiveMap: this._tierTex,
        emissiveIntensity: (CFG.mode && CFG.mode.cockpitEmissive)
          ? CFG.mode.cockpitEmissive.day : 0.34
      });
      const tierScreen = new THREE.Mesh(
        new THREE.PlaneGeometry(TIER_IN_W, TIER_IN_H), this._matTierDyn);
      tierScreen.name = 'tierScreen';
      tierScreen.position.z = -0.018;
      tier.add(tierScreen);
      g.add(tier);
      this._tier = tier;

      /* ==================== 台面五块屏的横向布局 ====================
         凹槽 1.214 宽：五块屏 + 四个 4cm 间隔 = 1.12，两侧各余 4.7cm。
         左 → 右：姿态仪 / RWR / B 型雷达 / 机体状态 / 友机状态。
         ⚠ 台面上**不再放任何文字读数**。真机 HUD 下方的台面只嵌仪表；
         一旦往上写字，整块立刻读成"游戏 UI"而不是"座舱"（34 轮教训）。 */
      const SCR_W = [0.125, 0.150, 0.215, 0.176, 0.300];
      const SCR_GAP = 0.040;
      const SCR_H = 0.108;                    // 表壳高（凹槽净高 0.120）
      const SCR_Z = -0.048;                   // 表壳中心深度
      const scrX = [];
      (function () {
        let tot = SCR_GAP * (SCR_W.length - 1);
        for (let i = 0; i < SCR_W.length; i++) tot += SCR_W[i];
        let x = -TIER_IN_W * 0.5 + (TIER_IN_W - tot) * 0.5;
        for (let i = 0; i < SCR_W.length; i++) {
          scrX.push(x + SCR_W[i] * 0.5);
          x += SCR_W[i] + SCR_GAP;
        }
      })();
      this._scrX = scrX;

      /* 造一块屏：表壳 + 深色底 + 屏幕面。
         屏幕面比表壳前沿退 4.5mm、比台面底纹前 5mm ——
         读起来是"嵌在台面上的玻璃"，不是"贴上去的贴纸"。 */
      const makeScreen = function (nm, idx, mat, noScreen) {
        const w = SCR_W[idx], cx = scrX[idx];
        const u = new THREE.Group();
        u.name = nm;
        u.add(box(w, SCR_H, 0.060, matInner));
        u.add(box(w - 0.012, SCR_H - 0.012, 0.006, matDark, [0, 0, 0.0305]));
        if (!noScreen) {
          const scr = new THREE.Mesh(
            new THREE.PlaneGeometry(w - 0.024, SCR_H - 0.018), mat);
          scr.name = nm + 'Screen';
          scr.position.z = 0.0345;
          u.add(scr);
        }
        u.position.set(cx, 0, SCR_Z);
        tier.add(u);
        return u;
      };
      /* 一张画布 = 一块屏的贴图。smooth=false 走 Nearest（老式低清颗粒）。 */
      const mkScreenCv = function (w, h, smooth) {
        const cv = document.createElement('canvas');
        cv.width = w; cv.height = h;
        const ctx = cv.getContext('2d');
        const tex = new THREE.CanvasTexture(cv);
        if (smooth) {
          tex.minFilter = THREE.LinearMipmapLinearFilter;
          tex.generateMipmaps = true;
        } else {
          tex.magFilter = THREE.NearestFilter;
          tex.minFilter = THREE.LinearFilter;
          tex.generateMipmaps = false;
        }
        if ('colorSpace' in tex && THREE.NoColorSpace) tex.colorSpace = THREE.NoColorSpace;
        return { cv: cv, ctx: ctx, tex: tex };
      };

      /* ---------------- ① 姿态仪（圆屏压在方形表壳上） ---------------- */
      /* 仪表 MFD 化：192 画不下密集信息，提到 384（贴图只在初始化建一次） */
      const LEVEL_PX = 384;
      const lv = mkScreenCv(LEVEL_PX, LEVEL_PX, true);
      this._levelCanvas = lv.cv;
      this._levelCtx = lv.ctx;
      this._levelTex = lv.tex;
      this._levelTex.wrapS = this._levelTex.wrapT = THREE.ClampToEdgeWrapping;
      const matLevelDyn = new THREE.MeshPhongMaterial({
        map: lv.tex, specular: 0x14181c, shininess: 20,
        emissive: 0xffffff, emissiveMap: lv.tex,
        emissiveIntensity: (CFG.mode && CFG.mode.cockpitEmissive)
          ? CFG.mode.cockpitEmissive.day : 0.34
      });
      this._matLevelDyn = matLevelDyn;

      const levelUnit = makeScreen('levelUnit', 0, matLevelDyn, true);
      /* 【仪表 MFD 化】旧版是压在表壳上的圆屏（像上世纪的姿态仪）。
         现代战机 MFD 一律是方屏，这里改成边长 = 槽位高的正方形平面，
         居中放在 0.125 宽的槽里 —— 左右各留一点黑边，读起来是"屏比表壳小"，
         正好符合真机的观感。同时必须与画布保持**正方形对正方形**，
         否则纹理会被拉扁、文字变形。 */
      const LV_SIDE = SCR_H - 0.018;
      const levelScreen = new THREE.Mesh(
        new THREE.PlaneGeometry(LV_SIDE, LV_SIDE), matLevelDyn);
      levelScreen.name = 'levelScreen';
      levelScreen.position.z = 0.0355;
      levelUnit.add(levelScreen);
      this._levelUnit = levelUnit;
      AC.MFD.level(this._levelCtx, LEVEL_PX, LEVEL_PX, { pitch: 0, bank: 0 });

      /* ---------------- ② RWR（雷达告警） ----------------
         画法与内容见 updateRecon；3Hz 刷新（与所有雷达统一）。 */
      const rc = mkScreenCv(384, 274, true);
      this._reconCv = rc.cv;
      this._reconCtx = rc.ctx;
      this._reconTex = rc.tex;
      this._reconT = 0;
      const matReconScreen = new THREE.MeshBasicMaterial({ map: rc.tex });
      this._matReconScreen = matReconScreen;
      this._reconUnit = makeScreen('reconUnit', 1, matReconScreen);

      /* ---------------- ③ B 型显示器（横轴方位 / 纵轴距离） ----------------
         黑底 + 一条竖绿线左右扫。敌机回波被扫到时最亮、随后衰减；
         锁定后扫描范围收窄到目标左右 ±10% 屏宽（火控单目标跟踪），
         脱锁再回到全屏扫 —— 这是真机"搜索 → 跟踪"最直观的一种表达。 */
      const bsc = mkScreenCv(512, 241, true);
      this._bCv = bsc.cv;
      this._bCtx = bsc.ctx;
      this._bTex = bsc.tex;
      const matBScreen = new THREE.MeshBasicMaterial({ map: bsc.tex });
      this._matBScreen = matBScreen;
      this._bUnit = makeScreen('bScopeUnit', 2, matBScreen);
      this._bScan = 0;          // 扫描线相位（0~1）
      this._bT = 0;             // 累计时间（扫描相位用）
      /* 【5Hz】B 显单独跑 5Hz（其它雷达仍 3Hz）：它是唯一"有东西在动"的屏，
         3Hz 下扫描线看起来像在瞬移；5Hz 刚好能读出"在扫"。 */
      this._bDrawT = 0;

      /* ---------------- 侦察吊舱（第 109 轮）----------------
         不是把主相机裁一块：吊舱有**自己的机位与窄视场**，渲染到一张
         320×150 的离屏 RenderTarget，再取回像素转黑白、画进 B 显那块屏。
         目标选择 / 保留规则见 _podPick()，UI 见 _podBlit()。 */
      /* 【第 110 轮·降本】吊舱只是"看个氛围"的小窗：
         320×150 → **128×64**（像素量降到 1/5.9），刷新 15Hz → **6Hz**。
         这两项加起来，吊舱的渲染 + 回读开销约降到原来的 1/15，
         用户反馈的"一开吊舱帧率明显掉"主要就是 readRenderTargetPixels
         的回读同步（GPU→CPU 会打断管线），分辨率越小、次数越少越省。 */
      /* 【第 113 轮】再降一档；手机版再降一档。
         判据：触控模式（自动识别）或 UA 里带 Android/iOS —— 手机屏上这块屏
         本来就只有几十个像素宽，分辨率再高也看不出来，纯属白烧 GPU。 */
      const isMobile = (AC.Touch && AC.Touch.isActive && AC.Touch.isActive()) ||
        /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
      this._POD_W = isMobile ? 64 : 96;
      this._POD_H = isMobile ? 32 : 48;
      this._POD_HZ = isMobile ? 4 : 8;
      this._POD_MOBILE = isMobile;
      this._podCv = document.createElement('canvas');
      this._podCv.width = this._POD_W;
      this._podCv.height = this._POD_H;
      this._podCtx = this._podCv.getContext('2d');
      this._podImg = null;
      this._podCam = new THREE.PerspectiveCamera(10, this._POD_W / this._POD_H, 2, 30000);
      /* ⚠ 不要用 Object3D 当"瞄准辅助"：Object3D.lookAt 把 **+Z** 指向目标，
         而相机是 **−Z** 指向目标，方向正好差 180°（实测就是"吊舱里全是白色天空"）。
         所以这里直接用 Matrix4.lookAt(eye, target, up) 求相机旋转。 */
      this._podAimM = new THREE.Matrix4();
      this._podAimQ = new THREE.Quaternion();
      this._podP = new THREE.Vector3();
      this._podUp = new THREE.Vector3(0, 1, 0);
      this._podRT = new THREE.WebGLRenderTarget(this._POD_W, this._POD_H, {
        minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
        format: THREE.RGBAFormat, depthBuffer: true, stencilBuffer: false
      });
      this._podRT.texture.generateMipmaps = false;
      this._podBuf = new Uint8Array(this._POD_W * this._POD_H * 4);
      this._pod = {
        target: null, marked: null, missiles: [], active: false,
        flash: 0, acc: 0, dtAcc: 1 / 60, init: false
      };

      /* ---------------- ④ 机体状态（简笔轮廓 / 挂点 / 灯 / 受损） ----------------
         轮廓切成五块（机头 / 左翼 / 右翼 / 机身 / 尾段），
         挨打时对应块变红 10 秒再退绿。判定只看"来袭方向落在哪个象限"，
         不追求精确 —— 这一块的作用是氛围。 */
      const jsc = mkScreenCv(448, 265, true);
      this._jetCv = jsc.cv;
      this._jetCtx = jsc.ctx;
      this._jetTex = jsc.tex;
      const matJetScreen = new THREE.MeshBasicMaterial({ map: jsc.tex });
      this._matJetScreen = matJetScreen;
      this._jetUnit = makeScreen('jetStateUnit', 3, matJetScreen);
      this._jetDmg = [0, 0, 0, 0, 0];   // 五块各自的剩余红色时间（秒）
      this._hitSeq = -1;                // 上一次处理过的受击序号

      /* ---------------- ⑤ 友机状态（5 秒轮换 / 切换时黑屏 0.3 秒） ---------------- */
      const wgc = mkScreenCv(640, 208, true);
      this._wgCv = wgc.cv;
      this._wgCtx = wgc.ctx;
      this._wgTex = wgc.tex;
      const matWgScreen = new THREE.MeshBasicMaterial({ map: wgc.tex });
      this._matWgScreen = matWgScreen;
      this._wgUnit = makeScreen('wingmanUnit', 4, matWgScreen);
      this._wgT = 0;           // 距上次切换的秒数
      this._wgIdx = 0;         // 当前显示的友机序号
      this._wgBlank = 0;       // 剩余黑屏时间

      /* ---- 主面板态势雷达的离屏缓存 ----
         雷达是唯一"该慢"的仪表：3Hz 重绘到这张小画布上，
         主面板其它读数照旧 20Hz，只有盘面在跳。
         尺寸直接取 PL.radar，改版式不用改这里。 */
      this._radarCv = document.createElement('canvas');
      this._radarCv.width = PL.radar.w;
      this._radarCv.height = PL.radar.h;
      this._radarCtx = this._radarCv.getContext('2d');
      if (this._instState) this._instState.radarImg = null;

      /* 【31 轮】后视镜已按需求移除（实机看不见/无意义）。 */

      /* ==================== 座椅与后隔板（自由视角专用） ====================
         自由视角能转到背后，而旧座舱是"只有前方"的一套壳子：
         一回头就是空海面，穿帮得非常彻底。
         这里补齐"回头看必须存在"的四件东西 —— 座椅、头枕、后隔板、舱盖后框，
         再加上机尾模型（10-player 在转头期间把 cockpit.tail 挂出来）。
         坐标系与座舱一致：x 右 / y 上 / z 向后，眼位 (0, 0.86, −0.10)。 */
      /* ==================== 座椅（自由视角专用） ====================
         【第 106 轮·整组重做】用户反馈三条：座椅形状怪、回头时能看到模型
         内部结构、"座舱下方那条平滑下坡"不符合真机。第三条见 shYL 与侧操纵台
         （A7）；前两条在这里处理。

         重做的三条口径：
         ① **闭合轮廓**：整张椅子由互相咬合的厚块组成，没有一片薄板。
            回头 90°~150° 时无论从哪个角度看，看到的都是一个连续外表面 ——
            旧版用一堆 3~4 cm 的薄板拼，薄板一侧看就露出后面的空腔，
            那就是"看到内部结构"的来源。所有座椅件一律双面材质。
         ② **比例按弹射座椅**：坐垫 0.56 宽、靠背 0.52×0.70、侧护翼从坐垫
            一直连到靠背中段（不是两块悬空的板）、头枕独立成块并带颈托。
         ③ 座舱后段没有主光，自发光比内饰高一档，否则转头就是一团黑。
         坐标系：x 右 / y 上 / z 向后，眼位 (0, 0.86, −0.10)。
         ⚠ 所有座椅件的最近点都离眼位 ≥ 0.45 m（相机 near = 0.4），
           转头时不会有任何一块被近裁面切开。 */
      const seat = new THREE.Group();
      seat.name = 'seat';
      /* 【第 109 轮·座椅后移 + 加长】用户反馈"回头看座椅还是被切"：
         视线贴得太近时，椅背会被相机近裁面（near = 0.4）切成一片一片。
         把整组往后挪 0.10 m，坐垫同时加长（前沿不动、后沿后移），
         这样回头看到的是完整的一张椅子，而不是被剖开的一块。
         ⚠ 后隔板在 z = 1.155，座位组后沿仍在它之前，不会穿出去。 */
      seat.position.z = 0.10;

      const matSeat = new THREE.MeshPhongMaterial({
        map: cabinTex,
        color: 0x3c444d,
        /* 自发光 0x191f26 → 0x2a323c：座舱后段没有主光，
           原来回头看到的是"几块几乎纯黑的板"，读起来就像看进了模型内部。
           抬一档之后它还是暗的，但能看清"这是一张椅子"。 */
        emissive: 0x2a323c,
        specular: 0x101419,
        shininess: 12,
        side: THREE.DoubleSide
      });
      const matSeatFrame = new THREE.MeshPhongMaterial({
        color: 0x2a2f36, emissive: 0x141920, specular: 0x363c44, shininess: 20,
        flatShading: true, side: THREE.DoubleSide
      });
      const matSeatMetal = new THREE.MeshPhongMaterial({
        color: 0x4a525c, specular: 0x2a3037, shininess: 28,
        flatShading: true, side: THREE.DoubleSide
      });
      const matStrap = new THREE.MeshPhongMaterial({
        color: 0x14181c, specular: 0x0b0e11, shininess: 8,
        side: THREE.DoubleSide
      });

      /* ---- 底座：从地板到坐垫壳（实心块，把"椅子下面"封住） ---- */
      seat.add(box(0.46, 0.32, 0.54, matSeatFrame, [0, 0.09, 0.40]));
      /* 两根弹射导轨：竖向方柱，从底座一直连到靠背背面（旧的只到腰） */
      for (const sx of [-1, 1]) {
        seat.add(box(0.055, 0.66, 0.12, matSeatMetal, [sx * 0.272, 0.36, 0.63]));
      }

      /* ---- 坐垫：硬壳 + 软包（两层都厚，侧面看是一条连续的边） ---- */
      seat.add(box(0.60, 0.080, 0.70, matSeatFrame, [0, 0.270, 0.38]));
      seat.add(box(0.56, 0.100, 0.66, matSeat, [0, 0.350, 0.38]));
      /* 【第 125 轮】坐垫两侧软包侧翼 + 头枕圆垫（合并成 1 个 Mesh）。
         旧版只有一块平坐垫，侧看是一条直边；现在两侧鼓起，头枕前多一块圆垫。 */
      (function () {
        const parts = [];
        for (const sx of [-1, 1]) {
          const bg = new THREE.CapsuleGeometry(0.040, 0.52, 3, 8);
          bg.rotateX(Math.PI * 0.5); bg.scale(1, 1.1, 1);
          bg.translate(sx * 0.255, 0.392, 0.375);
          parts.push(bg);
        }
        const hp = new THREE.CapsuleGeometry(0.070, 0.115, 4, 10);
        hp.rotateZ(Math.PI * 0.5); hp.scale(1, 1, 0.78);
        hp.rotateX(-0.20); hp.translate(0, 1.148, 0.585);
        parts.push(hp);
        const m = new THREE.Mesh(ckMerge(parts), matSeat);
        m.name = 'ckSeatCushions';
        seat.add(m);
      })();
      /* 坐垫前后两道圆滚边（把一整块软包切成三段） + 两条纵向中缝（合并成 1 个 Mesh） */
      (function () {
        const parts = [];
        for (const cz of [0.18, 0.56]) {
          const pg = new THREE.CapsuleGeometry(0.0045, 0.535, 3, 8);
          pg.rotateZ(Math.PI * 0.5); pg.translate(0, 0.402, cz);
          parts.push(pg);
        }
        for (const cx2 of [-0.11, 0.11]) {
          const pg2 = new THREE.CapsuleGeometry(0.0036, 0.54, 3, 8);
          pg2.rotateX(Math.PI * 0.5); pg2.translate(cx2, 0.402, 0.39);
          parts.push(pg2);
        }
        const m = new THREE.Mesh(ckMerge(parts), matSeatFrame);
        m.name = 'ckSeatPiping';
        seat.add(m);
      })();

      /* ---- 靠背：整体后倾 15°，用一个小 Group 承载所有贴面细节 ---- */
      const backG = new THREE.Group();
      backG.position.set(0, 0.74, 0.60);
      backG.rotation.x = -0.26;
      backG.add(box(0.52, 0.70, 0.12, matSeat, [0, 0, 0]));          // 软包
      backG.add(box(0.56, 0.72, 0.05, matSeatFrame, [0, 0, 0.078])); // 背板（封背面）
      /* 侧护翼：从坐垫高度一直连到靠背中上段，与软包**咬合** 2cm（不留缝） */
      for (const sx of [-1, 1]) {
        backG.add(box(0.10, 0.74, 0.30, matSeat, [sx * 0.285, -0.04, -0.02]));
        backG.add(box(0.035, 0.76, 0.32, matSeatFrame, [sx * 0.340, -0.04, -0.01]));
      }
      /* 腰部支撑 */
      backG.add(box(0.36, 0.20, 0.05, matSeat, [0, -0.17, -0.075]));
      /* 横向缝线：把一整块软包切成五段 */
      for (let sy = -0.26; sy <= 0.30; sy += 0.14) {
        backG.add(box(0.50, 0.010, 0.014, matSeatFrame, [0, sy, -0.068]));
      }
      /* 弹射标识：红牌（远看是一个红点） */
      backG.add(box(0.075, 0.034, 0.008,
        new THREE.MeshBasicMaterial({ color: 0xa8342c }), [0.155, 0.285, -0.075]));
      /* 第 125 轮：靠背正中、两条肩带之间一块 "EJECTION" 黄黑警示铭牌（图集
         第 62 格）。坐标 = backG 局部 (x=0, y=0.19, z=−0.0785) 换算到世界；
         放在 y=0.19 是因为再往上会被颈托块（y≈0.92 起）挡住。 */
      ckLabelBack(62, 0, 0.9034, 0.5753, 0.115, 0.0192, -0.26, true);
      /* 背面结构：两根竖梁 + 三道横撑 + 伞包（回头看到的就是这一层） */
      for (const sx of [-1, 1]) {
        backG.add(box(0.040, 0.68, 0.030, matSeatMetal, [sx * 0.225, 0, 0.100]));
      }
      for (const sy of [-0.22, 0.06, 0.30]) {
        backG.add(box(0.46, 0.030, 0.026, matSeatMetal, [0, sy, 0.102]));
      }
      backG.add(box(0.32, 0.24, 0.07, matSeat, [0, -0.20, 0.130]));   // 伞包
      backG.add(box(0.28, 0.028, 0.020, matSeatFrame, [0, -0.20, 0.168]));
      seat.add(backG);

      /* ---- 颈托 + 头枕：两块厚块咬合，中间没有缝 ---- */
      seat.add(box(0.24, 0.18, 0.16, matSeat, [0, 1.020, 0.615], [-0.20, 0, 0]));
      seat.add(box(0.30, 0.21, 0.16, matSeat, [0, 1.145, 0.650], [-0.20, 0, 0]));
      seat.add(box(0.34, 0.24, 0.06, matSeatFrame, [0, 1.145, 0.735], [-0.20, 0, 0]));
      for (const sx of [-1, 1]) {
        seat.add(box(0.030, 0.22, 0.15, matSeatFrame, [sx * 0.168, 1.145, 0.655], [-0.20, 0, 0]));
      }

      /* ---- 五点式安全带（只做视觉，不模拟） ----
         【第 125 轮】每条肩带自带一个金属调节扣 + 肩垫（不再是一条光板）。 */
      for (const sx of [-1, 1]) {
        const sg = new THREE.Group();
        sg.position.set(sx * 0.125, 0.78, 0.512);
        sg.rotation.x = -0.25;
        sg.rotation.z = -sx * 0.10;
        sg.add(box(0.062, 0.58, 0.028, matStrap, [0, 0, 0]));
        sg.add(box(0.082, 0.034, 0.038, matSeatMetal, [0, 0.135, 0]));   // 金属调节扣框
        sg.add(box(0.050, 0.014, 0.042, matSeatFrame, [0, 0.135, 0]));   // 扣内中梁
        sg.add(box(0.074, 0.115, 0.036, matSeat, [0, 0.030, 0]));        // 肩垫
        seat.add(sg);
      }
      seat.add(box(0.10, 0.08, 0.05, matSeatMetal, [0, 0.455, 0.500]));   // 腰扣
      /* 中央快卸锁：圆盘 + 中心旋钮（两件合并成 1 个 Mesh，第 125 轮） */
      (function () {
        const d1 = new THREE.CylinderGeometry(0.030, 0.032, 0.012, 16);
        d1.rotateX(Math.PI * 0.5); d1.translate(0, 0.462, 0.483);
        const d2 = new THREE.CylinderGeometry(0.018, 0.020, 0.010, 12);
        d2.rotateX(Math.PI * 0.5); d2.translate(0, 0.462, 0.474);
        const m = new THREE.Mesh(ckMerge([d1, d2]), matSeatMetal);
        m.name = 'ckSeatBuckle';
        seat.add(m);
      })();
      seat.add(box(0.44, 0.045, 0.026, matStrap, [0, 0.408, 0.505]));     // 腰带
      /* 腿带：**平铺在坐垫面上**。
         旧版是两块 0.22 m 高、绕 X 倾 31° 的薄板立在坐垫上方 ——
         侧后方看过去就是"两片悬空的薄板"，正是用户说的"看到座椅内部结构"
         的来源之一。安全带本来就压在腿下面，平贴才对。 */
      for (const sx of [-1, 1]) {
        seat.add(box(0.05, 0.012, 0.30, matStrap, [sx * 0.118, 0.406, 0.23]));
      }

      /* ---- 侧裙 / 侧护板：把座椅两侧**封成一片连续面** ----
         回头 90°~150° 时，旧版的护翼、靠背板、弹射导轨在不同 z 上各凸出一截，
         侧看就是"一级一级的台阶 + 台阶之间的空腔"。
         这里加两块大侧板（从坐垫高度一直包到靠背中上段）与两片坐垫侧裙，
         它们的 x 比护翼更靠外、z 覆盖整个椅背 —— 从任何侧后方角度看，
         看到的都是这一整片外表面，内部的导轨/伞包/骨架全部被挡在里面。 */
      for (const sx of [-1, 1]) {
        /* x = 0.356：必须与护翼外壳（外表面 0.3575）**咬合**，
           放在 0.372 会留下 3.5mm 的竖缝 —— 侧后方看就是一条黑缝。 */
        const fair = box(0.024, 0.86, 0.46, matSeatFrame, [sx * 0.356, 0.72, 0.60]);
        fair.rotation.x = -0.20;
        seat.add(fair);
        const skirt = box(0.026, 0.14, 0.58, matSeatFrame, [sx * 0.300, 0.315, 0.34]);
        seat.add(skirt);
      }

      /* ---- 座椅后方的"填充体"（第 107 轮）----
         座椅背面在 z≈0.80，后隔板在 1.18 —— 中间 38cm 是一片**纯黑的空腔**。
         回头 120°~150° 时看到的就是它：读起来像"座椅里面破了洞"。
         真机这里也不是空的（弹射座椅后面有救生包/后整流罩），所以补一个
         从椅背一直顶到后隔板的箱体，把这层黑腔填掉。 */
      seat.add(box(0.48, 0.74, 0.42, matInner, [0, 0.52, 0.97]));
      for (const sx of [-1, 1]) {
        seat.add(box(0.06, 0.62, 0.34, matSeatFrame, [sx * 0.245, 0.52, 0.96]));
      }

      g.add(seat);

      /* 后隔板：把舱内与后机身隔开，同时挡住"座椅之后什么都没有"的穿帮。
         高度覆盖到 0.92 —— 正好压在后隔板与舱盖交界处，再往上就是玻璃。 */
      g.add(box(0.92, 0.74, 0.05, matSeat, [0, 0.55, 1.18]));
      g.add(box(0.84, 0.64, 0.02, matInner, [0, 0.55, 1.15]));
      /* 舱盖后框：与前方那座拱架（TorusGeometry 0.68 @ z −1.10）同构，
         半径收到 0.56，正好卡在舱盖收口处 —— 转头时画面边缘有一道实框。 */
      const rearArch = new THREE.Mesh(
        new THREE.TorusGeometry(0.56, 0.021, 8, 28, Math.PI), matFrame);
      rearArch.name = 'canopyRearArch';
      rearArch.position.set(0, 0.54, 1.10);
      g.add(rearArch);

      /* ---- 舱盖锁扣 ----
         第 104 轮：自由视角能抬头 54°，抬头看是空的（舱盖玻璃已在
         78~81 轮按需求整块删掉）。这里只在两侧上沿补两对锁扣，
         让"上沿有结构"成立；**不**加纵向骨架 ——
         试过一根从前拱顶通到后拱顶的纵梁，抬头时它在画面里读成
         "一根竖着的刀片"（没有玻璃作参照，单根梁反而更假），已撤掉。 */
      for (const sx of [-1, 1]) {
        for (const cz of [-0.55, 0.35]) {
          const latch = new THREE.Mesh(
            new THREE.BoxGeometry(0.05, 0.03, 0.09), matMetal);
          latch.position.set(sx * (this.wallXAt(cz) - 0.032), 0.585, cz);
          latch.rotation.z = -sx * 0.10;
          latch.name = 'canopyLatch' + (sx > 0 ? 'R' : 'L') + (cz > 0 ? 'B' : 'A');
          g.add(latch);
        }
      }

      /* 【第 125 轮】把整轮新增的"小五金"实例批次 + 铭牌合并网格挂进座舱（最后统一 flush）。
         之前各处只是 ckPut / ckLabelUp 记账，到这里一次性建 InstancedMesh（约 13 个 draw call）。 */
      ckFlush(g);

      this.group = g;
      return g;
    },

    /* 机头：用 Box 顶点收窄成楔形，比拼接几何体更干净。
       【本轮：整只放大】宽度 1.10 → 1.58、高度 0.66 → 0.86 ——
       用户反馈"仪表台的左下角和右下角还能看到飞机外面的内容"：
       旧机头后断面只有 1.10 宽，而仪表台 + 膝板遮住的宽度是 ±0.735，
       从机头后断面（z=-1.42）两侧到膝板之间留了两条斜缝，缝隙里就是海面。
       加宽后机头后断面（±0.79）完整接住膝板（±0.735）的投影，
       仪表台左右下角往外看只能看到机头蒙皮。前段收窄比例同步调大，
       保证"变宽不变钝"——机头尖端依然是细楔形。 */
    _makeNose(matHull, matFrame) {
      const geo = new THREE.BoxGeometry(1.58, 0.86, 3.0, 1, 1, 4);
      const pos = geo.attributes.position;
      const v = new THREE.Vector3();
      for (let i = 0; i < pos.count; i++) {
        v.fromBufferAttribute(pos, i);
        // 局部 -Z 是前端
        const t = U.clamp01((-v.z + 1.5) / 3.0);   // 0 = 尾端, 1 = 前端
        const k = 1 - Math.pow(t, 1.25) * 0.84;
        const ky = 1 - Math.pow(t, 1.15) * 0.62;
        pos.setXYZ(i, v.x * k, v.y * ky - t * t * 0.10, v.z);
      }
      geo.computeVertexNormals();

      const grp = new THREE.Group();
      const nose = new THREE.Mesh(geo, matHull);
      grp.add(nose);

      // 空速管
      const pitot = new THREE.Mesh(
        new THREE.CylinderGeometry(0.014, 0.020, 0.62, 6),
        matFrame
      );
      pitot.rotation.x = Math.PI / 2;
      pitot.position.set(0, -0.06, -3.42);
      grp.add(pitot);

      /* z = -2.92：后封口在 -1.42，仪表板平面（最远到 -1.21）彻底露出来。
         y = 0.12：后端顶面 0.55（俯角 9.9°）从仪表台顶边（10.2°）上方
         露出一条连续的脊背，尖端顶面约 0.30（俯角 6.8°）——
         机头越宽，这条可见脊背越明显，姿态参照也越直观。
         后断面仍然藏在膝板投影之内，看不到那个"切面"。 */
      grp.position.set(0, 0.12, -2.92);
      return grp;
    },

    /* --------------------------------------------------------- 机尾模型 */
    /* 只在后视（按 V）时显示。
       坐标系与座舱一致（-Z 前、+Y 上、+X 右），所以"机尾"就是 +Z 方向：
       眼位在 z=-0.10，向后看会依次看到后机身甲板、垂尾、平尾、双发喷口。
       尺度刻意做大一点（垂尾顶端到 y≈1.5）：后视时整个画面只有这一件东西，
       它同时充当"姿态参照"—— 滚转时垂尾是整个画面里最明显的倾斜参照物，
       这比看远处的海天线要直观得多。

       【材质两档】
         smooth（原实现）：18 个硬边 Box/Cylinder 拼的骨架。
         fine（默认）：同一套骨架 + 细分与细节 —— 垂尾细分成曲面、
           带独立舵面与铰链缝、平尾补升降舵、发动机补短舱与进气唇口、
           喷口补收敛锥与加力环、机身补面板分块线与静电放电刷、翼尖航行灯。
           骨架的坐标与尺寸与 smooth 逐位一致（还是同一架飞机），
           fine 只是"把同一架飞机刻得更细"。 */
    buildTail() {
      const g = new THREE.Group();
      g.name = 'tail';
      g.visible = false;
      this.quality = normTailQuality(CFG.world && CFG.world.materialQuality);
      this._buildTailInto(g, this.quality);
      this.tail = g;
      return g;
    },

    /* -------------------- 灯具（后视机尾的航行灯 / 防撞灯） --------------------
       由 10-player 每帧调用，**不在后视时也要调** —— 否则相位停住，
       第一次按 V 看到的永远是"刚好不闪"的那一帧。
       颜色直接写材质 color：这四颗灯是 Basic 材质，不吃光照，
       关灯时压成黑色就是"灭"，比改 visible 便宜（不产生状态切换）。 */
    updateLights(dt, on) {
      const L = this._tailLamps;
      if (!L) return;
      L.phase += (dt || 0);
      const C = CFG.lights || {};
      const per = C.strobePeriod || 1.15;
      const dbl = C.strobeDouble || 0.12;
      const ph = L.phase % per;
      const flash = (ph < 0.055) || (ph >= dbl && ph < dbl + 0.055);
      L.navL.color.copy(L.baseL).multiplyScalar(on ? 1 : 0);
      L.navR.color.copy(L.baseR).multiplyScalar(on ? 1 : 0);
      if (L.glowL) L.glowL.color.copy(L.baseGL).multiplyScalar(on ? 1 : 0);
      if (L.glowR) L.glowR.color.copy(L.baseGR).multiplyScalar(on ? 1 : 0);
      L.strobe.color.copy(L.baseS).multiplyScalar((on && flash) ? 1.35 : 0);
    },

    /* 昼夜模式：只改"座舱自己发光"的那几块（主仪表盘 / 水平仪）。
       外部环境光归 05-world.applyMode 管 —— 舱内舱外必须反向：
       外面压得越黑，仪表越要亮，否则夜航整块面板读不出来。 */
    applyMode(mode) {
      const E = (CFG.mode && CFG.mode.cockpitEmissive) || { day: 0.34, night: 1.0 };
      const k = (mode === 'night') ? E.night : E.day;
      if (this._matPanelDyn) this._matPanelDyn.emissiveIntensity = k;
      if (this._matLevelDyn) this._matLevelDyn.emissiveIntensity = k;
      if (this._matTierDyn) this._matTierDyn.emissiveIntensity = k;
      /* RWR / B 显 / 机体状态 / 友机屏用的是 MeshBasicMaterial —— 它们**不吃光照**，
         所以"夜里不亮"不是光照问题，而是屏幕内容本身的亮度不够：
         白天还有环境光衬托，夜里四周一黑，这些暗绿线条就糊进背景。
         这里按昼夜给材质 color 上倍率：白天 1.0，夜里 1.35 —— 
         Basic 材质的 color 直接乘贴图，等于把整块屏调亮。 */
      const bk = (mode === 'night') ? 1.35 : 1.0;
      const basics = [this._matReconScreen, this._matBScreen,
        this._matJetScreen, this._matWgScreen];
      for (let i = 0; i < basics.length; i++) {
        if (basics[i]) basics[i].color.setScalar(bk);
      }
      return k;
    },

    /* 换成另一档材质：清空同一个 Group 的子节点重建，**不换 Group 实例** ——
       场景里的引用、每帧的位姿同步、可见性开关全都不受影响。
       注：极致档（ultra）的优化目标是山与云，机尾沿用精致档模型 ——
       骨架已经细分到曲面级别，再加密只会白烧三角形。 */
    setMaterialQuality(mode) {
      const m = normTailQuality(mode);
      this.quality = m;
      if (!this.tail) return m;
      while (this.tail.children.length) {
        const c = this.tail.children.pop();
        if (c.geometry) c.geometry.dispose();
        if (c.material) c.material.dispose();
      }
      this._buildTailInto(this.tail, m);
      return m;
    },

    _buildTailInto(g, quality) {
      const fine = quality !== 'smooth';
      /* 【本轮·涂装】按歼-20 的观感重做：
         · 基色从"中性亮灰"压到**深灰蓝**（0x8e959e → 0x49525d）——
           原来那块灰在阳光下接近白，整机像塑料模型；
         · 高光改成偏冷的 0x6a7886，锐度 38 → 72：
           隐身涂层是半哑光的，但边缘有一道很窄的冷高光，
           "亮而不油"就靠这个组合；
         · 贴图别再叠 2×6 的亮色面板线（那正是"像素格子"的来源），
           压到 1.6×4 并把贴图对比度交给深基色去吸收。 */
      /* 【本轮·亮度】0x49525d 在**后视**里会掉成"纯黑剪影"——
         后视的朝向与太阳基本相反，机翼/机背只吃半球天光，
         深灰蓝 × 深色贴图之后 N·L 只有 0.3，屏幕上是 RGB(6,8,11)。
         用户说的"看机尾感觉飞机很小"，一半原因在这里：一块没有明暗的
         黑剪影读不出体量。基色抬到 0x59636f、emissive 抬到 0x0f141a
         （相当于垫一层环境项），被直射的一面仍然靠 specular 出冷高光，
         "深灰蓝"的调子不变，但暗面有层次了。 */
      const matHull = new THREE.MeshPhongMaterial({
        map: AC.TX.cloneRepeat(AC.TX.hull(), fine ? 1.6 : 2.4, fine ? 4 : 2.4),
        color: fine ? 0x59636f : 0x646e79,
        specular: fine ? 0x6a7886 : 0x4c5764,
        shininess: fine ? 72 : 48,
        emissive: 0x0f141a, emissiveIntensity: 1
      });
      const matFrame = new THREE.MeshPhongMaterial({
        color: 0x2a3138, specular: 0x4a5560, shininess: 34, flatShading: true
      });
      const matDark = new THREE.MeshPhongMaterial({
        color: 0x14171b, specular: 0x22262a, shininess: 12
      });
      const matNozzle = new THREE.MeshPhongMaterial({
        color: 0x3a332c, specular: 0x6a6055, shininess: 60
      });
      const matGlow = new THREE.MeshBasicMaterial({
        color: 0xff9a4a, transparent: true, opacity: 0.85
      });
      const matTrim = new THREE.MeshBasicMaterial({ color: 0x5fb0d0 });
      /* ---- 航行灯 / 防撞灯（后视可见）----
         颜色由 Player.lightsOn 每帧写（见 Cockpit.updateLights）：
         这里只存"亮着的时候"的原色，关灯时整颗压成黑色。
         每次进这个函数都会重建材质，所以 _tailLamps 必须在这里重新赋值 ——
         切材质档之后如果还指着旧材质，灯就永远停在最后一次的亮度上。 */
      const matNavL = new THREE.MeshBasicMaterial({ color: 0xff4a44 });
      const matNavR = new THREE.MeshBasicMaterial({ color: 0x5fd07a });
      const matStrobe = new THREE.MeshBasicMaterial({ color: 0xff7a52 });
      const matNavGlowL = new THREE.MeshBasicMaterial({
        color: 0x9c3a36, transparent: true, opacity: 0.30, depthWrite: false
      });
      const matNavGlowR = new THREE.MeshBasicMaterial({
        color: 0x3f8f52, transparent: true, opacity: 0.30, depthWrite: false
      });
      this._tailLamps = {
        navL: matNavL, navR: matNavR, strobe: matStrobe,
        glowL: matNavGlowL, glowR: matNavGlowR,
        baseL: new THREE.Color(0xff4a44),
        baseR: new THREE.Color(0x5fd07a),
        baseS: new THREE.Color(0xff7a52),
        baseGL: new THREE.Color(0x9c3a36),
        baseGR: new THREE.Color(0x3f8f52),
        phase: 0
      };

      /* ---- 翼面工厂：一片"有锥度 / 有后掠 / 有上反 / 根部埋进机身"的翼 ----
         【这是"翅膀飘在半空中"的根治办法】
         旧版机翼是 box(1.55, 0.13, 2.10) 摆在 x=±1.60 —— 内缘落在 x=0.825，
         而机身只有 ±0.51：中间空了 31cm，从后视看就是两片板浮在空中。
         现在翼面**从 x=−0.10（越过中线）一路做到翼尖**，翼根整段埋在机身里，
         再从翼根到翼尖连续收锥、后掠、上反 —— 于是一片翼就是一个连续的曲面，
         与机身互相咬合，缝在几何上不可能存在。
         【朝向】局部 +Z 是展向，用 rotation.y = sx·π/2 转到 ±X；
         局部 +X 变到世界 ∓Z，所以后掠偏移要乘 −sx 才能左右一致地"向后挪"。
         ⚠⚠ **展向进度 u 必须是无量纲的 0..1**。
         这里原来写 `(t + 0.10) / (span + 0.10)`：t 是归一化参数、0.10 与 span
         却是**米** —— 半展 3.34 米配 0.10 米的埋入段，分母 3.44，
         于是 u 只从 0.029 走到 0.292：锥度只用了 1/4，后掠只用了 1/11。
         后视里那片"翼尖被切平、几乎不后掠的木板"就是这么来的
         （09-enemy.panelGeo 里是同一个 bug，两处一起修）。
         正确写法：先把 t 还原成米制展向位置 t·(span+0.10) − 0.10，再除以 span
         ⇒ 中线处 u=0、翼尖 u=1。 */
      const wingMesh = function (sx, opt) {
        const span = opt.span;
        const spanTotal = span + 0.10;
        const m = loftBody(-0.10, span, 10, 22, function (t) {
          const u = U.clamp01((t * spanTotal - 0.10) / span);
          // 厚度：根厚尖薄，末段再收一刀（翼尖不是被切断的，是收出来的）
          const thin = 1 - Math.pow(u, 1.7) * 0.55;
          return {
            hw: (opt.rootChord + (opt.tipChord - opt.rootChord) * u) * 0.5,
            hh: opt.thick * 0.5 * thin,
            /* 后掠**线性**（sweep·u）：弦长本身线性，弦心再按二次曲线后移
               会把前缘画成弧线（三角翼变回旋镖）。线性之后前缘才是一条直线，
               翼尖弦心也正好落在 opt.z + opt.sweep ——
               翼尖挂件（配重舱 / 航行灯 / 频闪）的 z 就是照这个值摆的。 */
            cx: -sx * opt.sweep * u,
            cy: (opt.dihedral || 0) * u,
            n: 2
          };
        }, matHull, true);
        m.rotation.y = sx * Math.PI / 2;
        m.position.set(0, opt.y, opt.z);
        m.name = 'wing' + (sx > 0 ? 'R' : 'L');
        return m;
      };

      /* ---- 后机身：**一只收锥的椭圆旋成体**，不再是方板 ----
         从 z≈1.15（座舱隔板之后）一路收到 5.05；前段宽 0.53、尾段 0.30，
         前段高 0.33、尾段 0.21，中线随之后下移。
         顶面（cy+hh）压到 y≈−0.02（眼位 0.78 以下 0.8m），后视时占画面下半部，
         不会把天遮掉；n=2.35 让截面介于椭圆与圆角方之间 —— 既不是圆柱，
         也不是方板，是机背那种"上圆下平"的剖面。 */
      /* 【本轮·加大】真实战斗机后机身远比"座舱宽度"大：这里从
         hw 0.53 / hh 0.33 提到 0.66 / 0.40。用户反馈"后视里的尾部太小，
         现实中的战斗机是非常大的"—— 根因就是这块后机身按座舱比例画了。 */
      const deckSec = function (t) {
        const u = U.clamp01(t);
        return {
          hw: 0.78 - 0.30 * u * u,
          hh: 0.46 - 0.16 * u * u,
          cy: -0.42 + 0.07 * u,
          n: 2.35
        };
      };
      const deck = loftBody(1.15, 5.05, 22, 26, deckSec, matHull, true);
      deck.name = 'tailFuselage';
      g.add(deck);
      // 机背脊线：一条细长的圆角凸起（把一块光板读成"有结构的机体"）
      g.add(loftBody(1.60, 4.60, 8, 14, function (t) {
        const u = U.clamp01(t);
        return { hw: 0.15 - 0.05 * u, hh: 0.055 - 0.02 * u, cy: -0.02, n: 3 };
      }, matFrame, true));
      // 机背导线束 / 天线底座（坐落在机背曲面上，不再悬在方板顶上）
      g.add(box(0.10, 0.16, 0.10, matFrame, [0.24, 0.045, 2.10]));

      /* ---- 垂直尾翼：梯形（用顶点收窄的 Box 做，避免拼缝） ----
         fine 档把同一个形变施加在更细的网格上（宽度 2 段 / 高度 6 段 /
         厚度 4 段）：外形是**同一个线性收窄**，但侧面成了连续曲面，
         平滑着色后不再是一块斜板。 */
      /* ---- 【本轮·双垂尾】两片梯形垂尾左右分开、向外倾 12° ----
         鸭翼布局的标志之一。单垂尾 → 双垂尾之后，后视剪影从"一个尖"
         变成"M"，这是最容易被一眼认出的形状差别。
         每片比原来的单垂尾略小（高 1.32 vs 1.55），但两片加起来更有体量；
         外倾用 rotation.z，前缘仍由 sweepFin 保证与舵面同步。 */
      const FIN_H = 1.46;
      for (const sx of [-1, 1]) {
        const fg = fine
          ? new THREE.BoxGeometry(0.12, FIN_H, 1.42, 2, 6, 4)
          : new THREE.BoxGeometry(0.12, FIN_H, 1.42, 1, 1, 2);
        sweepFin(fg, FIN_H);
        const f = new THREE.Mesh(fg, matHull);
        f.position.set(sx * 0.60, 0.74, 4.05);
        /* ⚠ **外倾是 −sx**，不是 +sx。
           绕 Z 轴转 +θ 会把 (0, h) 送到 (−h·sinθ, h·cosθ) —— 也就是
           **向右收（内倾）**。原来写的 `sx * 0.21` 让两片垂尾一起向内倒，
           顶端落在 x≈0.30，正好压在机背脊线与后甲板上（用户看到的
           "垂尾和其他部件穿模"就是这个）；同时顶端天线 / 航行灯的坐标
           是按 x≈0.78 的外倾位置摆的，于是灯**悬在空气里**。
           改成 −sx 之后顶端落在 x≈0.75，和外倾的加强条、天线、顶灯全部对上。 */
        f.rotation.z = -sx * 0.21;
        g.add(f);
        /* 垂尾前缘加强条（跟着外倾与后掠走）+ 顶端天线。
           【坐标必须重算】sweepFin 的方向修正之后，垂尾顶端从 z≈4.15
           一路后掠到 **4.74~5.28**；原来按"顶端在 4.24"摆的加强条 / 天线 /
           顶灯全部跑到垂尾**前面**去了（用户看到的"灯悬空"）。
           现在：前缘加强条沿 (0.45,0.02,3.36) → (0.75,1.45,4.72)，
           天线在顶端后缘附近，顶灯压在顶端前三分之一处。 */
        g.add(strut(new THREE.Vector3(sx * 0.45, 0.02, 3.36),
          new THREE.Vector3(sx * 0.75, 1.45, 4.72), 0.06, matFrame));
        g.add(box(0.05, 0.26, 0.05, matFrame, [sx * 0.76, 1.56, 5.00]));
        /* 垂尾顶端航行灯：双垂尾 ⇒ 两盏，用**常亮**的 navL 材质。
           原来挂 matStrobe（占空比不到 10%），后视里绝大多数时候是黑的 ——
           "有些常亮、有些在闪"里，这两颗属于常亮那一类。 */
        g.add(box(0.085, 0.085, 0.085, matNavL, [sx * 0.78, 1.44, 4.86]));
      }

      /* ---- 主翼：**一整片大三角翼**，从座舱隔板之后一路铺到机尾 ----
         历史上这里有两层翼面：一层 z≈0.55 的"前段翼"（MAINW，半展 2.38）
         加一层 z≈3.24 的"后段翼"（HSTAB，半展 3.34）。两层高度差 15cm、
         展长差 1m，后视里就是**两道错开的黑边**。现在合并成一片。
         【本轮·再放大】半展 3.34 → **4.70**（后视里翼尖从画面 52% 推到 73%）。
         现实中从座舱回头是**看不见翼尖**的 —— 座舱在整机纵向的
         前 1/3 处，翼展比机身长出四五倍。这里要的就是这个体感。
         同时根弦 3.00 → 3.30、根前缘前移到 z=1.20，让前缘后掠角维持在
         ≈33°（半展一放大，弦长不跟着长就成了"平板梯子"）。
         翼尖后缘仍与根部后缘齐平：根部 2.85+1.65 = 4.50、
         翼尖 2.85+1.53+0.12 = 4.50 ⇒ 后缘是一条直线。
         ⚠ 翼尖弦心仍是 4.38（= z 2.85 + sweep 1.53）——
         配重舱 / 航行灯 / 频闪三件的 z 全部按 4.38 摆，改翼必须守住这一条。 */
      const HSTAB = {
        span: 5.20, rootChord: 3.50, tipChord: 0.25,
        thick: 0.16, sweep: 1.63, dihedral: 0.12, y: -0.16, z: 2.75
      };
      /* 翼尖挂件一律由 span 推出来 —— 上一轮半展从 3.34 一路改到 4.70，
         写死的 3.36 / 3.60 / 3.54 会让灯全留在内翼上。 */
      const TIP_X = HSTAB.span;
      for (const sx of [-1, 1]) {
        g.add(wingMesh(sx, HSTAB));
        /* 翼尖配重：收成圆头的短舱。翼尖弦只有 0.24，短舱长 0.30 ——
           前后各探出 3cm，只留一点点圆头，"尖端基本是尖的、只平一点"。 */
        const wt = loftBody(-0.15, 0.15, 4, 12, function (t) {
          /* u = t（0..1 沿短舱本身的长度）。写 (t+0.15)/0.30 会得到
             0.5→1，`k` 从满半径一路收到 0 ⇒ 短舱变成一个"前头切平、
             后头收尖"的半椭球，也就是原来那个"平头灯泡"。 */
          const u = U.clamp01(t);
          const k = Math.sqrt(Math.max(0.04, 1 - Math.pow(2 * u - 1, 2)));
          return { hw: 0.15 * k, hh: 0.075 * k, n: 2 };
        }, matFrame, true);
        wt.position.set(sx * (TIP_X + 0.02), -0.02, 4.38);
        g.add(wt);
        /* ---- 翼尖航行灯：左红右绿（真实航行灯约定）----
           摆在翼尖**前缘**（z=4.28，正是翼尖前缘 4.26 的位置）：
           眼位 (0, 0.86, −0.10) 看翼尖是斜过去的，视线在配重舱所在的
           z=4.38 处只剩 x≈舱体边缘，会把灯的内半截挡掉（夜里就是半个"C"）。
           挪到前缘之后配重舱整个在灯后面，挡不到；真实战斗机的航行灯
           本来就装在翼尖前缘那个角上。
           【本轮·缩小】0.14×0.15×0.22 → **0.085×0.09×0.14**，
           灯罩同比缩到 0.115×0.12×0.19 —— 用户反馈"航行灯太大"。
           缩小的同时要保持"夜里远处还看得见"，靠的是灯罩那层半透明壳
           而不是灯块本身的体积。 */
        g.add(box(0.085, 0.09, 0.14,
          sx < 0 ? matNavL : matNavR, [sx * (TIP_X + 0.24), -0.02, 4.28]));
        /* 灯罩外的一圈弱光（同色、半透明）：只有 10cm 见方的实体灯块
           在夜里太"硬"，加一层壳才像"在发光"而不是"贴了个色块"。 */
        g.add(box(0.115, 0.12, 0.19,
          sx < 0 ? matNavGlowL : matNavGlowR, [sx * (TIP_X + 0.245), -0.02, 4.28]));
        /* 频闪灯：原来摆在 (span+0.20, +0.08, 4.62) —— 那已经在翼尖后缘
           **之外**了，从后视看是一小方块悬在空气里（"航行灯悬空"的一部分）。
           现在坐落在配重舱顶上（舱顶 y≈+0.055），压在翼尖弦中间。 */
        g.add(box(0.085, 0.085, 0.085, matStrobe, [sx * (TIP_X + 0.02), 0.055, 4.36]));
      }
      /* 平尾与后机身的整流罩：一颗**横向拉长的椭球**，把翼根与机身之间
         包圆。旧版是一只 0.72×0.26×0.86 的方盒，四个角正好卡在翼根上，
         就是"方块拼的"最刺眼的一处。 */
      const hFair = loftBody(-0.34, 0.34, 6, 20, function (t) {
        // u = t（同翼尖短舱：写成 (t+0.34)/0.68 会变成"半椭球"，一头切平）
        const u = U.clamp01(t);
        const k = Math.sqrt(Math.max(0.05, 1 - Math.pow(2 * u - 1, 2)));
        return { hw: 0.44 * k, hh: 0.19 * k, n: 2 };
      }, matHull, true);
      hFair.rotation.y = Math.PI / 2;
      hFair.position.set(0, -0.17, 3.36);
      g.add(hFair);

      if (fine) {
        /* ---- 方向舵 ×2：贴在两片垂尾后缘，形变与垂尾同步 ---- */
        for (const sx of [-1, 1]) {
          const rudGeo = new THREE.BoxGeometry(0.11, 1.32, 0.24, 1, 5, 1);
          rudGeo.translate(0, 0, 0.72);
          sweepFin(rudGeo, FIN_H);
          const rud = new THREE.Mesh(rudGeo, matHull);
          rud.position.set(sx * 0.60, 0.74, 4.05);
          /* 方向舵必须和垂尾**同一个外倾方向**（−sx），否则舵面会从
             垂尾里斜插出来 —— 这也是"垂尾穿模"的一半来源。 */
          rud.rotation.z = -sx * 0.21;
          g.add(rud);
        }

        /* ---- 主翼后缘的襟翼（取代原来的升降舵：鸭式布局没有平尾） ----
           主翼放大到半展 5.20 之后，原来 (z=4.50, 深 0.26) 的襟翼从后缘
           探出 13cm，远看是后缘上几个"挂在外面的小方块"。
           现在压到翼厚之内、只留 4cm 的铰链唇口。 */
        for (const sx of [-1, 1]) {
          g.add(box(1.70, 0.06, 0.20, matHull,
            [sx * 2.10, -0.075, 4.44], [0, sx * -0.10, sx * 0.03]));
        }

        /* ---- 双发短舱：包住喷口的整流罩 + 进气唇口。
           原实现把喷口直接吊在甲板上，像两根悬空的管子；
           补上短舱之后"发动机"才真的长在机身上。
           【本轮】短舱 / 唇口 / 尾锥全部换成旋成体：方盒短舱的四个角
           在后视里是四条笔直的硬边，换成椭圆截面后才像发动机舱。 */
        for (const sx of [-1, 1]) {
          // 短舱本体：前段略粗、后段略细，内缘插进后机身
          const nac = loftBody(3.36, 5.30, 12, 22, function (t) {
            const u = U.clamp01(t);
            const k = u < 0.12 ? 0.86 + u * 1.17 : 1 - (u - 0.12) * 0.22;
            return { hw: 0.37 * k, hh: 0.32 * k, cy: 0, n: 2.6 };
          }, matHull, true);
          nac.position.set(sx * 0.38, -0.26, 0);
          g.add(nac);
          // 进气唇口：一圈凸出的环，用略大的旋成体做（避免端面共面闪烁）
          const lip = loftBody(3.34, 3.48, 3, 22, function () {
            return { hw: 0.395, hh: 0.345, n: 2.6 };
          }, matFrame, true);
          lip.position.set(sx * 0.38, -0.26, 0);
          g.add(lip);
          // 尾段收敛：一段圆锥形的收口
          const tail = loftBody(5.28, 5.62, 5, 20, function (t) {
            const u = U.clamp01(t);
            return { hw: 0.30 * (1 - 0.18 * u), hh: 0.26 * (1 - 0.18 * u), n: 2.2 };
          }, matFrame, true);
          tail.position.set(sx * 0.38, -0.26, 0);
          g.add(tail);
        }

        /* ---- 机身面板分块线：几道深色薄片，把甲板拆成"有结构的面板"。
           只保留横向三道 —— 纵向长桁叠在贴图自身的面板线上会织成一整片
           方格"百家布"，那比不加更难看。 */
        /* 环向面板缝：三道细箍。
           【要点】机身已经变成曲面，旧版那种 1.04 宽的**平直薄条**会一头扎进
           机身、两头悬在空气里（曲线顶上根本找不到一条能贴住的直线）。
           改成"和机身同一条截面、只放大约 1%"的短箍 → 三面都严格贴着曲面。 */
        for (let i = 0; i < 3; i++) {
          const rz = 2.20 + i * 0.90;
          const rs = deckSec((rz - 1.15) / 3.90);
          g.add(loftBody(rz - 0.012, rz + 0.012, 2, 24, function () {
            return { hw: rs.hw * 1.010, hh: rs.hh * 1.010, cy: rs.cy, n: rs.n };
          }, matDark, false));
        }
        // 背部格栅（散热/附件舱）：落在机背脊线两侧的曲面上
        for (let i = 0; i < 3; i++) {
          g.add(box(0.10, 0.014, 0.06, matDark, [0.09, 0.030, 2.55 + i * 0.17]));
        }
        /* 静态放电刷：平尾后缘上的三根细锥。
           【本轮修正位置】旧版摆在 z=5.34 —— 而平尾后缘只有 4.80~4.88，
           三根锥其实是**悬在空气里**的。现在按后掠后的实际后缘位置摆。 */
        for (const sx of [-1, 1]) {
          for (let i = 0; i < 3; i++) {
            const t = new THREE.Mesh(
              new THREE.ConeGeometry(0.012, 0.16, 5), matFrame);
            t.rotation.x = Math.PI / 2;
            t.position.set(sx * (1.05 + i * 0.42), -0.08, 4.80 + i * 0.040);
            g.add(t);
          }
        }
      }

      /* ---- 【本轮删除】原来的"前段翼"（MAINW，半展 2.38 / z=0.55）----
         它就是上面那两道错开黑边的来源：与 HSTAB 展长差 1m、高度差 15cm，
         后视里读成"一片浮在另一片下面的板子"。翼根前缘已经由 HSTAB
         自己延伸到 z≈0.55，这一层完全被取代，留着只有坏处。 */

      /* ---- 双发喷口（坐标全部由 NOZ_X/Y/Z 推，与尾焰发射点同一组真值） ---- */
      for (const sx of [-1, 1]) {
        const noz = new THREE.Mesh(
          new THREE.CylinderGeometry(0.30, 0.26, 0.62, fine ? 18 : 12, 1, true), matNozzle
        );
        noz.rotation.x = Math.PI / 2;
        noz.position.set(sx * NOZ_X, NOZ_Y, NOZ_Z - 0.32);
        g.add(noz);
        // 喷口内壁的余温（纯发光片，不参与光照）
        const hot = new THREE.Mesh(new THREE.CircleGeometry(0.24, fine ? 18 : 12), matGlow);
        hot.position.set(sx * NOZ_X, NOZ_Y, NOZ_Z - 0.04);
        g.add(hot);
        if (fine) {
          // 收敛锥：喷口内部再往里收一圈 → 有"深进去"的层次
          const cone = new THREE.Mesh(
            new THREE.CylinderGeometry(0.26, 0.13, 0.30, 14, 1, true), matDark);
          cone.rotation.x = Math.PI / 2;
          cone.position.set(sx * NOZ_X, NOZ_Y, NOZ_Z + 0.24);
          g.add(cone);
          // 加力环：加力燃烧时喷口后方的一圈暖光
          const ring = new THREE.Mesh(
            new THREE.TorusGeometry(0.28, 0.022, 6, 18), matGlow);
          ring.position.set(sx * NOZ_X, NOZ_Y, NOZ_Z + 0.28);
          g.add(ring);
        }
      }

      /* 机身前端的一道青色箍：与仪表板遮光罩上那条同色，形成统一的气质。
         同样必须跟着曲面走 —— 旧版那根 1.04 宽的直条在椭圆截面上一头
         扎进机身、两头悬空 28cm。 */
      (function () {
        const rs = deckSec((1.26 - 1.15) / 3.90);
        g.add(loftBody(1.248, 1.272, 2, 24, function () {
          return { hw: rs.hw * 1.008, hh: rs.hh * 1.008, cy: rs.cy, n: rs.n };
        }, matTrim, false));
      })();
    },

    /* --------------------------------------------------------- 驱动驾驶杆 */
    /* 杆位 → 倾角。方向约定与真实驾驶杆一致，也就与"杆式鼠标"一致：
         · pitch > 0（拉升指令，杆式下 = 鼠标后移）→ 杆后拉（+Z，朝飞行员）；
         · pitch < 0（俯冲指令，杆式下 = 鼠标前推）→ 杆前推（−Z，朝机头）；
         · roll  > 0（右滚）→ 杆向右（+X）。
       因为输入的 pitch/roll 是**指令轴**（已经包含鼠标反转的映射），
       所以画面里的杆永远和鼠标移动方向一致。 */
    updateStick(pitchInput, rollInput, throttle01, dt) {
      if (!this.stick) return;
      const targetX = rollInput * 0.22;
      const targetZ = pitchInput * 0.24;
      const s = this.stick;
      s.rotation.z = U.dampTau(s.rotation.z, -targetX * 2.0, 0.06, dt);
      s.rotation.x = U.dampTau(s.rotation.x, targetZ * 2.0, 0.06, dt);

      if (this.throttle) {
        this.throttle.rotation.x = U.dampTau(
          this.throttle.rotation.x, -0.5 - throttle01 * 0.42, 0.15, dt
        );
      }

      /* A3 · 左侧油门轨滑块：跟着油门在轨上前后滑。
         轨道中心在 z = −0.92，行程 ±0.115（轨道全长 0.30，留出两端余量），
         y 不参与。**x 必须就着重心所在的 z 重新取 hw**（走 wallXAt 唯一入口），
         否则滑块滑到轨道一头就会被收腰的墙吃掉或浮空（"一件一算"）。
         位置用 dampTau 平滑，与驾驶杆同一节奏，不会出现"油门跳"。

         【穿模修正】定位基准与 sideWallDecor 里的 plate/knob 完全一致：
         以"朝舱内的那一面"贴住 `wallXAt(z) − 0.003` 为准，
         中心的 |x| = wallX − 0.003 − halfLen。
         halfLen 取**胶囊总长的一半**（= len/2 + r），因为胶囊两端是半球；
         旧版按 len/2 定位，半球那多出来的 r 就捅穿了墙面。
         这里恒定比轨道再往外 6mm（GRIP_STAND），让滑块"骑"在轨道面上，
         不会和轨道齿互相穿插。 */
      /* 侧台油门台上的拉杆：油门越大越往前（rotation.x −0.30 → −0.85）。
         第 108 轮把"墙上的油门轨 + 滑块"整段换成了台面上的**油门台**，
         所以这里只驱动那根拉杆，不再做贴墙贴合的三角计算。 */
      const lv = this._throttleLever;
      if (lv) {
        lv.rotation.x = U.dampTau(lv.rotation.x, -0.30 - throttle01 * 0.55, 0.15, dt);
      }
    },

    /* ----------------------------------------------------- 仪表板实时画面 */
    /* 20Hz 刷新足够读表，同时把 Canvas2D 的开销压到每帧 1/3 以下。
       数据全部从 Player / Game 现取，不额外维护副本，避免状态不同步。 */
    updateInstruments(dt) {
      this.tickScreens(dt);
      if (!this._panelCtx) return;
      this._panelTimer -= dt;
      if (this._panelTimer > 0) return;
      this._panelTimer = 0.05;

      const P = AC.Player;
      if (!P) return;
      const G = AC.Game;
      const st = this._instState;

      st.time += dt;
      st.kmh = P.getSpeedKmh();
      st.maxKmh = CFG_MAXBURNER_KMH;
      st.alt = P.pos.y;
      st.agl = P.altitudeAGL === undefined ? P.pos.y : P.altitudeAGL;
      /* 升降率 = +vy（爬升为正）。旧版这里是 -vy，于是爬升时仪表显示"下降" ——
         与 HUD 左列的"▲上升 / ▼下降"是同一个符号约定，两边必须一致。 */
      st.vs = P.vy || 0;
      /* G 载荷：取**带符号**的 _gRead（不是 gLoad，那个是模长）。
         旧局/未初始化时兜底成 1（平飞），避免仪表读 undefined。 */
      st.gLoad = (typeof P._gRead === 'number' && isFinite(P._gRead)) ? P._gRead : 1;
      st.throttle = P.throttle;
      st.burner = P.burnerActive;
      st.heat = P.heat / P_MAXHEAT;
      st.overheat = P.overheated;
      st.missiles = P.missileCount;
      st.flares = P.flareCount;
      st.health = P.health / P_MAXHEALTH;
      /* 加力能量与波次/得分：四周数据面板默认是关的（CFG.hud.panels），
         不补进仪表盘，玩家就完全看不到这两项。 */
      st.energy = P.energy / P_MAXENERGY;
      st.wave = G ? G.wave : 0;
      st.kills = G ? G.kills : 0;
      st.score = G ? Math.round(G.displayScore) : 0;
      /* 失速灯：速度阈值与迎角阈值（气动层）任一成立 —— 与 HUD、音频告警同一口径 */
      st.stall = P.speed < P_STALL * 1.12 || !!P.aeroStall;
      st.missileWarn = !!(G && G.incomingMissiles && G.incomingMissiles.length);
      /* ⚠ 血量告警的**唯一真源**是 CFG.audio.hullWarnFrac（0.50）——
         音频告警与仪表灯必须同一个阈值，否则会出现"耳朵已经在响、
         灯还是黑的"（曾经的 0.3 就是这么来的）。
         这里读同一个字段，不再各自写一个数。 */
      const HULL_THR = (CFG.audio && CFG.audio.hullWarnFrac !== undefined)
        ? CFG.audio.hullWarnFrac : 0.50;
      st.hullWarn = st.health < HULL_THR;
      st.master = st.missileWarn || st.stall || st.overheat || st.hullWarn ||
        (st.agl < 220);

      /* ---- 雷达 contacts：航向向上（heading-up）水平坐标 ----
         【本轮修"雷达不准"】旧版把水平差向量用**完整四元数**反变换 ——
         机体一俯仰/滚转，水平方位就被立体旋转扭歪（爬升时敌机"飘"到侧面）。
         雷达只画水平面：取机头的**水平投影**为"上"做一次平面旋转就够了，
         无论机体怎么翻滚，雷达上的方位都稳定：
           中心 = 本机，上 = 机头方向，右 = 机体右侧。
         contact 编码：x = 右向分量，z = 前向分量（画图时向上）。
         kind：0 = 敌机（实心三角）、1 = 友机（空心圆）、2 = 来袭导弹（红菱）。 */
      st.radarRange = AC.Radar ? AC.Radar.range() : 4200;
      st.radarDots = AC.Radar ? AC.Radar.dots() : 1;
      let n = 0;
      if (G) {
        let fx = P.forward.x, fz = P.forward.z;
        const fl = Math.sqrt(fx * fx + fz * fz);
        if (fl < 1e-4) { fx = 0; fz = -1; } else { fx /= fl; fz /= fl; }
        const rxv = -fz, rzv = fx;               // 水平面上的"右"单位向量
        const self = this;
        const addContacts = function (list, kind, aliveKey) {
          for (let i = 0; i < list.length; i++) {
            const e = list[i];
            if (!e) continue;
            if (aliveKey && !e[aliveKey]) continue;
            const dx = e.x - P.pos.x, dz = e.z - P.pos.z;
            if (n >= self._contacts.length) {
              self._contacts.push({ x: 0, z: 0, kind: 0, lock: false });
            }
            const c = self._contacts[n++];
            c.x = rxv * dx + rzv * dz;           // 右向分量
            c.z = fx * dx + fz * dz;             // 前向分量
            c.kind = kind;
            c.lock = kind === 0 && P.lockTarget === e;
          }
        };
        addContacts(G.enemies, 0, 'alive');
        st.enemyCount = G.enemies.length;
        if (G.allies) {
          addContacts(G.allies, 1, 'alive');
          st.allyCount = G.allies.length;
        } else {
          st.allyCount = 0;
        }
        /* 来袭导弹：Game._updateThreat 已筛过的"正在追玩家"清单，
           在雷达上画红菱 —— 报警灯告诉你"有导弹"，雷达告诉你"从哪来"。 */
        const before = n;
        if (G.incomingMissiles) addContacts(G.incomingMissiles, 2, 'active');
        st.missileCount = n - before;

        /* ---- 对海：舰艇（kind 3）与后方补给点（kind 4）----
           舰艇用实体对象直接进同一套投影；补给点是一个固定坐标，
           没有对象可传，这里手写一条（每帧只多一次三角函数复用）。 */
        if (AC.Sea && AC.Sea.active) {
          /* kind 3 = 敌舰（灰方框）、kind 5 = 我舰（青方框） */
          addContacts(AC.Sea.enemyShips || [], 3, 'alive');
          addContacts(AC.Sea.allyShips || [], 5, 'alive');
          const h = AC.Sea.home;
          if (h) {
            if (n >= self._contacts.length) {
              self._contacts.push({ x: 0, z: 0, kind: 0, lock: false });
            }
            const c = self._contacts[n++];
            const dx = h.x - P.pos.x, dz = h.z - P.pos.z;
            c.x = rxv * dx + rzv * dz;
            c.z = fx * dx + fz * dz;
            c.kind = 4;
            c.lock = false;
          }
        }
      }
      st.contactCount = n;
      /* RWR 威胁数：只数 game.threats（唯一真源），不在这里另算一套 */
      st.threatCount = (G && G.threats) ? G.threats.length : 0;

      /* ---- 水平仪：姿态角 + 重绘 ----
         pitch = asin(forward.y)（抬头为正）、bank = atan2(−right.y, up.y)
         （右滚为正）—— 与 11-hud.js 的 _drawAttitude 逐字同源。
         f/up/right 是 Player 每帧算好的机体三轴（世界系），这里只做三角换算。 */
      st.pitch = Math.asin(U.clamp(P.forward.y, -1, 1));
      st.bank = Math.atan2(-P.right.y, P.up.y);
      if (this._levelCtx) {
        AC.MFD.level(this._levelCtx, this._levelCanvas.width, this._levelCanvas.height, st);
        this._levelTex.needsUpdate = true;
      }

      /* ---- 二层台面的三项：航向 / 马赫 / 目标 ----
         航向取机头**水平投影**的方位（与仪表雷达同一套"前 = 0°"），
         不取速度方向 —— 侧滑时飞行员要知道的是机头指哪儿。
         马赫按海平面音速 1225 km/h 折算（全机只此一处口径）。 */
      {
        const f = P.forward;
        let hdg = Math.atan2(f.x, -f.z) * 180 / Math.PI;
        if (hdg < 0) hdg += 360;
        st.heading = hdg;
        st.mach = st.kmh / 1225;
        /* ⚠ 判据用 lockTarget 而不是 locked：锁定要持续照射 1~2 秒，
           等 locked 才出读数的话，玩家在最需要"这架还有多远"的接近段
           反而看不到 —— 未锁定就用暗色表示"已捕获、未锁定"。 */
        const t = (P.lockTarget && P.lockTarget.alive) ? P.lockTarget : null;
        st.tgtLocked = !!P.locked;
        if (t) {
          const dx = t.x - P.pos.x, dy = t.y - P.pos.y, dz = t.z - P.pos.z;
          const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
          const rvx = (P.vx || 0) - (t.vx || 0);
          const rvy = (P.vy || 0) - (t.vy || 0);
          const rvz = (P.vz || 0) - (t.vz || 0);
          st.tgtDist = d;
          /* 闭速率 = 相对速度在**视线**上的投影，正 = 正在接近。
             视线 dir = (目标 − 我) / d，相对速度取 **(我 − 目标)**：
                rv · dir > 0  ⇔  我在沿"我 → 目标"的方向靠近它  ⇔  接近
             ⚠ 上一版多取了一个负号，追尾时读数会反过来显示"正在远离" ——
             这是台面上唯一一处必须在真机上才能看出对错的符号。 */
          st.tgtClose = (rvx * dx + rvy * dy + rvz * dz) / d;
          st.tgtDy = dy;
        } else {
          st.tgtDist = null;
        }
      }
      if (this._tierCtx) {
        drawUpperTier(this._tierCtx, this._tierCv.width, this._tierCv.height, st);
        this._tierTex.needsUpdate = true;
      }

      AC.MFD.panel(this._panelCtx, this._panelW, this._panelH, st);
      this._panelTex.needsUpdate = true;
    },

    /* ---- 仅供测试的确定性重绘 ----
       把面板按**给定状态**画一遍并返回 PNG dataURL，全程不读 Player / Game。
       用途一：版式重构前后做逐像素比对（证明"只挪位置、不改渲染"）。
       用途二：探针在固定状态下对版式做像素级断言，不受实时状态影响。 */
    drawPanelSnapshot(state) {
      if (!this._panelCtx) return null;
      AC.MFD.panel(this._panelCtx, this._panelW, this._panelH, state);
      return this._panelCanvas.toDataURL('image/png');
    },

    /* 水平仪的同款接口：按给定 pitch / bank 画一遍并返回 PNG dataURL。
       探针据此对"蓝天在上 / 红地在下 / 白色标线数字"做像素级断言，
       不必让飞机真的飞起来。 */
    drawLevelSnapshot(pitch, bank) {
      if (!this._levelCtx) return null;
      AC.MFD.level(this._levelCtx, this._levelCanvas.width, this._levelCanvas.height,
        { pitch: pitch || 0, bank: bank || 0 });
      return this._levelCanvas.toDataURL('image/png');
    },

    /* 第 177 轮：自由视角下的可点击座舱热点。模型/旧仪表可用 userData.clickable + onClick 或 registerClickable。
       clickAt 接收屏幕像素；clickScreenCenter 从准星中心发射。返回是否命中并消费该次点击。 */
    cycleMFDPage() {
      var order = ['fcs', 'tgt', 'threat'], i = order.indexOf(this._page);
      var next = order[(i + 1 + order.length) % order.length];
      this._page = next; this._pageWant = null; this._pageFade = 0.10; this._manualPageUntil = Date.now() + 5000;
      if (AC.Audio && AC.Audio.uiClick) { try { AC.Audio.uiClick(); } catch (e) {} }
      return next;
    },
    registerClickable(object, handler) { if (!object) return; object.userData.clickable = true; if (handler) object.userData.onClick = handler; },
    _clickNdc(nx, ny) {
      const P = AC.Player; if (!P || !P.camera || !this.group || !THREE || !THREE.Raycaster) return false;
      try {
        const rc = new THREE.Raycaster(); rc.setFromCamera({ x: nx, y: ny }, P.camera);
        const hits = rc.intersectObject(this.group, true);
        for (let i = 0; i < hits.length; i++) {
          let o = hits[i].object;
          while (o && o !== this.group) {
            if (o.userData && (o.userData.clickable || typeof o.userData.onClick === 'function')) {
              if (typeof o.userData.onClick === 'function') o.userData.onClick(o, hits[i]); else if (this.onHotspotClick) this.onHotspotClick(o, hits[i]);
              this.lastHotspot = o.name || o.id || 'hotspot'; return true;
            }
            o = o.parent;
          }
          const hitObj = hits[i].object;
          if (hitObj && /Screen$/i.test(hitObj.name || '')) {
            hitObj.userData.clickable = true; this.lastHotspot = hitObj.name;
            if (/jetStateUnitScreen|jetScreen/i.test(hitObj.name || '') && this.cycleMFDPage) this.cycleMFDPage();
            else if (typeof this.onHotspotClick === 'function') this.onHotspotClick(hitObj, hits[i]);
            return true;
          }
        }
      } catch (e) {}
      return false;
    },
    clickAt(clientX, clientY) {
      const cv = document.getElementById('gl'); if (!cv) return false;
      const r = cv.getBoundingClientRect(); if (!r.width || !r.height) return false;
      return this._clickNdc(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
    },
    clickScreenCenter() { return this._clickNdc(0, 0); },

    setVisible(v) {
      if (this.group) this.group.visible = v;
    },

    /* ---- RWR 页（雷达告警接收机）：每帧调用，内置 15Hz 节流 ----
       【为什么把这一页从 NAV 地图换掉】底部 HUD 已经有一个 3600m 的圆形
       雷达提供位置态势，NAV 页与它高度重叠；而"谁在照我、从哪个方向照"
       原本只有屏幕四角的锁定括号在提示，且**不给方位**。RWR 补的正是这块。
       （NAV 唯一独有的是岛屿轮廓；需要地形参考时，打开系统设置里的
       "四周数据面板"，底部雷达 + 目视足够。）

       【画面】机头朝上（与底部雷达、原 NAV 页同一约定，不跟相机滚转 ——
       否则盘面会跟着翻滚，"几点钟方向"就没法读了）：
         · 方位环 + 刻度：每 10° 一短、每 30° 一长，四角标 前/右/后/左。
           刻意**不画距离环**：RWR 是被动测向，没有距离信息，
           画了会暗示一层并不存在的数据。
         · 三类威胁各一种符号、各占一个半径档（越靠外越紧迫）：
             搜索照射     暗淡空心圆 + 中心点
             跟踪照射     红色实心方框（外圈方框，随锁定进度变大）
             主动雷达导弹 白色星芒 + 红色虚线圈（闪烁）
         · 符号旁的 +/− 表示威胁在头顶/脚下（与底部雷达同一套符号语言）；
         · 中央 = 本机符号（小三角，永远指向画面上方）。
       【数据】只读 game.threats —— 方位/等级/ID 全由 12-game._updateThreats
         统一算出（唯一真源）。本页不自己算第二套，否则盘面和提示音
         迟早会对不上（和"HUD 统一算 _lockAlarm 供音频取用"同一个理由）。
       【尺寸】盘半径 R 与圆心 cy 要一起看：96 高的画布上，
         「前」字要落在页眉之下、「后」字要落在画布之内。 */
    updateRecon(dt, game) {
      if (!this._reconCtx || !game) return;
      const P = AC.Player;
      if (!P || !P.alive || !this.group || !this.group.visible) return;
      if (game.state !== 'playing' && game.state !== 'paused') return;
      /* 3Hz：雷达类仪表统一节奏，点会一跳一跳 —— 这才是仪表该有的样子 */
      this._reconT -= dt;
      if (this._reconT > 0) return;
      this._reconT = 1 / 3;

      /* 【仪表 MFD 化】绘制整段交给 AC.MFD（src/06b-mfd.js）。
         威胁列表的唯一真源仍是 game.threats（12-game._updateThreats），
         这一层只管排版，不重算方位。 */
      AC.MFD.rwr(this._reconCtx, this._reconCv.width, this._reconCv.height);
      this._reconTex.needsUpdate = true;

      /* 同一个 3Hz 节拍把台面另外三块屏一起刷掉 —— 五块屏共用一条时间轴，
         不会出现"一块在动、一块停着"的错位感。
         ⚠ 第 106 轮起，第 4 块屏（机体状态 / 目标 / 威胁）**独立成 10Hz**：
         它会在锁定、被锁定时切页，3Hz 下切页黑场只有一帧、还会让锁定进度
         一跳一跳；其余三块仍按 3Hz。 */
      this._paintWing(game);
      this._paintRadar();
    },

    /* ============ 台面屏的每帧推进（3Hz 绘制之间的状态） ============
       三件事必须**每帧**做，不能跟着 3Hz 走：
         ① 扫描相位与损伤倒计时 —— 跟 3Hz 走会变成"跳秒"；
         ② 受击检测 —— 两帧内连挨两下会漏掉第一次；
         ③ 友机轮换计时 —— 5 秒的精度不该被 0.33 秒量化。 */
    tickScreens(dt) {
      if (!this._jetDmg) return;      // build 未完成（大厅 / 重建中）
      this._bT += dt;

      const P = AC.Player;
      if (P && typeof P._hitSeq === 'number' && P._hitSeq !== this._hitSeq) {
        this._hitSeq = P._hitSeq;
        const d = P._hitDir;
        let blk = 3;
        if (d) {
          /* 来袭点在机体哪个象限：前后看 f，左右看 r。
             只取一个主方向 —— 斜后方打进来时算机尾，够"读得出被咬尾"。 */
          if (Math.abs(d.f) >= Math.abs(d.r)) blk = (d.f >= 0) ? 0 : 4;
          else blk = (d.r >= 0) ? 2 : 1;
        }
        this._jetDmg[blk] = 10;
      }
      for (let i = 0; i < this._jetDmg.length; i++) {
        if (this._jetDmg[i] > 0) {
          this._jetDmg[i] = Math.max(0, this._jetDmg[i] - dt);
        }
      }

      /* B 显单独 5Hz：这一块是唯一"有东西在动"的屏，跟 3Hz 会显得在瞬移。
         其余四块仍走 updateRecon 的 3Hz。 */
      this._bDrawT -= dt;
      if (this._bDrawT <= 0) {
        this._bDrawT = 1 / 5;
        this._paintB(AC.Game);
      }

      /* 友机轮换：5 秒一换，换的瞬间黑屏 0.3 秒 */
      this._wgT += dt;
      if (this._wgT >= 5) {
        this._wgT -= 5;
        this._wgIdx++;
        this._wgBlank = 0.3;
      } else if (this._wgBlank > 0) {
        this._wgBlank = Math.max(0, this._wgBlank - dt);
      }

      /* ---- 第 4 块屏：事件切页 + 10Hz 重绘（第 106 轮）----
         切页判定必须每帧跑：它靠"条件持续多久"来防抖，
         跟着 3Hz 走会把 0.35s 的进入延迟量化成 0.33/0.66 两档。 */
      this._updatePage(dt);
      if (this._pageFade > 0) this._pageFade = Math.max(0, this._pageFade - dt);
      this._jetT -= dt;
      if (this._jetT <= 0) {
        this._jetT = 0.1;
        this._paintJet();
      }
    },

    /* =============== 第 4 块屏的切页状态机（第 106 轮）===============
       三个页面：FCS（常驻）/ TGT（锁定敌机）/ THREAT（被照射或导弹来袭）。
       设计口径：
         · **只抢这一块屏**，不碰其余四块 —— 用户明确要求"只切其中一小块"；
         · 优先级 THREAT > TGT > FCS（防御压过进攻，真机同样是这个次序）；
         · 三级防抖，专门对付"刚锁定就脱锁"这种连续跳变：
             ① 进入延迟：威胁 0.15 s、目标 0.35 s（条件要持续存在才算数）；
             ② 最小驻留：切到新页后 1.2 s 内不再允许跳走；
             ③ 切页黑场：0.10 s 的快速压黑（真机 CRT 换页就是一瞬，
                但没有这层压黑时，两页的字会"叠"在同一帧里）。
         结果：短暂脱锁 / 短暂刷新目标都不会让屏幕来回闪。 */
    _updatePage(dt) {
      const G = AC.Game;
      const P = AC.Player;
      /* 不在战斗中（菜单 / 结算 / 阵亡）：直接回到常驻页，不留残像 */
      if (!G || G.state !== 'playing' || !P || !P.alive) {
        this._page = 'fcs';
        this._pageWant = null;
        this._pageT = 0;
        this._pageDwell = 0;
        return;
      }
      if (this._manualPageUntil) { if (Date.now() < this._manualPageUntil) return; this._manualPageUntil = 0; }
      const want = this._pageWantNow(G, P);
      this._pageDwell += dt;
      if (want === this._page) {           // 已经是目标页：清掉挂起的候选
        this._pageWant = null;
        this._pageT = 0;
        return;
      }
      if (want !== this._pageWant) {       // 候选变了：重新计时
        this._pageWant = want;
        this._pageT = 0;
      }
      this._pageT += dt;
      const enter = want === 'threat' ? 0.15 : 0.35;
      if (this._pageT >= enter && this._pageDwell >= 1.2) {
        this._page = want;
        this._pageWant = null;
        this._pageT = 0;
        this._pageDwell = 0;
        this._pageFade = 0.10;
      }
    },

    /* 当前"应该显示哪一页"（无状态，纯判据；探针可直接调它断言优先级） */
    _pageWantNow(game, P) {
      const th = (game && game.threats) || [];
      for (let i = 0; i < th.length; i++) {
        const t = th[i];
        if (t && t.kind >= 1) return 'threat';
      }
      if (P && P.locked && P.lockTarget && P.lockTarget.alive) return 'tgt';
      return 'fcs';
    },

    /* =============== 侦察吊舱（第 109 轮）===============
       规则（用户口径）：
         · 锁定敌机 → 第 3 块屏切成吊舱画面，**不做整块跳变**（0.18s 黑场 + 相机缓动）；
         · 一直跟到"锁它之后发射的那枚导弹爆炸"；打了多枚就以最后一枚为准；
           目标被击落也退出；
         · 中途锁了别的目标 → 立刻改跟新目标（最新优先）；
         · **最高优先级 = 中键标记**：锁定中按中键钉住这架，之后锁别的也还看它；
           对空白处按中键 / 再对别的按中键 = 取消标记。
       目标可以是飞机，也可以是舰（Ship），未来加别的敌人只要能被 _podData() 描述。 */

    /* 中键：标记 / 取消标记当前锁定目标。返回是否处于"已标记"状态。 */
    podMark() {
      const pod = this._pod, P = AC.Player;
      if (!pod || !P) return false;
      if (!P.locked || !P.lockTarget) {
        /* 对空白处按中键：取消标记，并把吊舱放开（回 B 显） */
        pod.marked = null;
        pod.target = null;
        pod.missiles.length = 0;
        return false;
      }
      pod.marked = (pod.marked === P.lockTarget) ? null : P.lockTarget;
      if (pod.marked) {
        pod.target = pod.marked;
        pod.missiles.length = 0;
        pod.init = false;
      }
      return !!pod.marked;
    },

    /* 玩家发射导弹时登记 —— 吊舱要跟到最后一枚爆炸 */
    podOnMissile(m, tgt) {
      const pod = this._pod;
      if (!pod || !m) return;
      const target = tgt || pod.target;
      if (!target) return;
      if (pod.target !== target) { pod.target = target; pod.missiles.length = 0; }
      pod.missiles.push(m);
    },

    /* 目标是否还"活着"：飞机看 alive，舰看 sunk */
    _podAlive(t) {
      if (!t) return false;
      if (typeof t.alive === 'boolean') return t.alive;
      if (typeof t.sunk === 'boolean') return !t.sunk;
      return true;
    },

    _podMissilesAlive() {
      const list = this._pod ? this._pod.missiles : null;
      if (!list || !list.length) return false;
      for (let i = 0; i < list.length; i++) if (list[i] && list[i].alive) return true;
      return false;
    },

    /* 当前该看谁（第 111 轮改口径）：
       标记 > 当前锁定 > **已经跟上的那个目标**。
       ⚠ 原来最后一档要求"还有未爆导弹"，于是目标一脱锁、导弹还没飞到时吊舱就
       退出了 —— 用户看到的"只能锁住刚出现那一下"就是这个。吊舱是**传感器**，
       它一旦转过去就应当一直盯着，直到目标被击落 / 换目标 / 手动取消。 */
    _podPick(P) {
      const pod = this._pod;
      if (!pod) return null;
      if (pod.marked && !this._podAlive(pod.marked)) pod.marked = null;
      if (pod.marked) return pod.marked;
      const lt = (P.locked && P.lockTarget) ? P.lockTarget : null;
      if (lt && this._podAlive(lt)) {
        if (pod.target && pod.target !== lt) { pod.missiles.length = 0; pod.init = false; }
        pod.target = lt;
        return lt;
      }
      /* 没锁定：继续盯住已经跟上的目标（只要它还活着） */
      if (pod.target && this._podAlive(pod.target)) return pod.target;
      return null;
    },

    /* 目标描述：位置 / 半径（决定自动变焦）/ 名称 / 状态 */
    _podData(t) {
      if (!t) return null;
      const isShip = (typeof t.alive !== 'boolean');
      const rad = isShip ? Math.max(40, (t.halfW || t.len * 0.25 || 60))
        : Math.max(5, t.hitRadius || 8);
      return {
        pos: { x: t.x, y: t.y + (t.dieMode ? -6 : 0), z: t.z },
        rad: rad,
        name: (t.def && t.def.code) ? t.def.code : (isShip ? 'SHIP' : 'TGT'),
        isShip: isShip,
        label: (t.def && t.def.name) ? t.def.name : '',
        sunk: !!t.sunk
      };
    },

    _podSetActive(on) {
      const pod = this._pod;
      if (!pod || pod.active === on) return;
      pod.active = on;
      pod.acc = 999;         // 激活后**下一帧立刻渲**，别让屏上还挂着旧画面
      pod.flash = 0.18;      // 切页黑场：不是硬跳变
      pod.init = false;      // 重新进入时相机直接对准目标，不从旧姿态甩过来
      if (!on) this._paintB(AC.Game);   // 立刻把 B 显画回来，别留吊舱残像
    },

    /* 切页黑场：pod.flash 由 renderPod 每帧递减，这里只负责画 */
    _podFlash(ctx, w, h) {
      const pod = this._pod;
      if (!pod || pod.flash <= 0) return;
      const a = U.clamp01(pod.flash / 0.18) * 0.82;
      ctx.fillStyle = 'rgba(0,0,0,' + a.toFixed(3) + ')';
      ctx.fillRect(0, 0, w, h);
    },

    /* 由 12-game.render 每帧调用（在主画面之前） */
    renderPod(dt, renderer, scene, P, G) {
      const pod = this._pod, RT = this._podRT, bctx = this._bCtx;
      if (!pod || !RT || !renderer || !bctx) return;
      if (pod.flash > 0) pod.flash = Math.max(0, pod.flash - dt);
      const playing = G && (G.state === 'playing' || G.state === 'paused');
      if (!P || !P.alive || !playing) { this._podSetActive(false); return; }
      const tgt = this._podPick(P);
      if (!tgt) { this._podSetActive(false); return; }
      const info = this._podData(tgt);
      if (!info) { this._podSetActive(false); return; }
      this._podSetActive(true);

      /* 【第 110 轮】6Hz + 屏不可见时不渲：吊舱是背景小窗，
         6Hz 已经能读出"在跟踪"，再多只会白烧 GPU。 */
      if (this._bUnit && !this._bUnit.visible) return;
      pod.acc += dt;
      if (pod.acc < 1 / (this._POD_HZ || 8)) return;
      pod.dtAcc = pod.acc;          // 这一段真正过去的时间（给相机阻尼用）
      pod.acc = 0;

      const cam = this._podCam;
      /* 吊舱机位：机腹前下方（座舱坐标系，−Z 朝机头） */
      _podV.set(0, -0.58, -2.30).applyQuaternion(P.quat).add(P.pos);
      cam.position.copy(_podV);
      this._podP.set(info.pos.x, info.pos.y, info.pos.z);
      /* Matrix4.lookAt(eye, target, up) 得到的是"相机朝向 target"的旋转
         （它内部把 +Z 指向 eye，也就是 −Z 指向 target）。 */
      this._podAimM.lookAt(cam.position, this._podP, this._podUp);
      this._podAimQ.setFromRotationMatrix(this._podAimM);
      /* 【第 111 轮·关键修正】直接对准，不再做"每帧一小步"的 slerp。
         原来那行 slerp 用的是**单帧 dt**（0.016），却只有 6Hz 才执行一次 ——
         阻尼时间常数被拉成约 1.6 秒，吊舱镜头永远追不上机动中的目标：
         用户看到的"锁住一会儿就飞出去了"就是它。
         吊舱是陀螺稳定的传感器，本来就该指向哪就指到哪。 */
      if (!pod.init) { cam.quaternion.copy(this._podAimQ); pod.init = true; }
      else cam.quaternion.slerp(this._podAimQ, 1 - Math.exp(-pod.dtAcc / 0.05));
      /* 自动变焦：让目标大约占画面 1/3（真吊舱也是这么调的） */
      const dist = Math.max(20, cam.position.distanceTo(info.pos));
      const wantFov = U.clamp(
        2 * Math.atan(info.rad * 2.6 / dist) * 180 / Math.PI, 2.4, 26);
      cam.fov = U.clamp(U.dampTau(cam.fov, wantFov, 0.22, pod.dtAcc), 2, 30);
      cam.aspect = RT.width / RT.height;
      cam.updateProjectionMatrix();

      /* 渲染：藏起座舱（吊舱镜头里不该出现舱体，也省一半三角形） */
      const prevRT = renderer.getRenderTarget();
      const wasVis = this.group ? this.group.visible : true;
      if (this.group) this.group.visible = false;
      /* 同时藏掉所有"面向相机的加性特效"（导航灯光晕 / 频闪 / 尾焰 / 粒子）。
         它们是按主相机距离调过尺寸的 Sprite/Points，在 2° 视场的吊舱里会变成
         几个直径几十米的灰白圆盘，把目标糊掉。 */
      const hidden = this._podHideFx(scene);
      renderer.setRenderTarget(RT);
      renderer.clear();
      renderer.render(scene, cam);
      renderer.setRenderTarget(prevRT);
      for (let i = 0; i < hidden.length; i++) hidden[i].visible = true;
      if (this.group) this.group.visible = wasVis;

      renderer.readRenderTargetPixels(RT, 0, 0, RT.width, RT.height, this._podBuf);
      this._podBlit(info);
    },

    /* 吊舱渲染前把特效层藏掉（Sprite / Points / 加性材质），返回被藏的列表 */
    _podHideFx(scene) {
      const hidden = [];
      if (!scene || !scene.traverse) return hidden;
      scene.traverse(function (o) {
        if (!o || !o.visible) return;
        let hide = false;
        if (o.isSprite || o.isPoints || o.isLine) hide = true;
        if (!hide && o.isMesh && o.material && o.material.blending === THREE.AdditiveBlending) {
          hide = true;
        }
        if (hide) { o.visible = false; hidden.push(o); }
      });
      return hidden;
    },

    /* 读回的像素 → 黑白 → 画进 B 显画布 → 叠 TGP 图元 */
    _podBlit(info) {
      const RT = this._podRT, w = RT.width, h = RT.height;
      const src = this._podBuf, cv = this._podCv, ctx = this._podCtx;
      if (!this._podImg) this._podImg = ctx.createImageData(w, h);
      const dst = this._podImg.data;
      for (let y = 0; y < h; y++) {
        const sy = (h - 1 - y) * w * 4;     // WebGL 像素自下而上
        const dy = y * w * 4;
        for (let x = 0; x < w; x++) {
          const i = sy + x * 4, o = dy + x * 4;
          const v = src[i] * 0.299 + src[i + 1] * 0.587 + src[i + 2] * 0.114;
          /* **反相**成红外吊舱的观感：天空是黑的、目标是亮的。
             直接拿可见光的灰度会把正片天空（~240）整片刷白，目标反而看不出来；
             反相之后天空 ≈15（黑）、机体 ≈200（亮），一眼就是"吊舱画面"。 */
          const inv = 255 - v;
          const g2 = inv < 96 ? inv * 0.72 : Math.min(255, (inv - 96) * 1.35 + 68);
          dst[o] = dst[o + 1] = dst[o + 2] = g2;
          dst[o + 3] = 255;
        }
      }
      ctx.putImageData(this._podImg, 0, 0);

      const W = this._bCv.width, H = this._bCv.height, g = this._bCtx;
      g.save();
      g.drawImage(cv, 0, 0, W, H);
      /* ---- 目标跟踪框（第 110 轮）----
         128×64 的画面里，敌机可能只有几个像素；没有框根本看不出"锁的是谁"。
         做法是把目标位置用吊舱相机投影到这张画布上，画一个琥珀色方框 +
         机型号。框只在画面内才画（目标偏出视野时就不硬套一个假框）。 */
      const tp = _podV3.set(info.pos.x, info.pos.y, info.pos.z).project(this._podCam);
      if (tp.z > -1 && tp.z < 1) {
        const px = (tp.x * 0.5 + 0.5) * W;
        const py = (-tp.y * 0.5 + 0.5) * H;
        if (px > 10 && px < W - 10 && py > 8 && py < H - 8) {
          const half = 16;
          g.strokeStyle = 'rgba(255,196,92,0.95)';
          g.lineWidth = 2;
          g.strokeRect(px - half, py - half, half * 2, half * 2);
          /* 四角刻线：真吊舱的跟踪框就是这个画法 */
          g.lineWidth = 3;
          g.beginPath();
          const c = 7;
          g.moveTo(px - half, py - half + c); g.lineTo(px - half, py - half); g.lineTo(px - half + c, py - half);
          g.moveTo(px + half - c, py - half); g.lineTo(px + half, py - half); g.lineTo(px + half, py - half + c);
          g.moveTo(px - half, py + half - c); g.lineTo(px - half, py + half); g.lineTo(px - half + c, py + half);
          g.moveTo(px + half - c, py + half); g.lineTo(px + half, py + half); g.lineTo(px + half, py + half - c);
          g.stroke();
          g.font = '600 12px "Noto Sans SC", monospace';
          g.fillStyle = 'rgba(255,196,92,0.95)';
          g.textAlign = 'left';
          g.fillText(info.name, px + half + 5, py - half + 11);
        }
      }
      g.fillStyle = 'rgba(120,255,170,0.05)';
      g.fillRect(0, 0, W, H);
      /* 四角括号 */
      const bx0 = 26, bx1 = W - 26, by0 = 14, by1 = H - 14, cl = 22;
      g.strokeStyle = 'rgba(190,255,214,0.72)';
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(bx0, by0 + cl); g.lineTo(bx0, by0); g.lineTo(bx0 + cl, by0);
      g.moveTo(bx1 - cl, by0); g.lineTo(bx1, by0); g.lineTo(bx1, by0 + cl);
      g.moveTo(bx0, by1 - cl); g.lineTo(bx0, by1); g.lineTo(bx0 + cl, by1);
      g.moveTo(bx1 - cl, by1); g.lineTo(bx1, by1); g.lineTo(bx1, by1 - cl);
      g.stroke();
      /* 中心十字 */
      const cx = W * 0.5, cy = H * 0.5;
      g.beginPath();
      g.moveTo(cx - 26, cy); g.lineTo(cx - 7, cy);
      g.moveTo(cx + 7, cy); g.lineTo(cx + 26, cy);
      g.moveTo(cx, cy - 18); g.lineTo(cx, cy - 6);
      g.moveTo(cx, cy + 6); g.lineTo(cx, cy + 18);
      g.stroke();
      /* 文字 */
      const P = AC.Player;
      const dist = P ? P.pos.distanceTo(info.pos) : 0;
      g.font = '600 15px "Noto Sans SC", monospace';
      g.textBaseline = 'alphabetic';
      g.fillStyle = 'rgba(200,255,222,0.92)';
      g.textAlign = 'left';
      g.fillText('TGP', bx0, by0 + 20);
      g.fillText(info.isShip ? 'SEA' : 'IR', bx0, by0 + 38);
      g.textAlign = 'right';
      g.fillText(info.name, bx1, by0 + 20);
      g.fillText((dist / 1000).toFixed(1) + ' km', bx1, by0 + 38);
      /* 右上：跟踪状态（标记优先会亮一个 M） */
      const pod = this._pod;
      g.textAlign = 'left';
      g.fillStyle = 'rgba(255,220,120,0.92)';
      if (pod && pod.marked === pod.target) g.fillText('MARK', bx0, by1 - 8);
      else g.fillStyle = 'rgba(190,255,214,0.6)';
      if (!(pod && pod.marked === pod.target)) g.fillText('TRACK', bx0, by1 - 8);
      this._podFlash(g, W, H);
      g.restore();
      this._bTex.needsUpdate = true;
    },

    /* ======================= 台面三块屏的重绘（3Hz，由 updateRecon 驱动） */
    /* B 型显示器：把敌机换算成"相对机头的方位 + 距离"再交给 drawBScope。
       ⚠ 方位用**机头水平投影**当 0°（与仪表雷达、B 显同一套约定），
       所以爬升/滚转时 B 显的横轴不会跟着翻 —— 屏幕上永远是"左/右机头"。 */
    _paintB(game) {
      if (!this._bCtx) return;
      /* 吊舱占着这块屏时不画 B 显（renderPod 已经写进同一张画布） */
      if (this._pod && this._pod.active) return;
      const P = AC.Player;
      const HALF = Math.PI / 3;
      const list = [];
      let lockU = null;
      if (P && game && P.pos) {
        const fn = Math.sqrt(P.forward.x * P.forward.x + P.forward.z * P.forward.z) || 1;
        const fxn = P.forward.x / fn, fzn = P.forward.z / fn;
        const rxn = -fzn, rzn = fxn;
        const es = game.enemies || [];
        for (let i = 0; i < es.length; i++) {
          const e = es[i];
          if (!e || !e.alive) continue;
          const dx = e.x - P.pos.x, dz = e.z - P.pos.z, dy = e.y - P.pos.y;
          const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
          const brg = Math.atan2(rxn * dx + rzn * dz, fxn * dx + fzn * dz);
          if (Math.abs(brg) > HALF || d > 6000) continue;
          const lock = (P.locked && P.lockTarget === e);
          list.push({ brg: brg, d: d, lock: lock });
          if (lock) lockU = 0.5 + (brg / HALF) * 0.5;
        }
      }
      /* 扫描：搜索态扫全幅；跟踪态收窄到目标左右各 10% 屏宽。
         一个来回 2.2 秒 —— 5Hz 下 11 帧，扫得利落又不至于闪。 */
      const period = 2.2;
      const tt = (this._bT / period) % 1;
      const tri = tt < 0.5 ? tt * 2 : (1 - tt) * 2;
      let lo = 0, hi = 1;
      if (lockU !== null) { lo = lockU - 0.10; hi = lockU + 0.10; }
      const scan = lo + (hi - lo) * tri;
      AC.MFD.bscope(this._bCtx, this._bCv.width, this._bCv.height, {
        scan: scan, bList: list, lockU: lockU
      });
      this._podFlash(this._bCtx, this._bCv.width, this._bCv.height);
      this._bTex.needsUpdate = true;
      this._bScan = scan;
      this._bLockU = lockU;
    },

    /* 台面第 4 块屏：按 _page 分派到三个页面（FCS / TGT / THREAT）
       【第 106 轮】原来这里只画 FCS。现在多了一句"切页"，三页共用同一块
       画布与同一个材质，所以切换时不会有尺寸/亮度跳变，只是内容换掉。 */
    _paintJet() {
      if (!this._jetCtx) return;
      const P = AC.Player;
      const G = AC.Game;
      const st = this._instState || {};
      const W = this._jetCv.width, H = this._jetCv.height;

      if (this._page === 'tgt' && P && P.lockTarget && P.lockTarget.alive) {
        AC.MFD.tgt(this._jetCtx, W, H, this._tgtData(P, st));
      } else if (this._page === 'threat') {
        AC.MFD.threat(this._jetCtx, W, H, this._threatData(G));
      } else {
        var anyDmg = this._jetDmg.some(function (v) { return v > 0; });
        AC.MFD.jet(this._jetCtx, W, H, {
          jetDmg: this._jetDmg,
          dmg: anyDmg,
          missiles: P ? P.missileCount : 0,
          missileMax: st.missileMax || 8,
          lightsOn: P ? !!P.lightsOn : false
        });
      }

      /* 切页黑场：0.10 s 内快速压黑再回亮。
         只压这一块屏（不是整块仪表台），所以看起来就是"这一页闪了一下"。 */
      if (this._pageFade > 0) {
        const a = U.clamp01(this._pageFade / 0.10) * 0.72;
        this._jetCtx.fillStyle = 'rgba(0,0,0,' + a.toFixed(3) + ')';
        this._jetCtx.fillRect(0, 0, W, H);
      }
      this._jetTex.needsUpdate = true;
    },

    /* TGT 页的数据（全部现算，不缓存副本）：距离 / 接近率 / 方位偏差 / 航向角 */
    _tgtData(P, st) {
      const t = P.lockTarget;
      const dx = t.x - P.pos.x, dy = t.y - P.pos.y, dz = t.z - P.pos.z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
      const lx = dx / d, ly = dy / d, lz = dz / d;
      const rvx = (t.vx || 0) - (P.vx || 0);
      const rvy = (t.vy || 0) - (P.vy || 0);
      const rvz = (t.vz || 0) - (P.vz || 0);
      /* 接近率：相对速度在视线上的投影，正 = 正在接近 */
      const vc = -(rvx * lx + rvy * ly + rvz * lz);
      /* 方位偏差：机头到视线的夹角（越小越"正对着"） */
      const ata = Math.acos(U.clamp(
        P.forward.x * lx + P.forward.y * ly + P.forward.z * lz, -1, 1)) * 180 / Math.PI;
      /* 目标航向角：目标机头与"我→目标"视线的夹角。0° 迎头、180° 尾追 */
      const td = t.dir || { x: 0, y: 0, z: -1 };
      const asp = Math.acos(U.clamp(
        -(td.x * lx + td.y * ly + td.z * lz), -1, 1)) * 180 / Math.PI;
      return {
        name: (t.def && t.def.code) ? t.def.code : 'TGT',
        rng: d / 1000,
        vc: vc,
        ata: ata,
        asp: asp,
        hp: t.maxHealth ? (t.health / t.maxHealth) : 1,
        lock: (typeof P.lockProgress === 'number' && P.lockProgress > 0)
          ? P.lockProgress : (P.locked ? 1 : 0),
        msl: P.missileCount,
        mslMax: (st && st.missileMax) || 8,
        flares: P.flareCount
      };
    },

    /* THREAT 页的数据：取最近的一个真实威胁（kind 越大越危险） */
    _threatData(G) {
      const th = (G && G.threats) || [];
      let best = null, nMiss = 0, nLock = 0, lvl = 0;
      for (let i = 0; i < th.length; i++) {
        const t = th[i];
        if (!t || t.kind < 1) continue;
        if (t.kind >= 2) nMiss++; else nLock++;
        if (t.lvl > lvl) lvl = t.lvl;
        if (!best || t.dist < best.dist) best = t;
      }
      if (!best) return { kind: 0, brg: 0, rng: 0, tti: 99, nMiss: 0, nLock: 0, lvl: 0 };
      return {
        kind: best.kind,
        brg: (best.brg || 0) * 180 / Math.PI,
        rng: best.dist || 0,
        /* 到达时间按典型中距弹 900 m/s 粗算 —— 只用于给玩家一个"还有多久"的量级 */
        tti: (best.dist || 0) / 900,
        nMiss: nMiss,
        nLock: nLock,
        lvl: lvl
      };
    },

    /* 主面板态势雷达：3Hz 重绘到离屏画布，主面板 blit 它 */
    _paintRadar() {
      if (!this._radarCtx || !this._instState) return;
      drawRadarFace(this._radarCtx, this._radarCv.width, this._radarCv.height,
        this._instState, 0, 0);
      this._instState.radarImg = this._radarCv;
    },

    /* 友机数据列表：一次收集全部存活友机（最多 5 架），供 MFD 列表屏使用。
       与旧的"单架轮换"并存 —— _paintWing 里的 out 仍按原逻辑算，
       但真正画到屏上的是这张列表。 */
    _wingRows(game, P) {
      const rows = [];
      const list = (game && game.allies) ? game.allies : null;
      if (!list || !P) return rows;
      for (let i = 0; i < list.length && rows.length < 5; i++) {
        const a = list[i];
        if (!a || !a.alive) continue;
        const dx = a.x - P.pos.x, dz = a.z - P.pos.z;
        const d = Math.sqrt(dx * dx + dz * dz);
        /* 威胁等级：有几架敌机拿它当目标（沿用 _paintWing 的同一判据） */
        let th = 0;
        const es = (game && game.enemies) ? game.enemies : [];
        for (let k = 0; k < es.length; k++) {
          if (es[k] && es[k].alive && es[k].target === a) th++;
        }
        rows.push({
          no: U.pad(i + 1, 2),
          name: (a.def && a.def.code) ? a.def.code : 'WM',
          hp: a.maxHealth ? a.health / a.maxHealth : 0,
          msl: a.missileAmmo || 0,
          rng: d > 999 ? (d / 1000).toFixed(1) + 'K' : String(Math.round(d)),
          status: th >= 2 ? 'ENGAGED' : (th === 1 ? 'PRESSED' : 'CLEAR')
        });
      }
      return rows;
    },

    /* 友机状态：一次只显示一架，5 秒轮换 */
    _paintWing(game) {
      if (!this._wgCtx) return;
      const P = AC.Player;
      const out = {
        blank: this._wgBlank > 0,
        hasAlly: false
      };
      const list = (game && game.allies) ? game.allies : null;
      let n = 0;
      if (list) {
        for (let i = 0; i < list.length; i++) if (list[i] && list[i].alive) n++;
      }
      if (n > 0 && P) {
        let k = this._wgIdx % n, a = null, ord = 0;
        for (let i = 0; i < list.length; i++) {
          if (!list[i] || !list[i].alive) continue;
          if (k-- === 0) { a = list[i]; ord = i + 1; break; }
        }
        if (a) {
          out.hasAlly = true;
          out.no = U.pad(ord, 2);
          out.hp = a.maxHealth ? a.health / a.maxHealth : 0;
          out.missiles = a.missileAmmo || 0;
          out.missileMax = (a.def && a.def.missile) ? a.def.missile.ammo : 8;
          out.flares = a.flareAmmo || 0;
          out.flareMax = (a.def && a.def.flare) ? a.def.flare.ammo : 8;
          /* 威胁等级：有几架敌机正拿它当目标（0 无 / 1 被咬 / ≥2 围殴） */
          let th = 0;
          const es = (game && game.enemies) ? game.enemies : [];
          for (let i = 0; i < es.length; i++) {
            if (es[i] && es[i].alive && es[i].target === a) th++;
          }
          out.threat = Math.min(2, th);
          /* 相对方位：以玩家机头为 0°，顺时针为正 */
          const dx = a.x - P.pos.x, dz = a.z - P.pos.z;
          out.relBrg = Math.atan2(-dx * P.forward.z + dz * P.forward.x,
            dx * P.forward.x + dz * P.forward.z);
        }
      }
      /* 友机屏改成"数据列表"：一次列 4~5 架，信息密度比单架轮换大得多 */
      AC.MFD.wing(this._wgCtx, this._wgCv.width, this._wgCv.height, {
        blank: this._wgBlank > 0,
        count: n,
        rows: this._wingRows(game, P)
      });
      this._wgTex.needsUpdate = true;
    },

    /* ---- HUD 玻璃的屏幕投影矩形（每帧实时计算）----
       【为什么不再用 CFG.hud.glass 的固定占比】固定占比只在默认视场下成立；
       滚轮变焦、加力变速都会改 camera.fov，玻璃在屏幕上的大小随之变化，
       固定矩形一偏，HUD 就会画出玻璃外。这里把 3D 玻璃的四个角
       用当前相机反投影回屏幕，任何 fov/纵横比下都与玻璃严格重合。
       返回屏幕占比 {x0,x1,y0,y1}（原点左上），玻璃不可见时返回 null。
       调用方（11-hud.js）再内缩一圈余量作为实际绘制区。 */
    /* 把"去掉相机抖动"的玻璃投影缓存下来。
       HUD 是配准在无限远的准直符号：飞机抖、玻璃抖，符号不能抖。
       所以由 10-player 在**施加抖动之前**调这里算一次，HUD 每帧读缓存。
       相机在座舱里是刚性挂载的，去掉抖动后玻璃投影只随 FOV 变化，
       正常飞行时这个缓存逐帧完全一致 —— 这就是"钉死在中间"的落地方式。 */
    captureHudRect(camera, stableFov) {
      const r = this._projectGlass(camera, stableFov);
      /* ⚠ r 为 null 表示"玻璃不在相机前方"（转头超过约 ±70°、后视、极端视场）。
         这时必须把缓存**清成 null**，不能留着上一帧的矩形 —— 否则头转过去了、
         符号还钉在屏幕上，正好是第 104 轮要修的那个症状。
         11-hud 用 getHudGlassRect() 返回 null 来判断"这一帧不画玻璃层"。 */
      this._hudRect = r || null;
      return r;
    },

    /* 【本轮】抖动之后的玻璃投影：**只给裁剪用**。
       HUD 符号要钉在无限远（不随飞机抖），但飞机抖动时**玻璃**是真的在动 ——
       符号固定、窗口移动，超出玻璃的那部分就不该显示。所以裁剪路径必须用
       这一份"实时"矩形，布局仍然用上面那份"钉住"的矩形。
       两者各自缓存，谁也不覆盖谁。 */
    captureHudLive(camera, stableFov) {
      const r = this._projectGlass(camera, stableFov);
      if (r) this._hudRectLive = r;
      return r;
    },

    /* 玻璃投影的唯一算法（布局 / 裁剪两条路共用，避免两份实现漂移） */
    _projectGlass(camera, stableFov) {
      if (!camera || !this._hudGlass) return null;
      /* 用"去掉速度拉宽"的视场来投影（stableFov 由 10-player 传）：
         相机 fov 会随速度 +9°，如果直接拿它算，HUD 会随加速/减速缓慢缩放
         —— 玩家看到的就是"符号在轻微呼吸"。变焦（玩家的主动操作）仍然生效。
         临时改 fov 再还原，避免污染本帧的真实渲染矩阵。 */
      const oldFov = camera.fov;
      const oldNear = camera.near;
      const swap = (typeof stableFov === 'number' && isFinite(stableFov) &&
        Math.abs(stableFov - oldFov) > 1e-4);
      /* 【第 104 轮】投影时把 near 临时压到 0.05：
         自由视角转到 ~50° 之后，玻璃靠里那一角会跑到相机 near（0.4）里面，
         于是 project() 的 z 越界、getHudGlassRect 返回 null ——
         表现就是"头转到一半 HUD 突然整块消失"。
         这里只改**投影用**的 near（只影响 z 的裁剪判据，不影响 x/y），
         真实渲染矩阵照旧，画面不会有任何变化。 */
      const swapNear = camera.near > 0.05;
      if (swapNear) camera.near = 0.05;
      if (swap || swapNear) camera.updateProjectionMatrix();
      /* project() 用的是 matrixWorldInverse：相机刚被赋值，这里必须先刷新，
         否则拿到的是上一帧的矩阵（变焦时会慢一帧，缓存也就跟着抖）。 */
      camera.updateMatrixWorld();
      camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
      const r = this.getHudGlassRect(camera);
      if (swap) { camera.fov = oldFov; }
      if (swapNear) { camera.near = oldNear; }
      if (swap || swapNear) camera.updateProjectionMatrix();
      return r;
    },

    /* 裁剪用矩形（抖动后）。还没建立时退回布局矩形，不会出现"整个 HUD 消失"。 */
    getHudGlassRectLive() {
      return this._hudRectLive || this._hudRect || null;
    },

    /* 玻璃这一帧是否在镜头前方（HUD 玻璃层的总开关）。
       第 104 轮：HUD 锚点改成"机体前方"，投影随头转动 ——
       拿不到投影就说明玻璃已经不在视野里，符号与窗口都该整块消失，
       而不是退回固定占比、把符号又拉回屏幕中央。 */
    hudGlassOn() {
      return !!this._hudRect;
    },

    /* 【第 81 轮删除】setWetness / _wet —— 舱盖玻璃整块移除，水珠失去载体。
       保留这条注释是为了挡住"以后又加回来"：要加玻璃请先解决反射来源。 */

    getHudGlassRect(camera) {
      const m = this._hudGlass;
      if (!m) return null;
      /* 不传相机 = 取缓存（HUD 用这条路，见 captureHudRect 的注释）。
         传相机 = 现场反投影（探针 / 调试 / 缓存还没建立时用）。 */
      if (!camera) return this._hudRect || null;
      const pv = _pv.set(0, 0, 0);
      const rect = { x0: 1e9, x1: -1e9, y0: 1e9, y1: -1e9 };
      /* 半宽 / 半高从玻璃自身读（构建时挂在 userData 上）。
         旧版把 0.20 / 0.17 硬编码在这里，玻璃一改尺寸就会静默错位 ——
         这种"同一个数字写在两个文件里"的坑不再留。 */
      const hw = m.userData && m.userData.hw ? m.userData.hw : 0.24;
      const hh = m.userData && m.userData.hh ? m.userData.hh : 0.20;
      const CORN = [[-hw, hh], [hw, hh], [hw, -hh], [-hw, -hh]];
      for (let i = 0; i < 4; i++) {
        pv.set(CORN[i][0], CORN[i][1], 0);
        m.localToWorld(pv);
        pv.project(camera);
        if (pv.z < -1 || pv.z > 1) return null;   // 玻璃在相机后面/被裁，放弃本帧
        const sx = (pv.x + 1) * 0.5;
        const sy = (1 - pv.y) * 0.5;
        if (sx < rect.x0) rect.x0 = sx;
        if (sx > rect.x1) rect.x1 = sx;
        if (sy < rect.y0) rect.y0 = sy;
        if (sy > rect.y1) rect.y1 = sy;
      }
      /* 内缩 6%：显示区严格小于玻璃，机动/变焦的瞬时误差也不会画出边框。
         横向内缩放大到 9% —— 玻璃向飞行员倾了 20°，投影是个**上宽下窄的
         梯形**，包围盒在底角处比玻璃实际宽出约 12%，横向多留一点才不会
         让俯仰梯的数字从玻璃下角漏出去。 */
      const mx = (rect.x1 - rect.x0) * 0.09;
      const my = (rect.y1 - rect.y0) * 0.06;
      rect.x0 += mx; rect.x1 -= mx;
      rect.y0 += my; rect.y1 -= my;
      /* 顶部切角占比：HUD 层据此把绘制区裁成"矩形 + 顶部两个平直切角"，
         与 3D 玻璃同一个形状，中央参考不会被切角切掉。 */
      rect.chX = (m.userData && m.userData.chX) || 0;
      rect.chY = (m.userData && m.userData.chY) || 0;
      return rect;
    }
  };

  /* 缓存常用配置，避免在 20Hz 的回调里反复取对象属性 */
  const CFG = AC.CFG;
  const P_MAXHEAT = CFG.player.gun.maxHeat;
  const P_MAXHEALTH = CFG.player.maxHealth;
  const P_MAXENERGY = CFG.player.energy.max;
  const P_STALL = CFG.player.speed.stall;
  const CFG_MAXBURNER_KMH = CFG.player.maxSpeedBurner * 3.6;

  /* getHudGlassRect / 吊舱的临时向量（模块级复用，避免每帧分配） */
  const _pv = new THREE.Vector3();
  const _podV = new THREE.Vector3();
  const _podV3 = new THREE.Vector3();

  /* ============================================================ 雷达量程 ====
     三档，索引 0 = 最广（4.2 km）、索引 2 = 最大放大倍率（1.05 km）。
     这是全局**唯一真源**：仪表雷达（drawRadarFace）、HUD 左下雷达、
     R 键与触屏的「雷达」键都只读这一个对象，不许各自留一份量程。
     不进 localStorage —— 它是一次战斗里的观察偏好，重开回到最广档。
     档位与点数的对应：1 个点 = 4.2 km，3 个点 = 1.05 km（点越多越放大）。 */
  const RADAR_SCALES = [4200, 2100, 1050];
  const Radar = {
    scales: RADAR_SCALES,
    idx: 0,
    range() { return RADAR_SCALES[this.idx] || RADAR_SCALES[0]; },
    dots() { return this.idx + 1; },
    /* 量程文案：≥2 km 用千米一位小数，<2 km 直接写米（1050 → "1050 米"）。
       仪表与 HUD 共用这一个格式，避免两处一个写"1.1 千米"一个写"1050 米"。 */
    text(r) {
      const v = (r === undefined || r === null) ? this.range() : r;
      return v >= 2000 ? (v / 1000).toFixed(1) + ' 千米' : Math.round(v) + ' 米';
    },
    cycle() {
      this.idx = (this.idx + 1) % RADAR_SCALES.length;
      if (AC.Game && AC.Game.toast) AC.Game.toast('雷达 ' + this.text(), '');
      return this.range();
    }
  };
  AC.Radar = Radar;

  /* 双发喷口的机体局部坐标（尾焰发射点）。12-game 每帧用它算世界坐标：
     pos + quat * NOZZLES[i]。改喷口位置只改上面 NOZ_X/Y/Z 一处。 */
  Cockpit.NOZZLES = NOZZLES;

  AC.Cockpit = Cockpit;

})(window.AC = window.AC || {});
