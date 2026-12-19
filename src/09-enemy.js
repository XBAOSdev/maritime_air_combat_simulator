/* ============================================================================
 * 09-enemy.js —— 战斗机模型 + 脚本化 AI（敌我通用）
 *
 * AI 采用显式状态机，每个状态对应一个"目标点"，机体以有限角速率朝目标点
 * 转向 —— 这样既有狗斗的追逐感，又完全可控、不会出现姿态失控的 bug。
 *
 *   APPROACH  远距接近，飞向目标的预测位置
 *   ATTACK    进入射程后精确追瞄，满足角度与冷却条件即开火（含开火前摇）
 *   BREAK     距离过近时脱离再占位，避免"贴脸互撞"的退化行为
 *   EVADE     血量偏低 / 被导弹盯上时做螺旋规避
 *   PATROL    没有可用目标时的巡航（等待增援）
 *   DYING     被击落后的螺旋坠毁演出
 *
 * 【阵营】同一套代码同时驱动敌军与友军，靠 faction 区分：
 *   · 目标选择在两个阵营之间对称 —— 敌军在"玩家 + 所有友军"里挑，
 *     友军在敌军里挑；子弹只对敌对阵营结算，因此天然没有友伤；
 *   · 配色上敌军全暖色、友军全冷色 + 白色翼尖条纹，不看 HUD 也能分辨。
 *
 * 【本轮"更聪明"的六处】
 *   1. 目标选择带**保持时间**与**去叠队**：同阵营已有同伴咬住的敌机降权，
 *      避免全队排成一列追同一架；
 *   2. 追击模式切换：远距纯追踪、中距提前量拦截、过近改滞后追踪（把距离
 *      拉回来），不再出现"冲到目标前面然后被反咬"；
 *   3. 能量管理：速度掉到下限附近时主动下沉换速度，速度快且目标在下方时
 *      也不再无脑爬升；
 *   4. 开火纪律：连发/间歇（0.55s / 0.42s）+ 射线上有友机时禁止开火；
 *   5. 导弹交战：射程窗 + 锁定锥 + 锁定时间 + 冷却，只有真正占据攻击位才发射；
 *   6. 防御反应：发现朝自己来的导弹就放干扰弹并转入规避。
 * ========================================================================== */
(function (AC) {
  'use strict';

  const U = AC.U;
  const CFG = AC.CFG;

  /* --------------------------------------------------------- 资源缓存 */
  const matCache = Object.create(null);
  const geoCache = Object.create(null);

  /* 友军的阵营彩条 = 纯白（敌军用各自 def.accent 的暖色）。
     全军共用一个材质实例，机队里十几架友机不额外占材质槽。 */
  const ENEMY_ALLY_ACCENT = new THREE.MeshBasicMaterial({ color: 0xf2f7ff });

  /* ---- 机体蒙皮贴图：256×256、均值偏亮的面板/铆钉底纹 ----
     机体材质用 `map × color(def)` 染色，所以底纹必须**偏亮**：
     若直接复用 03-textures 的 hull()（底色 #4a5058，均值≈0.31），
     染色后机体比原色暗一半，远处就糊成一团黑。这张底纹均值≈0.83，
     染色后与 def.body 几乎同色，只是多了面板分块与铆钉的细节。 */
  let _skinTex = null;
  function skinTex() {
    if (_skinTex !== null) return _skinTex;
    const W = 256, H = 256;
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const g = cv.getContext('2d');
    g.fillStyle = '#d2d2d2';
    g.fillRect(0, 0, W, H);
    // 4×4 面板：每格轻微明度差 + 上沿高光 / 下沿阴影
    /* 【本轮收敛】原来的格差 ±6%、缝的明暗 0.10/0.16，铺到翼面上
       （repeat 2×3 ⇒ 8×12 格）就是一片**大方块拼贴**，近景读成"瓷砖"。
       把格差压到 ±1.4%、缝的对比压掉一半、铆钉减淡 —— 细节还在，
       但不再是马赛克；均值几乎不变（底色仍是 #d2d2d2），
       所以 map × color(def) 的染色结果和原来一致。 */
    const cols = 4, rows = 4, cw = W / cols, ch = H / rows;
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const k = 0.968 + ((x * 7 + y * 13) % 5) * 0.013;
        const v = Math.round(210 * k);
        g.fillStyle = 'rgb(' + v + ',' + v + ',' + v + ')';
        g.fillRect(x * cw + 1, y * ch + 1, cw - 2, ch - 2);
        g.fillStyle = 'rgba(255,255,255,0.055)';
        g.fillRect(x * cw + 1, y * ch + 1, cw - 2, 1.4);
        g.fillStyle = 'rgba(0,0,0,0.085)';
        g.fillRect(x * cw + 1, y * ch + ch - 3, cw - 2, 1.4);
      }
    }
    // 铆钉带
    g.fillStyle = 'rgba(0,0,0,0.125)';
    for (let y = 0; y <= rows; y++) {
      for (let x = 0; x < cols * 8; x++) {
        g.beginPath();
        g.arc((x / (cols * 8)) * W + 2, y * ch, 1.0, 0, Math.PI * 2);
        g.fill();
      }
    }
    // 检修口盖：几个小方框，破掉大面积平整
    g.strokeStyle = 'rgba(0,0,0,0.13)';
    g.lineWidth = 1;
    g.strokeRect(96.5, 40.5, 52, 34);
    g.strokeRect(150.5, 168.5, 46, 30);
    const t = new THREE.CanvasTexture(cv);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = 8;   // 斜视时的贴图过滤：4 会在机翼大角度时糊成色块
    _skinTex = t;
    return t;
  }

  /* 独立 repeat 的蒙皮副本（y 向左/右，x 沿展向或轴向） */
  function skinAt(rx, ry) {
    const t = skinTex().clone();
    t.needsUpdate = true;
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(rx, ry);
    t.anisotropy = 8;   // 斜视时的贴图过滤：4 会在机翼大角度时糊成色块
    return t;
  }

  function matsFor(def) {
    const key = def.id;
    if (matCache[key]) return matCache[key];
    const m = {
      /* 机身：轴向面板密、环向疏 —— 贴着旋成体的 uv（u 走轴向）铺 */
      /* 【远距可见度】蒙皮留一层极弱自发光（0x0a0d10 ≈ 4% 灰）。
         纯 Phong 在夜里离得稍远就**整机归零** —— 于是画面里只剩两盏灯在飞，
         看起来像"发光圆点"而不是飞机。这层地板光让轮廓始终隐约可辨，
         白天完全看不出来（比涂装的 0.22 低一个量级）。 */
      body: new THREE.MeshPhongMaterial({
        map: skinAt(4.5, 1.6), color: def.body,
        emissive: 0x0a0d10, emissiveIntensity: 1,
        specular: 0x5c6874, shininess: 66
      }),
      /* 翼面 / 尾翼：展向疏、弦向密 */
      wing: new THREE.MeshPhongMaterial({
        map: skinAt(1.6, 2.4), color: def.wing,
        emissive: 0x080b0e, emissiveIntensity: 1,
        specular: 0x525d69, shininess: 54
      }),
      /* 结构件：比蒙皮暗一档的机身色，读作"没上漆的骨架" */
      frame: new THREE.MeshPhongMaterial({
        color: 0x272c33, specular: 0x3d444c, shininess: 30
      }),
      dark: new THREE.MeshPhongMaterial({
        color: 0x14171b, specular: 0x24282e, shininess: 16
      }),
      /* 座舱盖：深蓝玻璃，高光强 —— 但没有反射贴图，不会像塑料。
         基色不能压得太黑（0x18222e 会读成"机顶上糊了一坨墨"）。 */
      glass: new THREE.MeshPhongMaterial({
        color: 0x25313f, specular: 0xb4d4ee, shininess: 96
      }),
      nozzle: new THREE.MeshPhongMaterial({
        color: 0x3b342c, specular: 0x6e6459, shininess: 62
      }),
      glow: new THREE.MeshBasicMaterial({
        color: 0xff8a3c, transparent: true, opacity: 0.9,
        blending: THREE.AdditiveBlending, depthWrite: false
      }),
      /* 阵营涂装（机头箍 / 翼面带 / 垂尾箍）：**必须吃光照**。
         旧版用 MeshBasicMaterial —— 不受光、恒等于原色，于是贴在机翼上的
         那条 5% 放大箍在近景里读成"一块悬在翼面上的发光贴纸"（亮到发白、
         边缘还有一道翘起的亮唇），正是用户说的"模型粗糙"。改成 Phong 之后
         它和翼面同一套明暗，读作**刷上去的漆**；再留一点 emissive 地板，
         保证在背光/阴影里依然能"一眼分敌我"（这条涂装的功能性不能丢）。 */
      accent: new THREE.MeshPhongMaterial({
        color: def.accent, emissive: def.accent, emissiveIntensity: 0.22,
        specular: 0x2a2f36, shininess: 26
      }),
      navL: new THREE.MeshBasicMaterial({ color: 0xe2554f }),
      navR: new THREE.MeshBasicMaterial({ color: 0x5fd07a })
    };
    matCache[key] = m;
    return m;
  }

  /* ================================================================ 几何库
   * 【为什么整条链路要换掉】
   *   旧版机体的每一个部件都是一只 Box / Cylinder 硬拼的：机身是一根
   *   七棱柱、机翼是一块方板、平尾又是一块方板、垂尾还是一块方板，
   *   部件之间既没有过渡也没有连接 —— 翼根的内缘停在机身之外，中间
   *   空着一条缝，这就是"翅膀飘在半空中"。
   *   现在全部改成**旋成体放样**（loft）：机身、短舱、翼面、尾翼都是
   *   一张连续曲面，翼根直接穿进机身里，缝在几何上不存在。
   * ====================================================================== */

  /* 分段光滑标量曲线：pts = [[t0,v0],[t1,v1],…]，段内 smoothstep。
     机体外形（机身收放、锥度）全部由它描述，改外形只要改控制点。 */
  function prof(t, pts) {
    if (t <= pts[0][0]) return pts[0][1];
    for (let i = 1; i < pts.length; i++) {
      if (t <= pts[i][0]) {
        const a = (t - pts[i - 1][0]) / Math.max(1e-6, pts[i][0] - pts[i - 1][0]);
        const s = a * a * (3 - 2 * a);
        return pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * s;
      }
    }
    return pts[pts.length - 1][1];
  }

  /* ---- 旋成体放样 ----
     axis 'z'：沿机体纵轴扫掠（机身 / 短舱 / 环箍 / 喷口），
               截面在 XY 平面 —— hw → X 半宽，hh → Y 半高；
               本模型约定 **−Z 是机头**（与 _syncOrientation 的 lookAt 一致）。
     axis 'y'：沿高度扫掠（垂尾 / 方向舵），截面在 XZ 平面 ——
               hw → X 半厚，hh → Z 半弦长。
     sec(t) → { hw, hh, cx, cy, n }，t 从 0（起点）到 1（终点）。
       n = 2    → 椭圆截面；
       n = 2.4~2.8 → 上圆下平的"机背剖面"，用来做机身与短舱。
     caps = true 两端各封一个三角扇（否则两头是开口的圆环）。

     【闭合截面法线】第 0 列与第 vSeg 列位置重合但分属两组顶点，
     computeVertexNormals 会各算各的 → 侧面对应位置浮出一条竖亮线；
     这里手工把两列法线平均一次，缝彻底消失。

     【绕向】沿 +Z 扫掠时 (u,v) 手感正常；沿 +Y 扫掠会让三角形绕向
     反过来（法线朝内、外表面被背面剔除），所以 axis==='y' 时
     索引与端盖的绕向整体翻转一次。 */
  function loftGeo(axis, a0, a1, uSeg, vSeg, sec, caps) {
    const row = vSeg + 1;
    const pos = [], uv = [], idx = [];
    const flip = axis === 'y';
    for (let i = 0; i <= uSeg; i++) {
      const t = i / uSeg;
      const a = a0 + (a1 - a0) * t;
      const s = sec(t);
      const n = s.n || 2;
      const cx = s.cx || 0, cy = s.cy || 0;
      for (let j = 0; j <= vSeg; j++) {
        const th = (j / vSeg) * Math.PI * 2;
        const c = Math.cos(th), sn = Math.sin(th);
        const d = Math.pow(Math.pow(Math.abs(c), n) + Math.pow(Math.abs(sn), n), 1 / n) || 1;
        const q1 = cx + (c / d) * s.hw;
        const q2 = cy + (sn / d) * s.hh;
        if (flip) pos.push(q1, a, q2); else pos.push(q1, q2, a);
        uv.push(t, j / vSeg);
      }
    }
    for (let i = 0; i < uSeg; i++) {
      for (let j = 0; j < vSeg; j++) {
        const a = i * row + j, b = a + 1, c = a + row, d = c + 1;
        if (flip) idx.push(a, c, b, b, c, d);
        else idx.push(a, b, c, b, d, c);
      }
    }
    if (caps) {
      const s0 = sec(0), s1 = sec(1);
      const i0 = pos.length / 3;
      if (flip) pos.push(s0.cx || 0, a0, s0.cy || 0); else pos.push(s0.cx || 0, s0.cy || 0, a0);
      uv.push(0.5, 0.5);
      const i1 = pos.length / 3;
      if (flip) pos.push(s1.cx || 0, a1, s1.cy || 0); else pos.push(s1.cx || 0, s1.cy || 0, a1);
      uv.push(0.5, 0.5);
      const ringEnd = uSeg * row;
      for (let j = 0; j < vSeg; j++) {
        if (flip) {
          idx.push(i0, j, j + 1);
          idx.push(i1, ringEnd + j + 1, ringEnd + j);
        } else {
          idx.push(i0, j + 1, j);
          idx.push(i1, ringEnd + j, ringEnd + j + 1);
        }
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(uv), 2));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    const na = geo.attributes.normal;
    for (let i = 0; i <= uSeg; i++) {
      const a = i * row, b = a + vSeg;
      const nx = na.getX(a) + na.getX(b);
      const ny = na.getY(a) + na.getY(b);
      const nz = na.getZ(a) + na.getZ(b);
      const L = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
      na.setXYZ(a, nx / L, ny / L, nz / L);
      na.setXYZ(b, nx / L, ny / L, nz / L);
    }
    na.needsUpdate = true;
    return geo;
  }

  /* ---- 翼面工厂：锥度 / 后掠 / 上反 / 翼根埋进机身 ----
     局部 **+Z 是展向**，截面在 XY（hw = 半弦长，hh = 半厚度）。
     翼根从 −inset 起（越过中线），所以"翅膀飘在半空中"这条从几何上
     就不可能成立；末段再收一刀，翼尖是"收出来的"而不是被切断的。
     调用方随后套一个 rotY(sx·π/2) 把它转到 ±X。
     【尺度】o.* 全是"机体长度 S 的比例"，所以这里统一乘 S 变成米 ——
     ⚠ 但 **翼展进度 u 必须是 0..1 的无量纲量**，绝不能拿米制去算。
     这里原来写的是 `u = (t + insc) / (span + insc)`：t 是归一化参数、
     insc/span 却是米 —— 5.22 米的半展配 0.675 米的埋入段，
     分母变成 5.895，于是整条翼从上到下 u 只从 0.115 走到 0.284。
     后果是**锥度只用了 1/6、后掠只用了 1/9**：12 米的飞机长出一片
     几乎不收锥、几乎不后掠的矩形板，"大三角翼"和"三角鸭翼"全都不成立，
     俯视看就是一块板子 —— 用户说的"鸭翼不像三角形""看机尾觉得飞机很小"
     根子都在这一行。
     正确写法：先把归一化的 t 还原成米制展向位置 t·(span+insc) − insc，
     再除以 span —— 机身表面处 u=0，翼尖 u=1。 */
  function panelGeo(o) {
    const S = o.S;
    const insc = o.inset * S, span = o.span * S;
    const total = span + insc;
    return loftGeo('z', -insc, span, 12, o.seg || 22, function (t) {
      const u = U.clamp01((t * total - insc) / span);
      const thin = 1 - Math.pow(u, 1.7) * 0.58;
      return {
        hw: (o.rootChord + (o.tipChord - o.rootChord) * u) * 0.5 * S,
        hh: o.thick * 0.5 * S * thin,
        /* 后掠：局部 +X 经 rotY 后变到世界 ∓Z，所以乘 −sx 才左右一致地"向后"。
           ⚠ 必须**线性**（sweep·u），不能用 (0.45u + 0.55u²)：
           弦长本身是线性的，弦心一旦按二次曲线后移，前缘/后缘就一起变成
           弧形 —— 三角翼的前缘必须是**一条直线**，二次后掠画出来的是
           "回旋镖"，鸭翼更是直接变成一把镰刀。 */
        cx: -o.sx * o.sweep * S * u,
        cy: (o.dihedral || 0) * S * u,
        n: 2
      };
    }, true);
  }

  /* 垂尾 / 腹鳍：沿高度扫掠，弦中心随高度向后挪（后掠） */
  function finGeo(o) {
    const S = o.S;
    return loftGeo('y', 0, o.h * S, 9, 16, function (t) {
      const u = U.clamp01(t);
      return {
        hw: o.thick * 0.5 * S * (1 - u * 0.42),                 // 顶薄根厚
        hh: (o.rootChord + (o.tipChord - o.rootChord) * u) * 0.5 * S,
        cy: o.sweep * S * (0.42 * u + 0.58 * u * u),            // +Z = 向后
        n: 2.7
      };
    }, true);
  }

  /* 翼尖整流罩 / 配重：两端收成圆头的短舱（不再是方角盒子） */
  function podGeo(S, len, r0, r1, seg, n) {
    return loftGeo('z', -len * S * 0.5, len * S * 0.5, 8, seg || 12, function (t) {
      const u = U.clamp01(t);
      const k = Math.sqrt(Math.max(0.05, 1 - Math.pow(2 * u - 1, 2)));
      return {
        hw: (r0 + (r1 - r0) * u) * S * (0.35 + 0.65 * k),
        hh: r1 * S * (0.35 + 0.65 * k), n: n || 2
      };
    }, true);
  }

  function boxGeo(w, h, d, ws, hs, ds) {
    return new THREE.BoxGeometry(w, h, d, ws || 1, hs || 1, ds || 1);
  }

  /* ---- 几何合并 ----
     每架飞机有 40 余个零件，逐个 Mesh 提交就是 40 次 draw call；
     按材质合并成 9 桶之后，零件再多也只提交 9 次 ——
     既拿到细节，又不比旧版（10 只 Mesh）更贵。
     顶点已按各自的变换烘进世界（模型）坐标系，运行时零额外开销。 */
  function mergeParts(list) {
    let total = 0;
    for (let i = 0; i < list.length; i++) {
      const it = list[i];
      const p = it.g.index ? it.g.index.count : it.g.attributes.position.count;
      it.n = p; total += p;
    }
    const pos = new Float32Array(total * 3);
    const nor = new Float32Array(total * 3);
    const uv = new Float32Array(total * 2);
    const v = new THREE.Vector3();
    const nm = new THREE.Matrix3();
    let o = 0;
    for (let i = 0; i < list.length; i++) {
      const g = list[i].g, m = list[i].m, cnt = list[i].n;
      const gi = g.index, gp = g.attributes.position;
      const gn = g.attributes.normal, gu = g.attributes.uv;
      if (m) nm.getNormalMatrix(m);
      for (let k = 0; k < cnt; k++) {
        const ix = gi ? gi.getX(k) : k;
        v.fromBufferAttribute(gp, ix);
        if (m) v.applyMatrix4(m);
        pos[o * 3] = v.x; pos[o * 3 + 1] = v.y; pos[o * 3 + 2] = v.z;
        if (gn) {
          v.fromBufferAttribute(gn, ix);
          if (m) v.applyMatrix3(nm).normalize();
          nor[o * 3] = v.x; nor[o * 3 + 1] = v.y; nor[o * 3 + 2] = v.z;
        } else { nor[o * 3 + 1] = 1; }
        if (gu) { uv[o * 2] = gu.getX(ix); uv[o * 2 + 1] = gu.getY(ix); }
        o++;
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    return geo;
  }

  /* ---------------------------------------------------------------- 机型表
   * 全部尺寸以 S = def.modelSize（机体参考长度，米）为单位。
   * 轻机（S<15）单发、大后掠三角翼；重机（S≥15）双发、宽机身、
   * 双垂尾 —— 一个型号库能读出两种体量，不必维护两套建模代码。 */
  function planFor(def) {
    const S = def.modelSize;
    const heavy = S >= 15;
    return {
      S: S, heavy: heavy,
      zNose: -0.60, zTail: 0.58,
      mid: 0.20,                                   // 最宽处相对位置（0..1）
      /* 机身半宽 / 半高 / 中线偏移（相对 S）。
         机头是**钝头雷达罩**而不是一根针：t=0 处留 0.012S 的半宽，
         0.03 处已经涨到 0.026S —— 现实中战斗机的前端从来不是尖的，
         画成针尖在侧视里会读成"火箭"。 */
      w: [[0, 0.013], [0.03, 0.027], [0.12, 0.048], [0.30, 0.068],
          [0.58, 0.070], [0.80, 0.060], [0.93, 0.049], [1, 0.043]],
      h: [[0, 0.011], [0.03, 0.022], [0.12, 0.040], [0.30, 0.062],
          [0.58, 0.070], [0.80, 0.062], [0.93, 0.051], [1, 0.046]],
      cy: [[0, 0.008], [0.15, -0.002], [0.32, 0], [1, 0.004]],
      /* 【本轮·鸭翼布局】整机换成"鸭翼 + 大后掠三角翼 + 双垂尾"：
           · 主翼后掠从 27° 提到 ~40°，根弦加长、翼尖收尖 —— 三角翼的读感；
           · **取消平尾**（鸭式布局的俯仰配平由鸭翼负责，再挂一片平尾
             就成了三翼面，外观完全跑偏）；
           · 座舱前方加两片鸭翼，面积约主翼的 1/6；
           · 双垂尾对所有机型生效（原来只有重机有）。 */
      /* 【本轮·大三角翼直达机尾】J-20 这类鸭式战机**没有平尾**，
         主翼的后缘一路延伸到尾喷口前：翼根前缘在座舱之后、后缘到 0.49S
         （机尾 0.58S，只留一道尾撑），翼尖后缘 0.51S —— 后缘几乎是一条直线。
         参数不是凑的：翼根后缘 = z + rootChord/2 = 0.49，
         翼尖后缘 = z + sweep + tipChord/2 = 0.51，两者差 0.02S（≈24cm），
         所以后视/俯视看过去是一条**齐平的后缘**，这正是三角翼的读法。
         前缘则斜了 0.66S / 0.58S ≈ 49°，是鸭式三角翼该有的后掠。 */
      wing: {
        S: S,
        span: 0.58, inset: 0.075, rootChord: 0.72, tipChord: 0.10,
        thick: heavy ? 0.036 : 0.030, sweep: 0.34,
        dihedral: heavy ? 0.002 : 0.014, y: -0.012, z: 0.12
      },
      /* 鸭翼：**大三角翼**，不是"小刀片"。
         上一版给 0.215 半展 + 0.12 根弦 + 后掠 0.075，算出来的后掠角只有 19°，
         看起来像一片小直翼 —— 而歼-20 的鸭翼是接近 45° 的切尖三角，
         面积大约主翼的 1/6，最宽处几乎顶到进气口外缘。
         参数按三角翼倒推：
           半展 0.30S、根弦 0.30S（几乎是个等腰三角形）、
           尖弦 0.04S（收成一个点）、后掠 0.30S ⇒ 前缘 45°。
         位置仍然必须在**重心之前**（z 比主翼更靠机头），否则读起来像平尾。 */
      canard: {
        S: S,
        span: 0.300, inset: 0.045, rootChord: 0.300, tipChord: 0.040,
        thick: 0.018, sweep: 0.225, dihedral: 0.014, y: 0.020, z: -0.355
      },
      fin: {
        S: S,
        h: heavy ? 0.32 : 0.30, rootChord: heavy ? 0.25 : 0.225,
        tipChord: 0.095, thick: 0.016, sweep: 0.16, z: 0.415, y: 0.048
      },
      nacelle: heavy,
      tailFins: true                                 // 双垂尾（全机型）
    };
  }

  /* ------------------------------------------------------- 零件 → 材质桶 */
  /* 返回 { buckets: {材质名: [零件…]}, flameMesh } —— 每桶随后合并成一只 Mesh。 */
  function buildParts(def) {
    const P = planFor(def);
    const S = P.S;
    const B = {
      body: [], wing: [], frame: [], dark: [], glass: [],
      nozzle: [], glow: [], accent: [], navL: [], navR: []
    };
    const T = new THREE.Matrix4();
    const put = function (bucket, geo, m) { B[bucket].push({ g: geo, m: m }); };
    const trs = function (x, y, z, ry, rx, rz) {
      const m = new THREE.Matrix4();
      if (rx) m.multiply(new THREE.Matrix4().makeRotationX(rx));
      if (rz) m.multiply(new THREE.Matrix4().makeRotationZ(rz));
      if (ry) m.multiply(new THREE.Matrix4().makeRotationY(ry));
      m.setPosition(x, y, z);
      return m;
    };

    /* 【本轮删除】原来这里还有一个 wingBand()：在翼面上套一圈"和翼面同形、
       放大 1.05 倍"的短箍当阵营涂装。删掉的原因不是没贴住，而是**它在几何上
       不可能读成一道条纹** —— 箍是绕整条翼截面的环，站在翼面上方看到的是
       "整条局部弦长 × 9.5% 展长"的一块长方形（实测 2.28 × 0.66），
       再乘 1.05 还在前后缘各翘出一道亮唇；加上旧版用的是不受光的
       MeshBasicMaterial，近景里就是**一块贴在翼面上的发光贴纸**
       （用户反馈的"模型粗糙"里最扎眼的一处）。
       阵营识别改由**机头箍 + 垂尾箍 + 翼尖短舱**承担：它们都是绕细长件的环，
       前视看机头、侧后视看垂尾，敌我照样一眼分得开，机翼则干净。 */

    /* 垂尾上的横向彩条：同一条截面、放大一圈的短箍 */
    const finBand = function (o, f0, f1, k) {
      const Sx = o.S;
      return loftGeo('y', o.h * f0 * Sx, o.h * f1 * Sx, 2, 18, function (t) {
        const u = f0 + (f1 - f0) * t;
        return {
          hw: o.thick * 0.5 * (1 - u * 0.42) * Sx * k,
          hh: (o.rootChord + (o.tipChord - o.rootChord) * u) * 0.5 * Sx * k,
          cy: o.sweep * Sx * (0.42 * u + 0.58 * u * u), n: 2.7
        };
      }, true);
    };

    /* ---------------- ① 机身：一整条连续旋成体，从雷达罩尖到尾喷口 ---------------- */
    const z0 = P.zNose * S, z1 = P.zTail * S;
    const bodySec = function (t) {
      return {
        hw: prof(t, P.w) * S, hh: prof(t, P.h) * S,
        cy: prof(t, P.cy) * S, n: P.heavy ? 2.5 : 2.3
      };
    };
    put('body', loftGeo('z', z0, z1, 26, 26, bodySec, true), null);

    /* ---------------- ② 座舱盖：椭圆形鼓包 + 框 + 头枕整流罩 ---------------- */
    const cA = -0.40 * S, cB = -0.085 * S;
    const canSec = function (t) {
      return {
        hw: S * (0.020 + Math.sin(Math.PI * t) * 0.020),
        hh: S * (0.014 + Math.sin(Math.PI * t) * 0.019),
        cy: S * (0.048 + Math.sin(Math.PI * t) * 0.010),
        n: 2.2
      };
    };
    put('glass', loftGeo('z', cA, cB, 14, 18, canSec, true), null);
    /* 风挡前框 + 舱盖后框：与舱盖同截面的环箍放大约 6%，正好贴住壳体 */
    for (let i = 0; i < 2; i++) {
      const zz = i === 0 ? cA + 0.012 * S : cB - 0.010 * S;
      const r = canSec(i === 0 ? 0.08 : 0.92);
      put('frame', loftGeo('z', zz - 0.006 * S, zz + 0.006 * S, 2, 18, function () {
        return { hw: r.hw * 1.05, hh: r.hh * 1.05, cy: r.cy, n: r.n };
      }, false), null);
    }
    /* 头枕整流罩：舱盖之后向前收的一段脊背 */
    put('frame', loftGeo('z', cB - 0.02 * S, cB + 0.16 * S, 8, 16, function (t) {
      const u = U.clamp01(t);
      return {
        hw: S * (0.030 - 0.014 * u), hh: S * (0.026 - 0.014 * u),
        cy: S * (0.052 - 0.006 * u), n: 2.4
      };
    }, true), null);

    /* ---------------- ③ 机背脊线：一条细长凸起，把"一块光板"读成"有结构的机体" ---------------- */
    put('frame', loftGeo('z', -0.10 * S, 0.50 * S, 8, 12, function (t) {
      const u = U.clamp01(t);
      return { hw: S * (0.019 - 0.007 * u), hh: S * (0.014 - 0.006 * u), cy: S * 0.062, n: 3 };
    }, true), null);

    /* ---------------- ④ 进气口 ---------------- */
    if (P.heavy) {
      /* 重机：两侧大方进气口，坐在翼根前下方 */
      for (let sx = -1; sx <= 1; sx += 2) {
        const x = sx * 0.043 * S, y = -0.020 * S, zc = -0.135 * S;
        put('frame', loftGeo('z', zc - 0.085 * S, zc + 0.10 * S, 6, 14, function (t) {
          const u = U.clamp01(t);
          const k = u < 0.1 ? 0.90 + u : 1 - (u - 0.1) * 0.20;
          return { hw: S * 0.037 * k, hh: S * 0.032 * k, cy: 0, n: 2.9 };
        }, true), trs(x, y, 0));
        put('dark', loftGeo('z', zc - 0.10 * S, zc - 0.085 * S, 2, 14, function () {
          return { hw: S * 0.031, hh: S * 0.026, cy: 0, n: 2.9 };
        }, true), trs(x, y, 0));
      }
    } else {
      /* 轻机：两侧半埋式进气口 + 深色唇口 */
      for (let sx = -1; sx <= 1; sx += 2) {
        const x = sx * 0.056 * S, y = -0.006 * S, zc = -0.175 * S;
        put('frame', loftGeo('z', zc - 0.06 * S, zc + 0.075 * S, 5, 12, function (t) {
          const u = U.clamp01(t);
          const k = u < 0.12 ? 0.88 + u : 1 - (u - 0.12) * 0.24;
          return { hw: S * 0.017 * k, hh: S * 0.026 * k, cy: 0, n: 2.6 };
        }, true), trs(x, y, 0));
        put('dark', loftGeo('z', zc - 0.072 * S, zc - 0.058 * S, 2, 12, function () {
          return { hw: S * 0.013, hh: S * 0.021, cy: 0, n: 2.6 };
        }, true), trs(x, y, 0));
      }
    }

    /* ---------------- ⑤ 主翼：左右各一片，翼根埋进机身 ---------------- */
    const WD = P.wing;
    WD.sx = 1;
    for (let sx = -1; sx <= 1; sx += 2) {
      WD.sx = sx;
      put('wing', panelGeo(WD), trs(0, WD.y * S, WD.z * S, sx * Math.PI / 2));
      const tipX = sx * (WD.span + 0.02) * S;
      /* 翼尖挂件一律跟在**收锥 + 后掠**之后的翼尖弦中间：
         tipZ = 弦中心 + 后掠量。panelGeo 修好之后翼尖已经后退了 0.34S，
         还按 WD.z 摆的话整流罩/挂架/翼尖弹会整组浮在翼面前缘之外。 */
      const tipZ = (WD.z + WD.sweep) * S;
      /* 副翼：主翼后缘的一片活动面，后缘再压一条深色细缝读作铰链。
         ⚠ z 不能再写死 —— 后掠一改，写死的 0.135 就跑到翼面中间去了。
         现在按 x=±0.30S 那一站的**真实后缘**定位：先求出该站的展向进度
         u，再由 u 取"弦心 = z + sweep·u"和"半弦"，合起来就是后缘；
         副翼压在后缘往里 3cm 处。 */
      const ailU = U.clamp01((0.30 + WD.inset) / (WD.span + WD.inset));
      const ailChord = WD.rootChord + (WD.tipChord - WD.rootChord) * ailU;
      const ailZ = (WD.z + WD.sweep * ailU + ailChord * 0.5 - 0.030) * S;
      put('wing', boxGeo(0.30 * S, 0.012 * S, 0.055 * S, 1, 1, 2),
        trs(sx * 0.30 * S, (WD.y - 0.004) * S, ailZ));
      put('dark', boxGeo(0.30 * S, 0.010 * S, 0.016 * S, 1, 1, 1),
        trs(sx * 0.30 * S, (WD.y - 0.004) * S, ailZ + 0.025 * S));
      /* 翼尖：整流罩 + 挂架 + 一枚翼尖导弹 */
      put('wing', podGeo(S, 0.11, 0.018, 0.014, 12),
        trs(tipX, (WD.y + 0.004) * S, tipZ));
      put('frame', boxGeo(0.012 * S, 0.030 * S, 0.115 * S),
        trs(tipX, (WD.y - 0.014) * S, tipZ + 0.010 * S));
      const msl = loftGeo('z', -0.10 * S, 0.12 * S, 8, 10, function (t) {
        const u = U.clamp01(t);
        const k = Math.sqrt(Math.max(0.04, 1 - Math.pow(2 * u - 1, 2)));
        return { hw: S * 0.009 * (0.4 + 0.6 * k), hh: S * 0.009 * (0.4 + 0.6 * k), n: 2 };
      }, true);
      put('frame', msl, trs(tipX, (WD.y - 0.030) * S, tipZ + 0.020 * S));
      /* 航行灯：左红右绿（真实约定），装在翼尖整流罩外侧面上 */
      put(sx < 0 ? 'navL' : 'navR',
        boxGeo(0.014 * S, 0.010 * S, 0.026 * S),
        trs(tipX + sx * 0.020 * S, (WD.y + 0.006) * S, tipZ - 0.020 * S));
      /* （翼面涂装带已删 —— 见上面 buildParts 顶部关于 wingBand 的说明） */
    }

    /* ---------------- ⑥ 鸭翼（本轮：平尾 → 鸭翼） ----------------
       位置在座舱前、进气口上方；翼根埋进机身，翼尖略带上反。
       平尾已经取消 —— 鸭式布局的俯仰配平由这两片负责。 */
    const CD = P.canard;
    for (let sx = -1; sx <= 1; sx += 2) {
      CD.sx = sx;
      put('wing', panelGeo(CD), trs(0, CD.y * S, CD.z * S, sx * Math.PI / 2));
      /* 鸭翼作动筒：根部一小段深色，近看能读出"这片翼是会动的" */
      put('dark', boxGeo(0.040 * S, 0.014 * S, 0.040 * S),
        trs(sx * 0.085 * S, (CD.y - 0.007) * S, (CD.z + 0.030) * S));
    }

    /* ---------------- ⑦ 垂尾（重机双垂尾） ---------------- */
    const FD = P.fin;
    const finBaseY = (prof(0.78, P.h) + prof(0.78, P.cy)) * S;
    const finZ = FD.z * S;
    const fins = P.tailFins ? [-1, 1] : [0];
    for (let i = 0; i < fins.length; i++) {
      const sx = fins[i];
      const x = sx * 0.055 * S;
      const tilt = sx * 0.20;                       // 双垂尾外倾
      const m = new THREE.Matrix4().makeRotationZ(-tilt);
      m.setPosition(x, finBaseY - 0.01 * S, finZ);
      put('wing', finGeo(FD), m);
      /* 方向舵：贴在垂尾后缘的一整片，前缘留一条铰链缝 */
      const rud = finGeo({ S: S, h: FD.h * 0.92, rootChord: FD.rootChord * 0.30,
                           tipChord: FD.tipChord * 0.30, thick: FD.thick * 0.85, sweep: FD.sweep });
      rud.translate(0, 0, FD.rootChord * 0.36 * S);
      put('wing', rud, m);
      /* 方向舵铰链缝：四段深色薄片。宽度只比舵面略大 —— 太宽会在
         后视里读成"垂尾上钉了四颗钉子"。 */
      for (let k = 0; k < 4; k++) {
        put('dark', boxGeo(FD.thick * 1.06 * S, 0.012 * S, 0.026 * S),
          trs(x, (finBaseY - 0.01 * S) + (0.09 + k * 0.045) * S, finZ + (FD.rootChord * 0.30) * S));
      }
      /* 垂尾顶端天线 + 阵营彩条（横向箍，随垂尾后掠一起走） */
      put('frame', boxGeo(0.008 * S, FD.h * 0.18 * S, 0.006 * S),
        trs(x, (finBaseY - 0.01 * S) + FD.h * 0.96 * S, finZ + FD.sweep * 0.78 * S));
      /* 【本轮】垂尾顶端的航行灯：双垂尾 ⇒ 两盏。
         真机的尾部防撞灯就装在这里，后视时抬头即见，也是"我开没开灯"
         最直接的一眼。挂在 navL 桶里，跟着开关一起灭。 */
      put('navL', boxGeo(0.014 * S, 0.014 * S, 0.022 * S),
        trs(x, (finBaseY - 0.01 * S) + FD.h * 1.01 * S, finZ + FD.sweep * 0.80 * S));
      put('accent', finBand(FD, 0.76, 0.85, 1.06), m);
    }

    /* ---------------- ⑧ 发动机短舱 + 喷口（重机双发） ---------------- */
    const nozZ = P.zTail * S;
    const engines = P.nacelle ? [-1, 1] : [0];
    for (let i = 0; i < engines.length; i++) {
      const sx = engines[i];
      const x = sx * 0.048 * S, y = (P.nacelle ? -0.012 : 0) * S;
      if (P.nacelle) {
        put('body', loftGeo('z', 0.10 * S, nozZ - 0.02 * S, 14, 20, function (t) {
          const u = U.clamp01(t);
          const k = 1 - 0.16 * u * u;
          return { hw: S * 0.040 * k, hh: S * 0.036 * k, cy: 0, n: 2.7 };
        }, true), trs(x, y, 0));
      }
      /* 喷口外唇 */
      put('nozzle', loftGeo('z', nozZ - 0.05 * S, nozZ + 0.015 * S, 5, 16, function (t) {
        const u = U.clamp01(t);
        return { hw: S * (0.044 - 0.007 * u), hh: S * (0.040 - 0.007 * u), cy: 0, n: 2.6 };
      }, true), trs(x, y, 0));
      /* 喷口内壁 + 收敛锥：往里收一圈，"深进去"的层次。
         不再另做"加力环"—— 加色混合的一圈光在近处会糊成一颗橙色南瓜，
         尾焰本身由 buildAircraftMesh 的 flame 与 Effects.engineFlame 负责。 */
      put('dark', loftGeo('z', nozZ + 0.010 * S, nozZ + 0.075 * S, 4, 14, function (t) {
        const u = U.clamp01(t);
        return { hw: S * (0.036 - 0.024 * u), hh: S * (0.033 - 0.022 * u), cy: 0, n: 2.4 };
      }, true), trs(x, y, 0));
    }

    /* ---------------- ⑨ 机身环向面板缝：三道细箍 ---------------- */
    for (let i = 0; i < 3; i++) {
      const zz = (0.16 + i * 0.16) * S;
      const t = (zz / S - P.zNose) / (P.zTail - P.zNose);
      const rs = bodySec(t);
      put('dark', loftGeo('z', zz - 0.004 * S, zz + 0.004 * S, 2, 22, function () {
        return { hw: rs.hw * 1.012, hh: rs.hh * 1.012, cy: rs.cy, n: rs.n };
      }, false), null);
    }
    /* 机背附件舱格栅 */
    for (let i = 0; i < 3; i++) {
      put('dark', boxGeo(0.020 * S, 0.006 * S, 0.012 * S),
        trs(0.016 * S, 0.066 * S, (0.10 + i * 0.040) * S));
    }
    /* 机头空速管 */
    put('frame', loftGeo('z', z0 - 0.09 * S, z0 + 0.02 * S, 4, 8, function (t) {
      const u = U.clamp01(t);
      return { hw: S * (0.011 - 0.008 * u), hh: S * (0.011 - 0.008 * u), cy: 0, n: 2 };
    }, true), null);
    /* 静压孔 / 排气口：机身侧面的小方片 */
    for (let sx = -1; sx <= 1; sx += 2) {
      for (let i = 0; i < 3; i++) {
        const zz = (-0.03 + i * 0.075) * S;
        const t = (zz / S - P.zNose) / (P.zTail - P.zNose);
        put('dark', boxGeo(0.010 * S, 0.008 * S, 0.026 * S),
          trs(sx * (bodySec(t).hw * 0.99), (bodySec(t).cy - 0.010 * S), zz));
      }
    }
    /* 阵营彩条：机头一道箍（敌军暖色 / 友军白色，不看 HUD 也能分敌我） */
    (function () {
      const t = (-0.44 - P.zNose) / (P.zTail - P.zNose);
      const rs = bodySec(t);
      put('accent', loftGeo('z', -0.45 * S, -0.425 * S, 2, 20, function () {
        return { hw: rs.hw * 1.014, hh: rs.hh * 1.014, cy: rs.cy, n: rs.n };
      }, false), null);
    })();

    return B;
  }

  /* 合并结果缓存：同一个机型的所有实例共用同一批几何（零拷贝） */
  function geosFor(def) {
    const key = def.id;
    if (geoCache[key]) return geoCache[key];
    const B = buildParts(def);
    const G = { buckets: {} };
    const keys = Object.keys(B);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (!B[k].length) continue;
      G.buckets[k] = mergeParts(B[k]);
    }
    /* 释放中间几何：合并完成后零件本身不再需要 */
    for (let i = 0; i < keys.length; i++) {
      const arr = B[keys[i]];
      for (let j = 0; j < arr.length; j++) arr[j].g.dispose();
    }
    geoCache[key] = G;
    return G;
  }

  /* 防撞灯的几何：机背 / 机腹两颗球，按机型尺寸缓存。
     合并成一份（而不是四颗独立 Mesh）—— 同机型所有实例共用，
     每架只多 2 次 draw call，且不与灯的开合状态耦合（状态在材质上）。 */
  const lightGeoCache = {};
  function lightGeosFor(S) {
    const key = S.toFixed(3);
    if (lightGeoCache[key]) return lightGeoCache[key];
    const spots = [[0, S * 0.080, S * 0.19], [0, -S * 0.070, S * 0.19]];
    const mk = function (r) {
      const list = [];
      for (let i = 0; i < spots.length; i++) {
        const g = new THREE.SphereGeometry(r, 6, 5);
        g.translate(spots[i][0], spots[i][1], spots[i][2]);
        list.push({ g: g, m: null });
      }
      const merged = mergeParts(list);
      for (let i = 0; i < list.length; i++) list[i].g.dispose();
      return merged;
    };
    lightGeoCache[key] = { core: mk(S * 0.011), halo: mk(S * 0.033) };
    return lightGeoCache[key];
  }

  /* 远距信标用的**单位球**（半径 0.5、球心在原点）：所有机型共用一份，
     靠 mesh.scale 直接当"直径"用。球心必须在原点 —— 几何一旦烘进位置，
     scale 就会把球心一起推走（这也是上面那两颗实体灯不能靠 scale 补偿的原因）。 */
  let _beaconGeo = null;
  function beaconGeo() {
    if (!_beaconGeo) _beaconGeo = new THREE.SphereGeometry(0.5, 8, 6);
    return _beaconGeo;
  }

  function buildAircraftMesh(def, isAlly) {
    const M = matsFor(def);
    const G = geosFor(def);
    const S = def.modelSize;
    const grp = new THREE.Group();
    grp.userData.isEnemyMesh = true;

    const add = function (bucket, mat) {
      const geo = G.buckets[bucket];
      if (!geo) return null;
      const m = new THREE.Mesh(geo, mat);
      grp.add(m);
      return m;
    };

    add('body', M.body);
    add('wing', M.wing);
    add('frame', M.frame);
    add('dark', M.dark);
    add('glass', M.glass);
    add('nozzle', M.nozzle);
    /* 加力环等自发光件（加色混合，不参与光照与深度写入） */
    add('glow', M.glow);
    /* 阵营彩条：友军纯白 / 敌军 def.accent —— 空中一眼分敌我 */
    add('accent', isAlly ? ENEMY_ALLY_ACCENT : M.accent);
    /* ---- 【本轮·防撞灯 / 航行灯】----
       航行灯的几何早就在（navL 左红 / navR 右绿 两个桶），但材质是按**机型
       共享**的 —— 同一机型所有实例共用一只 MeshBasicMaterial，没法按实例
       开关灯。这里给每个实例克隆一份（每机多 2 个材质，可忽略）。
       再补一组**频闪**灯：机背与机腹各一颗红色防撞灯，外加同位置一圈
       低透明度光晕（远处只剩一两个像素时，光晕才是"看得见的那一点"）。 */
    const navLInst = M.navL.clone();
    const navRInst = M.navR.clone();
    navLInst.userData.baseColor = navLInst.color.clone();
    navRInst.userData.baseColor = navRInst.color.clone();
    /* userData.light = 夜间"压暗云层"那趟 traverse 的豁免标记：
       航行灯的颜色由 _updateLights 每帧写，不能被当成自发光装饰压暗。 */
    const navMeshL = add('navL', navLInst);
    const navMeshR = add('navR', navRInst);
    if (navMeshL) navMeshL.userData.light = true;
    if (navMeshR) navMeshR.userData.light = true;

    const LG = lightGeosFor(S);
    const strobeMat = new THREE.MeshBasicMaterial({
      color: 0xff4a35, transparent: true, opacity: 1, depthWrite: false
    });
    const haloMat = new THREE.MeshBasicMaterial({
      color: 0xff5a3c, transparent: true, opacity: 0.28, depthWrite: false
    });
    /* 一个 Mesh 装两颗灯（机背 + 机腹），两个 Mesh 共四种显示状态：
       核心球负责"近处看清"，光晕球负责"远处还剩一个像素"。 */
    const coreMesh = new THREE.Mesh(LG.core, strobeMat);
    const haloMesh = new THREE.Mesh(LG.halo, haloMat);
    coreMesh.userData.light = true;
    haloMesh.userData.light = true;
    grp.add(coreMesh);
    grp.add(haloMesh);

    /* ---- 远距信标：**左红右绿**两个小点 + 尾部一个频闪点 ----
       【上一版为什么读成了"一个圆圈"】为了让灯"屏幕上至少 8 像素"，
       按 camDist × 0.013 补偿：2km 处直径 26m，而飞机全长只有 ~10m。
       于是远处那架飞机在画面里只剩**一团比自己机体还大的圆斑** ——
       灯比飞机醒目，读起来就不是"飞机开着灯"，而是"一个发光圆点"。
       【现在的口径】按 camDist × 0.004 补，2km 处直径 8m，
       同一距离下飞机约 10m ⇒ 灯永远只是机体上的两个小亮点。
       同时拆成左右两颗（真实航行灯就是左红右绿）：一颗孤零零的光点
       无论多小都会被读成"不明光斑"，左右两点才读得出"那是飞机"。
       第三颗放在机背后方，只在防撞灯闪的那一瞬亮 —— 就是"有些在闪"。 */
    const beaconDefs = [
      [-S * 0.58, S * 0.008, S * 0.50, 0xff4a44, false],   // 左翼尖 红
      [S * 0.58, S * 0.008, S * 0.50, 0x5fd07a, false],    // 右翼尖 绿
      [-S * 0.060, S * 0.350, S * 0.52, 0xff4a44, false],  // 左垂尾 红
      [S * 0.060, S * 0.350, S * 0.52, 0xff4a44, false],   // 右垂尾 红
      [0, S * 0.075, S * 0.20, 0xff6a4a, true]             // 机背 频闪
    ];
    const beacons = [];
    for (let bi = 0; bi < beaconDefs.length; bi++) {
      const bd = beaconDefs[bi];
      const bm = new THREE.MeshBasicMaterial({
        color: bd[3], transparent: true, opacity: 0.85, depthWrite: false
      });
      const bmesh = new THREE.Mesh(beaconGeo(), bm);
      bmesh.position.set(bd[0], bd[1], bd[2]);
      bmesh.userData.light = true;
      grp.add(bmesh);
      beacons.push({ mesh: bmesh, base: new THREE.Color(bd[3]), strobe: bd[4] });
    }
    grp.userData.beacons = beacons;
    grp.userData.navMats = [navLInst, navRInst];
    grp.userData.strobeMats = [strobeMat, haloMat];
    grp.userData.lightMeshes = [coreMesh, haloMesh];

    /* 尾焰：唯一需要每帧动可见性的部件，保持独立 Mesh。
       几何是一枚圆锥 —— 圆锥的尖必须朝**后**（+Z），所以绕 X 转 +90°
       （旧的 −90° 会把尖转到机头方向，读起来是"火焰往机头缩"）。 */
    const flame = new THREE.Mesh(
      new THREE.ConeGeometry(S * 0.046, S * 0.34, 9),
      M.glow
    );
    flame.rotation.x = Math.PI / 2;
    flame.position.set(0, 0, S * 0.74);
    grp.add(flame);
    grp.userData.flame = flame;

    /* 注意：这里**不要**再 traverse 把 frustumCulled 全关掉。
       旧版那样做会让"在身后 20 公里、只剩一个雾点"的飞机也照样提交全部
       draw call —— 同屏飞机变多之后这是最贵的一笔开销。
       保持默认的逐 mesh 剔除，看不见的飞机就不提交。 */
    return grp;
  }

  /* =========================================================== Aircraft */
  let AIRCRAFT_UID = 1;

  class Aircraft {

    constructor(def, scale, faction) {
      this.uid = AIRCRAFT_UID++;
      this.def = def;
      this.faction = faction || 'enemy';
      this.isAlly = this.faction === 'ally';
      this.scale = scale || { hp: 1, rof: 1, aim: 1 };

      this.maxHealth = def.health * this.scale.hp;
      this.health = this.maxHealth;
      this.hitRadius = def.hitRadius;

      this.x = 0; this.y = 0; this.z = 0;
      this.vx = 0; this.vy = 0; this.vz = 0;
      this.dir = new THREE.Vector3(0, 0, -1);
      this.speed = def.speedMin;
      this.targetSpeed = def.speedMin;

      this.alive = true;
      this.dying = false;
      this.dieTimer = 0;
      this.roll = 0;
      this.rollRate = 0;

      this.state = 'APPROACH';
      this.target = null;
      this.targetHold = 0;
      this.breakTimer = 0;
      this.evadeTimer = 0;
      this.breakSign = 1;
      this.evadeSign = 1;
      this.fireCooldown = U.rand(0.2, 0.9);
      this.burstTimer = U.rand(0.3, 0.9);
      this.burstOn = true;
      this.telegraph = 0;
      this.jinkPhase = Math.random() * 100;
      this.lostSight = 0;
      /* ---- 【本轮】灯具与隐蔽 ----
         lightsOn 由 _updateLights 的战术逻辑维护：交战关灯、脱战必开。
         _strobePhase 各自随机起相，避免全队同步闪成一排节拍器。 */
      this.lightsOn = true;
      this._strobePhase = Math.random() * 10;
      this._lightDecided = false;
      this._combatSeen = 0;
      this.visibility = 1;
      /* ---- 【本轮】空战战术 ----
         tactic 每 _tacT 秒重选一次（不是每帧），_circleSign 决定往哪一侧转。 */
      this.tactic = 'PURSUIT';
      this._tacT = 0;
      this._circleSign = U.randSign();
      this._scissorT = 0;
      this._yoyoT = 0;
      this.damageSmokeTimer = 0;
      /* ---- 【本轮】四项"更像人"的设置 ----
         ① 输入滞后：真人从看到到打杆有 0.12~0.25 秒，AI 逐帧精确修正
            会显得像激光锁定。每架随机取一个值，动作就不同步。
         ② 受伤脱离：重伤后不再主动进攻，先拉开距离。
         ③ 包夹分工：目标已被同伴咬得更好时，改走占位/横切。
         ④ 能量管理：低能量时用高度换速度（见 EXTEND 分支）。 */
      this._aimLag = U.rand(0.12, 0.25);
      this._aimQ = [];
      this._aimClock = 0;
      this._retreat = false;
      this._ctx = null;

      /* 导弹 */
      const M = def.missile;
      this.missileAmmo = M ? M.ammo : 0;
      this.missileCooldown = M ? U.rand(M.cooldown * 0.4, M.cooldown) : 0;
      this.missileLock = 0;
      this.missileTelegraph = 0;

      /* 干扰弹 */
      const F = def.flare;
      this.flareAmmo = F ? F.ammo : 0;
      this.flareTimer = 0;              // 连发节奏累加器（与玩家同一射速曲线）
      this.threatMissile = null;
      this.threatRange = Infinity;      // 最近来袭导弹的距离（决定要不要开撒）

      /* 呼吸回血 */
      this.regenTimer = 0;

      this.angularActivity = 0;
      this.claimed = 0;                 // 有多少同伴正在咬这个目标（去叠队用）

      this.mesh = buildAircraftMesh(def, this.isAlly);
      this.mesh.userData.bodyRadius = def.modelSize * 0.8;
      this._m = new THREE.Matrix4();
      this._up = new THREE.Vector3();
      this._t1 = new THREE.Vector3();
      this._t2 = new THREE.Vector3();
      this._t3 = new THREE.Vector3();   // 场地夹取用的中间向量（_clampArena 里复用）
      this._latTarget = 0;
    }

    spawn(x, y, z, dir, speed) {
      this.x = x; this.y = y; this.z = z;
      this.dir.copy(dir).normalize();
      this.speed = speed;
      this.targetSpeed = speed;
      this.mesh.position.set(x, y, z);
      this._syncOrientation(0);
    }

    /* ------------------------------------------------------------ 伤害 */
    applyDamage(amount, hitX, hitY, hitZ, cause) {
      if (!this.alive || this.dying) return false;
      /* 【第 49 轮】"越是靠近对方舰队，越容易遭到攻击"：
         进了对方舰队的防空圈（火控网 + 近防炮 + 垂发），伤害上浮。
         于是"往前顶"不是白顶的 —— 想打舰，先得穿过对方的火力网。 */
      if (AC.Sea && AC.Sea.active && AC.Sea.coverAt) {
        const threat = this.isAlly ? 'enemy' : 'ally';
        if (AC.Sea.coverAt(this.x, this.z, threat)) {
          amount *= (CFG.sea.coverDamageMul || 1.5);
        }
      }
      this.health -= amount;
      this.regenTimer = CFG.combat.regenDelay;    // 挨打就重置"呼吸回血"倒计时

      AC.Effects.armorSpark({ x: hitX, y: hitY, z: hitZ });

      if (this.health <= 0) {
        this.health = 0;
        this._beginDeath(cause);
        return true;
      }
      // 受击后立即进入规避，避免"被打了还呆呆直线飞"
      if (this.health < this.maxHealth * 0.45 && this.evadeTimer <= 0) {
        this.evadeTimer = U.rand(1.0, 2.0);
        this.evadeSign = U.randSign();
      }
      return false;
    }

    /* ---------------------------------------------------------- 被击落
       【第 109 轮·三种死法】旧版只有"炸一下 + 旋转下坠"，看起来都一样。
       现在按死因分流：
         crash   失去控制、拖着烟往下栽，**撞海才炸**（机枪打下来的最常见死法）
         spin    进入不可改出的尾旋（偏航 + 滚转同时转），撞海爆炸
         breakup 空中解体：机翼 / 尾翼脱开、各自坠落，机身残骸翻滚（导弹居多）
       概率按死因给：导弹 → 45% 解体 / 30% 尾旋 / 25% 失控；
                     机炮 → 60% 失控 / 25% 尾旋 / 15% 解体。 */
    _beginDeath(cause) {
      this.dying = true;
      this.alive = false;
      this.dieCause = cause || 'gun';
      const r = Math.random();
      let mode;
      if (this.dieCause === 'missile') {
        mode = r < 0.45 ? 'breakup' : (r < 0.75 ? 'spin' : 'crash');
      } else {
        mode = r < 0.60 ? 'crash' : (r < 0.85 ? 'spin' : 'breakup');
      }
      this.dieMode = mode;
      this.dieTimer = mode === 'breakup' ? U.rand(3.4, 5.0) : U.rand(2.8, 4.4);
      this.rollRate = U.rand(2.4, 4.6) * U.randSign();
      this.spinRate = U.rand(1.6, 3.0) * U.randSign();
      this.dieSmokeT = 0;
      if (mode === 'breakup') {
        /* 解体：先脱翼、再炸（三片残骸：左右机翼 + 尾段） */
        if (AC.EnemyDebris) AC.EnemyDebris.spawnFrom(this, 3);
        AC.Effects.explosion({ x: this.x, y: this.y, z: this.z }, 1.5, { warm: 0.8 });
        AC.Effects.hitSpark({ x: this.x, y: this.y, z: this.z }, 0, 0, 0, 1.0, 0.9, 0.5, 14);
      } else if (mode === 'spin') {
        AC.Effects.explosion({ x: this.x, y: this.y, z: this.z }, 1.0, { warm: 0.9 });
      } else {
        /* crash：**不炸**。只有一点火星 + 立刻开始拖烟（撞海才炸） */
        AC.Effects.hitSpark({ x: this.x, y: this.y, z: this.z }, 0, 0, 0, 1.0, 0.6, 0.3, 8);
      }
    }

    /* 被敌方导弹锁定时由发射方调用：转入规避并准备放干扰弹 */
    notifyMissileThreat() {
      if (!this.alive) return;
      this.evadeTimer = Math.max(this.evadeTimer, U.rand(1.2, 2.2));
      this.evadeSign = U.randSign();
      /* 干扰弹是"预置动作"：被锁定的瞬间就想起要撒，而不是等导弹贴脸。
         但这里只是"想起来" —— 把连发计时器清零，让下一帧立刻开始按
         10 发/秒释放；是否真想得起来由 pRelease 决定（保留一点
         "飞行员水平参差"的观感）。 */
      if (this.flareAmmo > 0 && this.def.flare) {
        if (Math.random() < this.def.flare.pRelease) this.flareTimer = 0;
      }
    }

    /* 干扰弹连发：与玩家共用同一条射速曲线（CFG.player.flare.rate = 10 发/秒），
       每发都从 flareAmmo 里扣 —— 所以敌我双方的干扰弹都会真的打空。
       与玩家的唯一区别是释放时机：AI 只在被追导弹进入 aiReleaseRange
       时才开撒，不会无缘无故把干扰弹倒进海里。 */
    _updateFlares(dt) {
      if (!this.def.flare || this.flareAmmo <= 0) { this.flareTimer = 0; return; }
      const F = CFG.player.flare;
      const interval = 1 / F.rate;

      this.flareTimer -= dt;

      /* 不在投放窗口内：清掉欠账（避免刚进窗口就一次补发一串）。
         与玩家同理，这个复位不能放在投放判定之外 —— dt 大于 interval 时
         它会每帧抹平欠账，把连发射速钳成 1/帧。 */
      if (this.threatRange > F.aiReleaseRange) {
        if (this.flareTimer < -interval) this.flareTimer = 0;
        return;
      }
      // 累加式 + while：与玩家共用同一条射速曲线，不被帧长量化
      let guard = 0;
      while (this.flareTimer <= 0 && this.flareAmmo > 0 && guard++ < 6) {
        this.flareTimer += interval;
        /* 【本轮·双发】一次投放两枚（右下 + 左下），库存按 2 扣。
           与玩家端同规则：总数不变 ⇒ 可投放次数减半。 */
        this._releaseFlares(2);
      }
    }

    _releaseFlares(n) {
      if (this.flareAmmo <= 0) return;
      const k = Math.min(n, this.flareAmmo);
      this.flareAmmo -= k;
      const side = this.isAlly ? 'blue' : 'red';
      const F = CFG.player.flare;
      /* 【第 106 轮·全机体坐标】与玩家端同一套规则：
         机体三轴由 dir 与世界上方向叉乘得到（AI 没有维护横滚后的 up 向量，
         用 dir×worldUp 取右、再叉回上，足以让"横滚/倒飞时从机腹两侧弹出"
         这件事成立）；发射点取机尾两侧，速度是"载机速度 + 机体系向后/侧向/
         向下弹射分量"的矢量和。 */
      let rx = -this.dir.z, ry = 0, rz = this.dir.x;      // dir × worldUp
      const rl = Math.sqrt(rx * rx + rz * rz) || 1;
      rx /= rl; rz /= rl;
      /* 上向量 = right × dir */
      const ux = ry * this.dir.z - rz * this.dir.y;
      const uy = rz * this.dir.x - rx * this.dir.z;
      const uz = rx * this.dir.y - ry * this.dir.x;
      const EA = F.ejectAccel || {};
      const INH = F.inherit == null ? 0.98 : F.inherit;
      const SIDE_INIT = F.ejectSideSpeed == null ? 24 : F.ejectSideSpeed;
      /* 第 190 轮：与玩家一致，两枚诱饵从机腹下方同一个点投放，再向左/右、后、下弹出。 */
      const TAIL = 2.0, DROP = 1.8;
      for (let i = 0; i < k; i++) {
        const s = i % 2 === 0 ? 1 : -1;
        AC.Projectiles.releaseFlare({
          side: side,
          x: this.x - this.dir.x * TAIL - ux * DROP,
          y: this.y - this.dir.y * TAIL - uy * DROP,
          z: this.z - this.dir.z * TAIL - uz * DROP,
          vx: this.vx * INH - this.dir.x * F.ejectBack + rx * SIDE_INIT * s - ux * F.ejectDown,
          vy: this.vy * INH - this.dir.y * F.ejectBack + ry * SIDE_INIT * s - uy * F.ejectDown,
          vz: this.vz * INH - this.dir.z * F.ejectBack + rz * SIDE_INIT * s - uz * F.ejectDown,
          ax: -this.dir.x * (EA.back || 0) + rx * (EA.side || 0) * s - ux * (EA.down || 0),
          ay: -this.dir.y * (EA.back || 0) + ry * (EA.side || 0) * s - uy * (EA.down || 0),
          az: -this.dir.z * (EA.back || 0) + rz * (EA.side || 0) * s - uz * (EA.down || 0),
          scale: 5.5
        });
      }
      /* 音效带距离：AI 撒干扰弹离玩家 900 m 外不再出声、
         近处按距离衰减（玩家自己的释放走 10-player.js，不传距离=全音量）。 */
      if (AC.Audio) {
        const p = AC.Player ? AC.Player.pos : null;
        const dist = p
          ? Math.sqrt((this.x - p.x) * (this.x - p.x) +
                      (this.y - p.y) * (this.y - p.y) +
                      (this.z - p.z) * (this.z - p.z))
          : 0;
        AC.Audio.flareRelease(dist);
      }
    }

    /* 呼吸回血：与玩家完全同一套规则（延迟 + 上限血的百分比速率）。
       注意只修复、不复活 —— health 已经归零的机体不在此列。 */
    _updateRegen(dt) {
      const CB = CFG.combat;
      if (this.regenTimer > 0) { this.regenTimer -= dt; return; }
      if (this.health > 0 && this.health < this.maxHealth) {
        this.health = Math.min(
          this.maxHealth,
          this.health + this.maxHealth * CB.regenFracPerSec * dt
        );
      }
    }

    /* ---- 作战区域边界：敌我 AI 一律不许飞出 ----
       AI 用 CFG.world.aiArenaRadius（5200 m，比玩家的 softBoundary 8200 小）：
       战场收紧到"玩家一转弯就能咬住"的尺度。位置硬夹回边界圆内，
       并给机头一个朝向圆心的转向分量，下一帧自然掉头回场。 */
    /* 场地夹取：水平越界拉回 + 垂直压顶。
       ⚠⚠ 这里曾经同时是"飞机瞬移"和"直角转弯"的真凶：
         ① 压顶判断写在了水平越界的 `if (r <= B) return;` **之后** ——
            场地内的飞机可以一路爬到 2800m 不被管，等它飘出场半径的
            那一帧，`y` 被一脚踩回 aiCeiling(2400)：**一帧位移 398m**。
            玩家看到的就是"瞬移"，航迹云随之折成一条直线。
         ② 水平修正 `dir -= n * out * 1.4` 是**瞬时**的：out 接近 1 时
            直接把机头翻到反方向，一帧转 90°~180°（实测 141.9° / 166.9°）。
       现在：压顶先判且只做"每帧有角速度上限"的俯角修正；水平修正
       也走 turnRate 限速。位置越界量每帧只有 speed·dt（几米），不会跳。 */
    _clampArena(dt) {
      const B = CFG.world.aiArenaRadius || CFG.world.softBoundary;
      const CEIL = CFG.world.aiCeiling || CFG.world.ceiling;
      const step = dt || 1 / 60;
      const maxPitch = 2.2 * step;          // rad/s：俯角修正的角速度上限

      /* ---- 垂直：**必须先判**（不能放在水平 early-return 之后） ---- */
      if (this.y > CEIL) {
        this.y = CEIL;                      // 每帧越界量 = speed·dir.y·dt，只有几米
        /* 朝 -0.20 平滑压下去。旧版 `dir.y = -dir.y*0.5-0.12` 是一帧翻符号，
           视觉上就是"机头突然折了个直角"。 */
        const dy = -0.20 - this.dir.y;
        this.dir.y += U.clamp(dy, -maxPitch, maxPitch);
        this.dir.normalize();
      }

      /* ---- 水平 ---- */
      const r = Math.sqrt(this.x * this.x + this.z * this.z);
      if (r <= B) return;
      const k = B / r;
      this.x *= k;
      this.z *= k;
      const nx = this.x / B, nz = this.z / B;    // 指向圆外的单位法向
      const out = this.dir.x * nx + this.dir.z * nz;
      if (out > 0) {
        /* 目标方向 = 把向外分量削成朝内，但**每帧只转 turnRate·dt**，
           与正常转弯同一个上限。反平行时 rotateTowards 会退化，
           所以兜底给一条明确的向内向量。 */
        this._t3.set(this.dir.x - nx * out * 1.5, this.dir.y,
          this.dir.z - nz * out * 1.5);
        if (this._t3.lengthSq() < 1e-6) this._t3.set(-nx, 0, -nz);
        this._t3.normalize();
        U.rotateTowards(this.dir, this._t3, U.rad(this.def.turnRate) * step, this.dir);
      }
    }

    /* ================================================ 空战战术（本轮新增）
       旧版 AI 只有"直冲目标"一条路 —— 玩家一减速，它就冲到前面去了。
       不是它不想咬尾，而是它压根没有"保持在后半球"这个概念。
       这一层补上真实空战最基本的五种机动：

         PURSUIT     追踪（近距 + 高接近率时自动切**滞后追逐**，见下）
         ONE_CIRCLE  单环：同向盘旋，拼**更小的转弯半径**（低速机占优）
         TWO_CIRCLE  双环：各自向自己那侧转，拼**能量与角速度**（高速机占优）
         SCISSORS    剪刀：低速近距时反复反向滚转，等对方冲过头
         HIGH_YOYO   高悠悠：距近且速度过剩 → 拉起把速度换成高度，再俯冲咬尾
         EXTEND      延伸：能量见底 / 角度彻底丢失 → 直线脱离，攒够能量再回来

       判据只用无量纲几何量，换机型换速度都不必重调阈值：
         cosATA = dot(目标前向, 目标→我)  我在它正后方时 = −1（我被咬）
         cosHCA = dot(我前向, 目标前向)    对头时 = −1
       注意 cosATA 的方向：它描述的是"我相对**它**的方位"，
       所以数值越小（越接近 −1）说明**我越在它的尾后**。 */
    /* 我相对目标的"尾后程度"：cosATA 等价量，−1 = 正咬尾后，+1 = 迎头。
       只读目标速度方向与"目标→我"两根向量，不看距离。 */
    _ataTo(tgt) {
      if (!tgt || tgt.speed === undefined) return 0;
      const ti = (tgt.speed > 1e-3) ? 1 / tgt.speed : 0;
      const tfx = (tgt.vx || 0) * ti, tfy = (tgt.vy || 0) * ti, tfz = (tgt.vz || 0) * ti;
      const dx = this.x - tgt.x, dy = this.y - tgt.y, dz = this.z - tgt.z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
      if (ti === 0) return 0;
      return tfx * (-dx / d) + tfy * (-dy / d) + tfz * (-dz / d);
    }

    /* 同伴里有没有人"也锁着同一个目标、而且角度比我好 0.08 以上"。
       有 ⇒ 我是僚机，该去占位而不是抢同一条攻击线。 */
    _peerBetterThan(tgt, myAta) {
      const c = this._ctx;
      if (!c || !tgt) return false;
      const peers = this.isAlly ? c.allies : c.enemies;
      if (!peers) return false;
      for (let i = 0; i < peers.length; i++) {
        const o = peers[i];
        if (!o || o === this || !o.alive || o.target !== tgt) continue;
        if (o._ataTo && o._ataTo(tgt) < myAta - 0.08) return true;
      }
      return false;
    }

    /* 撤离指令的转向覆盖。
       撤离点 = **玩家正后方 breakDist 米**（用玩家机头的反方向算，
       所以"后方"跟着玩家转，僚机不会被甩在原地）。
       到了就绕撤离点盘旋 —— 不是停下，也不是直线跑。
       敌机仍然可以追过来打（用户明确要保留这条），所以撤离只是"暂时脱离"，
       不是无敌。返回 true 表示这一帧的 aim 已被接管。 */
    _applyOrder(dt, aim) {
      if (!this.isAlly) return false;
      const g = AC.Game;
      const o = g && g.squadOrder;
      const SQ = CFG.squad;
      if (!o || !SQ || o.kind !== 'break') return false;
      const P = AC.Player;
      if (!P || !P.pos) return false;
      const tx = P.pos.x - P.forward.x * SQ.breakDist;
      const tz = P.pos.z - P.forward.z * SQ.breakDist;
      const ty = Math.max(P.pos.y + 110, 620);
      const dx = this.x - tx, dz = this.z - tz;
      const d = Math.sqrt(dx * dx + dz * dz) || 1;
      if (d > SQ.breakRadius) {
        aim.set(tx, ty, tz);
      } else {
        aim.set(tx + (dz / d) * SQ.breakRadius * 1.5, ty + 90,
          tz - (dx / d) * SQ.breakRadius * 1.5);
      }
      return true;
    }

    /* 输入滞后：把这一帧的瞄准点推入队列，取 _aimLag 秒之前的那一份来转向。
       ⚠ 队列按**时间**而不是帧数裁剪 —— dt 抖动时帧数不可靠。
       队首永远保留"刚好不早于 lag"的那一个样本，所以不会取到太旧的解。 */
    _lagAim(dt, aim) {
      if (!this._aimQ) return;
      this._aimClock += dt;
      const now = this._aimClock;
      const q = this._aimQ;
      q.push({ t: now, x: aim.x, y: aim.y, z: aim.z });
      while (q.length > 2 && q[1].t <= now - this._aimLag) q.shift();
      const old = q[0];
      if (old && old.t <= now - this._aimLag) {
        aim.x = old.x;
        aim.y = old.y;
        aim.z = old.z;
      }
    }

    _pickTactic(dt, tgt, dist, cosATA, cosHCA, tSpd) {
      this._tacT -= dt;
      if (this._tacT > 0) return;
      this._tacT = 1.10;

      const spd = this.speed;
      const minS = this.def.speedMin;
      const pref = this.def.ai.preferRange;
      const lowEnergy = spd < minS * 0.96;
      const headOn = cosHCA < -0.42 && dist > 650 && dist < 2800;

      let t = 'PURSUIT';
      /* ① 重伤脱离（优先级最高）：血量跌破 32% 就转入延伸，
         直到回血到 50% 或已经拉开到 3.2km 才解除 ——
         不设滞回的话，一挨打就会在"进攻/脱离"之间来回抖。 */
      const hpR = this.maxHealth ? this.health / this.maxHealth : 1;
      if (hpR < 0.32) this._retreat = true;
      else if (this._retreat && (hpR > 0.5 || dist > 3200)) this._retreat = false;

      const myAta = this._ataTo(tgt);
      const peerBetter = this._peerBetterThan(tgt, myAta);

      if (this._retreat && dist < 2400) {
        t = 'EXTEND';
      } else if (lowEnergy && dist > 650) {
        t = 'EXTEND';
      } else if (headOn) {
        /* 对头：快的选双环（拼能量）、慢的选单环（拼半径）——
           这正是真实空战里"谁该进单环"的判据，不是随机数。 */
        t = (spd > tSpd * 1.04) ? 'TWO_CIRCLE' : 'ONE_CIRCLE';
      } else if (dist < pref * 0.62 && spd > minS * 1.12) {
        t = 'HIGH_YOYO';
      } else if (dist < 900 && spd < minS * 1.10 && Math.abs(cosATA) < 0.55) {
        t = 'SCISSORS';
      } else if (peerBetter && dist < 1600 && cosHCA > -0.30) {
        /* ② 包夹分工：同伴已经从我更好的角度咬着同一个目标，
           我就别去抢同一条攻击线 —— 拉高占位（远）或横切（近），
           形成"一上一下"的压迫。这是双机战术最省事、观感最明显的一条。 */
        t = (dist < 900) ? 'SCISSORS' : 'HIGH_YOYO';
      }

      if (t !== this.tactic) {
        this.tactic = t;
        this._scissorT = 0;
        this._yoyoT = 0;
        /* 换战术时重掷盘旋方向：不能永远往同一侧，否则老练的玩家
           只要反着转就能一直占位。 */
        if (t === 'ONE_CIRCLE' || t === 'TWO_CIRCLE') this._circleSign = U.randSign();
      }
    }

    /* 把战术落到瞄准点上。aim 是复用的 this._t1，直接就地改。 */
    _applyTactic(dt, tgt, dist, tvx, tvy, tvz, aim) {
      const inv = 1 / (dist || 1);
      const ux = (tgt.x - this.x) * inv;
      const uy = (tgt.y - this.y) * inv;
      const uz = (tgt.z - this.z) * inv;
      const tSpd = Math.sqrt(tvx * tvx + tvy * tvy + tvz * tvz) || this.def.speedMax;

      /* 目标前向（没有速度时退化成"远离我"的方向） */
      const ti = tSpd > 1e-3 ? 1 / tSpd : 0;
      const tfx = tvx * ti, tfy = tvy * ti, tfz = tvz * ti;
      /* cosATA：目标前向 · 目标→我 */
      const cosATA = tfx * (-ux) + tfy * (-uy) + tfz * (-uz);
      const cosHCA = this.dir.x * tfx + this.dir.y * tfy + this.dir.z * tfz;

      this._pickTactic(dt, tgt, dist, cosATA, cosHCA, tSpd);

      /* 水平右向（垂直于视线）—— 盘旋/剪刀的横向偏移都沿它 */
      const hx = uz, hz = -ux;
      const hl = Math.sqrt(hx * hx + hz * hz) || 1;
      const rx = hx / hl, rz = hz / hl;

      const t = this.tactic;
      if (t === 'ONE_CIRCLE') {
        /* 单环：瞄向目标，同时把瞄准点朝同一侧横推 —— 两机绕同一个
           圆心转，谁半径小谁先切进对方尾后。偏移量随距离缩放。 */
        const off = Math.min(dist * 0.22, 380) * this._circleSign;
        aim.x += rx * off;
        aim.z += rz * off;
        aim.y += 60;
      } else if (t === 'TWO_CIRCLE') {
        /* 双环：直接瞄**尾后点**，各自向自己那侧切内圈。 */
        const lag = Math.min(dist * 0.55, 460);
        aim.x = tgt.x - tfx * lag;
        aim.y = tgt.y - tfy * lag;
        aim.z = tgt.z - tfz * lag;
      } else if (t === 'SCISSORS') {
        /* 剪刀：每 ~0.95s 翻一次滚转方向。翻得快 = 主动的一方，
           翻得慢的那架就会被甩到前面去。 */
        this._scissorT += dt;
        if (this._scissorT > 0.95) {
          this._scissorT = 0;
          this._circleSign *= -1;
        }
        aim.x += rx * 420 * this._circleSign;
        aim.z += rz * 420 * this._circleSign;
        aim.y += 110;
      } else if (t === 'HIGH_YOYO') {
        /* 高悠悠：沿当前机头方向拉起 —— 高度换速度，等速度掉下来
           再俯冲，这时对方已经被甩到前面了。 */
        this._yoyoT += dt;
        aim.x = this.x + this.dir.x * 700 + ux * 120;
        aim.y = this.y + 1000;
        aim.z = this.z + this.dir.z * 700 + uz * 120;
      } else if (t === 'EXTEND') {
        /* 延伸：背离目标直线脱离。**垂直方向要分情况** ——
           有高度 ⇒ 俯冲把势能兑成速度（这才是能量管理）；
           已经在低空 ⇒ 平飞甚至微爬，不能再往下扎。
           旧版无条件 +260 爬升，等于"越没速度越往上爬"，
           在低空会直接把自己挂进失速。 */
        const high = this.y > 900;
        aim.x = this.x - ux * 2200;
        aim.y = this.y + (high ? -520 : 130);
        aim.z = this.z - uz * 2200;
      } else {
        /* PURSUIT：**滞后追逐**。这是"玩家一减速敌机就冲过头"的正解 ——
           接近率（我速 − 目标速）越大，瞄准点越要往目标后方放。
           旧版只有一个 420m 的固定回拉，玩家一减速相对接近率上百 m/s，
           那点回拉根本不够，于是必然冲到前面。 */
        const closing = this.speed - tSpd;
        if (dist < this.def.ai.preferRange * 1.25) {
          const back = U.clamp(closing * 3.0 + 90, 0, 950);
          aim.x -= tfx * back;
          aim.y -= tfy * back;
          aim.z -= tfz * back;
        }
      }
    }

    /* ================================================ 灯具与隐蔽（本轮新增）
       一盏灯分三层：
         ① 航行灯（左红 / 右绿）常亮；
         ② 防撞灯（机背 / 机腹各一颗）一个周期闪两下，各机随机错相；
         ③ 关灯 = 三层全压到 0，于是 _visAt 给出的"可见度"掉到 stealthVis。
       AI 的灯**不是随机的**：进交战才允许关、脱离 aiRelightDelay 秒内必开。
       白天关灯没有隐蔽收益（_visAt 直接返回 1），所以只在夜间才抽那一次。 */
    _updateLights(dt) {
      const L = CFG.lights;
      const night = !!(AC.World && AC.World._night);

      const tp = this.target;
      let dist = Infinity;
      if (tp && tp.alive !== false) {
        const dx = tp.x - this.x, dy = tp.y - this.y, dz = tp.z - this.z;
        dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      }
      const inCombat = this.alive && dist < 3200;

      if (inCombat) {
        this._combatSeen = 0;
        if (!this._lightDecided) {
          this._lightDecided = true;
          this.lightsOn = !(night && Math.random() < L.aiOffChance);
        }
      } else {
        this._lightDecided = false;
        this._combatSeen += dt;
        if (this._combatSeen >= L.aiRelightDelay) this.lightsOn = true;
      }

      this._strobePhase += dt;
      const ph = this._strobePhase % L.strobePeriod;
      const flash = (ph < 0.055) ||
        (ph >= L.strobeDouble && ph < L.strobeDouble + 0.055);
      const base = this.lightsOn ? (night ? L.nightVis : L.dayVis) : 0;
      const navV = base * L.navIntensity;
      const stV = (this.lightsOn && flash) ? base * L.strobeIntensity : 0;

      const ud = this.mesh && this.mesh.userData;
      if (!ud) return;
      const nav = ud.navMats;
      if (nav) {
        for (let i = 0; i < nav.length; i++) {
          const m = nav[i], bc = m.userData.baseColor;
          if (bc) m.color.copy(bc).multiplyScalar(navV);
        }
      }
      const st = ud.strobeMats;
      if (st) {
        st[0].opacity = Math.min(1, stV);
        st[1].opacity = 0.28 * Math.min(1, stV / Math.max(L.strobeIntensity, 1e-3));
      }
      /* ---- 远距信标：只补"角度"，不补成"一团光" ----
         ⚠ 补偿系数必须让**灯比飞机小**。飞机全长约 10m，在 604 px/rad
         的换算下 2km 处约 3px；灯取 camDist × 0.004（2km 处 8m）≈ 2.4px。
         一旦系数超过 0.005，灯就会在远处盖过机体 —— 那就是"变成圆圈"。
         200m 内淡出，交给实体灯球，避免近处糊成一团。 */
      const bks = ud.beacons;
      if (bks) {
        const pl = AC.Player;
        let camD = 1200;
        if (pl && pl.pos) {
          const ax = this.x - pl.pos.x, ay = this.y - pl.pos.y, az = this.z - pl.pos.z;
          camD = Math.sqrt(ax * ax + ay * ay + az * az);
        }
        const sc = U.clamp(camD * 0.0040, 0.4, 8.0);
        const fade = U.clamp01((camD - 200) / 420);
        /* 常亮一层弱光 + 频闪灯只在自己闪的那一瞬打满 */
        const baseK = this.lightsOn ? (night ? 1 : 0.55) : 0;
        for (let i = 0; i < bks.length; i++) {
          const bk = bks[i];
          bk.mesh.scale.setScalar(sc);
          const kk = bk.strobe ? (flash ? 1 : 0.10) : 1;
          bk.mesh.material.opacity = 0.9 * fade * baseK * kk;
        }
      }
    }

    /* 目标在 dist 处"有多容易被发现"：stealthVis（关灯且远）~ 1（开灯或白天）。
       这是夜间隐蔽的唯一判据 —— 选目标与开火两处都读它，不另算第二套。 */
    _visAt(tgt, dist) {
      if (!AC.World || !AC.World._night) return 1;
      if (!tgt || tgt.lightsOn !== false) return 1;
      const L = CFG.lights;
      const k = U.clamp01(1 - dist / L.stealthRange);
      return L.stealthVis + (1 - L.stealthVis) * k;
    }

    /* ======================================================= 目标选择 */
    /* 打分 = 距离 + 已被同伴咬住的惩罚 − 保持当前目标的奖励。
       "去叠队"这一条让同阵营自然散开成多个双机编队，而不是一条长龙。 */
    _selectTarget(dt, ctx) {
      const CB = CFG.combat;
      if (this.targetHold > 0) this.targetHold -= dt;

      /* 【对海】候选表由 12-game 每帧拼好：
           allyTargets  = 敌机 + 敌舰
           enemyTargets = 玩家 + 友机 + 我舰
         舰艇只有 strikeRole 的飞机才会去啃 —— 否则全场都在打船，没人护航。 */
      const list = this.isAlly
        ? (ctx.allyTargets || ctx.enemies)
        : (ctx.enemyTargets || ctx.playerTargets);
      if (!list || list.length === 0) { this.target = null; return; }

      if (this.targetHold > 0 && this.target && this.target.alive) {
        // 保持期内只做一次"更近的猎物"检查，避免目标来回跳
        return;
      }

      /* 攻击手：只要战场上有敌舰，就**只打舰** —— 这是"至少一半兵力
         集体对海攻击"的落点。护航手照旧只管飞机，两边分工不打架。 */
      let hasShip = false;
      if (this.strikeRole) {
        for (let i = 0; i < list.length; i++) {
          const c = list[i];
          if (c && c.alive && c.isShip) { hasShip = true; break; }
        }
      }

      let best = null, bestScore = Infinity;
      for (let i = 0; i < list.length; i++) {
        const c = list[i];
        if (!c || !c.alive) continue;
        /* 【第 49 轮】任务角色过滤：
           guard（护航）不主动打舰，只守母舰一侧；
           intercept（阻击）只咬飞机 —— 这是"抽一半去狠狠阻击"的那一半。 */
        if (this.seaRole && c.isShip &&
            (this.seaRole === 'guard' || this.seaRole === 'intercept')) continue;
        /* 舰艇是大目标、不机动：交给"攻击手"专责，其余飞机仍然去咬飞机 */
        if (c.isShip && !this.strikeRole) continue;
        if (hasShip && !c.isShip) continue;
        const dx = c.x - this.x, dy = c.y - this.y, dz = c.z - this.z;
        let score = Math.sqrt(dx * dx + dy * dy + dz * dz);
        /* 【第 48 轮】防空已被拆掉的舰优先打。
           玩家用机炮拆掉敌方近防炮之后，僚机应该**看得懂这件事**：
           它们会转向"已经没有防空"的那艘 —— 于是"拆炮塔"变成一个
           真正的战术动作（你开路、僚机跟进），而不是只给玩家看的数字。 */
        if (c.isShip && typeof c.ciwsLeft === 'function' && c.ciwsLeft() === 0) {
          score -= 2200;
        }
        if (score > CB.killAssistRange) score += 2600;   // 太远的目标优先级大幅下降
        /* 【本轮·夜间隐蔽】关灯的目标在远处几乎选不上：
           vis 0.3（关灯且远）时 +1540 分，等于把它排到队尾；
           贴到 900m 内 vis 升到 0.55 以上，惩罚只剩 1000 左右，又会重新被咬住。 */
        const vis = this._visAt(c, score);
        if (vis < 0.95) score += 2200 * (1 - vis);
        if (c.claimed) score += c.claimed * 1500;        // 别人在打 → 换一个
        /* 【第 49 轮】"特别照顾玩家"：
           允许更多敌机咬玩家（火力集中），但**同时锁定玩家的敌机有上限** ——
           31 架一起上就是秒杀，玩家连反应都没有。
           超过上限后，后续敌机改去咬别的目标。 */
        if (!this.isAlly && c === AC.Player && AC.Sea && AC.Sea.active && ctx.enemies) {
          let n = 0;
          for (let k = 0; k < ctx.enemies.length; k++) {
            const e2 = ctx.enemies[k];
            if (e2 && e2.alive && e2.target === AC.Player) n++;
          }
          if (n >= (CFG.sea.playerFocusMax || 3)) score += 6000;
        }
        /* 【第 49 轮】友军自动围打"正在咬玩家"的敌机 ——
           火力自然向玩家所在的空域集中，被咬时能感到有人在帮你。 */
        if (this.isAlly && c !== AC.Player && c.target === AC.Player) {
          score -= 1500;
        }
        /* ---- 【第 51 轮】战线机制 ----
           系统按双方力量对比划一条 z 线（不显示）。越过战线的目标会被
           优先截击：于是"深入敌境"不是免费的，双方都得先把战线推过去。
           玩家越线 700 m 时，Sea 会挑 3 架敌机 `seaHunt` —— 它们无视
           其他目标，死咬玩家，直到玩家退回来或被击落。 */
        if (AC.Sea && AC.Sea.active && AC.Sea.frontZ !== undefined) {
          const fz = AC.Sea.frontZ;
          const tz = (c.pos ? c.pos.z : c.z);
          /* 我方的越线目标 = z 比战线更靠敌方（更小）；敌方反之 */
          const crossed = this.isAlly ? (tz > fz + 250) : (tz < fz - 250);
          if (crossed) score -= 2600;
        }
        if (this.seaHunt && c === AC.Player) score -= 9000;   // 死咬强制突防的玩家
        if (c === this.target) score -= 900;             // 保持倾向

        /* ---- 【指挥系统】只做加权，不直接改 this.target ----
           直接赋值会让友机瞬间转向（像瞬移），还会和 targetHold 打架；
           加权之后它仍然要"飞过去"，动作是连续的。
           三种指令各一句话：
             focus 集火 —— 玩家锁的那个目标 −2500（几乎必选）
             cover 掩护 —— 正在打玩家的敌机 −3000，但**最多 2 架响应**
             break 撤离 —— 所有目标 +4000（等于宣布不接战） */
        if (this.isAlly) {
          const o = AC.Game && AC.Game.squadOrder;
          const SQ = CFG.squad;
          if (o && SQ && o.kind !== 'free') {
            if (o.kind === 'focus' && o.target) {
              if (c === o.target) score += SQ.biasFocus;
            } else if (o.kind === 'cover') {
              let coverN = 0;
              const peers = (ctx && ctx.allies) ? ctx.allies : null;
              if (peers) {
                for (let k = 0; k < peers.length; k++) {
                  if (peers[k] !== this && peers[k]._coverOn) coverN++;
                }
              }
              if (c.target === ctx.player && coverN < SQ.coverMax) {
                score += SQ.biasCover;
              }
            } else if (o.kind === 'break') {
              score += SQ.biasBreak;
            }
          }
        }

        if (score < bestScore) { bestScore = score; best = c; }
      }

      if (best !== this.target) {
        this.target = best;
        this.targetHold = CB.aiTargetHold;
      }
    }

    /* ========================================================== update */
    update(dt, ctx) {
      /* _ctx 只为"包夹分工"服务：_pickTactic 里要看同阵营其它飞机
         有没有也在咬同一个目标。每帧覆盖引用，不 clone。 */
      this._ctx = ctx;
      if (this.dying) { this._updateDying(dt, ctx); return; }
      if (!this.alive) return;

      const world = ctx.world;

      this._selectTarget(dt, ctx);
      const tgt = this.target;
      /* 掩护响应标记：_selectTarget 下一帧统计"已经有几架在护驾"用。
         只在敌机**正拿玩家当目标**时才算响应，否则掩护会变成无意义的贴身伴飞。 */
      if (this.isAlly) {
        const oo = AC.Game && AC.Game.squadOrder;
        this._coverOn = !!(oo && oo.kind === 'cover' && tgt && tgt.target === AC.Player);
      }

      if (this.breakTimer > 0) this.breakTimer -= dt;
      if (this.evadeTimer > 0) this.evadeTimer -= dt;
      if (this.missileCooldown > 0) this.missileCooldown -= dt;

      /* ---- 灯具，以及"被看见的程度"（夜间关灯 → 隐蔽） ---- */
      this._updateLights(dt);
      /* ---- 防御：有没有导弹在追我 ---- */
      this._updateDefense(dt, ctx);
      /* ---- 干扰弹按射速连发（敌我通用，会打空） ---- */
      this._updateFlares(dt);
      /* ---- 呼吸回血：脱离火力 regenDelay 秒后开始缓慢修复 ---- */
      this._updateRegen(dt);

      /* ---- 对海：弹药打空 → 返航补给（Sea 在接近航母时把弹补满并解除） ---- */
      if (this.seaRTB && this._seaHome) {
        this._seaReturn(dt, world);
        return;
      }

      if (!tgt) {
        this.state = 'PATROL';
        this._patrol(dt, world);
        this._syncOrientation(dt);
        this.mesh.position.set(this.x, this.y, this.z);
        return;
      }

      const dx = tgt.x - this.x;
      const dy = tgt.y - this.y;
      const dz = tgt.z - this.z;
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;

      /* ---------------- 状态决策 ---------------- */
      let state;
      if (this.evadeTimer > 0) state = 'EVADE';
      else if (this.breakTimer > 0) state = 'BREAK';
      else if (dist < this.def.minRange) {
        state = 'BREAK';
        this.breakTimer = this.def.breakTime;
        this.breakSign = U.randSign();
      }
      else if (dist < this._gunRange()) state = 'ATTACK';
      else state = 'APPROACH';
      this.state = state;

      /* ---------------- 目标点 ---------------- */
      const gunSpeed = this.def.gun.speed;
      const leadFull = U.clamp(dist / gunSpeed, 0, 2.4);
      const lead = leadFull * this.def.ai.leadSkill * (1 + this.scale.aim * 0.3);
      const tvx = tgt.vx || 0, tvy = tgt.vy || 0, tvz = tgt.vz || 0;

      const aim = this._t1;
      const fwd = this._t2;
      const pref = this.def.ai.preferRange;

      switch (state) {
        case 'ATTACK': {
          aim.set(tgt.x + tvx * lead, tgt.y + tvy * lead, tgt.z + tvz * lead);
          /* 过近时的"滞后追踪"**已上收到 _applyTactic 的 PURSUIT 分支**
             （按接近率动态算，旧的固定 420m 在这里会和它叠成双重回拉）。 */
          // 轻微瞄准抖动，避免"激光锁定"式的机械感
          const j = this.def.ai.jink * 26;
          this.jinkPhase += dt * 3.1;
          aim.x += Math.cos(this.jinkPhase) * j;
          aim.y += Math.sin(this.jinkPhase * 1.37) * j * 0.7;
          aim.z += Math.sin(this.jinkPhase * 0.83) * j;
          break;
        }
        case 'APPROACH': {
          aim.set(
            tgt.x + tvx * leadFull * 0.85,
            tgt.y + tvy * leadFull * 0.85,
            tgt.z + tvz * leadFull * 0.85
          );
          /* 能量管理：长途追击时把一部分高度换成速度，保证进入射程时有
             足够的机动余量。旧版只会平推，经常"追到了却已经没速度"。 */
          if (this.speed < this.def.speedMin * 1.18) aim.y -= 220;
          break;
        }
        case 'BREAK': {
          // 沿背离方向脱离，并叠一个侧向分量 → 形成"S 形脱离再咬尾"
          const inv = 1 / dist;
          this.jinkPhase += dt * 1.6;
          const sideX = -dz * inv, sideZ = dx * inv;
          aim.set(
            this.x - dx * inv * 520 + sideX * this.breakSign * 780,
            this.y + 120 + Math.sin(this.jinkPhase) * 150,
            this.z - dz * inv * 520 + sideZ * this.breakSign * 780
          );
          break;
        }
        default: { // EVADE
          this.jinkPhase += dt * 4.4;
          const inv = 1 / dist;
          const sideX = -dz * inv, sideZ = dx * inv;
          const spiral = Math.sin(this.jinkPhase) * 900;
          aim.set(
            this.x + sideX * this.evadeSign * 620 + sideX * spiral * 0.6,
            this.y + Math.sin(this.jinkPhase * 0.7) * 620 + 180,
            this.z + sideZ * this.evadeSign * 620 + sideZ * spiral * 0.6
          );
          break;
        }
      }

      /* ---------------- 空战战术修正（本轮新增） ----------------
         只覆盖 ATTACK / APPROACH：BREAK 与 EVADE 是"保命"机动，
         不能被战术层改写，否则会在规避中突然掉头送死。 */
      if (state === 'ATTACK' || state === 'APPROACH') {
        this._applyTactic(dt, tgt, dist, tvx, tvy, tvz, aim);
      }
      /* ---------------- 指挥：撤离接管 ---------------- */
      if (this.isAlly) this._applyOrder(dt, aim);

      /* ---------------- 输入滞后（本轮新增） ----------------
         战术算出来的瞄准点是"完美解"，直接照它转就是逐帧精确修正 ——
         看起来像激光锁定。这里把瞄准点压后 _aimLag 秒再用，
         等于给 AI 装了一条人的反射弧。BREAK/EVADE 也一起滞后：
         保命机动同样有反应时间，否则规避会显得"预知未来"。 */
      this._lagAim(dt, aim);

      /* ---- 瞄准点也必须服从升限 ----
         战术层会算出远超 aiCeiling 的目标高度（高悠悠 this.y+1000、
         规避 +620、BREAK +120），旧版全靠"越顶后硬夹"兜底，于是
         每隔几秒就撞一次顶、被瞬间压回 2400。把瞄准点提前收在顶线
         以下 90m，飞机就会在顶线附近平滑绕飞，压根碰不到夹取。
         （必须在 _lagAim 之后：滞后队列里存的也是已经收过的值。） */
      const AIM_CEIL = (CFG.world.aiCeiling || CFG.world.ceiling) - 90;
      if (aim.y > AIM_CEIL) aim.y = AIM_CEIL;

      /* ---------------- 同阵营分离力（防重叠） ---------------- */
      let sepX = 0, sepY = 0, sepZ = 0;
      const peers = this.isAlly ? ctx.allies : ctx.enemies;
      const sepR = this.def.modelSize * 3.2;
      if (peers) {
        for (let i = 0; i < peers.length; i++) {
          const o = peers[i];
          if (o === this || !o.alive) continue;
          const ox = this.x - o.x, oy = this.y - o.y, oz = this.z - o.z;
          const d2 = ox * ox + oy * oy + oz * oz;
          if (d2 < sepR * sepR && d2 > 1e-4) {
            const d = Math.sqrt(d2);
            const f = (sepR - d) / sepR;
            sepX += (ox / d) * f;
            sepY += (oy / d) * f;
            sepZ += (oz / d) * f;
          }
        }
      }

      /* ---------------- 转向 ---------------- */
      fwd.set(aim.x - this.x, aim.y - this.y, aim.z - this.z);
      if (fwd.lengthSq() < 1e-4) fwd.copy(this.dir);
      fwd.normalize();
      fwd.x += sepX * 0.85;
      fwd.y += sepY * 0.85;
      fwd.z += sepZ * 0.85;
      fwd.normalize();

      const turnRate = U.rad(this.def.turnRate);
      const prevDirX = this.dir.x, prevDirZ = this.dir.z;
      U.rotateTowards(this.dir, fwd, turnRate * dt, this.dir);

      // 转向的侧向分量 → 视觉倾角（狗斗读得出来的关键）
      const hLen = Math.sqrt(this.dir.x * this.dir.x + this.dir.z * this.dir.z) || 1;
      const rightX = this.dir.z / hLen, rightZ = -this.dir.x / hLen;
      const latRate = ((this.dir.x - prevDirX) * rightX + (this.dir.z - prevDirZ) * rightZ)
        / Math.max(dt, 1e-4);
      this._latTarget = U.clamp(latRate / 1.6, -1.2, 1.2);

      /* ---------------- 速度 ---------------- */
      let want = this.def.speedMax;
      if (state === 'BREAK') want = this.def.speedMax;
      else if (state === 'EVADE') want = this.def.speedMax * 0.94;
      else if (state === 'APPROACH') {
        want = dist > 2000
          ? this.def.speedMax
          : this.def.speedMin + (this.def.speedMax - this.def.speedMin) * 0.75;
      }
      if (state === 'ATTACK') {
        want = dist < pref * 0.62
          ? this.def.speedMin * 0.92
          : U.lerp(this.def.speedMin, this.def.speedMax, 0.85);
      }
      /* ---- 战术配套的油门 ----
         高悠悠要"把速度换成高度"，所以必须收油；延伸相反，要满油跑。 */
      if (this.tactic === 'HIGH_YOYO') want = this.def.speedMin * 0.84;
      else if (this.tactic === 'EXTEND') want = this.def.speedMax;
      else if (this.tactic === 'SCISSORS') want = this.def.speedMin * 1.02;
      // 能量不足时优先恢复速度，而不是硬咬着目标转
      if (this.speed < this.def.speedMin * 0.9) want = this.def.speedMax;
      this.targetSpeed = want;
      this.speed = U.dampTau(this.speed, want, 1.35, dt);

      this.x += this.dir.x * this.speed * dt;
      this.y += this.dir.y * this.speed * dt;
      this.z += this.dir.z * this.speed * dt;
      this._clampArena(dt);

      // 与地形/海面：低空 AI 会被"拉起"，而不是直接撞地（避免莫名其妙自杀）
      const gh = world.groundHeightAt(this.x, this.z);
      const floor = Math.max(CFG.world.seaLevel, gh) + 70;
      if (this.y < floor) {
        this.y = U.dampTau(this.y, floor + 40, 0.35, dt);
        /* ⚠ 拉起也要限速：`dir.y = |dir.y|*0.6+0.25` 是一帧翻符号，
           俯冲撞地前那一帧会看到机头"啪"地折上去。 */
        this.dir.y = U.dampTau(this.dir.y, 0.26, 0.22, dt);
        this.dir.normalize();
      }
      if (this.y > (CFG.world.aiCeiling || CFG.world.ceiling) + 300) {
        this.dir.y -= 0.35 * dt;
        this.dir.normalize();
      }

      this.vx = this.dir.x * this.speed;
      this.vy = this.dir.y * this.speed;
      this.vz = this.dir.z * this.speed;

      // 角活动量：既供对方 AI 判断"这个目标好不好打"，也用于导弹规避判定
      const act = Math.abs(this._latTarget) * 1.1 +
        (state === 'EVADE' ? 1.1 : 0) + (state === 'BREAK' ? 0.5 : 0);
      this.angularActivity = U.dampTau(this.angularActivity, act, 0.30, dt);

      /* ---------------- 开火 ---------------- */
      this._updateWeapons(dt, tgt, dist, ctx);

      /* ---------------- 受损表现 ---------------- */
      const hpRatio = this.health / this.maxHealth;
      if (hpRatio < 0.45) {
        this.damageSmokeTimer -= dt;
        if (this.damageSmokeTimer <= 0) {
          this.damageSmokeTimer = U.rand(0.05, 0.13);
          AC.Effects.damageSmoke(
            { x: this.x, y: this.y, z: this.z },
            hpRatio < 0.2 ? 1.5 : 0.85
          );
        }
      }

      /* ---------------- 视觉同步 ---------------- */
      this._syncOrientation(dt);
      this.mesh.position.set(this.x, this.y, this.z);
      if (this.mesh.userData.flame) {
        this.mesh.userData.flame.visible = this.state !== 'ATTACK' || hpRatio > 0.5;
      }
    }

    /* 对海返航：把机头指向母舰、保持高度、以 85% 速度飞回去。
       真正的"补弹"由 18-sea 在靠近航母时完成（它知道航母在哪、也知道
       补弹要多久）；这里只负责飞。 */
    _seaReturn(dt, world) {
      const h = this._seaHome;
      this.state = 'RTB';
      const dy = (h.y + h.deckY + 160) - this.y;
      const dx = h.x - this.x, dz = h.z - this.z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
      RTB_DIR.set(dx / d, dy / d, dz / d);
      U.rotateTowards(this.dir, RTB_DIR, U.rad(this.def.turnRate) * 0.8 * dt, this.dir);
      this.dir.normalize();

      this.speed = U.dampTau(this.speed, this.def.speedMax * 0.85, 1.2, dt);
      this.x += this.dir.x * this.speed * dt;
      this.y += this.dir.y * this.speed * dt;
      this.z += this.dir.z * this.speed * dt;
      this.vx = this.dir.x * this.speed;
      this.vy = this.dir.y * this.speed;
      this.vz = this.dir.z * this.speed;
      this._clampArena(dt);
      this._syncOrientation(dt);
      this.mesh.position.set(this.x, this.y, this.z);
      void world;
    }

    /* 无目标巡航：保持高度与速度，慢慢转向，等待增援或新目标 */
    _patrol(dt, world) {
      const want = this.def.speedMax * 0.8;
      this.speed = U.dampTau(this.speed, want, 1.6, dt);

      /* 【第 49 轮】任务角色决定"没目标时往哪儿飞"：
         guard → 留在母舰一侧盘旋；
         push  → 向中间空战区（z=0）推进，把战场顶到敌舰前面 ——
                  这就是"先在空中遭遇敌机群，突防后再进攻敌方舰队"的实现。 */
      if (AC.Sea && AC.Sea.active && this.seaRole) {
        const cv = this.isAlly ? AC.Sea.carrierOf('ally') : AC.Sea.carrierOf('enemy');
        let tx = 0, tz = 0;
        if (this.seaRole === 'guard' && cv) { tx = cv.x; tz = cv.z; }
        const dx = tx - this.x, dz = tz - this.z;
        const l = Math.sqrt(dx * dx + dz * dz) || 1;
        RTB_DIR.set(dx / l, 0, dz / l);
        U.rotateTowards(this.dir, RTB_DIR, U.rad(this.def.turnRate) * 0.55 * dt, this.dir);
        this.dir.normalize();
      }
      this._latTarget = U.dampTau(this._latTarget, 0, 0.6, dt);
      if (this.breakTimer > 0) this.breakTimer -= dt;

      this.x += this.dir.x * this.speed * dt;
      this.y += this.dir.y * this.speed * dt;
      this.z += this.dir.z * this.speed * dt;
      this._clampArena(dt);
      this.vx = this.dir.x * this.speed;
      this.vy = this.dir.y * this.speed;
      this.vz = this.dir.z * this.speed;

      const gh = world.groundHeightAt(this.x, this.z);
      const floor = Math.max(CFG.world.seaLevel, gh) + 240;
      /* ⚠ 高度修正必须限速：旧版 `this.dir.y = ...` 是**一帧翻符号**，
         等于瞬间折一个角（航迹云也跟着折）。这里改成按时间常数的阻尼。 */
      if (this.y < floor) this.dir.y = U.dampTau(this.dir.y, 0.20, 0.45, dt);
      if (this.y > (CFG.world.aiCeiling || CFG.world.ceiling)) {
        this.dir.y = U.dampTau(this.dir.y, -0.16, 0.45, dt);
      }
      this.dir.normalize();
    }

    /* ------------------------------------------------------- 防御反应 */
    _updateDefense(dt, ctx) {
      const ms = ctx.projectiles ? ctx.projectiles.missiles : null;
      this.threatMissile = null;
      this.threatRange = Infinity;
      if (!ms) return;

      let nearest = null, nd = Infinity;
      for (let i = 0; i < ms.length; i++) {
        const m = ms[i];
        if (!m.active || m.target !== this) continue;
        const dx = m.x - this.x, dy = m.y - this.y, dz = m.z - this.z;
        const d = dx * dx + dy * dy + dz * dz;
        if (d < nd) { nd = d; nearest = m; }
      }
      this.threatMissile = nearest;
      if (!nearest) return;
      this.threatRange = Math.sqrt(nd);

      // 被盯上 → 立刻转入规避
      this.evadeTimer = Math.max(this.evadeTimer, 0.45);
      /* 干扰弹不在这里撒：统一交给 _updateFlares 按射速连发，
         保证"敌我同一射速 + 会打空"这两条是结构上成立的，
         而不是散落在几处各写一遍冷却。 */
    }

    /* 机炮有效射程（唯一真值）：自家 fireRange 与全局 aiGunRange 取较大者。
       状态机（ATTACK/APPROACH）与 _updateWeapons 的 inRange 都读它，
       两处必须一致，否则会出现"在射程内但状态是 APPROACH 于是不开火"。 */
    _gunRange() {
      return Math.max(this.def.fireRange, (CFG.combat && CFG.combat.aiGunRange) || 0);
    }

    /* ------------------------------------------------------------ 武器 */
    _updateWeapons(dt, tgt, dist, ctx) {
      const gun = this.def.gun;
      const CB = CFG.combat;
      /* 机炮射程 = 自家 fireRange 与全局 aiGunRange 的较大者：
         本轮要求"1500m 内所有脚本飞机都能开火"，所以下限抬到 1500；
         取较大者而不是直接覆盖，是为了保留重装机（1120）比截击机（940）
         打得稍远这点机型差异 —— 全覆盖的话所有机型就一个射程了。
         ⚠ 状态机也必须用同一个值：否则 1400m 时 inRange 已是真、
         状态却还是 APPROACH，而 canShoot 要求 state === 'ATTACK'，
         结果就是"明明在射程里却一枪不发"。 */
      const gunRange = this._gunRange();
      const inRange = dist < gunRange;

      // 机体前向与"指向目标"的夹角
      const tx = tgt.x - this.x, ty = tgt.y - this.y, tz = tgt.z - this.z;
      const tl = Math.sqrt(tx * tx + ty * ty + tz * tz) || 1;
      const ux = tx / tl, uy = ty / tl, uz = tz / tl;
      const aimAngle = U.angleBetween(this.dir.x, this.dir.y, this.dir.z, ux, uy, uz);

      this.fireCooldown -= dt;

      /* ---- 连发 / 间歇：长点射 ----
         一轮 aiBurstOn（1.3 s）→ 间歇 aiBurstOff（0.8 s），占空比约 62%。
         每次进入"连发"都重新走一次前摇，见下面的说明。 */
      this.burstTimer -= dt;
      if (this.burstTimer <= 0) {
        this.burstOn = !this.burstOn;
        this.burstTimer = this.burstOn ? CB.aiBurstOn : CB.aiBurstOff;
      }

      const aligned = aimAngle < U.rad(CB.aiFireCone);
      const lane = this._laneBlocked(ux, uy, uz, dist, ctx);
      /* 【本轮】夜间看不见就不开火 —— 与选目标读同一个 _visAt。
         近于 stealthRange 的 6 成时 vis 必然 > 0.5，所以"贴脸关灯"瞒不住。 */
      /* 【指挥】撤离中的友机**不开火**：它们在脱离交战区，
         一边"撤离"一边回头扫射会读成 bug。导弹同理（见下面的发射分支）。 */
      const retreating = this.isAlly && AC.Game && AC.Game.squadOrder &&
        AC.Game.squadOrder.kind === 'break';
      const canShoot = inRange && aligned && this.state === 'ATTACK' &&
        this.burstOn && !lane && !retreating && this._visAt(tgt, dist) > 0.5;

      const interval = 60 / Math.max(1, gun.rpm * this.scale.rof);

      if (!canShoot) {
        /* 没在开火：前摇作废，并把计时器欠账清掉（不然下一轮点射的第一帧
           会把攒下来的欠账一口气补发出来，射速忽快忽慢）。 */
        this.telegraph = 0;
        if (this.fireCooldown < -interval) this.fireCooldown = 0;
      } else {
        /* 开火前摇：每轮点射只攒**一次**（0.30 s），给玩家一个可反应的窗口。
           【这是本轮的关键修正】旧版把这段前摇放在"每发子弹"上，等于给 AI
           的机炮加了一个 1/0.34 ≈ 2.9 发/秒的硬顶 —— 射速再高、点射再长
           都没用，AI 于是只能靠导弹，也正是"它们太喜欢用导弹了"的根因。 */
        this.telegraph += dt;

        if (this.telegraph >= CB.enemyFireTelegraph) {
          /* 前摇走完 → 按 rpm 连续泼，直到本轮点射结束。
             累加式计时器 + while（与玩家机炮、敌我干扰弹同一套写法）：
             单发重置式会被帧长量化，高射速下直接掉成"每帧一发"。
             guard 兜底：一帧最多补 8 发，防止切标签页回来时喷出上百发。 */
          let guard = 0;
          while (this.fireCooldown <= 0 && guard++ < 8) {
            this.fireCooldown += interval;
            this._shoot(tgt, dist, interval);
          }
          /* 前摇保持在阈值上：HUD 的告警框因此在整轮点射期间都亮着 ——
             "它正在打你" 比 "它可能要打你" 更有用。 */
          this.telegraph = CB.enemyFireTelegraph;
        }
      }

      // ---- 导弹交战
      this._updateMissileEngagement(dt, tgt, dist, aimAngle, ux, uy, uz);
      if (this.missileTelegraph > 0) this.missileTelegraph -= dt;
    }

    /* 射线通道检查：射线上有同阵营飞机时禁止开火（这就是"没有友伤"的执行层） */
    _laneBlocked(ux, uy, uz, dist, ctx) {
      const peers = this.isAlly ? ctx.allies : ctx.enemies;
      if (!peers || peers.length < 2) return false;
      const lim = Math.cos(U.rad(CFG.combat.aiFriendlyLaneBlock));
      for (let i = 0; i < peers.length; i++) {
        const o = peers[i];
        if (o === this || !o.alive) continue;
        const ox = o.x - this.x, oy = o.y - this.y, oz = o.z - this.z;
        const ol = Math.sqrt(ox * ox + oy * oy + oz * oz);
        if (ol < 1e-3 || ol >= dist) continue;
        const cos = (ox * ux + oy * uy + oz * uz) / ol;
        if (cos > lim) return true;
      }
      return false;
    }

    _updateMissileEngagement(dt, tgt, dist, aimAngle, ux, uy, uz) {
      const M = this.def.missile;
      if (!M || this.missileAmmo <= 0) { this.missileLock = 0; return; }
      if (this.missileCooldown > 0) { this.missileLock = 0; return; }

      // 必须在"射程窗内 + 锁定锥内"才能建立锁定
      if (dist < M.minRange || dist > M.maxRange) { this.missileLock = 0; return; }
      /* 【本轮新增】近距不发射导弹 —— 这个区间交给机炮。
         导弹自己的 minRange 只有 300~380 m，只挡住"贴脸"；而 400~1100 m
         恰好是缠斗最常发生的距离，那里导弹来不及转、命中率极低，
         却让 AI 的机炮彻底闲置（这就是"它们太喜欢用导弹了"的观感来源）。

         门槛取**自家机炮射程的百分比**（aiMissileRangeFrac = 0.92），
         而不是一个绝对米数 —— 各机型射程从 780 到 920 m 不等，用绝对值
         必然给某些机型量出一段"机炮够不着、导弹又不准发"的空档，
         那段距离上 AI 会一声不响地飞过去。乘自家射程后，机炮射程与
         导弹门槛在任何机型上都只差 8%，永远不会断档。
         于是分工是：末段 8% 的重叠带里两者并用，更近只剩机炮。 */
      const missileFloor = this.def.fireRange * CFG.combat.aiMissileRangeFrac;
      if (dist < missileFloor) { this.missileLock = 0; return; }
      if (aimAngle > U.rad(M.cone)) { this.missileLock = 0; return; }

      this.missileLock += dt;
      this.missileTelegraph = 0.25;
      if (this.missileLock < M.lockTime) return;

      this.missileLock = 0;
      this.missileAmmo--;
      // 冷却按波次难度略微加快，但有下限，避免后期变成"导弹雨"
      this.missileCooldown = M.cooldown * U.rand(0.85, 1.15);
      this._fireMissile(tgt);
    }

    _shoot(tgt, dist, interval) {
      const gun = this.def.gun;
      const CB = CFG.combat;

      // 散布修正：目标机动越剧烈、距离越远，命中率越低
      const act = tgt.angularActivity || 0;
      const evasion = U.clamp01(act / CFG.combat.evasionFullAt);
      let spreadMul = 1 + evasion * CFG.combat.evasionSpreadMul;
      if (dist > CFG.combat.farRangeThreshold) spreadMul *= CFG.combat.farRangeSpreadMul;
      spreadMul /= (1 + this.scale.aim * 0.35);   // 后期波次 AI 更准
      spreadMul *= CFG.combat.aiGunSpreadMul;     // 全局命中率系数（CFG 可调）

      /* ---- 【本轮·距离分级准度】----
         要求：1500m 内可开火；≤300m 准度最高；300→1500m 之间准度线性变差。
         做法是在上面算完的 spreadMul 上再乘一个距离系数：
             accK = 0（≤300m）→ 1（≥1500m）
             系数 = lerp(aiGunSpreadNear, aiGunSpreadFar, accK)
         于是贴脸 0.62（比改版前的 1.0 更准一档），1500m 处 1.25（明显变差）。
         只动散布、不动射速与伤害 —— 弹雨密度不变，只是"近处更咬人、
         远处别指望"。提前量（leadSkill）不动：它对命中率的影响与距离基本无关，
         动它会把远距也一起改歪。 */
      const near = CB.aiGunAccFullRange === undefined ? 300 : CB.aiGunAccFullRange;
      const far = CB.aiGunRange === undefined ? 1500 : CB.aiGunRange;
      const accK = U.clamp01((dist - near) / Math.max(1, far - near));
      const sNear = CB.aiGunSpreadNear === undefined ? 0.62 : CB.aiGunSpreadNear;
      const sFar = CB.aiGunSpreadFar === undefined ? 1.25 : CB.aiGunSpreadFar;
      spreadMul *= sNear + (sFar - sNear) * accK;

      /* 【第 49 轮】对海模式："阻击一定要狠，不是像另一个模式那样狗斗"。
         三档收紧：对海整体 → 阻击任务 → 正在打玩家。 */
      if (AC.Sea && AC.Sea.active) {
        spreadMul *= (CFG.sea.aiGunSpreadMul || 1);
        if (this.seaRole === 'intercept') {
          spreadMul *= (CFG.sea.interceptSpreadMul || 1);
        }
        if (tgt === AC.Player) {
          spreadMul *= (CFG.sea.playerFocusMul || 1);
        }
      }

      const S = this.def.modelSize;
      const ox = this.x + this.dir.x * S * 0.65;
      const oy = this.y + this.dir.y * S * 0.65;
      const oz = this.z + this.dir.z * S * 0.65;

      // 提前量方向
      const lead = U.clamp(dist / gun.speed, 0, 2.4) * this.def.ai.leadSkill;
      const ax = tgt.x + (tgt.vx || 0) * lead - ox;
      const ay = tgt.y + (tgt.vy || 0) * lead - oy;
      const az = tgt.z + (tgt.vz || 0) * lead - oz;
      const al = Math.sqrt(ax * ax + ay * ay + az * az) || 1;
      AIM_DIR.set(ax / al, ay / al, az / al);

      AC.Projectiles.enemyFire({ x: ox, y: oy, z: oz }, AIM_DIR, gun, {
        owner: this.isAlly ? 'ally' : 'enemy',
        shooter: this,
        spreadMul: spreadMul,
        /* 长点射让 AI 的弹量翻了好几倍，单发伤害相应下调 ——
           要的是"看得见的弹雨"，不是"瞬间被打爆"。 */
        damageScale: CFG.combat.aiGunDamageScale
      });

      /* 【本轮】双发：把本机的开火间隔一并交给音频层，音频据此在半个间隔后
         再补一声 —— 炮声密度 ×2，而行弹节奏（interval）完全不变。 */
      AC.Audio.enemyGun(dist, interval);
    }

    _fireMissile(tgt) {
      const spec = this.def.missile;
      const S = this.def.modelSize;
      const ox = this.x + this.dir.x * S * 0.5;
      const oy = this.y + this.dir.y * S * 0.5;
      const oz = this.z + this.dir.z * S * 0.5;

      AC.Projectiles.launchMissile({
        owner: this.isAlly ? 'ally' : 'enemy',
        shooter: this,
        x: ox, y: oy, z: oz,
        dx: this.dir.x, dy: this.dir.y, dz: this.dir.z,
        speed: spec.launchSpeed,
        life: spec.life,
        damage: spec.damage,
        target: tgt,
        armDelay: 0.3,
        spec: {
          turnRate: spec.turnRate,
          maxSpeed: spec.maxSpeed,
          accel: 340,
          hitRadius: spec.hitRadius,
          blastRadius: spec.blastRadius,
          damage: spec.damage,
          /* 空射标记：08-projectiles 结算"打舰"时按 owner 决定倍率。
             垂发（18-sea）不带这个标记 —— 舰载战斗部本来就大，
             再乘一遍会变成一发 100 伤。 */
          antiShip: 1
        }
      });
      /* 距离分级：把"发射点到玩家的距离"交给音效。
         以前这里是无参调用 —— 等于不管敌机在多远发射，玩家都会听到
         一个贴耳全音量的发射声，这就是"我没发射却听到发射音效"的根源。 */
      const pl = AC.Player;
      AC.Audio.missileLaunch(pl && pl.alive
        ? Math.sqrt((ox - pl.pos.x) * (ox - pl.pos.x) +
                    (oy - pl.pos.y) * (oy - pl.pos.y) +
                    (oz - pl.pos.z) * (oz - pl.pos.z))
        : 2400);

      // 被锁定方立刻得到"导弹来袭"反馈（玩家的告警蜂鸣器就是靠这条链路）
      if (tgt && tgt.notifyMissileThreat) tgt.notifyMissileThreat();
      if (AC.Game) AC.Game.onMissileIncoming(this, tgt);
    }

    /* --------------------------------------------------- 姿态同步 */
    _syncOrientation(dt) {
      const dir = this.dir;
      const targetRoll = -this._latTarget * 1.15;
      this.roll = U.dampTau(this.roll, targetRoll, 0.28, dt);

      const up = this._up;
      if (Math.abs(dir.y) > 0.96) {
        // 接近垂直：换一个参考轴构造正交基，避免 lookAt 在 up∥dir 时退化成 NaN
        const ref = Math.abs(dir.z) > 0.9 ? RIGHT_VEC : FWD_VEC;
        TMP_VEC2.crossVectors(ref, dir).normalize();
        up.crossVectors(dir, TMP_VEC2).normalize();
        up.applyAxisAngle(dir, this.roll);
      } else {
        up.set(0, 1, 0).applyAxisAngle(dir, this.roll);
      }
      // 正交化 + 归一化，消除多帧累积的数值漂移
      up.addScaledVector(dir, -up.dot(dir));
      if (up.lengthSq() < 1e-6) up.set(0, 1, 0).addScaledVector(dir, -dir.y);
      if (up.lengthSq() < 1e-6) up.set(0, 0, 1);
      up.normalize();

      this._m.lookAt(ZERO, dir, up);
      this.mesh.quaternion.setFromRotationMatrix(this._m);
    }

    /* ------------------------------------------------------ 坠毁演出 */
    _updateDying(dt, ctx) {
      this.dieTimer -= dt;
      const mode = this.dieMode || 'crash';

      if (mode === 'spin') {
        /* 尾旋：速度掉到 55 左右、机头持续偏航 + 滚转，高度掉得比平飞快 */
        this.speed = U.dampTau(this.speed, 55, 1.2, dt);
        this.rollRate += U.rand(-0.5, 0.5) * dt;
        this.roll += this.rollRate * dt;
        /* 绕世界 Y 轴转 —— 直接转 dir（横向分量），再压机头 */
        const a = (this.spinRate || 2.2) * dt;
        const ca = Math.cos(a), sa = Math.sin(a);
        const dx = this.dir.x * ca - this.dir.z * sa;
        const dz = this.dir.x * sa + this.dir.z * ca;
        this.dir.x = dx; this.dir.z = dz;
        this.dir.y -= 0.62 * dt;
      } else if (mode === 'breakup') {
        /* 解体后的残骸：更快的翻滚、更陡的下坠 */
        this.speed = U.dampTau(this.speed, 95, 0.9, dt);
        this.rollRate += U.rand(-1.4, 1.4) * dt;
        this.roll += this.rollRate * dt;
        this.dir.y -= 0.85 * dt;
      } else {
        /* 失控：机头越压越低、速度掉得慢（还在往前冲），滚转缓慢 */
        this.speed = U.dampTau(this.speed, 120, 1.8, dt);
        this.rollRate += U.rand(-0.35, 0.35) * dt;
        this.roll += this.rollRate * dt;
        this.dir.y -= 0.55 * dt;
      }
      this.dir.normalize();

      this.x += this.dir.x * this.speed * dt;
      this.y += this.dir.y * this.speed * dt;
      this.z += this.dir.z * this.speed * dt;

      this.vx = this.dir.x * this.speed;
      this.vy = this.dir.y * this.speed;
      this.vz = this.dir.z * this.speed;

      this.damageSmokeTimer -= dt;
      if (this.damageSmokeTimer <= 0) {
        /* 解体 = 大片烟；失控/尾旋 = 一条拖烟带火 */
        const big = mode === 'breakup';
        this.damageSmokeTimer = big ? 0.022 : 0.035;
        AC.Effects.damageSmoke({ x: this.x, y: this.y, z: this.z }, big ? 2.4 : 1.6);
      }
      /* crash / spin 的火焰：残骸内部还在烧（小、断续） */
      if (mode !== 'breakup') {
        this.dieSmokeT = (this.dieSmokeT || 0) + dt;
        if (this.dieSmokeT > 0.12) {
          this.dieSmokeT = 0;
          AC.Effects.explosion({
            x: this.x + U.rand(-1.6, 1.6),
            y: this.y + U.rand(-1.2, 1.2),
            z: this.z + U.rand(-1.6, 1.6)
          }, 0.55, { warm: 1.0 });
        }
      }

      this._syncOrientationDying(dt);
      this.mesh.position.set(this.x, this.y, this.z);
      if (this.mesh.userData.flame) this.mesh.userData.flame.visible = false;

      const gh = ctx.world.groundHeightAt(this.x, this.z);
      const floor = Math.max(CFG.world.seaLevel, gh);
      if (this.dieTimer <= 0 || this.y <= floor + 4) {
        /* 撞海/撞地的爆炸按死法缩放：解体的残骸本来就散了，炸得小一点 */
        const boom = mode === 'breakup' ? 2.6 : (mode === 'spin' ? 4.6 : 4.2);
        AC.Effects.explosion({ x: this.x, y: Math.max(this.y, floor), z: this.z }, boom, { warm: 1.0 });
        const p = ctx.player;
        const camDist = p
          ? Math.sqrt(
              (this.x - p.x) * (this.x - p.x) +
              (this.y - p.y) * (this.y - p.y) +
              (this.z - p.z) * (this.z - p.z))
          : 600;
        AC.Audio.explosion(2.8, camDist);
        if (this.y <= floor + 6 && Math.random() < 0.7) {
          AC.Effects.splash({ x: this.x, y: floor, z: this.z }, 2.2);
        }
        this.removeMe = true;
      }
    }

    _syncOrientationDying(dt) {
      const dir = this.dir;
      this._up.copy(UP_VEC).applyAxisAngle(dir, this.roll);
      this._up.addScaledVector(dir, -this._up.dot(dir));
      if (this._up.lengthSq() < 1e-5) {
        // 与视线平行时换参考轴，保证 up 与 dir 正交（否则 lookAt 会产出 NaN 姿态）
        TMP_VEC2.crossVectors(FWD_VEC, dir);
        if (TMP_VEC2.lengthSq() < 1e-6) TMP_VEC2.crossVectors(RIGHT_VEC, dir);
        this._up.copy(TMP_VEC2).normalize();
      }
      this._up.normalize();
      this._m.lookAt(ZERO, dir, this._up);
      this.mesh.quaternion.setFromRotationMatrix(this._m);
      void dt;
    }

    dispose(scene) {
      scene.remove(this.mesh);
      this.mesh.traverse(function (o) {
        // 几何与材质都是共享缓存的，这里只解除引用
        o.geometry = null;
        o.material = null;
      });
    }
  }

  /* 复用常量 */
  const UP_VEC = new THREE.Vector3(0, 1, 0);
  const FWD_VEC = new THREE.Vector3(0, 0, 1);
  const RIGHT_VEC = new THREE.Vector3(1, 0, 0);
  const ZERO = new THREE.Vector3(0, 0, 0);
  const TMP_VEC2 = new THREE.Vector3();
  const RTB_DIR = new THREE.Vector3();
  const AIM_DIR = new THREE.Vector3();

  /* ==========================================================================
   * AC.EnemyDebris —— 空中解体的残骸（第 109 轮）
   *
   * 只有 breakup 这一种死法会生成：左右机翼 + 尾段从机体脱开，各自带初速、
   * 受重力下落并翻滚；撞海时补一次水花 + 小爆炸，然后回收进池子。
   * 池子固定 36 片：宁可少几片，也不在空战最激烈的时候 new 几何体。
   * ========================================================================== */
  const DEBRIS_MAX = 36;
  const _debris = [];
  const _debMat = {};
  const EnemyDebris = {
    _mat(color) {
      if (!_debMat[color]) {
        _debMat[color] = new THREE.MeshPhongMaterial({
          color: color, specular: 0x24282c, shininess: 16, flatShading: true
        });
      }
      return _debMat[color];
    },

    /* 从一架正在解体的飞机上掰下 n 片 */
    spawnFrom(ac, n) {
      if (!ac || !ac.mesh || !ac.mesh.parent) return 0;
      const scene = ac.mesh.parent;
      const body = (ac.def && ac.def.body) ? ac.def.body : 0x7a6a52;
      let made = 0;
      for (let i = 0; i < n; i++) {
        let d = null;
        for (let k = 0; k < _debris.length; k++) {
          if (!_debris[k].active) { d = _debris[k]; break; }
        }
        if (!d) {
          if (_debris.length >= DEBRIS_MAX) break;
          const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 0.12, 1), this._mat(body));
          mesh.visible = false;
          scene.add(mesh);
          d = { mesh: mesh, active: false };
          _debris.push(d);
        }
        d.mesh.material = this._mat(body);
        d.active = true;
        d.mesh.visible = true;
        /* 0/1 = 左右机翼（细长），2 = 尾段（窄而方） */
        const isTail = (i >= 2);
        d.mesh.scale.set(isTail ? 1.1 : 2.6, isTail ? 0.9 : 0.32, isTail ? 0.9 : 0.5);
        const side = (i === 0 ? 1 : (i === 1 ? -1 : 0));
        d.x = ac.x + side * 1.2 + U.rand(-0.8, 0.8);
        d.y = ac.y + U.rand(-0.8, 0.8);
        d.z = ac.z + (isTail ? 2.4 : U.rand(-1.2, 1.2));
        d.vx = (ac.vx || 0) * 0.85 + side * U.rand(5, 14);
        d.vy = (ac.vy || 0) * 0.6 + U.rand(-1, 7);
        d.vz = (ac.vz || 0) * 0.85 + U.rand(-7, 7);
        d.rx = U.rand(-4, 4);
        d.ry = U.rand(-4, 4);
        d.rz = U.rand(-4, 4);
        d.life = 8;
        d.mesh.position.set(d.x, d.y, d.z);
        d.mesh.rotation.set(U.rand(0, 6.28), U.rand(0, 6.28), U.rand(0, 6.28));
        made++;
      }
      return made;
    },

    update(dt, world) {
      if (!_debris.length) return;
      const sea = CFG.world.seaLevel;
      for (let i = 0; i < _debris.length; i++) {
        const d = _debris[i];
        if (!d.active) continue;
        d.life -= dt;
        d.vy -= 19 * dt;               // 残骸阻力小，比整机掉得快
        d.vx *= (1 - 0.25 * dt);
        d.vz *= (1 - 0.25 * dt);
        d.x += d.vx * dt;
        d.y += d.vy * dt;
        d.z += d.vz * dt;
        d.mesh.rotation.x += d.rx * dt;
        d.mesh.rotation.y += d.ry * dt;
        d.mesh.rotation.z += d.rz * dt;
        d.mesh.position.set(d.x, d.y, d.z);
        const gh = (world && world.groundHeightAt) ? world.groundHeightAt(d.x, d.z) : sea;
        const floor = Math.max(sea, gh);
        if (d.y <= floor + 0.5) {
          AC.Effects.splash({ x: d.x, y: floor, z: d.z }, 1.1);
          AC.Effects.explosion({ x: d.x, y: floor + 0.4, z: d.z }, 1.1, { warm: 1.0 });
          this._recycle(d);
        } else if (d.life <= 0) {
          this._recycle(d);
        }
      }
    },

    _recycle(d) {
      d.active = false;
      d.mesh.visible = false;
      d.mesh.position.set(0, -9999, 0);
    },

    count() {
      let n = 0;
      for (let i = 0; i < _debris.length; i++) if (_debris[i].active) n++;
      return n;
    }
  };

  AC.EnemyDebris = EnemyDebris;

  AC.Aircraft = Aircraft;
  AC.Enemy = Aircraft;          // 兼容旧调用名
  AC.EnemyMats = matsFor;

})(window.AC = window.AC || {});
