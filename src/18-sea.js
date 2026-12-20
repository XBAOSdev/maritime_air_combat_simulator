/* ============================================================================
 * 18-sea.js —— 对海作战：两支舰队 + 双航母弹射 + 舰载机 AI + 垂发导弹
 *
 * 战场结构（z 轴）：
 *   敌方舰队 z ≈ −600  ──沿 −Z 前进──▶        ◀──沿 −Z 前进── 我方舰队 z ≈ +4200
 *   玩家从我方航母弹射起飞，向 −Z 迎战。后方 z≈5200 是补给区（我方舰队所在）。
 *
 * 四条硬约定（改之前先读）：
 *   1. 舰体局部 **−Z 是舰艏**；弹射行程从 +len*0.30 走向 −len*0.47。
 *   2. 单条弹射轨道**同时只允许一架**（`cat.active` 非空时队列里谁也别想上）——
 *      "不许两架一起弹射"是队列串行保证的，不是靠调度碰运气。
 *   3. 舰载机在"弹射完成"之前**不进 Game.enemies / Game.allies** ——
 *      否则 AI 会把一架还在轨道上的飞机当目标。
 *   4. 近防炮弹丸走**专用曳光池**（LineSegments，一次 draw call），
 *      不建真实子弹对象 —— 这是"射速可以开到很高"的前提。
 * ========================================================================== */
(function (AC) {
  'use strict';

  const U = AC.U;
  const CFG = AC.CFG;
  const V3 = THREE.Vector3;

  const UP = new V3(0, 1, 0);
  const _v = new V3();
  const _w = new V3();
  const _w2 = new V3();
  const _wl = new V3();      // _localBearing 专用（别和 _w/_w2 混用）
  const _q = new THREE.Quaternion();
  const _eul = new THREE.Euler();
  const _camM = new THREE.Matrix4();

  /* ------------------------------------------------------------ 舰体纹理（第 117 轮）
     旧版舷侧是纯色 Phong + flatShading：一整片平灰，没有水线、锈迹、板缝 ——
     远看像塑料模型。这里用一张程序化 canvas 贴图补上真实军舰的表面特征：
       · 底部防污漆（暗红棕）、水线漆带（近黑）、干舷灰；
       · 竖向锈迹（从甲板边缘/焊缝往下流的棕锈，强弱不一）；
       · 横向焊缝 + 竖向板缝 + 细噪点（压掉"平涂"感）；
       · 顶缘一条高光（甲板折边）。
     贴图按 (z, y) 参数化，沿舰长重复 3 次；hullGeometry 里补了 uv。
     同一张画布按阵营换底色（敌偏灰绿、我偏蓝灰）。 */
  let _hullTexCache = null;
  function hullTexture() {
    if (_hullTexCache) return _hullTexCache;
    const mk = function (base, rust, band) {
      const cv = document.createElement('canvas');
      cv.width = 256; cv.height = 128;
      const g = cv.getContext('2d');
      g.fillStyle = base; g.fillRect(0, 0, 256, 128);
      /* 干舷：上浅下深的一点渐变（受光方向） */
      const gr = g.createLinearGradient(0, 0, 0, 128);
      gr.addColorStop(0, 'rgba(255,255,255,0.10)');
      gr.addColorStop(0.55, 'rgba(0,0,0,0.0)');
      gr.addColorStop(1, 'rgba(0,0,0,0.22)');
      g.fillStyle = gr; g.fillRect(0, 0, 256, 128);
      /* 水线带：底部 12% 是防污漆，上面一条近黑的水线漆 */
      g.fillStyle = band; g.fillRect(0, 110, 256, 18);
      g.fillStyle = 'rgba(12,14,14,0.92)'; g.fillRect(0, 103, 256, 9);
      /* 板缝：横向焊缝 3 条 */
      g.strokeStyle = 'rgba(0,0,0,0.18)'; g.lineWidth = 1;
      for (const y of [30, 58, 82]) { g.beginPath(); g.moveTo(0, y); g.lineTo(256, y); g.stroke(); }
      /* 竖向板缝（错开）+ 锈迹 */
      let seed = 12345;
      const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
      for (let i = 0; i < 26; i++) {
        const x = Math.floor(rnd() * 256);
        g.fillStyle = 'rgba(0,0,0,0.16)';
        g.fillRect(x, 0, 1, y0(rnd()));
        /* 锈：从一条焊缝往下流，宽度 1~3，长短不一 */
        if (rnd() < 0.55) {
          const top = 6 + rnd() * 40, len = 18 + rnd() * 55;
          const rg = g.createLinearGradient(0, top, 0, top + len);
          rg.addColorStop(0, rust); rg.addColorStop(1, 'rgba(120,70,40,0)');
          g.fillStyle = rg;
          g.fillRect(x + 1, top, 1 + Math.floor(rnd() * 2), len);
        }
      }
      function y0(t) { return 20 + t * 60; }
      /* 细噪点 */
      for (let i = 0; i < 900; i++) {
        g.fillStyle = rnd() < 0.5 ? 'rgba(255,255,255,0.035)' : 'rgba(0,0,0,0.05)';
        g.fillRect(rnd() * 256, rnd() * 128, 1, 1);
      }
      /* 顶缘高光 */
      g.fillStyle = 'rgba(255,255,255,0.22)'; g.fillRect(0, 0, 256, 2);
      const t = new THREE.CanvasTexture(cv);
      t.wrapS = THREE.RepeatWrapping; t.wrapT = THREE.ClampToEdgeWrapping;
      t.anisotropy = 4;
      return t;
    };
    _hullTexCache = {
      enemy: mk('#5b6663', 'rgba(126,72,40,0.42)', '#5a2f2a'),
      ally:  mk('#5f6d73', 'rgba(120,74,45,0.38)', '#60322c')
    };
    return _hullTexCache;
  }

  /* 上层建筑外板纹理（第 125 轮）：焊接板缝 + 锈痕 + 噪点。
     配合 taperGeo 的 uv（每个面 0..1，repeat 2×2）—— 大到舰岛、小到护航舰
     的锥台塔身都用它。旧版 M2.super 是纯色 Phong，大面积就一片死灰。 */
  let _superTexCache = null;
  function superTexture() {
    if (_superTexCache) return _superTexCache;
    const cv = document.createElement('canvas');
    cv.width = cv.height = 256;
    const g = cv.getContext('2d');
    g.fillStyle = '#6a7370'; g.fillRect(0, 0, 256, 256);
    let sd = 42424242;
    const rnd = () => (sd = (sd * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    /* 大块明暗 */
    for (let i = 0; i < 14; i++) {
      const x = rnd() * 256, y = rnd() * 256, r = 20 + rnd() * 80;
      const gr = g.createRadialGradient(x, y, 0, x, y, r);
      gr.addColorStop(0, rnd() < 0.5 ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.06)');
      gr.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = gr; g.fillRect(x - r, y - r, r * 2, r * 2);
    }
    /* 咬合板缝：横向 4 道 + 错缝竖向 4 道 */
    g.strokeStyle = 'rgba(0,0,0,0.26)'; g.lineWidth = 1.5;
    for (let y = 0; y < 256; y += 64) { g.beginPath(); g.moveTo(0, y + 0.5); g.lineTo(256, y + 0.5); g.stroke(); }
    for (let r = 0; r < 4; r++) {
      const off = (r & 1) ? 64 : 0;
      for (let x = off; x < 256 + off; x += 128) {
        g.beginPath(); g.moveTo(x % 256 + 0.5, r * 64); g.lineTo(x % 256 + 0.5, r * 64 + 64); g.stroke();
      }
      /* 缝上高光 */
      g.strokeStyle = 'rgba(255,255,255,0.09)'; g.lineWidth = 1;
      g.beginPath(); g.moveTo(0, r * 64 + 2.5); g.lineTo(256, r * 64 + 2.5); g.stroke();
      g.strokeStyle = 'rgba(0,0,0,0.26)'; g.lineWidth = 1.5;
    }
    /* 竖向流锈（淡） */
    for (let i = 0; i < 22; i++) {
      const x = rnd() * 256, y = 10 + rnd() * 80, l = 20 + rnd() * 110;
      const gr = g.createLinearGradient(0, y, 0, y + l);
      gr.addColorStop(0, 'rgba(108,72,45,0.25)'); gr.addColorStop(1, 'rgba(108,72,45,0)');
      g.fillStyle = gr; g.fillRect(x, y, 1 + rnd() * 1.6, l);
    }
    /* 噪点 */
    for (let i = 0; i < 2600; i++) {
      g.fillStyle = rnd() < 0.5 ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.06)';
      g.fillRect(rnd() * 256, rnd() * 256, 1, 1);
    }
    const t = new THREE.CanvasTexture(cv);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(2, 2);
    t.anisotropy = 4;
    _superTexCache = t;
    return t;
  }

  /* 相控阵阵面纹理（第 125 轮）：16×16 的小辐射单元，读作 AESA 阵面。 */
  let _arrayTexCache = null;
  function arrayTexture() {
    if (_arrayTexCache) return _arrayTexCache;
    const cv = document.createElement('canvas');
    cv.width = cv.height = 128;
    const g = cv.getContext('2d');
    g.fillStyle = '#262d2f'; g.fillRect(0, 0, 128, 128);
    for (let r = 0; r < 16; r++) {
      for (let c = 0; c < 16; c++) {
        const x = 3 + c * 7.75, y = 3 + r * 7.75;
        g.fillStyle = ((r + c) & 1) ? '#56625f' : '#465251';
        g.fillRect(x, y, 5.6, 5.2);
        g.fillStyle = 'rgba(0,0,0,0.42)'; g.fillRect(x, y + 5.2, 5.6, 0.9);
        g.fillStyle = 'rgba(255,255,255,0.10)'; g.fillRect(x, y, 5.6, 0.8);
      }
    }
    g.strokeStyle = '#151a1c'; g.lineWidth = 3; g.strokeRect(1.5, 1.5, 125, 125);
    const t = new THREE.CanvasTexture(cv);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = 4;
    _arrayTexCache = t;
    return t;
  }

  /* ------------------------------------------------------------ 材质 */
  let M = null;
  function mats() {
    if (M) return M;
    M = {
      hull: new THREE.MeshPhongMaterial({
        color: 0xffffff, map: hullTexture().enemy,
        specular: 0x1e2426, shininess: 24, flatShading: true
      }),
      hullAlly: new THREE.MeshPhongMaterial({
        color: 0xffffff, map: hullTexture().ally,
        specular: 0x20282b, shininess: 24, flatShading: true
      }),
      /* 舰桥玻璃（第 117 轮）：深蓝黑 + 强高光，读作玻璃而不是黑洞 */
      glass: new THREE.MeshPhongMaterial({
        color: 0x0d1a22, specular: 0x9fc4d8, shininess: 160
      }),
      deck: new THREE.MeshPhongMaterial({ color: 0x353d3b, specular: 0x111416, shininess: 8 }),
      deckCv: new THREE.MeshPhongMaterial({ color: 0x2b3130, specular: 0x0e1112, shininess: 6 }),
      /* 航母甲板是多边形挤出的，三角形绕序与 Box 不同 —— 用 FrontSide 时
         顶面会被当成背面剔除（取证图里表现为"甲板中央露出下面的箱体"）。
         单独一份 DoubleSide 材质，只给这一块几何用。 */
      /* 第 125 轮：甲板改为"贴图承载标线"。map 在 _buildCarrier 里按舰体
         尺寸生成并挂上（白色乘数让贴图按原色显示）；side 仍是 DoubleSide
         —— 挤出的多边形顶面绕序与 Box 相反。 */
      deckCvDS: new THREE.MeshPhongMaterial({
        color: 0xffffff, specular: 0x0e1112, shininess: 6, side: THREE.DoubleSide
      }),
      /* 相控阵板（第 125 轮）：小方块阵面纹理。 */
      array: new THREE.MeshPhongMaterial({
        color: 0xffffff, map: arrayTexture(), specular: 0x2a3438, shininess: 44
      }),
      /* 第 125 轮：上层建筑改贴外板纹理（taperGeo 现在带 uv） */
      super: new THREE.MeshPhongMaterial({ color: 0xffffff, map: superTexture(), specular: 0x232a2c, shininess: 28 }),
      dark: new THREE.MeshPhongMaterial({ color: 0x252a2b, specular: 0x0d1011, shininess: 6 }),
      gun: new THREE.MeshPhongMaterial({ color: 0x7c8582, specular: 0x2b3234, shininess: 32 }),
      glowWarm: new THREE.MeshBasicMaterial({ color: 0xffb066 }),
      glowRed: new THREE.MeshBasicMaterial({ color: 0xff5a44 }),
      glowWhite: new THREE.MeshBasicMaterial({ color: 0xdfe8e4 }),
      glowBlue: new THREE.MeshBasicMaterial({ color: 0x8fd8ff }),
      /* 甲板标线单独一份（basic 材质，夜间要手动压暗 ——
         它不参与任何光照，白天是"白漆"、夜里必须变成"反光漆"，
         否则整块甲板就是一堆发光的白条，夜战观感全毁）。 */
      markLine: new THREE.MeshBasicMaterial({ color: 0xdfe8e4 })
    };
    return M;
  }

  /* 曳光色调（线性乘子，最终颜色 = 亮度 × tint）
     敌舰偏红橙、我舰偏黄白 —— 弹幕铺满屏幕时，玩家一眼就能分出
     "这片火是朝我来的"还是"我方在拦"。 */
  const TRACER_ENEMY = [1.00, 0.62, 0.34];
  const TRACER_ALLY = [1.00, 0.88, 0.58];

  /* ------------------------------------------------------------ 曳光池 */
  /*      近防炮弹丸：所有舰艇共用一个池子。
     每条 = 一段短线段，位置按速度推进、颜色按剩余寿命衰减。
     【第 47 轮】容量 300 → 1500。近防炮射程提到 3400 m 之后，
     曳光寿命从 0.32 s 拉到 2.3 s（否则弹道只有 368 m，画不出"打得到"），
     在池里同时存活的条数上涨了一个数量级 —— 池子不扩大，弹幕会被
     环形覆盖掉一半（10 座炮 × 46 发/s × 2.3 s ≈ 1050 条）。
     1500 条仍是 1 次 draw call。 */
  const Tracer = {
    N: 1500,
    geo: null, mesh: null, pos: null, col: null,
    px: null, py: null, pz: null, vx: null, vy: null, vz: null,
    life: null, maxLife: null, tr: null, tg: null, tb: null, idx: 0,
    /* ---- 【第 51 轮】曳光就是**真子弹** ----
       旧版拦弹是"每轮掷一次骰子"（pFar/pNear），导弹被打掉时
       屏幕上其实什么都没碰到 —— 用户报的"导弹什么都没碰就没了"。
       现在每条曳光可以挂一个"它正在打的目标"（vs / vsKind / dmg / own），
       每帧只对这一条候选做点到线段距离判定：命中才结算，打偏就是打偏。
       ⚠ 只判**指定的那一个**目标（不是全场扫），1500 条才跑得动，
         而且语义上正好是"这发弹是朝它打的"。 */
    tgt: null, dmg: null, own: null, kind: null,

    init(scene) {
      if (this.mesh) return this;
      const N = this.N;
      this.tgt = new Array(N).fill(null);
      this.dmg = new Float32Array(N);
      this.own = new Int8Array(N);
      this.kind = new Uint8Array(N);
      this.pos = new Float32Array(N * 6);
      this.col = new Float32Array(N * 6);
      this.px = new Float32Array(N); this.py = new Float32Array(N); this.pz = new Float32Array(N);
      this.vx = new Float32Array(N); this.vy = new Float32Array(N); this.vz = new Float32Array(N);
      this.life = new Float32Array(N); this.maxLife = new Float32Array(N);
      /* 阵营色调：敌舰偏红橙、我舰偏黄白 —— 满屏弹幕时靠色温分敌我 */
      this.tr = new Float32Array(N); this.tg = new Float32Array(N); this.tb = new Float32Array(N);
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3));
      g.setAttribute('color', new THREE.BufferAttribute(this.col, 3));
      g.setDrawRange(0, N * 2);
      const mat = new THREE.LineBasicMaterial({
        vertexColors: true, transparent: true, opacity: 0.95,
        blending: THREE.AdditiveBlending, depthWrite: false
      });
      this.geo = g;
      this.mesh = new THREE.LineSegments(g, mat);
      this.mesh.frustumCulled = false;
      this.mesh.renderOrder = 6;
      scene.add(this.mesh);
      return this;
    },

    /* opt: {vs 目标, kind 1=导弹 2=飞机, dmg 伤害, own 阵营(+1 我方 / -1 敌方)} */
    fire(x, y, z, dx, dy, dz, speed, life, tint, opt) {
      if (!this.mesh) return;
      const i = this.idx = (this.idx + 1) % this.N;
      this.px[i] = x; this.py[i] = y; this.pz[i] = z;
      this.vx[i] = dx * speed; this.vy[i] = dy * speed; this.vz[i] = dz * speed;
      this.life[i] = life; this.maxLife[i] = life;
      const t = tint || TRACER_ENEMY;
      this.tr[i] = t[0]; this.tg[i] = t[1]; this.tb[i] = t[2];
      this.tgt[i] = (opt && opt.vs) ? opt.vs : null;
      this.dmg[i] = (opt && opt.dmg) || 0;
      this.own[i] = (opt && opt.own) || 0;
      this.kind[i] = (opt && opt.kind) || 0;
    },

    update(dt, cam) {
      if (!this.mesh) return;
      const P = this.pos, C = this.col;
      const cp = cam ? cam.position : null;
      /* 近失音：弹丸从耳边擦过去才响一声。
         粗筛用"当前点离相机 260 m 内"，再算精确的点到线段距离 ——
         1500 条全算 sqrt 不值当，而 260 m 外的掠过声本来就听不见。 */
      let passD = -1, passPan = 0;
      for (let i = 0; i < this.N; i++) {
        const i6 = i * 6;
        let life = this.life[i];
        if (life <= 0) {
          P[i6] = 0; P[i6 + 1] = 0; P[i6 + 2] = 0;
          P[i6 + 3] = 0; P[i6 + 4] = 0; P[i6 + 5] = 0;
          C[i6] = C[i6 + 1] = C[i6 + 2] = 0;
          C[i6 + 3] = C[i6 + 4] = C[i6 + 5] = 0;
          continue;
        }
        life -= dt;
        this.life[i] = life;
        const k = Math.max(0, life) / this.maxLife[i];
        const px0 = this.px[i], py0 = this.py[i], pz0 = this.pz[i];
        this.px[i] = px0 + this.vx[i] * dt;
        this.py[i] = py0 + this.vy[i] * dt;
        this.pz[i] = pz0 + this.vz[i] * dt;
        P[i6] = this.px[i]; P[i6 + 1] = this.py[i]; P[i6 + 2] = this.pz[i];
        /* 尾迹：从当前位置往速度反方向拉 32ms 的长度，读起来是"一条弹道"。
           22ms 在 1500 m/s 下只有 33 m，远看是一个点；32ms 才有 48 m 的光条。 */
        P[i6 + 3] = this.px[i] - this.vx[i] * 0.032;
        P[i6 + 4] = this.py[i] - this.vy[i] * 0.032;
        P[i6 + 5] = this.pz[i] - this.vz[i] * 0.032;
        /* 【第 51 轮】射程末端**淡出**，不是到寿命就"啪"地消失。
           最后 30% 寿命把亮度 linear 压到 0（用户要求）。 */
        const fade = k < 0.30 ? k / 0.30 : 1;
        const c = (0.50 + 0.50 * k) * fade;
        C[i6] = c * this.tr[i];
        C[i6 + 1] = c * this.tg[i];
        C[i6 + 2] = c * this.tb[i];
        C[i6 + 3] = 0; C[i6 + 4] = 0; C[i6 + 5] = 0;

        /* ---- 真实碰撞：只判自己指定的那个目标 ----
           用**线段**判（这一帧的位移），否则 1500 m/s 的弹丸会直接穿过去。 */
        const vs = this.tgt[i];
        if (vs && this.dmg[i] > 0) {
          if (!vs.alive && !vs.active) {
            this.tgt[i] = null; this.dmg[i] = 0;
          } else {
            const hitR = this.kind[i] === 1 ? 13 : (vs.hitRadius || 8);
            const d = U.distPointSegment(vs.x, vs.y, vs.z,
              px0, py0, pz0, this.px[i], this.py[i], this.pz[i]);
            if (d <= hitR) {
              const dmg = this.dmg[i], kd = this.kind[i], owner = this.own[i];
              this.tgt[i] = null; this.dmg[i] = 0;
              this.life[i] = 0;
              this.px[i] = vs.x; this.py[i] = vs.y; this.pz[i] = vs.z;
              shotHit(vs, kd, dmg, owner);
              continue;
            }
          }
        }

        if (cp) {
          const dx = this.px[i] - cp.x, dy = this.py[i] - cp.y, dz = this.pz[i] - cp.z;
          if (dx * dx + dy * dy + dz * dz < 67600) {      // 260 m
            const d = U.distPointSegment(
              cp.x, cp.y, cp.z, px0, py0, pz0,
              this.px[i], this.py[i], this.pz[i]);
            if (passD < 0 || d < passD) {
              passD = d;
              /* 声像：取相机矩阵的水平右轴，弹丸在右侧就偏右 */
              const e = cam.matrixWorld.elements;
              passPan = U.clamp((dx * e[0] + dz * e[2]) / 45, -1, 1);
            }
          }
        }
      }
      if (passD >= 0 && passD < 55) {
        this._t = (this._t || 0) + dt;
        if (!this._passT || this._t - this._passT > 0.075) {
          this._passT = this._t;
          if (AC.Audio) AC.Audio.ciwsPass(passD, passPan);
        }
      } else {
        this._t = (this._t || 0) + dt;
      }
      this.geo.attributes.position.needsUpdate = true;
      this.geo.attributes.color.needsUpdate = true;
    },

    clear() {
      if (!this.life) return;
      for (let i = 0; i < this.N; i++) {
        this.life[i] = 0;
        if (this.tgt) { this.tgt[i] = null; this.dmg[i] = 0; }
      }
      this.update(0.001);
    },

    dispose() {
      if (!this.mesh) return;
      if (this.mesh.parent) this.mesh.parent.remove(this.mesh);
      this.geo.dispose();
      this.mesh.material.dispose();
      this.mesh = null; this.geo = null;
    }
  };

  /* ==================== 近炸引信炮弹（第 51 轮） ====================
     舰炮（CFG.sea.aa）打的是"会炸的炮弹"：按弹速解出拦截点 → 飞到那儿
     炸开 → 半径内所有敌机吃范围伤害（按距离衰减）。
     和近防炮的区别：
       · 近防炮 = 直射真碰撞、高射速、低伤害、射程 5.2 km；
       · 近炸炮 = 慢速重弹、射速低（1.7~2.8 s 一发）、射程 7 km，
         靠"一片破片"覆盖，所以对机动目标比直射宽容 —— 但命中依然要求
         炮弹真的飞到目标附近（引信半径 62 m），不是概率判定。
     视觉走一个 InstancedMesh（48 发 = 1 次 draw call）。 */
  const Shell = {
    N: 48,
    list: null, mesh: null, mat: null,
    init(scene, mat) {
      if (this.mesh) return this;
      this.mat = mat || new THREE.MeshBasicMaterial({ color: 0xffd08a });
      const geo = new THREE.SphereGeometry(1.1, 6, 4);
      this.mesh = new THREE.InstancedMesh(geo, this.mat, this.N);
      this.mesh.frustumCulled = false;
      this.mesh.renderOrder = 6;
      scene.add(this.mesh);
      this.list = [];
      for (let i = 0; i < this.N; i++) {
        this.list.push({
          on: false, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0,
          ttl: 0, dmg: 0, r: 0, ally: false
        });
      }
      this._m4 = new THREE.Matrix4();
      this._q = new THREE.Quaternion();
      this._p = new THREE.Vector3();
      this._s = new THREE.Vector3(1, 1, 1);
      this._idx = 0;
      this._hide();
      return this;
    },
    _hide() {
      const m = this._m4, p = this._p.set(0, -9999, 0);
      m.compose(p, this._q, this._s.set(0.001, 0.001, 0.001));
      for (let i = 0; i < this.N; i++) this.mesh.setMatrixAt(i, m);
      this.mesh.instanceMatrix.needsUpdate = true;
    },
    fire(o) {
      if (!this.list) return;
      const b = this.list[this._idx = (this._idx + 1) % this.N];
      b.on = true;
      b.x = o.x; b.y = o.y; b.z = o.z;
      b.vx = o.vx; b.vy = o.vy; b.vz = o.vz;
      b.ttl = o.ttl; b.dmg = o.dmg; b.r = o.r; b.ally = !!o.ally;
    },

    /* 范围伤害：破片圈内所有敌机按距离衰减吃伤害 */
    _burst(b) {
      b.on = false;
      AC.Effects.explosion({ x: b.x, y: b.y, z: b.z }, 1.2, { warm: 1.0 });
      AC.Effects.ring({ x: b.x, y: b.y, z: b.z }, 2, b.r * 2.2, 0.42, 0.5);
      /* ⚠⚠ 【第 51 轮修】音效**只在玩家 100 m 内**才放。
         旧版写的是 `Audio.explosion(0.5, 0)` —— 距离参数给 0 等于
         "贴在耳朵上炸"，于是全图每一发近炸炮弹都按满音量响，
         对海模式一开战就是连环爆响（用户报的"爆炸声太响"）。
         100 m 之外只留特效、不出声。 */
      let pd = 99999;
      const P = AC.Player;
      if (P && P.alive) {
        const dx = P.pos.x - b.x, dy = P.pos.y - b.y, dz = P.pos.z - b.z;
        pd = Math.sqrt(dx * dx + dy * dy + dz * dz);
      }
      if (AC.Audio && pd < 100) AC.Audio.explosion(0.42, pd);
      const G = AC.Game;
      if (!G) return;
      const foes = b.ally ? G.enemies : G.allies;
      for (let i = 0; i < foes.length; i++) {
        const e = foes[i];
        if (!e || !e.alive) continue;
        const dx = e.x - b.x, dy = e.y - b.y, dz = e.z - b.z;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 > b.r * b.r) continue;
        const k = 1 - Math.sqrt(d2) / b.r;       // 边缘 0 → 中心 1
        if (e.applyDamage) e.applyDamage(b.dmg * (0.45 + 0.55 * k), b.x, b.y, b.z);
      }
      /* 玩家自己也要吃（敌方炮弹） */
      if (!b.ally && AC.Player && AC.Player.alive) {
        const P = AC.Player;
        const dx = P.pos.x - b.x, dy = P.pos.y - b.y, dz = P.pos.z - b.z;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 <= b.r * b.r && G._handlers) {
          const k = 1 - Math.sqrt(d2) / b.r;
          G._handlers.onPlayerDamaged(b.dmg * (0.45 + 0.55 * k), b.x, b.y, b.z);
        }
      }
    },

    update(dt) {
      if (!this.list || !this.mesh) return;
      const m = this._m4, p = this._p, q = this._q;
      const G = AC.Game;
      let any = false;
      for (let i = 0; i < this.N; i++) {
        const b = this.list[i];
        if (!b.on) continue;
        any = true;
        b.x += b.vx * dt; b.y += b.vy * dt; b.z += b.vz * dt;
        b.ttl -= dt;
        /* 近炸：路过任何敌机附近立刻引爆（这才是"近炸引信"） */
        let near = false;
        if (G) {
          const foes = b.ally ? G.enemies : G.allies;
          for (let k = 0; k < foes.length; k++) {
            const e = foes[k];
            if (!e || !e.alive) continue;
            const dx = e.x - b.x, dy = e.y - b.y, dz = e.z - b.z;
            if (dx * dx + dy * dy + dz * dz < b.r * b.r * 0.64) { near = true; break; }
          }
          if (!near && !b.ally && AC.Player && AC.Player.alive) {
            const P = AC.Player;
            const dx = P.pos.x - b.x, dy = P.pos.y - b.y, dz = P.pos.z - b.z;
            if (dx * dx + dy * dy + dz * dz < b.r * b.r * 0.64) near = true;
          }
        }
        if (near || b.ttl <= 0) {
          this._burst(b);
          p.set(0, -9999, 0); this._s.set(0.001, 0.001, 0.001);
        } else {
          p.set(b.x, b.y, b.z); this._s.set(1, 1, 1);
        }
        m.compose(p, q, this._s);
        this.mesh.setMatrixAt(i, m);
      }
      if (any) this.mesh.instanceMatrix.needsUpdate = true;
    },

    clear() {
      if (!this.list) return;
      for (let i = 0; i < this.N; i++) this.list[i].on = false;
      this._hide();
    }
  };

  /* ------------------------------------------------------------ 几何 */
  /* 【第 55 轮：舰体线型重做】
     旧版是 2D 轮廓 Extrude 出来的**直壁棱柱** —— 舰艏、舯部、舰艉的舷侧全是
     同一块垂直面，掠射光打上去一片平灰，读起来就是"竖着的板子"。
     现在改成按站位放样（loft）：每个 z 处给一条横剖面，
       · 甲板线最宽（外飘），水平线收窄 8~14%（舷侧内倾的真实方向；
       · 舰艏段做细进流（艏柱前倾、水线下瘦到 0.35），方尾保留宽度；
       · 每条剖面 5 点（左舷甲板 / 左舷折角 / 龙骨 / 右舷折角 / 右舷甲板）。
     甲板轮廓与舰体共用同一组控制点（hullPlan），所以不会出现"甲板比舰体宽"悬空。 */

  /* 平面轮廓：艏段二次曲线 → 舯段直线 → 艉段二次曲线。
     返回 [{ z, w }]（w = 该 z 处的甲板半宽），z ∈ [−L/2, +L/2]，−Z 为舰艏。 */
  function hullPlan(len, beam, N) {
    const hb = beam * 0.5, hl = len * 0.5;
    const out = [];
    const q = (p0, p1, p2, t, ch) => {
      const u = 1 - t;
      return u * u * p0[ch] + 2 * u * t * p1[ch] + t * t * p2[ch];
    };
    const BOW = [[0.95 * hb, 0.26 * hl], [0.68 * hb, 0.82 * hl], [0.0, 0.985 * hl]];
    const STERN = [[hb, -0.52 * hl], [0.97 * hb, -0.90 * hl], [0.62 * hb, -0.97 * hl]];
    const n1 = Math.max(4, Math.round(N * 0.42));
    const n2 = Math.max(3, Math.round(N * 0.30));
    const n3 = Math.max(3, Math.round(N * 0.28));
    for (let i = 0; i <= n3; i++) {          // 艉尖 (z=+0.97hl) → 舯 (z=+0.52hl)
      const t = 1 - i / n3;
      out.push({ z: -q(STERN[0], STERN[1], STERN[2], t, 1), w: q(STERN[0], STERN[1], STERN[2], t, 0) });
    }
    for (let i = 1; i <= n2; i++) {          // 舯段直线
      const t = i / n2;
      out.push({ z: -(STERN[0][1] + (BOW[0][1] - STERN[0][1]) * t), w: hb });
    }
    for (let i = 1; i <= n1; i++) {          // 舯 → 艏
      const t = i / n1;
      out.push({ z: -q(BOW[0], BOW[1], BOW[2], t, 1), w: q(BOW[0], BOW[1], BOW[2], t, 0) });
    }
    /* 归一：艏尖处 w 直接归零，避免放样顶点重合 */
    const last = out[out.length - 1];
    if (last.w < hb * 0.035) last.w = 0.6;
    return out;
  }

  function hullGeometry(len, beam, height) {
    const plan = hullPlan(len, beam, 22);
    const n = plan.length;
    /* 每站 5 点：外飘折角在 0.72H，龙骨收窄（艏段最瘦） */
    const rings = [];
    for (let i = 0; i < n; i++) {
      const s = plan[i];
      const bow = Math.max(0, -s.z / (len * 0.5));       // 0 舯艉 → 1 艏
      /* 剖面：水线处近直（0.90~0.94），折角在 0.30H，再往上外飘到甲板线。
         这样大部分可见舷侧是**向外、向上**的斜面（受光），而不是向内下斜
         —— 后者会被半球光的地面色压成一片死黑（第 55 轮首版的实测问题）。 */
      const taper = 0.94 - 0.42 * bow * bow;             // 水线半宽系数
      const flare = 0.975 - 0.015 * bow;                 // 折角处
      const yTop = height, yKn = height * 0.30, yBot = 0;
      rings.push([
        [-s.w, yTop], [-s.w * flare, yKn], [-s.w * taper, yBot],
        [s.w * taper, yBot], [s.w * flare, yKn], [s.w, yTop]
      ]);
    }
    const pos = [];
    /* 【第 117 轮】给舰体加 uv：u 沿舰长（重复 3 次），v = 高度（0 水线 → 1 甲板）。
       配套 hullTexture()：水线漆带 / 锈迹 / 板缝都画在这张图上。 */
    const uvs = [];
    const push = (p, z) => {
      pos.push(p[0], p[1], z);
      uvs.push(z / (len * 0.5) * 1.5, p[1] / height);
    };
    for (let i = 0; i < n - 1; i++) {
      const A = rings[i], B = rings[i + 1];
      const zA = plan[i].z, zB = plan[i + 1].z;
      for (let k = 0; k < 5; k++) {                      // 5 段外壳面
        /* 两个三角形（z 沿 −Z 前进，法线朝外） */
        push(A[k], zA); push(B[k + 1], zB); push(A[k + 1], zA);
        push(A[k], zA); push(B[k], zB); push(B[k + 1], zB);
      }
    }
    /* 方尾封板（艉端菱形横剖面） */
    const S0 = rings[0], z0 = plan[0].z;
    for (let k = 1; k < 5; k++) {
      push(S0[0], z0); push(S0[k], z0); push(S0[k + 1] || S0[4], z0);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    g.computeVertexNormals();
    return g;
  }

  function buildTurretMesh() {
    const M2 = mats();
    const g = new THREE.Group();
    const base = new THREE.Mesh(new THREE.CylinderGeometry(3.1, 3.5, 1.5, 10), M2.gun);
    base.position.y = 0.75;
    g.add(base);
    const house = new THREE.Mesh(new THREE.BoxGeometry(4.2, 2.3, 4.8), M2.gun);
    house.position.y = 2.6;
    g.add(house);
    for (const sx of [-1, 1]) {
      const bar = new THREE.Mesh(new THREE.CylinderGeometry(0.34, 0.28, 7.0, 6), M2.dark);
      bar.rotation.x = Math.PI / 2;
      bar.position.set(sx * 1.0, 2.7, -3.4);
      g.add(bar);
    }
    return g;
  }

  function buildCiwsMesh() {
    const M2 = mats();
    const g = new THREE.Group();
    const base = new THREE.Mesh(new THREE.CylinderGeometry(1.5, 1.7, 1.2, 8), M2.dark);
    base.position.y = 0.6;
    g.add(base);
    const dome = new THREE.Mesh(new THREE.SphereGeometry(1.5, 10, 7), M2.glowWhite);
    dome.position.y = 2.0;
    g.add(dome);
    const gun = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.42, 3.0, 8), M2.dark);
    gun.rotation.x = Math.PI / 2;
    gun.position.set(0, 1.9, -1.8);
    g.add(gun);
    return g;
  }

  /* 垂发装置：甲板上的一片格栅，发射时从格子里冒烟 */
  /* 垂发发射井（第 51 轮重做）。
     旧版是"一块深色板 + 12 个薄片"，看不出是发射装置。现在：
       · 井口平台（带外沿的方框，比甲板高 0.55 m）
       · 圆形井盖（每个单元一个，微微下凹）
       · 后缘的燃气排导板（斜的一块，垂发发射时废气往两侧走）
     航母**不带垂发**（第 53 轮用户要求）：航母的对舰火力全靠舰载机，
     甲板要整条让给弹射轨道与停机位，前甲板不许起井口平台。 */
  function buildVlsMesh(cells) {
    const M2 = mats();
    const g = new THREE.Group();
    const big = cells >= 16;
    const nx = big ? 4 : 3, nz = 4;
    const ux = 2.5, uz = 2.2;
    const w = nx * ux + 1.6, d = nz * uz + 1.6;
    /* 井口平台 */
    const box = new THREE.Mesh(new THREE.BoxGeometry(w, 1.1, d), M2.dark);
    box.position.y = 0.55;
    g.add(box);
    /* 外沿（一圈薄框，读作"加固的井口围板"） */
    const rim = new THREE.Mesh(new THREE.BoxGeometry(w + 1.0, 0.34, d + 1.0), M2.gun);
    rim.position.y = 1.0;
    g.add(rim);
    const inner = new THREE.Mesh(new THREE.BoxGeometry(w - 1.2, 0.40, d - 1.2), M2.dark);
    inner.position.y = 1.12;
    g.add(inner);
    /* 圆形井盖 */
    const capGeo = new THREE.CylinderGeometry(0.92, 0.98, 0.22, 10);
    for (let i = 0; i < nx; i++) {
      for (let k = 0; k < nz; k++) {
        const cap = new THREE.Mesh(capGeo, M2.gun);
        cap.position.set((i - (nx - 1) / 2) * ux, 1.20, (k - (nz - 1) / 2) * uz);
        g.add(cap);
      }
    }
    /* 后缘燃气排导板 */
    const defl = new THREE.Mesh(new THREE.BoxGeometry(w, 0.5, 1.2), M2.super);
    defl.position.set(0, 1.35, d * 0.5 + 0.4);
    defl.rotation.x = -0.5;
    g.add(defl);
    return g;
  }

  /* 航母飞行甲板轮廓：矩形 + 左舷斜角段。
     为什么不用"矩形甲板 + 一块旋转的斜板"叠出来：
       两块同高几何叠在一起必然 z-fighting（far=50km 的深度精度在
       250 m 处只有米级），取证图里表现为"甲板一半深一半浅"。
       直接用一条多边形轮廓一次挤出，既没有重叠面，斜角外伸也是真的。 */
  /* ==================== 近防炮挂点（第 50 轮） ====================
     每座炮带一个**防区**（arc）：舰体局部方位角 c（0 = 舰艏，右舷为正）
     加半宽 h。目标是"左舷只管左、右舷只管右、中前只管前、中后只管后"，
     出界既不转向也不开火 —— 这样右舷的炮不可能把曳光打到舰岛另一侧去。

     side  = 挂点横向 ±1（0 = 中线）
     zFrac = 挂点纵向 / 舰长（负 = 舰艏方向）
     ⚠ `arc` 与 `_build` 里 `sg.rotation.y = -(arc.c + heading)` 同源，
       炮塔的初始朝向必须等于防区中心的镜像角（mesh 的炮口在局部 −Z）。
     ============================================================ */
  function ciwsSlotsFor(n, isCv) {
    const A = CFG.sea.ciws;
    const side = U.rad(A.arcSide || 72);
    const fore = U.rad(A.arcFore || 60);
    const aft = U.rad(A.arcAft || 60);
    /* 舷侧前/后各一座：中心偏前 58°、偏后 122°，覆盖整条舷侧 */
    const PORT_F = { side: -1, zFrac: -0.24, arc: { c: -U.rad(58), h: side } };
    const PORT_A = { side: -1, zFrac: 0.24, arc: { c: -U.rad(122), h: side } };
    const STBD_F = { side: 1, zFrac: -0.24, arc: { c: U.rad(58), h: side } };
    const STBD_A = { side: 1, zFrac: 0.24, arc: { c: U.rad(122), h: side } };
    const PORT = { side: -1, zFrac: -0.05, arc: { c: -Math.PI * 0.5, h: side } };
    const STBD = { side: 1, zFrac: -0.05, arc: { c: Math.PI * 0.5, h: side } };
    const FORE = { side: 0, zFrac: -0.34, arc: { c: 0, h: fore } };
    const AFT = { side: 0, zFrac: 0.34, arc: { c: Math.PI, h: aft } };

    /* 航母：4 座全在舷侧武器舱（2 左 2 右）。
       ⚠ 纵向站位不能用通用的 ±0.24：航母甲板在舰艏方向收窄
       （z = −150 处左舷边缘只剩 −25 m），炮位放那么前就成了
       "悬在船体外的托板"。这里固定在甲板仍满宽的 z ≈ −25…+115 段。 */
    if (isCv) {
      const CV = [
        { side: -1, zFrac: -0.023, arc: { c: -U.rad(58), h: side } },   // 左舷前
        { side: 1, zFrac: 0.060, arc: { c: U.rad(58), h: side } },      // 右舷中前（第 125 轮：原 -0.058 落在舰岛里）
        { side: -1, zFrac: 0.144, arc: { c: -U.rad(122), h: side } },   // 左舷后
        { side: 1, zFrac: 0.267, arc: { c: U.rad(122), h: side } }      // 右舷后
      ];
      return CV.slice(0, Math.max(1, Math.min(n, 4)));
    }
    if (n >= 4) return [PORT_F, STBD_F, PORT_A, STBD_A];
    if (n === 3) return [FORE, PORT, STBD];
    if (n === 2) return [PORT, STBD];
    return [FORE];
  }

  /* 上窄下宽的锥台盒（6 面 12 三角）。上层建筑与烟囱全部用它：
     纯 BoxGeometry 堆出来的塔是"垂直四面"，掠射光一来就是一块死灰；
     给 3~8% 的收分与内倾，边缘才出高光、形态才读得出"层"。 */
  function taperGeo(wb, wt, h, db, dt) {
    const xb = wb * 0.5, xt = wt * 0.5, zb = db * 0.5, zt = dt * 0.5;
    const v = [
      [-xb, 0, -zb], [xb, 0, -zb], [xb, 0, zb], [-xb, 0, zb],
      [-xt, h, -zt], [xt, h, -zt], [xt, h, zt], [-xt, h, zt]
    ];
    const faces = [[3, 2, 6, 7], [1, 0, 4, 5], [2, 1, 5, 6], [0, 3, 7, 4], [7, 6, 5, 4], [0, 1, 2, 3]];
    const pos = [];
    for (let i = 0; i < faces.length; i++) {
      const f = faces[i];
      const a = v[f[0]], b = v[f[1]], c = v[f[2]], d = v[f[3]];
      pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
      pos.push(a[0], a[1], a[2], c[0], c[1], c[2], d[0], d[1], d[2]);
    }
    /* 【第 125 轮】补 uv：每个面 0..1（配 superTexture 的 repeat 2×2） */
    const uvs = [];
    const qUV = [[0, 0], [1, 0], [1, 1], [0, 1]];
    for (let i = 0; i < faces.length; i++) {
      uvs.push(qUV[0][0], qUV[0][1], qUV[1][0], qUV[1][1], qUV[2][0], qUV[2][1]);
      uvs.push(qUV[0][0], qUV[0][1], qUV[2][0], qUV[2][1], qUV[3][0], qUV[3][1]);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    g.computeVertexNormals();
    return g;
  }

  /* 平甲板：轮廓与舰体同源（同一个 hullPlan），艏部所以是**尖的**。
     旧版是 BoxGeometry —— 矩形甲板盖在尖艏舰体上，艏部两侧会各探出一块
     "方形台阶"，俯视一眼就露馅。 */
  function deckPlate(len, width, thick) {
    const plan = hullPlan(len, width, 16);
    const n = plan.length;
    const pos = [];
    const top = 0, bot = -thick;
    for (let i = 0; i < n - 1; i++) {
      const a = plan[i], b = plan[i + 1];
      /* 上表面（两三角），法线朝 +Y */
      pos.push(-a.w, top, a.z, a.w, top, a.z, b.w, top, b.z);
      pos.push(-a.w, top, a.z, b.w, top, b.z, -b.w, top, b.z);
      /* 左舷侧裙 */
      pos.push(-a.w, top, a.z, -b.w, top, b.z, -b.w, bot, b.z);
      pos.push(-a.w, top, a.z, -b.w, bot, b.z, -a.w, bot, a.z);
      /* 右舷侧裙 */
      pos.push(a.w, top, a.z, a.w, bot, a.z, b.w, bot, b.z);
      pos.push(a.w, top, a.z, b.w, bot, b.z, b.w, top, b.z);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.computeVertexNormals();
    return g;
  }

  function deckGeometry(len, width) {
    const W2 = width * 0.5, L2 = len * 0.5;
    const s = new THREE.Shape();
    s.moveTo(0, L2 * 0.98);                       // 舰艏尖
    s.lineTo(W2 * 0.56, L2 * 0.92);
    s.lineTo(W2, L2 * 0.58);
    s.lineTo(W2, -L2 * 0.97);                     // 右舷舰艉
    s.lineTo(-W2 * 0.90, -L2 * 0.97);             // 左舷舰艉
    s.lineTo(-W2 - 8.5, -L2 * 0.34);              // 斜角甲板外伸最宽处
    s.lineTo(-W2 - 0.5, L2 * 0.10);
    s.lineTo(-W2 * 0.60, L2 * 0.70);
    s.lineTo(0, L2 * 0.98);
    const g = new THREE.ExtrudeGeometry(s, { depth: 0.7, bevelEnabled: false });
    g.rotateX(-Math.PI / 2);
    g.computeVertexNormals();
    /* 【第 125 轮】甲板标线改贴图：顶面 UV 直接按舰体局部 (x,z) 参数化。
       carrierDeckTexture() 的 canvas 覆盖同一个外接矩形（XMIN..XMAX / ZMIN..ZMAX），
       所以贴图上的白线坐标 = 甲板上的米数，不用再靠一堆 Box 去凑。 */
    {
      const XMIN = -(width * 0.5 + 8.5), XMAX = width * 0.5;
      const ZMIN = -len * 0.49, ZMAX = len * 0.485;
      const pos = g.attributes.position, uv = g.attributes.uv;
      for (let i = 0; i < pos.count; i++) {
        const x = pos.getX(i), z = pos.getZ(i);
        uv.setXY(i, (x - XMIN) / (XMAX - XMIN), 1 - (z - ZMIN) / (ZMAX - ZMIN));
      }
      uv.needsUpdate = true;
    }
    return g;
  }

  /* ============================================================================
   * 航母甲板标线贴图（第 125 轮）
   *   用户："标线不要用模型去做，直接用贴图贴在甲板上"。
   *   旧版用 InstancedMesh 的白色 Box 拼了 60 多条线：斜角甲板斜线 / 中线虚线 /
   *   长直弹射轨互相压叠，在甲板收窄的两端还挂在船外。
   *   现在全部画进 1024×4096 的 canvas：坐标与 deckGeometry() 同一套
   *   （x、z 都是舰体局部），u/v 由 deckGeometry 的顶点写入。所有标线都先
   *   clip 在甲板多边形里 —— 贴图只出现在甲板顶面上，不会再有任何"飘在
   *   甲板外的白条"，也没有模型与甲板之间的 z-fighting。
   * ========================================================================== */
  let _cvDeckTex = null;
  function carrierDeckTexture(L, W) {
    if (_cvDeckTex) return _cvDeckTex;
    const CW = 1024, CH = 4096;
    const XMIN = -(W * 0.5 + 8.5), XMAX = W * 0.5;
    const ZMIN = -L * 0.49, ZMAX = L * 0.485;
    const cv = document.createElement('canvas');
    cv.width = CW; cv.height = CH;
    const g = cv.getContext('2d');
    const PX = CW / (XMAX - XMIN), PZ = CH / (ZMAX - ZMIN);
    const mx = x => (x - XMIN) * PX;
    const mz = z => (z - ZMIN) * PZ;
    let seed = 20261214;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;

    /* ---- 底：防滑涂层 + 大块色差 + 噪点 ---- */
    g.fillStyle = '#333c3e';
    g.fillRect(0, 0, CW, CH);
    {
      const nt = document.createElement('canvas');
      nt.width = nt.height = 128;
      const ng = nt.getContext('2d');
      const im = ng.createImageData(128, 128);
      for (let i = 0; i < im.data.length; i += 4) {
        const v = 90 + (rnd() * 150 | 0);
        im.data[i] = v; im.data[i + 1] = v; im.data[i + 2] = v;
        im.data[i + 3] = 10 + (rnd() * 26 | 0);
      }
      ng.putImageData(im, 0, 0);
      g.fillStyle = g.createPattern(nt, 'repeat');
      g.fillRect(0, 0, CW, CH);
    }
    for (let i = 0; i < 36; i++) {
      const px = rnd() * CW, py = rnd() * CH, rr = 90 + rnd() * 280;
      const gr = g.createRadialGradient(px, py, 0, px, py, rr);
      const dark = rnd() < 0.58;
      gr.addColorStop(0, dark ? 'rgba(0,0,0,0.13)' : 'rgba(255,255,255,0.06)');
      gr.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = gr;
      g.fillRect(px - rr, py - rr, rr * 2, rr * 2);
    }

    /* ---- 甲板轮廓（与 deckGeometry 的 shape 控制点完全一致） ---- */
    const OUT = [
      [0, -L * 0.49], [W * 0.5 * 0.56, -L * 0.46], [W * 0.5, -L * 0.29],
      [W * 0.5, L * 0.485], [-W * 0.5 * 0.90, L * 0.485],
      [-(W * 0.5 + 8.5), L * 0.17], [-(W * 0.5 + 0.5), -L * 0.05],
      [-W * 0.5 * 0.60, -L * 0.35]
    ];
    g.save();
    g.beginPath();
    OUT.forEach((p, i) => { if (i) g.lineTo(mx(p[0]), mz(p[1])); else g.moveTo(mx(p[0]), mz(p[1])); });
    g.closePath();
    g.clip();

    /* 甲板板缝（细暗线 / 横缝与纵缝） */
    g.strokeStyle = 'rgba(0,0,0,0.17)'; g.lineWidth = 1.2;
    for (let z = -L * 0.45; z < L * 0.47; z += L * 0.042) {
      g.beginPath(); g.moveTo(0, mz(z)); g.lineTo(CW, mz(z)); g.stroke();
    }
    g.strokeStyle = 'rgba(0,0,0,0.11)';
    for (let x = XMIN + 5; x < XMAX; x += 7.6) {
      g.beginPath(); g.moveTo(mx(x), 0); g.lineTo(mx(x), CH); g.stroke();
    }

    /* ---- 斜角着舰区：中线 x(z)，从舰艉（+z）斜向舰艏 ---- */
    const LHW = 9.5, LZ0 = 100, LZ1 = -150;
    const lc = z => -27 + (z - 40) * -0.075;

    /* 轮胎擦痕：沿斜角中线，落在着舰区内 */
    g.save();
    g.lineCap = 'round';
    for (let i = 0; i < 30; i++) {
      const z0 = 95 - rnd() * 230;
      const len = 18 + rnd() * 70;
      const off = (rnd() - 0.5) * 15;
      const x0 = lc(z0) + off, x1 = lc(z0 - len) + off + (rnd() - 0.5) * 2;
      g.strokeStyle = 'rgba(8,10,10,' + (0.05 + rnd() * 0.10).toFixed(3) + ')';
      g.lineWidth = (0.25 + rnd() * 0.75) * PX;
      g.beginPath(); g.moveTo(mx(x0), mz(z0)); g.lineTo(mx(x1), mz(z0 - len)); g.stroke();
    }
    g.restore();

    /* ---- 弹射轨槽：两条平行的暗轨（低对比度，读作甲板开槽） ----
       两条轨的分道 x 与 18-sea 的 catX / catXPlayer（−22 / −11）严格一致。
       轨尾在自己那道还没出甲板轮廓的位置收住（−150 / −175）。 */
    for (const ln of [[-22, -150], [-11, -175]]) {
      const lane = ln[0], zEnd = ln[1];
      for (const dx of [-0.75, 0.75]) {
        g.strokeStyle = 'rgba(9,12,13,0.40)'; g.lineWidth = 0.34 * PX;
        g.beginPath(); g.moveTo(mx(lane + dx), mz(129)); g.lineTo(mx(lane + dx), mz(zEnd)); g.stroke();
        g.strokeStyle = 'rgba(190,200,198,0.15)'; g.lineWidth = 0.12 * PX;
        g.beginPath(); g.moveTo(mx(lane + dx + 0.26), mz(129)); g.lineTo(mx(lane + dx + 0.26), mz(zEnd)); g.stroke();
      }
      g.strokeStyle = 'rgba(228,232,226,0.72)'; g.lineWidth = 0.3 * PX;
      g.strokeRect(mx(lane - 1.4), mz(125), 2.8 * PX, 6 * PZ);
    }

    /* ---- 斜角甲板的两条边线 + 中线虚线 ---- */
    const WHT = 'rgba(228,233,228,';
    g.strokeStyle = WHT + '0.93)'; g.lineWidth = 0.72 * PX;
    for (const s of [-1, 1]) {
      g.beginPath();
      g.moveTo(mx(lc(LZ0) + s * LHW), mz(LZ0));
      g.lineTo(mx(lc(LZ1) + s * LHW), mz(LZ1));
      g.stroke();
    }
    g.lineWidth = 0.6 * PX; g.strokeStyle = WHT + '0.86)';
    for (let z = LZ0 - 6; z > LZ1 + 10; z -= 20) {
      const z2 = Math.max(LZ1 + 4, z - 12);
      g.beginPath(); g.moveTo(mx(lc(z)), mz(z)); g.lineTo(mx(lc(z2)), mz(z2)); g.stroke();
    }
    /* 接舰区的"钢琴键"（中线两侧各 4 条粗白块） */
    for (const s of [-1, 1]) {
      for (let k = 0; k < 4; k++) {
        const za = 82 - k * 4.2, zb = za - 2.6;
        g.fillStyle = WHT + '0.85)';
        g.beginPath();
        g.moveTo(mx(lc(za) + s * 2.5), mz(za));
        g.lineTo(mx(lc(za) + s * 3.8), mz(za));
        g.lineTo(mx(lc(zb) + s * 3.8), mz(zb));
        g.lineTo(mx(lc(zb) + s * 2.5), mz(zb));
        g.closePath(); g.fill();
      }
    }
    /* 三条拦阻索（横贯着舰区）+ 两端滑车圆盘 */
    for (const wz of [142, 124, 106]) {
      const x0 = lc(wz) - LHW - 0.4, x1 = lc(wz) + LHW + 0.4;
      g.strokeStyle = 'rgba(14,17,18,0.92)'; g.lineWidth = 0.5 * PX;
      g.beginPath(); g.moveTo(mx(x0), mz(wz)); g.lineTo(mx(x1), mz(wz)); g.stroke();
      g.strokeStyle = 'rgba(210,220,215,0.30)'; g.lineWidth = 0.12 * PX;
      g.beginPath(); g.moveTo(mx(x0), mz(wz - 0.42)); g.lineTo(mx(x1), mz(wz - 0.42)); g.stroke();
      for (const xx of [x0, x1]) {
        g.fillStyle = 'rgba(215,222,216,0.8)';
        g.beginPath(); g.arc(mx(xx), mz(wz), 1.0 * PX, 0, Math.PI * 2); g.fill();
      }
    }

    /* ---- 舰体中线虚线（x=0，与斜角着舰区不交叠：最右缘也 < −3） ---- */
    g.lineWidth = 0.46 * PX;
    g.strokeStyle = WHT + '0.58)';
    for (let z = 170; z > -172; z -= 17) {
      g.beginPath(); g.moveTo(mx(0), mz(z)); g.lineTo(mx(0), mz(Math.max(-176, z - 10))); g.stroke();
    }

    /* ---- 右舷停机位（6 个，岛后到舰艉；黄框 + 四角标线） ---- */
    for (let i = 0; i < 6; i++) {
      const zc = 25 + i * 23, hz = 8.5, xc = 27, hw = 7;
      g.strokeStyle = 'rgba(221,178,62,0.80)'; g.lineWidth = 0.32 * PX;
      g.strokeRect(mx(xc - hw), mz(zc - hz), hw * 2 * PX, hz * 2 * PZ);
      g.fillStyle = 'rgba(221,178,62,0.80)';
      for (const sx of [-1, 1]) {
        g.fillRect(mx(xc + sx * (hw - 0.9)) - 0.4 * PX, mz(zc - 1.6), 0.8 * PX, 3.2 * PZ);
      }
    }

    /* ---- 两部舷侧升降机的黄色虚线框 ---- */
    g.save();
    g.setLineDash([2.0 * PX, 1.5 * PX]);
    g.lineWidth = 0.42 * PX;
    g.strokeStyle = 'rgba(221,178,62,0.72)';
    g.strokeRect(mx(W * 0.50 - 20), mz(-L * 0.235 - 12.5), 20 * PX, 25 * PZ);
    g.strokeRect(mx(-(W * 0.50 - 10) - 10), mz(L * 0.275 - 12.5), 20 * PX, 25 * PZ);
    g.restore();

    /* ---- JBD 尾流危险区：两块黄黑斜纹矩形（在挡板后方） ---- */
    for (const lane of [-22, -11]) {
      const x0 = lane - 5.0, x1 = lane + 5.0, za = 155, zb = 165;
      g.save();
      g.beginPath();
      g.rect(mx(x0), mz(za), (x1 - x0) * PX, (zb - za) * PZ);
      g.clip();
      g.fillStyle = 'rgba(221,178,62,0.20)';
      g.fillRect(mx(x0), mz(za), (x1 - x0) * PX, (zb - za) * PZ);
      g.strokeStyle = 'rgba(221,178,62,0.68)'; g.lineWidth = 0.55 * PX;
      for (let x = x0 - (zb - za); x < x1 + 2; x += 2.1) {
        g.beginPath();
        g.moveTo(mx(x), mz(zb));
        g.lineTo(mx(x + (zb - za)), mz(za));
        g.stroke();
      }
      g.restore();
    }

    /* ---- 舰艏甲板的大号舷号「18」 ---- */
    g.save();
    g.fillStyle = WHT + '0.90)';
    g.font = '900 ' + Math.round(16 * PZ) + 'px "Noto Sans SC", "Microsoft YaHei", sans-serif';
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText('18', mx(13), mz(-152));
    g.restore();

    g.restore();                 /* 结束 clip */

    const t = new THREE.CanvasTexture(cv);
    t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
    t.anisotropy = 8;
    t.needsUpdate = true;
    _cvDeckTex = t;
    return t;
  }


  /* 甲板标线批量绘制：一个 InstancedMesh 画完所有线段（1 次 draw call）。
     航母甲板上要画的东西太多（跑道边线、中线虚线、着舰区、停机位、
     拦阻索标记、弹射轨道），一条一个 Mesh 会平白多出 40 多个 draw call。
     ⚠ 实例矩阵里带非均匀缩放，不要把同一份几何再拿去别处用。 */
  function addDeckMarkings(g, mat, dy, list) {
    const geo = new THREE.BoxGeometry(1, 1, 1);
    const im = new THREE.InstancedMesh(geo, mat, list.length);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const p = new THREE.Vector3();
    const s = new THREE.Vector3();
    const e = new THREE.Euler();
    for (let i = 0; i < list.length; i++) {
      const o = list[i];
      p.set(o.x || 0, dy + (o.y || 0), o.z || 0);
      e.set(0, o.rot || 0, 0);
      q.setFromEuler(e);
      s.set(o.w || 1, o.h || 0.05, o.l || 1);
      m.compose(p, q, s);
      im.setMatrixAt(i, m);
    }
    im.instanceMatrix.needsUpdate = true;
    im.frustumCulled = false;
    g.add(im);
    return im;
  }

  /* 甲板边缘灯：左右两排小方块，1 次 draw call。
     夜航航母最认得出的特征就是"甲板边缘一串小灯"，但每盏一个 Mesh
     会多出 40 多个 draw call —— 这里合成一个 InstancedMesh。 */
  /* 甲板边界（多边形轮廓）在某个 z 处的左右边缘 x。
     ⚠ 必须按 deckGeometry 的多边形算，不能拿 W/2 当边界：
       甲板在舰艏方向收到 ±25 m、左舷斜角段又外伸到 W/2+8.5，
       固定 x 的灯排一定会有一半悬在船外（用户报的"灯悬浮"就是它）。
     shape 点 (x, shapeY) → 舰体局部 (x, z = −shapeY)。 */
  function deckEdgesAt(z, W2, L2) {
    /* 左舷链：从舰艉走到舰艏；右舷链：从舰艏走到舰艉 */
    const PORT = [
      [L2 * 0.97, -W2 * 0.90],
      [L2 * 0.34, -(W2 + 8.5)],
      [L2 * 0.10, -(W2 + 0.5)],
      [-L2 * 0.70, -W2 * 0.60],
      [-L2 * 0.98, 0]
    ];
    const STBD = [
      [-L2 * 0.98, 0],
      [-L2 * 0.92, W2 * 0.56],
      [-L2 * 0.58, W2],
      [L2 * 0.97, W2]
    ];
    function chain(list, zz) {
      for (let i = 0; i < list.length - 1; i++) {
        const a = list[i], b = list[i + 1];
        const lo = Math.min(a[0], b[0]), hi = Math.max(a[0], b[0]);
        if (zz >= lo && zz <= hi) {
          const t = (zz - a[0]) / ((b[0] - a[0]) || 1);
          return a[1] + (b[1] - a[1]) * t;
        }
      }
      return 0;
    }
    return { p: chain(PORT, z), s: chain(STBD, z) };
  }

  function addDeckEdgeLights(g, mat, W, L, DY) {
    const N = 22;
    const geo = new THREE.BoxGeometry(1.0, 0.6, 1.0);
    const im = new THREE.InstancedMesh(geo, mat, N);
    const m = new THREE.Matrix4();
    const p = new THREE.Vector3();
    const q = new THREE.Quaternion();
    const sc = new THREE.Vector3(1, 1, 1);
    const W2 = W * 0.5, L2 = L * 0.5;
    let i = 0;
    for (let k = 0; k < 11 && i < N; k++) {
      const z = -L * 0.55 + k * (L * 0.145);
      const e = deckEdgesAt(z, W2, L2);
      for (const sx of [-1, 1]) {
        if (i >= N) break;
        const edge = sx < 0 ? e.p : e.s;
        if (Math.abs(edge) < 3) { i++; continue; }      // 舰艏尖不出灯
        p.set(edge - sx * 1.6, DY + 0.06, z);
        m.compose(p, q, sc);
        im.setMatrixAt(i++, m);
      }
    }
    for (; i < N; i++) { p.set(0, -9999, 0); m.compose(p, q, sc); im.setMatrixAt(i, m); }
    im.instanceMatrix.needsUpdate = true;
    im.frustumCulled = false;
    g.add(im);
    return im;
  }

  /* ============================================================ 舰艇 */
  /* 弹丸命中结算（近防炮 / 近炸炮弹 / 反导 共用的唯一出口）。
     ⚠ 必须是**模块级函数**，不能写成 Ship 的方法：曳光池是所有舰共用的，
       它只知道"这一发是谁打的(own)"，不知道是哪艘舰的炮。
     kind: 1 = 导弹, 2 = 飞机。 */
  function shotHit(vs, kind, dmg, owner) {
    if (!vs) return;
    if (kind === 1) {
      if (vs.active) AC.Projectiles.killMissile(vs, 'ciws');
      return;
    }
    if (kind !== 2) return;
    const px = vs.pos ? vs.pos.x : vs.x;
    const py = vs.pos ? vs.pos.y : vs.y;
    const pz = vs.pos ? vs.pos.z : vs.z;
    if (vs === AC.Player) {
      if (AC.Game && AC.Game._handlers) AC.Game._handlers.onPlayerDamaged(dmg, px, py, pz);
    } else if (vs.applyDamage) {
      vs.applyDamage(dmg, px, py, pz);
    }
    AC.Effects.hitSpark({ x: px, y: py, z: pz }, 0, 1, 0, 1, 0.9, 0.6, 2);
  }

  class Ship {
    constructor(typeId, post, faction, fleetZ) {
      const T = CFG.sea.shipTypes[typeId];
      this.type = typeId;
      this.def = T;
      this.name = T.name;
      this.code = T.code;
      this.faction = faction || 'enemy';
      this.isAlly = this.faction === 'ally';
      this.isShip = true;
      this.isCarrier = !!T.isCarrier;

      this.maxHp = T.hpShots * (CFG.player.missile.damage || 55);
      this.hp = this.maxHp;

      this.len = T.len;
      this.beam = T.beam;
      this.deckY = T.deck;
      this.draft = T.draft;
      /* 弹射轨道在航母局部坐标的横向位置：左舷那条（甲板标线也画在 -9）。
         旧版走 x=0（正好压在中线虚线上），第一人称看起来像"在跑道中线滑"，
         实际上航母的弹射器没有一条在中线上。 */
      /* ---- 弹射道（第 52 轮）----
         航母有两条平行弹射轨（甲板标线也是两条）。
         · `catX`      脚本机用的道 = 左道
         · `catXPlayer` 玩家专用的道 = 右道
         ⚠⚠ 分开的理由：玩家复活时若正有一架脚本机在弹射，旧版把玩家放到
         弹射位**后方 +0.40L** 的等待位，而喷流挡板（JBD）就在 +0.352L ——
         轮到自己时玩家要从等待位滑进弹射位，**整架飞机从挡板中间穿过去**。
         分道之后玩家永远停在自己的道上，既不会与前机重叠，也不越过挡板。 */
      /* ---- 弹射道位置（第 52 轮定稿）----
         两条道**全部放在左舷半幅**（−22 / −11），而不是对称地跨在中线两侧。
         理由：右舷有舰岛（中心 x≈+37，飞控室外飘到 +23），
         任何一条跨到右舷的轨道，座舱都会从舰岛里穿过去。
         真实航母的艏部弹射器同样集中在左舷半幅 —— 几何与写实两头都对。
            · catX      脚本机   = −22（外侧道）
            · catXPlayer 玩家     = −11（内侧道，离舰岛 39 m） */
      this.catX = this.isCarrier ? -22 : 0;
      this.catXPlayer = this.isCarrier ? -11 : 0;
      this.topY = T.deck + (this.isCarrier ? 26 : typeId === 'cg' ? 24 : 20);

      this.x = post.x;
      this.y = 0;
      this.z = fleetZ + post.z;
      this.vx = 0; this.vy = 0;
      /* 【第 56 轮】敌方舰队朝向修正：旧版所有舰都 heading=0，舰艏一律指 −Z
         —— 而敌方舰队就摆在 −Z 侧，等于整支舰队**背对我们**在开、
         弹射机往后方起飞（用户报的"敌方航母起飞方向是反的"）。
         现在敌方转 180°（舰艏朝 +Z、正对我方），航向也改成向 +Z 推进。
         ⚠ 炮塔朝向公式 `-(arc + heading)` 本来就是按"组整体旋转 heading"
         写的，所以这里必须同步把 `group.rotation.y` 设上（见 _build），
         否则世界朝向与局部方位角会差半个圆周。 */
      this.heading = this.isAlly ? 0 : Math.PI;
      this.vz = (this.isAlly ? -1 : 1) * CFG.sea.fleet.speed;
      this.speed = CFG.sea.fleet.speed;
      /* AI 目标接口：舰艇当一个"很慢的目标"喂给飞机 AI，
         这几个字段缺一个就会在战术层算出 NaN（尤其 speed）。 */
      this.target = null;
      this.lightsOn = true;
      this.angularActivity = 0;
      this.hitRadius = T.len * 0.40;
      this.claimed = 0;

      this.alive = true;
      this.sunk = false;
      this.sinking = false;
      this.sinkT = 0;
      this.sinkDur = 9.5;
      this.rollDir = Math.random() < 0.5 ? -1 : 1;

      /* 舰载反导单元数（第 49 轮）：用来拦截射向本舰的敌方导弹 */
      this.admUnits = T.adm || 0;
      this.admCool = 0;
      this.admSalvo = 0;
      this.admGap = 0;

      /* 呼吸回血（第 47 轮）：脱离挨打 regenDelay 秒后开始缓慢修复。
         航母慢一档（cv.regenFrac = 0.004），否则 15 发导弹的包围战
         会被回血拖成拉锯。 */
      const RG = CFG.sea.shipRegen || { fracPerSec: 0.006, delay: 8 };
      this.regenFrac = T.regenFrac || RG.fracPerSec;
      this.hurtAt = -999;

      this.turrets = [];
      this.vlsCool = U.rand(6, 14);
      this.vlsSalvo = 0;
      this.vlsGap = 0;
      this.vlsTarget = null;

      this.group = new THREE.Group();
      this.group.position.set(this.x, this.y, this.z);
      /* 舰体整体按 heading 旋转：敌我相对而向（见构造函数里的朝向说明）。
         炮塔/防区的方位角公式 `-(arc + heading)` 依赖这一行。 */
      this.group.rotation.y = this.heading;
      this._build();

      this._smokeT = 0;
      this._wakeT = 0;
    }

    /* 目标相对本舰的**局部方位角**（0 = 舰艏，右舷为正，弧度）。
       舰体局部 −Z 是舰艏（与 hullGeometry / deckGeometry / catX 同源），
       所以 φ = atan2(lx, −lz)。fromX/fromZ 是炮位的局部坐标。
       ⚠ 不要用世界 atan2(dx,dz) 直接当防区角 —— 那是从 +Z（舰艉）起算、
         +X 为正的，与"0 = 舰艏"差半个圆周，会让左右舷的判断整个反过来。 */
    _localBearing(wx, wz, fromX, fromZ) {
      const l = this.toLocalXZ(wx, wz, _wl);
      return Math.atan2(l.x - (fromX || 0), -(l.z - (fromZ || 0)));
    }

    /* 目标方位是否落在防区内（arc 为空 = 全向，给旧数据兜底） */
    _arcIn(arc, phi) {
      if (!arc) return true;
      return Math.abs(U.wrapPi(phi - arc.c)) <= arc.h;
    }

    /* 把方位夹进防区（机械限位）：炮管永远不转出扇区 */
    _arcClamp(arc, phi) {
      if (!arc) return phi;
      const d = U.wrapPi(phi - arc.c);
      if (d > arc.h) return arc.c + arc.h;
      if (d < -arc.h) return arc.c - arc.h;
      return phi;
    }

    /* 角度的最短路径阻尼：直接 dampTau(rotation.y, want) 会在 ±π 处
       "绕远路"（差 2π 时慢慢倒着转一圈），炮塔看着像在原地打转。 */
    _dampYaw(cur, want, tau, dt) {
      const d = U.wrapPi(want - cur);
      return cur + d * (1 - Math.exp(-dt / tau));
    }

    /* 按挂点位置推导防区（给 cfg 里只给了坐标的对空炮塔用）。
       舷侧（|x| 超过舰体半宽的 0.30 倍）→ 只管本舷；
       中线 → 按前后分艏/艉。 */
    _arcFor(x, z, kind) {
      const A = CFG.sea.ciws;
      const sideH = U.rad(kind === 'ciws' ? (A.arcSide || 72) : 85);
      const foreH = U.rad(A.arcFore || 60);
      const aftH = U.rad(A.arcAft || 60);
      if (x < -this.beam * 0.30) return { c: -Math.PI * 0.5, h: sideH };
      if (x > this.beam * 0.30) return { c: Math.PI * 0.5, h: sideH };
      return z < 0 ? { c: 0, h: foreH } : { c: Math.PI, h: aftH };
    }

    /* 舷侧武器舱托板：把舷外的炮塔/发射箱托在甲板下沿。
       没有它，|x| > 甲板半宽的炮塔就是"浮在空中的炮"。
       板从舰体舷侧一直伸到炮位外侧 3.5 m，顶面正好在炮座底面。 */
    _sponsonAt(g, mat, x, y, z, w) {
      const sign = x < 0 ? -1 : 1;
      const outer = Math.abs(x) + 3.5;
      /* 甲板外飘的支撑箱半宽 = beam × deckSpread × 0.37（见 _build 里的 spon）。
         托板必须**伸进箱体 2 m**，否则 40 m 外的那块板看着是悬空的。 */
      /* 内侧一路接到**舰体舷侧**（beam/2）—— 这样整块板读作
         "从船体长出来的一段武器舱"，而不是挂在半空的一块托板。
         露在甲板轮廓外的只有外侧那几米，正是 sponson 的样子。 */
      const inner = Math.min(outer - (w || 12), this.beam * 0.5 - 1.5);
      const width = Math.max(6, outer - inner);
      const box = new THREE.Mesh(
        new THREE.BoxGeometry(width, 3.4, (w || 12) * 1.15), mat || mats().hull);
      /* 顶面 = y（炮座坐在上面），所以中心下移半个高度 */
      box.position.set(sign * (inner + width * 0.5), y - 1.7, z);
      g.add(box);
      return box;
    }

    _build() {
      const M2 = mats();
      const T = this.def;
      const g = this.group;
      const isCv = this.isCarrier;
      const hullMat = this.isAlly ? M2.hullAlly : M2.hull;

      /* ⚠ 舰体挤出的 depth 要减掉 2×bevelThickness（1.8）+ 甲板底面的 0.35：
         ExtrudeGeometry 的 bevel 会在 depth 两端各多长出一段。
         旧版只按 deckY+draft 给 depth，舰体顶面实际到了 deckY+0.9 ——
         航母换成多边形甲板（顶面只有 +0.35）之后，从上方看到的是
         **舰体顶盖**，甲板被它顶穿（表现：甲板中央一大片浅灰、
         两侧各 10 m 深灰）。现在顶面严格停在甲板底面。 */
      const hull = new THREE.Mesh(
        /* 【第 55 轮】高度 −2.15 → −0.35：旧值是为 Extrude 的 0.9 倒角留的余量，
           放样体没有倒角，再留就变成"舰体顶面与甲板之间空了 1.8 m"（舷侧一条破口）。 */
        hullGeometry(this.len, this.beam, this.deckY + this.draft - 0.35), hullMat);
      hull.position.y = -this.draft;
      g.add(hull);

      const deckW = this.beam * (isCv ? (T.deckSpread || 1.72) : 0.90);
      /* 命中判定用的半宽：航母是**甲板**宽度（外飘甲板比舰体宽得多，
         用舰体半宽会让"导弹擦着甲板边过"判成脱靶）。 */
      this.halfW = isCv ? deckW * 0.50 : this.beam * 0.62;
      /* 航母甲板走多边形轮廓（含左舷斜角段）；护航舰仍是矩形甲板。 */
      const deck = new THREE.Mesh(
        isCv
          ? deckGeometry(this.len, deckW)
          : deckPlate(this.len, deckW, 0.7),
        isCv ? M2.deckCvDS : M2.deck
      );
      deck.position.y = isCv ? this.deckY - 0.35 : this.deckY;
      g.add(deck);

      /* 外飘甲板下方的箱体：不加这一层，甲板会像一块悬空的板子飘在舰体上
         （甲板 69 m 宽、舰体 40 m 宽，两侧各探出 14 m）。 */
      if (isCv) {
        /* ⚠⚠ 【第 50 轮】旧值 deckW*0.74 / len*0.86 —— 甲板是**多边形**，
           舰艏方向收窄到 ±25 m，而这块支撑箱一直是 ±31 / 长 370：
           从上方看就是"舰艏左舷挂着一块浅灰板"（用户在取证图上指的就是它）。
           现在收到"甲板仍满宽"的那一段（z ∈ ±0.31L）。 */
        const spon = new THREE.Mesh(
          new THREE.BoxGeometry(deckW * 0.64, 3.6, this.len * 0.62), hullMat);
        spon.position.y = this.deckY - 2.4;
        g.add(spon);
      }

      if (isCv) this._buildCarrier(g, M2, deckW, hullMat);
      else this._buildEscort(g, M2, hullMat);

      /* 垂发单元（前甲板，**仅护航舰**；航母 `vls:0` 不会进来） */
      const cells = (T.vls || 0) * 8;
      if (cells > 0) {
        const vg = buildVlsMesh(cells);
        vg.position.set(0, this.deckY + 0.2, -this.len * 0.30);
        g.add(vg);
        this.vlsMesh = vg;
      }

      /* 反导导弹发射箱（ADM）。
         ⚠⚠ 【第 50 轮】旧位置 x = ±beam*0.30 —— 航母上是 ±15.6，
         而弹射轨道在 catX = -14：玩家的座舱**整个从发射箱里穿过去**
         （tests/diag-clip50.js 抓到的就是这条，第 101 帧 z≈-157）。
         现在全部移到**右舷甲板边缘**（x = +deckW*0.44 ≈ +37）：
         离弹射航道 50 m，且甲板在那一带的宽度是满的（不会悬空）。 */
      const admN = T.adm || 0;
      for (let i = 0; i < admN; i++) {
        const row = Math.floor(i / 2);
        const sx = isCv ? 1 : ((i % 2 === 0) ? -1 : 1);
        let ax = isCv ? deckW * 0.44 : sx * this.beam * 0.42;
        let az = -this.len * (0.30 - row * 0.08);
        if (isCv) {
          /* 【第 125 轮】旧循环在航母上把 i=0/1 放到同一坐标（两个箱子完全重叠），
             i=2 又正好坐在右舷升降机上。改成 3 个互不重叠、且都在甲板轮廓内的位置：
             右舷前 / 右舷岛后 / 艏部右侧（舰艏收窄段以内）。 */
          if (i === 0) { ax = deckW * 0.44; az = -this.len * 0.30; }
          else if (i === 1) { ax = deckW * 0.44; az = -this.len * 0.19; }
          else if (i === 2) { ax = deckW * 0.335; az = -this.len * 0.37; }
          else { ax = deckW * 0.44; az = -this.len * (0.30 + (i - 2) * 0.05); }
        }
        const box = new THREE.Mesh(new THREE.BoxGeometry(6, 2.4, 8.5), M2.gun);
        box.position.set(ax, this.deckY + 1.2, az);
        box.name = 'admLauncher';
        g.add(box);
      }

      /* ---- 对空炮塔 ----
         【第 50 轮】航母的炮塔搬进"舷侧武器舱"：位置由 cfg 给出，
         已经在甲板半宽之外、甲板面之下（见 shipTypes.cv.turret 注释）。 */
      const spots = T.turret || [];
      for (let i = 0; i < spots.length; i++) {
        const sp = spots[i];
        const tg = buildTurretMesh();
        tg.position.set(sp.x, sp.y, sp.z);
        /* 初始朝向必须落在自己的防区中心 —— 否则出生那一帧就是
           "炮口指着防区外"，机械限位的自检永远不可能通过。 */
        const arcAA = this._arcFor(sp.x, sp.z, 'aa');
        tg.rotation.y = -(arcAA.c + this.heading);
        g.add(tg);
        /* 舷外炮塔必须有托板，否则是一座浮在空中的炮 —— 见 _sponsonAt */
        if (Math.abs(sp.x) > deckW * 0.5) this._sponsonAt(g, hullMat, sp.x, sp.y, sp.z, 15);
        this.turrets.push({
          kind: 'aa', g: tg, x: sp.x, y: sp.y + 1.2, z: sp.z,
          arc: arcAA,
          hp: CFG.sea.turret.hp, maxHp: CFG.sea.turret.hp,
          alive: true, repairAt: 0, cool: U.rand(0.4, 2.0),
          burstLeft: 0, burstT: 0
        });
      }

      /* ---- 近防炮：按数量分配防区 ----
         【第 50 轮】用户："左舷的只管左边，右舷的只管右边，
         中前方的管前面，后方的管后面" —— 每座炮一个扇区，出界不打。
         航母的炮位在甲板下沿外侧（武器舱），护航舰在甲板舷侧。 */
      const nCiws = T.ciws || 0;
      const slots = ciwsSlotsFor(nCiws, isCv);
      /* 【第 56 轮】航母的近防炮改"落在甲板边缘上"。
         ⚠ 旧值是 `deckW*0.5 + 3.2` = ±49.5 m —— 那是**甲板**边缘之外，
         而舰体半宽只有 26 m，等于四座炮塔连同托板一起**悬在离船 23 m 的空中**
         （用户看到的"浮空建模"）。现在按 `deckEdgesAt` 算出该 z 处的真实甲板
         边缘、往里退 5.5 m 坐在甲板面上，并补一块小炮位平台。 */
      for (let i = 0; i < slots.length; i++) {
        const sl = slots[i];
        const sg = buildCiwsMesh();
        const cz = sl.zFrac * this.len;
        let cx, mountY;
        if (isCv) {
          const ed = deckEdgesAt(cz, deckW * 0.5, this.len * 0.5);
          const ex = sl.side < 0 ? Math.abs(ed.p) : ed.s;
          cx = sl.side * Math.max(14, ex - 5.5);
          mountY = this.deckY + 0.9;
        } else {
          cx = sl.side * this.beam * 0.44;
          mountY = this.deckY + 0.8;
        }
        sg.position.set(cx, mountY, cz);
        /* 初始就朝防区中心，免得第一帧从舰艏"甩"过去 */
        sg.rotation.y = -(sl.arc.c + this.heading);
        g.add(sg);
        if (isCv) {
          /* 炮位平台：贴在甲板面上的一小块加高板（不再需要舷外托板） */
          const pad = new THREE.Mesh(new THREE.BoxGeometry(7.5, 0.9, 7.5), M2.gun);
          /* 第 125 轮：台面顶正好 = 近防炮底座底面（deckY+0.9）。旧 0.7 高留了 0.2m 缝，
             接触审计把 4 座近防炮全判成悬空。 */
          pad.position.set(cx, this.deckY + 0.45, cz);
          g.add(pad);
        } else if (Math.abs(cx) > deckW * 0.5) {
          this._sponsonAt(g, hullMat, cx, mountY, cz, 12);
        }
        this.turrets.push({
          kind: 'ciws', g: sg, x: cx, y: mountY + 1.9, z: cz,
          arc: sl.arc,
          hp: CFG.sea.turret.hp * 0.6, maxHp: CFG.sea.turret.hp * 0.6,
          alive: true, repairAt: 0, cool: U.rand(0, 0.2),
          /* 出厂校炮差：每门炮有自己的固定射向偏置（弧度，约 ±0.6°/±0.35°）。
             这是"一条一条弹链"的来源 —— 没有它，所有炮都打同一条线，
             加散布又变成一团散沙。 */
          bias: { x: U.rand(-0.011, 0.011), y: U.rand(-0.006, 0.010) }
        });
      }

      /* 航行灯：舰艏白、舰艉红；我方另加一颗蓝灯（夜里分敌我）。
         【第 51 轮】旧版只有一颗直径 1.8 m 的球、中心离甲板面 1.6 m ——
         看起来就是"一盏灯悬在甲板上方"。现在补一根灯柱，灯坐在柱顶：
         柱底落在甲板面（deckY），灯心 0.55 m 高。 */
      const l1 = new THREE.Mesh(new THREE.SphereGeometry(0.62, 8, 6), M2.glowWhite);
      l1.position.set(0, this.deckY + 0.55, -this.len * 0.455);
      g.add(l1);
      const l1p = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.22, 0.5, 6), M2.dark);
      l1p.position.set(0, this.deckY + 0.25, -this.len * 0.455);
      g.add(l1p);
      const l2 = new THREE.Mesh(new THREE.SphereGeometry(0.62, 8, 6), M2.glowRed);
      l2.position.set(0, this.deckY + 0.55, this.len * 0.475);
      g.add(l2);
      const l2p = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.22, 0.5, 6), M2.dark);
      l2p.position.set(0, this.deckY + 0.25, this.len * 0.475);
      g.add(l2p);
      if (this.isAlly) {
        /* 【第 125 轮】旧坐标 (0, topY−1, −0.10L) 是甲板中线正上方悬着的一颗孤球
           —— 360° 接触审计判为悬空件。现在挂在舰岛桅杆顶端（_buildCarrier 给出）。 */
        const bp = this._beacon || { x: 0, y: this.topY - 1, z: -this.len * 0.10 };
        const l3 = new THREE.Mesh(new THREE.SphereGeometry(0.8, 6, 5), M2.glowBlue);
        l3.position.set(bp.x, bp.y, bp.z);
        l3.name = 'allyBeacon';
        g.add(l3);
      }
    }

    /* 航母：甲板标线 + 右舷舰岛 + 舷侧升降机 —— 细节比护航舰多一档
       【第 47 轮：重做】
         旧版只有"一个方盒当舰岛 + 两根白线当跑道"，俯冲下去就是一块
         带盒子的平板。这一版按真实核动力航母的**可读特征**补齐：
           · 斜角甲板（左舷斜出 8.6°）+ 两条弹射轨道 + 中线虚线
           · 三条拦阻索 + 着舰区边线，能看出"飞机从哪落"
           · 右舷多层舰岛：塔身 / 舰桥窗带 / 相控阵板 / 桅杆 / 旋转雷达 / 双烟囱
           · 两部舷侧升降机、外飘甲板下的箱体、球鼻艏、锚
         构件全部是程序化几何，不引入任何贴图。 */
    _buildCarrier(g, M2, deckW, hullMat) {
      const L = this.len, W = deckW, DY = this.deckY + 0.36;
      const xIsl = W * 0.40;
      const add = (geo, mat, x, y, z) => {
        const m = new THREE.Mesh(geo, mat);
        m.position.set(x, y, z);
        g.add(m);
        return m;
      };
      const tag = (m, name) => { m.name = name; return m; };

      /* ---------------- 甲板标线 → 贴图（第 125 轮） ----------------
         旧版用 InstancedMesh 白条浮在甲板上：斜角着舰区 / 中线虚线 / 弹射轨
         在甲板收窄处互相压叠，还有一截直接挂到船体外面（用户取证）。
         现在所有标线都画进 1024×4096 的程序贴图 carrierDeckTexture()，
         由 deckGeometry() 的 UV 贴在甲板顶面 —— 只出现在甲板多边形内，
         不再有任何凸出的模型，也不会和甲板 z-fighting。 */
      if (!M2.deckCvDS.map) {
        M2.deckCvDS.map = carrierDeckTexture(L, W);
        M2.deckCvDS.color.setHex(0xffffff);
        M2.deckCvDS.needsUpdate = true;
      }

      /* ---------------- 右舷舰岛（第 125 轮重做） ----------------
         每一层的底面 = 上一层的顶面（y0 连续）；taperGeo 顶面四周各收 0.6m，
         逐层 0.34m 高的深色檐口。所有附件（窗、相控阵、烟囱、卫通球、鞭天线）
         都从**所属那一层的斜面公式**取位置：不会再出现"改了层高、旧坐标
         忘了改"而悬空的窗带 / 相控阵 / 烟囱 / 鞭天线。 */
      const TIERS = [
        // [底宽, 底深, z 中心, 层高, 底高]
        [18.0, 80.0, -36.0, 6.0, 0.0],
        [16.8, 70.0, -39.0, 8.0, 6.0],
        [15.6, 60.0, -36.0, 10.0, 14.0],
        [14.0, 48.0, -33.0, 10.0, 24.0],
        [12.4, 36.0, -29.0, 8.0, 34.0],
        [9.6, 24.0, -25.0, 6.0, 42.0]
      ];
      const TP = 0.6;
      const tiers = TIERS.map(t => ({
        w: t[0], d: t[1], zc: t[2], h: t[3], y0: t[4], top: t[4] + t[3],
        wt: t[0] - TP, dt: t[1] - TP
      }));
      const halfWAt = (k, y) => {
        const t = tiers[k], u = U.clamp01((y - t.y0) / t.h);
        return (t.w + (t.wt - t.w) * u) * 0.5;
      };
      const frontZAt = (k, y) => {
        const t = tiers[k], u = U.clamp01((y - t.y0) / t.h);
        return t.zc - (t.d + (t.dt - t.d) * u) * 0.5;
      };
      const backZAt = (k, y) => {
        const t = tiers[k], u = U.clamp01((y - t.y0) / t.h);
        return t.zc + (t.d + (t.dt - t.d) * u) * 0.5;
      };
      for (let i = 0; i < tiers.length; i++) {
        const t = tiers[i];
        tag(add(taperGeo(t.w, t.wt, t.h, t.d, t.dt), M2.super, xIsl, DY + t.y0, t.zc), 'islTier' + i);
        tag(add(new THREE.BoxGeometry(t.wt + 0.5, 0.34, t.dt + 0.5), M2.dark,
          xIsl, DY + t.top - 0.17, t.zc), 'islLedge' + i);
      }

      /* 舰桥窗带（第 4 层，朝舰艏那一面）：深色窗框底 + 9 扇玻璃 */
      {
        const k = 4, y = 37.6;
        const zf = frontZAt(k, y);
        tag(add(new THREE.BoxGeometry(tiers[k].wt - 1.6, 2.2, 0.26), M2.dark,
          xIsl, DY + y, zf + 0.03), 'bridgeBand');
        const n = 9, span = 8.8;
        for (let i = 0; i < n; i++) {
          const wx = xIsl + (i - (n - 1) / 2) * (span / (n - 1));
          tag(add(new THREE.BoxGeometry(0.78, 1.28, 0.16), M2.glass,
            wx, DY + y, zf - 0.085), 'bridgeWin' + i);
        }
      }
      /* 舰桥右舷侧窗带（12 扇） */
      {
        const y = 38.2, xr = xIsl + halfWAt(4, y);
        for (let i = 0; i < 12; i++) {
          tag(add(new THREE.BoxGeometry(0.16, 1.0, 1.75), M2.glass,
            xr, DY + y, -29.0 + (i - 5.5) * 2.55), 'bridgeSideWin' + i);
        }
      }
      /* 第 2 / 3 层舷侧的小窗（少而小，读作舱室舷窗） */
      for (const spec of [[2, 20.5, 8, -36, 4.4], [3, 29.5, 7, -33, 4.2]]) {
        const k = spec[0], y = spec[1], n = spec[2], zc = spec[3], step = spec[4];
        const xr = xIsl + halfWAt(k, y);
        for (let i = 0; i < n; i++) {
          add(new THREE.BoxGeometry(0.14, 0.8, 1.3), M2.glass, xr, DY + y, zc + (i - (n - 1) / 2) * step);
        }
      }
      /* 四面相控阵（第 2 层四壁） */
      {
        const k = 2, y = 19.6;
        const hw = halfWAt(k, y), zf = frontZAt(k, y), zb = backZAt(k, y);
        for (const dz of [-17.5, 17.5]) {
          for (const sx of [-1, 1]) {
            tag(add(new THREE.BoxGeometry(0.5, 7.4, 7.4), M2.array,
              xIsl + sx * (hw - 0.05), DY + y, tiers[k].zc + dz), 'phasedArray');
          }
        }
        tag(add(new THREE.BoxGeometry(7.4, 7.4, 0.5), M2.array, xIsl, DY + y, zf + 0.05), 'phasedArrayF');
        tag(add(new THREE.BoxGeometry(7.4, 7.4, 0.5), M2.array, xIsl, DY + y, zb - 0.05), 'phasedArrayB');
      }
      /* 飞行控制室外挑舱（第 4 层朝甲板一侧：外挑 2.3m、内嵌 3.3m） */
      {
        const k = 4, y = 37.2;
        const xl = xIsl - halfWAt(k, y);
        const bx = xl + 0.5;
        tag(add(new THREE.BoxGeometry(5.6, 3.6, 14), M2.super, bx, DY + y, -27), 'flyCtrlBooth');
        tag(add(new THREE.BoxGeometry(5.7, 1.7, 0.18), M2.glass, bx, DY + y + 0.35, -34.05), 'flyCtrlGlassF');
        tag(add(new THREE.BoxGeometry(0.18, 1.5, 12.6), M2.glass, bx - 2.8, DY + y + 0.35, -27), 'flyCtrlGlassL');
        tag(add(new THREE.BoxGeometry(5.8, 0.34, 14.3), M2.dark, bx, DY + y + 1.65, -27), 'flyCtrlRoof');
      }
      /* 一体式综合桅杆（顶层屋顶 y = DY+48 起） */
      {
        const MZ = -25;
        tag(add(new THREE.CylinderGeometry(1.9, 3.6, 9, 8), M2.super, xIsl, DY + 52.5, MZ), 'mastBase');
        tag(add(new THREE.BoxGeometry(5.2, 2.4, 5.2), M2.super, xIsl, DY + 58.2, MZ), 'mastRadarRoom');
        tag(add(new THREE.CylinderGeometry(0.45, 0.9, 12, 8), M2.dark, xIsl, DY + 65.4, MZ), 'mastPole');
        tag(add(new THREE.BoxGeometry(9.6, 0.5, 1.2), M2.gun, xIsl, DY + 68.2, MZ), 'mastYard');
        for (const sx of [-1, 1]) {
          add(new THREE.BoxGeometry(0.32, 1.0, 0.32), M2.dark, xIsl + sx * 4.5, DY + 68.9, MZ);
        }
        const r1 = add(new THREE.BoxGeometry(8.4, 2.2, 0.3), M2.gun, xIsl, DY + 63.6, MZ + 0.55);
        r1.rotation.y = 0.35; r1.name = 'rotRadar';
        const r2 = add(new THREE.BoxGeometry(3.6, 1.0, 0.22), M2.gun, xIsl, DY + 66.2, MZ - 0.5);
        r2.rotation.y = -0.5; r2.name = 'rotRadar2';
        /* 顶层屋顶的鞭状天线 ×4（底面正好落在屋顶） */
        for (const d of [[-4.1, -9.6], [4.1, -9.6], [-4.1, 9.6], [4.1, 9.6]]) {
          const ant = add(new THREE.CylinderGeometry(0.045, 0.11, 9, 4), M2.dark,
            xIsl + d[0], DY + 48 + 4.5, MZ + d[1]);
          ant.rotation.z = -d[0] * 0.006;
          ant.name = 'whipAnt';
        }
        /* 卫通球 ×3（球底嵌入屋顶 0.18m，不是飘着的气球） */
        for (const d of [[-2.6, -8.4, 1.5], [2.6, -8.4, 1.35], [0, 9.2, 1.55]]) {
          tag(add(new THREE.SphereGeometry(d[2], 12, 8), M2.glowWhite,
            xIsl + d[0], DY + 48 + d[2] - 0.18, MZ + d[1]), 'satcom');
        }
        this._beacon = { x: xIsl, y: DY + 72.1, z: MZ };
      }
      /* 双烟囱：坐在第 0 层后段露出的屋顶（y=DY+6）上，贴着第 1 层后壁 */
      for (const f of [[-4.2, 9.4], [4.0, 10.2]]) {
        tag(add(taperGeo(5.0, 4.4, f[1], 6.4, 5.8), M2.dark, xIsl + f[0], DY + 6.0, -0.8), 'exhaust');
        add(new THREE.BoxGeometry(4.0, 0.26, 5.2), M2.super, xIsl + f[0], DY + 6.0 + f[1] + 0.08, -0.8);
      }
      add(new THREE.BoxGeometry(12.6, 1.6, 3.4), M2.super, xIsl, DY + 6.8, -2.4);
      /* 舰岛侧面的舷号「18」（第 1 层右舷墙 y=10 处） */
      {
        const cv = document.createElement('canvas');
        cv.width = 256; cv.height = 128;
        const g2 = cv.getContext('2d');
        g2.fillStyle = '#dfe6e6';
        g2.font = 'bold 108px "Noto Sans SC", sans-serif';
        g2.textAlign = 'center'; g2.textBaseline = 'middle';
        g2.fillText('18', 128, 68);
        const numTex = new THREE.CanvasTexture(cv);
        const numMat = new THREE.MeshBasicMaterial({ map: numTex, color: 0xc9d4d3, transparent: true, alphaTest: 0.12 });
        const y = 10.0, xr = xIsl + halfWAt(1, y);
        add(new THREE.BoxGeometry(0.22, 5.0, 10.0), M2.super, xr - 0.06, DY + y, -58).name = 'hullNumberBacking';
        const np = add(new THREE.PlaneGeometry(9.6, 4.8), numMat, xr + 0.13, DY + y, -58);
        np.rotation.y = Math.PI / 2;
        np.name = 'hullNumber18';
      }
      /* 小瞭望台：第 1 层屋顶靠后（底面 = 屋顶 DY+14） */
      {
        add(new THREE.CylinderGeometry(1.5, 1.8, 6, 8), M2.dark, xIsl + 7.0, DY + 17, -10).name = 'lookout';
        add(new THREE.SphereGeometry(1.9, 10, 8), M2.glass, xIsl + 7.0, DY + 21.0, -10).name = 'lookoutDome';
      }

      /* ---------------- 升降机 ---------------- */
      const liftR = add(new THREE.BoxGeometry(20, 1.2, 25), M2.deck, W * 0.50 - 10, DY - 0.15, -L * 0.235);
      const liftL = add(new THREE.BoxGeometry(20, 1.2, 25), M2.deck, -(W * 0.50 - 10), DY - 0.15, L * 0.275);
      liftR.name = 'liftR'; liftL.name = 'liftL';
      for (const o of [[liftR, 1], [liftL, -1]]) {
        add(new THREE.BoxGeometry(0.9, 0.16, 25), M2.glowWarm,
          o[0].position.x + o[1] * 9.8, DY + 0.48, o[0].position.z).name = 'liftTrim';
      }

      /* ---------------- 弹射位喷流挡板（JBD） ----------------
         两条弹射道只差 11m，旧挡板宽 14m → 两块板互相插进 3m。
         宽度收到 10.4m（板间留 0.6m 缝），铰链 / 加强筋同比收。 */
      for (const laneX of [-22, -11]) {
        const j = add(new THREE.BoxGeometry(10.4, 9.5, 1.0), M2.gun, laneX, DY + 4.4, L * 0.352);
        j.rotation.x = 0.42; j.name = 'jbd';
        add(new THREE.BoxGeometry(11.2, 0.5, 1.4), M2.dark, laneX, DY + 0.25, L * 0.352 + 1.4);
        for (const ox of [-3.2, 3.2]) {
          const rib = add(new THREE.BoxGeometry(0.5, 9.0, 1.3), M2.dark, laneX + ox, DY + 4.4, L * 0.352 - 0.1);
          rib.rotation.x = 0.42;
        }
      }

      /* ---------------- 舰艏 / 舰艉细节 ---------------- */
      const bulb = add(new THREE.SphereGeometry(this.beam * 0.14, 10, 8), hullMat || M2.hull, 0, -this.draft * 0.55, -L * 0.475);
      bulb.scale.set(1, 1.15, 2.4);
      /* 【第 125 轮】旧锚位 x=±beam*0.30=±15.6、z=−0.44L：该处舰体半宽只有 8 m，
         锚已经悬在舷外 7 m 的空中（360° 审计）。移到 z=−0.40L，半宽内 0.18*beam。 */
      for (const sx of [-1, 1]) {
        add(new THREE.BoxGeometry(1.6, 4.4, 1.6), M2.dark, sx * this.beam * 0.18, -this.draft * 0.25, -L * 0.40);
      }
      add(new THREE.BoxGeometry(W * 0.12, 0.5, 10), M2.super, 0, DY + 0.25, -L * 0.43);
      /* 舰艉回收网横杆：杆身移进甲板内（旧 z=0.487L 已越出舰艉边缘 0.3m），下加 3 根立柱 */
      add(new THREE.BoxGeometry(W * 0.72, 1.1, 1.1), M2.gun, 0, DY + 1.4, L * 0.482).name = 'sternBar';
      for (const sx of [-0.30, 0, 0.30]) {
        add(new THREE.BoxGeometry(1.2, 1.0, 1.2), M2.dark, sx * W, DY + 0.45, L * 0.482).name = 'sternBarPost';
      }
      /* 助降镜：补底座，箱体不再离甲板 0.7m 悬空 */
      const lensX = -W * 0.44, lensZ = L * 0.22;
      add(new THREE.BoxGeometry(4.4, 1.4, 3.0), M2.gun, lensX, DY + 1.6, lensZ).name = 'lens';
      add(new THREE.BoxGeometry(3.4, 1.0, 2.4), M2.dark, lensX, DY + 0.45, lensZ).name = 'lensPedestal';
      for (let i = 0; i < 3; i++) {
        add(new THREE.SphereGeometry(0.6, 6, 5), M2.glowWarm, lensX, DY + 2.6, lensZ - 2.0 + i * 2.0);
      }
      /* 甲板边缘灯（1 个 InstancedMesh） */
      addDeckEdgeLights(g, M2.glowWhite, W, L, DY);
    }

    /* 护航舰（护卫 / 驱逐 / 巡洋通用）
       【第 49 轮：建模重做】旧版只有"两个方盒 + 一根管子"，
       放大之后更像一块板砖。现在按真实水面舰的**可读特征**补齐：
         前部舰桥（两层塔 + 窗带）、桅杆 + 旋转雷达、双烟囱、
         后部机库、舷侧导弹发射箱、甲板舷墙、球鼻艏、舰艏锚。
       全部程序化几何，不引入贴图。 */
    _buildEscort(g, M2, hullMat) {
      const L = this.len, B = this.beam, D = this.deckY;
      const add = (geo, mat, x, y, z) => {
        const m = new THREE.Mesh(geo, mat);
        m.position.set(x, y, z);
        g.add(m);
        return m;
      };

      /* ---- 舰种差异：远看只看得见剪影，靠"塔高 + 烟囱数"分辨三型 ----
         ff 矮而紧凑、单烟囱；ddg 标准、双烟囱；cg 高塔、双烟囱 + 大阵面。 */
      const id = this.def.id;
      const kH = id === 'cg' ? 1.16 : (id === 'ff' ? 0.86 : 1.0);
      const nFn = id === 'ff' ? 1 : 2;
      const bz = -L * 0.115;

      /* 前部舰桥：三级锥台递减 + 外挑顶盖（每层都带收分，边缘才有高光） */
      add(taperGeo(B * 0.66, B * 0.60, 3.2 * kH, L * 0.170, L * 0.155), M2.super, 0, D, bz);
      add(taperGeo(B * 0.60, B * 0.52, 3.4 * kH, L * 0.155, L * 0.135), M2.super, 0, D + 3.2 * kH, bz - L * 0.004);
      add(taperGeo(B * 0.54, B * 0.46, 2.4 * kH, L * 0.135, L * 0.115), M2.super, 0, D + 6.6 * kH, bz - L * 0.008);
      /* 窗带（深色凹槽）与驾驶室顶盖（外挑 5%，投一条自阴影） */
      add(new THREE.BoxGeometry(B * 0.47, 0.9, L * 0.118), M2.dark, 0, D + 7.6 * kH, bz - L * 0.008);
      add(new THREE.BoxGeometry(B * 0.58, 0.35, L * 0.145), M2.gun, 0, D + 9.0 * kH, bz - L * 0.008);

      /* 桅杆：三脚桅（主柱 + 两根斜撑），比单根圆柱更像军舰 */
      add(new THREE.CylinderGeometry(0.32, 0.50, 9.5 * kH, 6), M2.dark, 0, D + 13.8 * kH, bz - L * 0.020);
      for (const sx of [-1, 1]) {
        const leg = add(new THREE.CylinderGeometry(0.16, 0.22, 6.4 * kH, 5), M2.dark,
          sx * B * 0.14, D + 12.6 * kH, bz - L * 0.006);
        leg.rotation.z = sx * 0.20;
      }
      /* 主雷达：一块后倾的搜索阵面（旧版两块对折的板从正面看像一块黑雨棚） */
      const arr = add(new THREE.BoxGeometry(B * 0.34, 2.2 * kH, 0.34), M2.gun,
        0, D + 17.8 * kH, bz - L * 0.026);
      arr.rotation.x = 0.26;
      add(new THREE.BoxGeometry(B * 0.34, 0.22, 0.22), M2.gun, 0, D + 19.2 * kH, bz - L * 0.020);

      /* ---- 舰桥窗格（第 117 轮）：原来只一条黑带，现在一扇扇玻璃 ---- */
      {
        const wy = D + 7.75 * kH;
        const wl = L * 0.112, wb = B * 0.44;
        const n = 7;
        for (let i = 0; i < n; i++) {
          const wx = (i / (n - 1) - 0.5) * wb;
          const win = add(new THREE.BoxGeometry(wb / n * 0.62, 0.62, 0.12), M2.glass,
            wx, wy, bz - L * 0.008 - wl * 0.5);
          win.rotation.x = -0.12;
        }
      }
      /* 鞭状天线 ×3 + 横桁（越细越像真船，别太粗） */
      for (const dx of [-B * 0.06, 0, B * 0.055]) {
        add(new THREE.CylinderGeometry(0.05, 0.09, 6.2 * kH, 4), M2.dark,
          dx, D + 20.5 * kH, bz - L * 0.020);
      }
      add(new THREE.BoxGeometry(B * 0.30, 0.14, 0.14), M2.dark,
        0, D + 18.9 * kH, bz - L * 0.022);
      /* 舰桥两侧的信号旗箱（两个小方块） */
      for (const sx of [-1, 1]) {
        add(new THREE.BoxGeometry(0.5, 0.9, 1.6), M2.gun,
          sx * B * 0.24, D + 8.2 * kH, bz + L * 0.055);
      }

      /* 后部机库（同样带收分）+ 机库顶深色檐口 */
      add(taperGeo(B * 0.56, B * 0.52, 4.6 * kH, L * 0.120, L * 0.110), M2.super, 0, D, L * 0.185);
      add(new THREE.BoxGeometry(B * 0.50, 0.30, L * 0.115), M2.dark, 0, D + 4.6 * kH, L * 0.185);

      /* 烟囱：锥台 + 后倾 6° + 上沿外翻的烟囱帽 */
      for (let i = 0; i < nFn; i++) {
        const fz = L * (0.015 + i * 0.052);
        const fn = add(taperGeo(B * 0.26, B * 0.22, 6.2 * kH, L * 0.045, L * 0.036),
          M2.dark, 0, D + 3.4 * kH, fz);
        fn.rotation.x = 0.10;
        add(new THREE.BoxGeometry(B * 0.24, 0.28, L * 0.038), M2.gun, 0, D + 9.5 * kH, fz + 0.3);
      }
      /* 舷侧导弹发射箱（VLS 在甲板前部，这里是舷侧的箱式发射器） */
      add(new THREE.BoxGeometry(B * 0.30, 2.2, L * 0.07), M2.gun,
        B * 0.36, D + 1.6, L * 0.10);
      /* 甲板舷墙（两舷都要）。⚠ 长度必须落在"舷侧还是直的"那一段：
         甲板改成尖艏之后，z 超过 −0.26L 处舰宽迅速收窄，长直舷墙会悬在船外。 */
      for (const sx of [-1, 1]) {
        add(new THREE.BoxGeometry(0.6, 1.1, L * 0.62), M2.gun, sx * B * 0.45, D + 0.75, L * 0.11);
      }
      /* ---- 【第 51 轮】细节补齐：让它更像一艘真船而不是"几块板" ---- */
      /* 舰艏防浪板（V 形挡浪墙，锚机后面那道矮墙） */
      for (const sx of [-1, 1]) {
        const bw = add(new THREE.BoxGeometry(B * 0.030, 1.5, L * 0.10),
          M2.super, sx * B * 0.16, D + 0.75, -L * 0.335);
        bw.rotation.y = -sx * 0.42;
      }
      /* 甲板栏杆（两舷各一道细长条 + 立柱；同舷墙一样只走直舷段） */
      for (const sx of [-1, 1]) {
        add(new THREE.BoxGeometry(0.16, 0.10, L * 0.56), M2.gun,
          sx * B * 0.455, D + 1.75, L * 0.10);
        for (let i = 0; i < 6; i++) {
          add(new THREE.BoxGeometry(0.14, 0.95, 0.14), M2.gun,
            sx * B * 0.455, D + 1.30, L * (-0.15 + i * 0.10));
        }
      }
      /* 舷侧救生筏（圆筒，两侧各两个） */
      for (const sx of [-1, 1]) {
        for (let i = 0; i < 2; i++) {
          const raft = new THREE.Mesh(
            new THREE.CylinderGeometry(0.9, 0.9, 2.4, 8), M2.glowWarm);
          raft.rotation.x = Math.PI / 2;
          raft.position.set(sx * B * 0.50, D + 2.4, L * (-0.02 + i * 0.07));
          g.add(raft);
        }
      }
      /* 后甲板吊车（一根柱 + 吊臂） */
      add(new THREE.CylinderGeometry(0.5, 0.6, 4.2, 6), M2.dark,
        0, D + 2.1, L * 0.30);
      const arm = add(new THREE.BoxGeometry(0.5, 0.4, 6.5), M2.gun,
        0, D + 4.0, L * 0.30 - 2.4);
      arm.rotation.x = -0.28;
      /* 球鼻艏 */
      const bulb = add(new THREE.SphereGeometry(B * 0.20, 10, 8),
        hullMat || M2.hull, 0, -this.draft * 0.55, -L * 0.47);
      bulb.scale.set(1, 1.1, 2.2);
      /* 舰艏锚 */
      for (const sx of [-1, 1]) {
        add(new THREE.BoxGeometry(1.0, 2.6, 1.0), M2.dark,
          sx * B * 0.30, -this.draft * 0.25, -L * 0.43);
      }
    }

    /* 航母：甲板标线 + 右舷舰岛 + 舷侧升降机 —— 细节比护航舰多一档
       【第 47 轮：重做】
         旧版只有"一个方盒当舰岛 + 两根白线当跑道"，俯冲下去就是一块
         带盒子的平板。这一版按真实核动力航母的**可读特征**补齐：
           · 斜角甲板（左舷斜出 8.6°）+ 两条弹射轨道 + 中线虚线
           · 三条拦阻索 + 着舰区边线，能看出"飞机从哪落"
           · 右舷多层舰岛：塔身 / 舰桥窗带 / 相控阵板 / 桅杆 / 旋转雷达 / 双烟囱
           · 两部舷侧升降机、外飘甲板下的箱体、球鼻艏、锚
         构件全部是程序化几何，不引入任何贴图。 */
    /* ---------------------------------------------------- 局部 ↔ 世界 */
    toWorldXZ(lx, lz, out) {
      const c = Math.cos(this.heading), s = Math.sin(this.heading);
      out.x = this.x + lx * c + lz * s;
      out.z = this.z - lx * s + lz * c;
      return out;
    }
    toLocalXZ(wx, wz, out) {
      const c = Math.cos(this.heading), s = Math.sin(this.heading);
      const dx = wx - this.x, dz = wz - this.z;
      out.x = dx * c - dz * s;
      out.z = dx * s + dz * c;
      return out;
    }

    /* -------------------------------------------------------- 命中 */
    hitTest(wx, wy, wz) {
      if (!this.alive || this.sinking) return null;
      const l = this.toLocalXZ(wx, wz, _w);

      /* ⚠⚠ 【第 50 轮】炮塔判定必须排在"舰体半宽"早退**之前**：
         航母的炮塔搬进舷侧武器舱后，|x| ≈ 45.5 已经在甲板半宽（42.1）
         之外 —— 先判半宽的话，玩家怎么打都打不到那四座炮，
         "拆炮塔"这条核心循环会直接失效。 */
      const RR = CFG.sea.turret.radius;
      for (let i = 0; i < this.turrets.length; i++) {
        const t = this.turrets[i];
        if (!t.alive) continue;
        const dx = l.x - t.x, dz = l.z - t.z, dy = wy - (this.y + t.y);
        if (dx * dx + dz * dz + dy * dy <= RR * RR) return { turret: t };
      }

      /* 宽度用 halfW（航母是外飘甲板的半宽），否则打到甲板边上会被判脱靶 */
      if (Math.abs(l.x) > this.halfW) return null;
      if (l.z < -this.len * 0.54 || l.z > this.len * 0.54) return null;
      if (wy < -this.draft - 1 || wy > this.topY) return null;
      return { turret: null };
    }

    hitTurret(t, dmg, owner) {
      if (!t.alive) return false;
      this.hurtAt = AC.Game ? AC.Game.time : 0;
      t.hp -= dmg;
      if (t.hp > 0) return false;
      t.alive = false;
      t.hp = 0;
      /* 【第 52 轮】拆炮塔是这一关的核心动作（拆掉 = 友机才打得进去），
         值得一次单独奖励。只有玩家拆的才算。 */
      if (owner === 'player') Sea.award((CFG.sea.score || {}).turretKill || 60, '炮塔');
      t.repairAt = (AC.Game ? AC.Game.time : 0) + CFG.sea.turret.repairTime;
      t.g.visible = false;
      this.toWorldXZ(t.x, t.z, _w2);
      AC.Effects.explosion({ x: _w2.x, y: this.y + t.y, z: _w2.z }, 1.3, { warm: 1.0 });
      if (AC.Audio) AC.Audio.explosion(0.7, this._distToPlayer());
      return true;
    }

    _repairTurret(t) {
      t.alive = true;
      t.hp = t.maxHp;
      t.repairAt = 0;
      t.cool = 1.2;
      t.g.visible = true;
      if (AC.Audio) AC.Audio.relayCheck(0);
    }

    /* owner：伤害归属（'player' | 'ally' | 'enemy'）。
       【第 52 轮】对海参与排行榜后，舰体伤害要能算到玩家头上 ——
       所以每次结算都要知道"这一发是谁打的"。缺省 null = 不计分。 */
    damageHull(dmg, wx, wy, wz, owner) {
      if (!this.alive || this.sinking) return false;
      const eff = Math.min(dmg, Math.max(0, this.hp));   // 溢出伤害不算分
      this.hp -= dmg;
      this.hurtAt = AC.Game ? AC.Game.time : 0;
      if (owner === 'player' && eff > 0) {
        Sea.award(eff * ((CFG.sea.score || {}).damagePerHp || 0.10));
      }
      const p = { x: wx, y: wy, z: wz };
      if (dmg >= 20) AC.Effects.explosion(p, 2.0, { warm: 1.0 });
      else AC.Effects.hitSpark(p, 0, 1, 0, 1.0, 0.86, 0.55, 4);
      /* 我方航母被命中：整屏薄红 + 6 秒一次的战报。
         这是"我正在输"的唯一实时反馈 —— 没有它，玩家要到结算
         才知道自己的母舰什么时候被打没的。 */
      if (this.isAlly && this.isCarrier && dmg >= 8 && AC.HUD) {
        AC.HUD.carrierHit = Math.min(1, (AC.HUD.carrierHit || 0) + 0.55);
        const now = AC.Game ? AC.Game.time : 0;
        if (now - (this._warnAt || -99) > 6 && AC.Game) {
          this._warnAt = now;
          AC.Game.toast('航母被命中',
            '剩余 ' + Math.round(100 * this.hp / this.maxHp) + '%  去拦反舰导弹',
            1500, 'warn');
        }
      }
      if (this.hp <= 0) {
        this.hp = 0;
        this._beginSink(wx, wy, wz, owner);
        return true;
      }
      return false;
    }

    _distToPlayer() {
      const P = AC.Player;
      if (!P) return 9999;
      const dx = P.pos.x - this.x, dz = P.pos.z - this.z;
      return Math.sqrt(dx * dx + dz * dz);
    }

    /* 这艘舰还剩几座**在工作的**近防炮（防空压制进度）。
       友机优先打"防空已被拆掉"的舰 —— 玩家的拆炮塔动作因此会被友机
       利用，形成"你开路、僚机跟进"的配合感，而不是各打各的。 */
    ciwsLeft() {
      let n = 0;
      for (let i = 0; i < this.turrets.length; i++) {
        const t = this.turrets[i];
        if (t.kind === 'ciws' && t.alive) n++;
      }
      return n;
    }

    _beginSink(wx, wy, wz, owner) {
      this.sinking = true;
      this.sunkBy = owner || null;
      this.sinkT = 0;
      for (let i = 0; i < this.turrets.length; i++) {
        this.turrets[i].alive = false;
        this.turrets[i].g.visible = false;
      }
      AC.Effects.explosion({ x: wx, y: wy, z: wz }, 3.0, { warm: 1.0 });
      AC.Effects.ring({ x: this.x, y: 1, z: this.z }, 20, 260, 0.9, 0.5);
      AC.Effects.splash({ x: this.x, y: 0, z: this.z }, 2.4);
      if (AC.Audio) {
        AC.Audio.explosion(2.6, this._distToPlayer());
        AC.Audio.relayCheck(0);
      }
      if (AC.Sea) AC.Sea.onShipDown(this);
    }

    _sinkStep(dt) {
      this.sinkT += dt;
      const k = U.clamp01(this.sinkT / this.sinkDur);
      this.group.rotation.z = this.rollDir * 0.92 * U.smoothstep(0.05, 0.75, k);
      this.group.position.y = -k * k * (this.deckY + 22);
      this._smokeT -= dt;
      if (this._smokeT <= 0) {
        this._smokeT = 0.22;
        _v.set(U.rand(-this.beam * 0.4, this.beam * 0.4), this.deckY - k * 8,
          U.rand(-this.len * 0.4, this.len * 0.4));
        this.toWorldXZ(_v.x, _v.z, _w);
        AC.Effects.damageSmoke({ x: _w.x, y: Math.max(2, this.y + _v.y), z: _w.z }, 1);
      }
      /* 沉没过程中的二次爆炸：弹药库/燃油一路殉爆，
         直到最后完全没入海面 —— 比"整艘舰慢慢沉下去"更像被打沉的船。 */
      if (k < 0.92 && Math.random() < dt * 3.2) {
        _v.set(U.rand(-this.beam * 0.42, this.beam * 0.42),
          this.deckY * U.rand(0.15, 0.95), U.rand(-this.len * 0.45, this.len * 0.45));
        this.toWorldXZ(_v.x, _v.z, _w);
        AC.Effects.explosion(
          { x: _w.x, y: Math.max(3, this.y + _v.y), z: _w.z },
          U.rand(1.1, 2.2), { warm: 1.0 });
        if (AC.Audio && Math.random() < 0.5) {
          AC.Audio.explosion(1.4, this._distToPlayer());
        }
      }
      if (k >= 1) {
        this.sinking = false;
        this.sunk = true;
        this.alive = false;
        this.group.visible = false;
      }
    }

    update(dt) {
      if (this.sunk) return;
      if (this.sinking) {
        this._sinkStep(dt);
        this.group.position.x = this.x;
        this.group.position.z = this.z;
        return;
      }

      /* 受创减速：血量越低航速越慢（最低 45%）。
         一是视觉上"这艘被打瘸了"，二是残舰更容易被追上补刀。
         ⚠ 必须把 vz 一起改 —— 导弹提前量读的是 target.vz，
           只改位置不改 vz 会让所有来袭导弹统一偏后。 */
      const hpK = 0.45 + 0.55 * U.clamp01(this.hp / this.maxHp);
      this.speed = CFG.sea.fleet.speed * hpK;
      this.vz = -this.speed;
      this.z += this.vz * dt;
      this.group.position.set(this.x, this.y, this.z);
      this.group.rotation.z = Math.sin((AC.Game ? AC.Game.time : 0) * 0.6 + this.x) * 0.012;

      this._updateTurrets(dt);
      this._updateVls(dt);
      this._updateAdm(dt);
      this._updateRegen(dt);
      this._updateSmoke(dt);
      this._updateWake(dt);
    }

    /* 舰体呼吸回血：慢、且必须"脱离挨打"才启动 —— 打一半跑掉不会白打，
       但也没快到能顶着火力回满。 */
    _updateRegen(dt) {
      if (this.hp >= this.maxHp) return;
      const R = CFG.sea.shipRegen || { delay: 8 };
      const now = AC.Game ? AC.Game.time : 0;
      if (now - this.hurtAt < R.delay) return;
      this.hp = Math.min(this.maxHp, this.hp + this.maxHp * this.regenFrac * dt);
    }

    _updateSmoke(dt) {
      const frac = this.hp / this.maxHp;
      if (frac > 0.62) return;
      this._smokeT -= dt;
      if (this._smokeT > 0) return;
      this._smokeT = U.lerp(0.16, 0.5, frac);
      _v.set(U.rand(-this.beam * 0.3, this.beam * 0.3), this.deckY + U.rand(0, 8),
        U.rand(-this.len * 0.3, this.len * 0.3));
      this.toWorldXZ(_v.x, _v.z, _w);
      AC.Effects.damageSmoke({ x: _w.x, y: _v.y, z: _w.z }, frac < 0.3 ? 1.6 : 1.0);
    }

    _updateWake(dt) {
      if (this._distToPlayer() > 2400) return;
      this._wakeT -= dt;
      if (this._wakeT > 0) return;
      this._wakeT = 0.14;
      this.toWorldXZ(0, this.len * 0.46, _w);
      AC.Effects.wake(_w.x, 0, _w.z, 9);
      this.toWorldXZ(0, -this.len * 0.44, _w);
      AC.Effects.wake(_w.x, 0, _w.z, 5);
    }

    /* ------------------------------------------------------ 武器 */
    /* 敌对目标表：友舰打"敌机 + 敌舰"，敌舰打"玩家 + 友机 + 我舰" */
    _foes() {
      const S = AC.Sea;
      if (!S) return null;
      return this.isAlly ? S.allyTargets : S.enemyTargets;
    }

    _updateTurrets(dt) {
      const G = AC.Game;
      const now = G ? G.time : 0;
      const aa = CFG.sea.aa;
      const cand = this._foes();

      for (let i = 0; i < this.turrets.length; i++) {
        const t = this.turrets[i];
        if (!t.alive) {
          if (t.repairAt && now >= t.repairAt) this._repairTurret(t);
          continue;
        }
        if (t.kind === 'ciws') { this._updateCiws(t, dt, cand); continue; }
        if (!cand || !cand.length) { t.burstLeft = 0; continue; }

        let tgt = null, best = aa.range * aa.range;
        for (let k = 0; k < cand.length; k++) {
          const e = cand[k];
          if (!e || !e.alive || e.isShip) continue;   // 主炮只打飞机
          const ex = e.pos ? e.pos.x : e.x;
          const ez = e.pos ? e.pos.z : e.z;
          /* 【第 50 轮】防区外不算目标 —— 舷侧的炮不朝另一舷开火 */
          if (!this._arcIn(t.arc, this._localBearing(ex, ez, t.x, t.z))) continue;
          const dx = ex - this.x, dz = ez - this.z;
          const d2 = dx * dx + dz * dz;
          if (d2 < best) { best = d2; tgt = e; }
        }
        if (!tgt) { t.burstLeft = 0; continue; }

        this.toWorldXZ(t.x, t.z, _w);
        const tx = tgt.pos ? tgt.pos.x : tgt.x;
        const tz = tgt.pos ? tgt.pos.z : tgt.z;
        /* 有限位的转向：方位先夹进防区，再用最短路径插值 */
        const phi = this._arcClamp(t.arc, this._localBearing(tx, tz, t.x, t.z));
        t.g.rotation.y = this._dampYaw(t.g.rotation.y, -(phi + this.heading), 0.25, dt);

        if (t.burstLeft > 0) {
          t.burstT -= dt;
          if (t.burstT <= 0) {
            t.burstT = aa.burstGap;
            t.burstLeft--;
            this._fireAt(t, tgt);
          }
          continue;
        }
        t.cool -= dt;
        if (t.cool <= 0) {
          t.cool = U.rand(aa.cooldownMin, aa.cooldownMax);
          t.burstLeft = aa.burst;
          t.burstT = 0;
        }
      }
    }

    /* 舰炮开火（第 51 轮：近炸引信炮弹）。
       流程：按弹速迭代解拦截点 → 减去引信提前量 → 炮弹飞过去 → 到点炸开。
       命中判定**不是概率**：炮弹必须真的飞到目标附近（引信半径）才引爆。 */
    _fireAt(t, tgt) {
      const aa = CFG.sea.aa;
      this.toWorldXZ(t.x, t.z, _w);
      const ox = _w.x, oy = this.y + t.y, oz = _w.z;
      const tx = tgt.pos ? tgt.pos.x : tgt.x;
      const ty = tgt.pos ? tgt.pos.y : tgt.y;
      const tz = tgt.pos ? tgt.pos.z : tgt.z;
      const tvx = (tgt.vx || 0), tvy = (tgt.vy || 0), tvz = (tgt.vz || 0);

      /* 拦截点：迭代两次（第一次用距离/弹速当飞行时间，第二次用真实距离） */
      let tgo = Math.sqrt(
        (tx - ox) * (tx - ox) + (ty - oy) * (ty - oy) + (tz - oz) * (tz - oz)) / aa.speed;
      let ax = tx, ay = ty, az = tz;
      for (let it = 0; it < 2; it++) {
        ax = tx + tvx * tgo;
        ay = ty + tvy * tgo;
        az = tz + tvz * tgo;
        const ddx = ax - ox, ddy = ay - oy, ddz = az - oz;
        tgo = Math.sqrt(ddx * ddx + ddy * ddy + ddz * ddz) / aa.speed;
      }
      /* 引信提前量：宁可早炸也别直接穿过（真实近炸引信就是这样） */
      const ttl = Math.max(0.20, tgo - (aa.fuseSlack || 0.15));

      const sp = U.rad(aa.spread);
      _v.set(ax - ox, ay - oy, az - oz).normalize();
      _v.x += U.rand(-sp, sp);
      _v.y += U.rand(-sp, sp);
      _v.z += U.rand(-sp, sp);
      _v.normalize();

      Shell.fire({
        x: ox, y: oy, z: oz,
        vx: _v.x * aa.speed, vy: _v.y * aa.speed, vz: _v.z * aa.speed,
        ttl: ttl, dmg: aa.damage, r: aa.burstRadius || 60,
        ally: this.isAlly
      });
      /* 炮口闪光（炮塔位置的一次小火花，不是玩家机头那种） */
      AC.Effects.hitSpark({ x: ox, y: oy, z: oz }, _v.x, _v.y, _v.z, 1.0, 0.78, 0.42, 2);
      if (AC.Audio) AC.Audio.enemyGun(ttl * aa.speed, 0.30);
    }

    /* 近防炮：高射速、长射程、低伤害。
    /* 近防炮：高射速、长射程、低伤害。
       【第 51 轮】三处重做（用户要求）：
         1) 索敌按**威胁等级**：冲本舰来的导弹 > 冲友舰来的导弹 > 逼近的战机；
         2) 打**提前量**（按弹速迭代解拦截点），不再直瞄当前位置；
         3) 命中改成**真实碰撞** —— 每轮只有一发是"真子弹"（挂着目标），
            曳光在几何上真的碰到目标才算拦截；打偏就是打偏。
        炮塔转速也刻意放慢（tau 0.55）：转不过来 = 可以用机动甩掉火力。 */
    _updateCiws(t, dt, cand) {
      const C = CFG.sea.ciws;
      const ms = AC.Projectiles.missiles;
      this.toWorldXZ(t.x, t.z, _w);
      const ox = _w.x, oy = this.y + t.y, oz = _w.z;
      const myX = this.x, myZ = this.z;

      let bTgt = null, bKind = 0, bScore = -1e9;

      /* ---- 导弹：越"冲我来"越优先 ---- */
      for (let i = 0; i < ms.length; i++) {
        const m = ms[i];
        if (!m.active || m.armed > 0) continue;
        const hostile = this.isAlly ? (m.owner === 'enemy') : (m.owner !== 'enemy');
        if (!hostile) continue;
        const dx = m.x - ox, dy = m.y - oy, dz = m.z - oz;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 > C.range * C.range) continue;
        if (!this._arcIn(t.arc, this._localBearing(m.x, m.z, t.x, t.z))) continue;
        const d = Math.sqrt(d2);
        let sc = 40000 - d;
        if (m.target === this) sc += 40000;                    // 冲本舰
        else if (m.target && m.target.isShip &&
          m.target.isAlly === this.isAlly) sc += 18000;        // 冲友舰
        if (sc > bScore) { bScore = sc; bTgt = m; bKind = 1; }
      }

      /* ---- 飞机：距离 + 接近率 ---- */
      if (cand) {
        for (let i = 0; i < cand.length; i++) {
          const e = cand[i];
          if (!e || !e.alive || e.isShip) continue;
          const ex = e.pos ? e.pos.x : e.x;
          const ey = e.pos ? e.pos.y : e.y;
          const ez = e.pos ? e.pos.z : e.z;
          if (!this._arcIn(t.arc, this._localBearing(ex, ez, t.x, t.z))) continue;
          const dx = ex - ox, dy = ey - oy, dz = ez - oz;
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 > C.range * C.range) continue;
          const d = Math.sqrt(d2) || 1;
          const closing = U.clamp(
            -((e.vx || 0) * (ex - myX) + (e.vz || 0) * (ez - myZ)) / d, -400, 400);
          const sc = 10000 - d + closing * 14;
          if (sc > bScore) { bScore = sc; bTgt = e; bKind = 2; }
        }
      }

      if (!bTgt) return;

      const tx = bTgt.x, ty = bTgt.y, tz = bTgt.z;
      const dx = tx - ox, dy = ty - oy, dz = tz - oz;
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;

      /* ---- 炮塔转向：限位 + 刻意放慢 ---- */
      const phi = this._arcClamp(t.arc, this._localBearing(tx, tz, t.x, t.z));
      t.g.rotation.y = this._dampYaw(t.g.rotation.y, -(phi + this.heading), 0.55, dt);

      t.cool -= dt;
      if (t.cool > 0) return;
      t.cool = C.cooldown;

      /* ---- 提前量：按弹速迭代解拦截点 ----
         直接瞄当前位置，弹丸飞 2 km 要 1.1 s，目标早跑了 700 m。 */
      const vx0 = bTgt.vx || 0, vy0 = bTgt.vy || 0, vz0 = bTgt.vz || 0;
      let tgo = dist / C.tracerSpeed;
      let ax = tx, ay = ty, az = tz;
      for (let it = 0; it < 2; it++) {
        ax = tx + vx0 * tgo;
        ay = ty + vy0 * tgo;
        az = tz + vz0 * tgo;
        const ddx = ax - ox, ddy = ay - oy, ddz = az - oz;
        tgo = Math.sqrt(ddx * ddx + ddy * ddy + ddz * ddz) / C.tracerSpeed;
      }
      let adx = ax - ox, ady = ay - oy, adz = az - oz;
      const al = Math.sqrt(adx * adx + ady * ady + adz * adz) || 1;
      adx /= al; ady /= al; adz /= al;

      const sp = U.rad(C.spread);
      const bias = t.bias;
      const minEl = Math.sin(U.rad(C.minElevation || 4));
      const ce = Math.sqrt(Math.max(0.0001, 1 - minEl * minEl));
      const tint = this.isAlly ? TRACER_ALLY : TRACER_ENEMY;
      const own = this.isAlly ? 1 : -1;
      for (let k = 0; k < C.tracers; k++) {
        _v.set(adx, ady, adz);
        _v.x += bias.x + U.rand(-sp, sp);
        _v.y += bias.y + U.rand(-sp, sp) * 0.7;
        _v.z += U.rand(-sp, sp);
        _v.normalize();
        if (_v.y < minEl) {
          /* 保持水平方位，把仰角顶到最低射角 */
          const hl = Math.sqrt(_v.x * _v.x + _v.z * _v.z) || 1;
          _v.x = (_v.x / hl) * ce;
          _v.z = (_v.z / hl) * ce;
          _v.y = minEl;
        }
        /* 每轮只有 k=0 这一发是**真子弹**（挂目标、能命中）；
           其余纯装饰 —— "一串珠子"里只有一发在算弹道。 */
        Tracer.fire(ox, oy, oz, _v.x, _v.y, _v.z, C.tracerSpeed, C.tracerLife, tint,
          k === 0 ? { vs: bTgt, kind: bKind, dmg: C.damage, own: own } : null);
      }
      if (AC.Audio) AC.Audio.ciws(dist);
    }

    /* 垂发：舰对舰为主；发射后先垂直上升，1 秒后制导接管 */
    _updateVls(dt) {
      const V = CFG.sea.vls;
      if (!(this.def.vls > 0)) return;

      if (this.vlsSalvo > 0) {
        this.vlsGap -= dt;
        if (this.vlsGap <= 0) {
          this.vlsGap = V.salvoGap;
          this.vlsSalvo--;
          this._launchVls();
        }
        return;
      }

      this.vlsCool -= dt;
      if (this.vlsCool > 0) return;

      const tgt = this._pickVlsTarget();
      if (!tgt) { this.vlsCool = 3; return; }
      this.vlsTarget = tgt;
      this.vlsCool = V.cooldown * U.rand(0.85, 1.2);
      this.vlsSalvo = V.salvo;
      this.vlsGap = 0;
    }

    _pickVlsTarget() {
      const V = CFG.sea.vls;
      const S = AC.Sea;
      if (!S) return null;
      const foes = this.isAlly ? S.enemyShips : S.allyShips;
      /* 【第 48 轮】一部分垂发专门照顾对面的航母。
         都打"最近的那艘"时，航母永远在最后排、永远安全，
         玩家也就永远没有"我正在失去什么"的紧迫感。 */
      if (Math.random() < (V.carrierBias || 0)) {
        for (let i = 0; i < foes.length; i++) {
          const s = foes[i];
          if (s.isCarrier && s.alive && !s.sinking) {
            const dx = s.x - this.x, dz = s.z - this.z;
            if (dx * dx + dz * dz < V.range * V.range) return s;
          }
        }
      }
      let best = null, bd = V.range * V.range;
      for (let i = 0; i < foes.length; i++) {
        const s = foes[i];
        if (!s.alive || s.sinking) continue;
        const dx = s.x - this.x, dz = s.z - this.z;
        const d2 = dx * dx + dz * dz;
        if (d2 < bd) { bd = d2; best = s; }
      }
      /* 少量概率顺手打一架飞机（让垂发不只是"舰对舰"）。
         【第 47 轮】0.30 → 0.12 且限制在 6 km 内：
         垂发射程拉到 12.5 km 之后，远端目标交给它打飞机就是
         十几秒后在半路上自毁 —— 画面上只是白飞一条弹道。 */
      if (Math.random() < 0.12) {
        const cand = this.isAlly ? S.allyTargets : S.enemyTargets;
        const rr = Math.min(V.range, 6000);
        for (let i = 0; i < cand.length; i++) {
          const e = cand[i];
          if (!e || !e.alive || e.isShip) continue;
          const dx = e.x - this.x, dz = e.z - this.z;
          if (dx * dx + dz * dz < rr * rr) { best = e; break; }
        }
      }
      return best;
    }

    _launchVls() {
      const V = CFG.sea.vls;
      const tgt = this.vlsTarget;
      if (!tgt || !tgt.alive) return;
      /* 发射井在舰艏（非航母舰船的 VLS 就在前甲板，见 buildVlsMesh） */
      this.toWorldXZ(U.rand(-3, 3), -this.len * 0.30, _w);
      const x = _w.x, y = this.deckY + 1.4, z = _w.z;

      /* 打多高：随机 —— 齐射时高度参差，屏幕上才有"高低错落"的弹道 */
      const apexMin = V.apexMin || 800, apexMax = V.apexMax || 4200;
      const apex = U.rand(apexMin, apexMax);
      const kAlt = U.clamp01((apex - apexMin) / Math.max(1, apexMax - apexMin));
      /* 高度换速度：越高的弹末端越快 */
      const termSpeed = U.lerp(V.terminalMin || 660, V.terminalMax || 1150, kAlt);

      /* 出筒方向：**严格垂直**，只带一点点侧偏（免得看起来像一根柱子） */
      const yaw0 = Math.atan2(tgt.x - x, tgt.z - z) + U.rand(-0.5, 0.5);
      const tilt = 0.055;

      AC.Projectiles.launchMissile({
        owner: this.isAlly ? 'ally' : 'enemy',
        x: x, y: y, z: z,
        dx: Math.sin(yaw0) * tilt, dy: 1, dz: Math.cos(yaw0) * tilt,
        speed: V.boostSpeed || 250,
        life: V.life,
        damage: V.damage,
        target: tgt,
        armDelay: V.armDelay,
        spec: {
          turnRate: V.turnRate, maxSpeed: termSpeed, accel: V.accel,
          proximity: V.proximity, blastRadius: V.blastRadius, damage: V.damage,
          weave: { amp: V.weaveAmp || 0, period: V.weavePeriod || 7.5 }
        },
        /* 分段弹道剖面（08-projectiles 里按 phase 推进） */
        profile: {
          apex: apex,
          boostSpeed: V.boostSpeed || 250,
          boostAccel: V.boostAccel || 260,
          boostMaxT: V.boostMaxT || 3.8,
          cruiseSpeed: V.cruiseSpeed || 540,
          arcTurnRate: V.arcTurnRate || 22,
          turnMaxT: V.turnMaxT || 6.5,
          terminalDist: V.terminalDist || 2800,
          terminalSpeed: termSpeed,
          terminalAccel: V.terminalAccel || 950
        }
      });
      /* 出筒：井口燃气 + 冲击环（垂直发射的"签名"是一大团白烟） */
      AC.Effects.damageSmoke({ x: x, y: y, z: z }, 1.1);
      AC.Effects.ring({ x: x, y: y + 2, z: z }, 6, 34, 0.6, 0.45);
      /* ⚠ 垂发出筒音效仍按第 49 轮的要求**关闭**（用户没让开回来）。 */
    }

    /* ---- 反导导弹（ADM）：拦截射向本舰的敌方导弹 ----
       数量少、冷却长（7 s），所以是"关键时刻救一下"而不是万能防护。
       判定只看"目标是不是我" —— 敌机的空射反舰弹与对面舰的垂发弹都算。 */
    _updateAdm(dt) {
      const A = CFG.sea.adm;
      if (!this.admUnits || !this.alive || this.sinking) return;
      this.admCool = (this.admCool || 0) - dt;
      if (this.admSalvo > 0) {
        this.admGap -= dt;
        if (this.admGap <= 0) {
          this.admGap = A.salvoGap;
          this.admSalvo--;
          if (this.admTarget) this._launchAdm(this.admTarget);
        }
        return;
      }
      if (this.admCool > 0) return;

      const ms = AC.Projectiles ? AC.Projectiles.missiles : null;
      if (!ms) return;
      let best = null, bd = A.range * A.range;
      for (let i = 0; i < ms.length; i++) {
        const m = ms[i];
        if (!m.active || m.owner !== 'enemy' || m.isAdm) continue;
        if (m.target !== this) continue;                 // 只拦"冲我来"的
        if (m.speed < (A.minTargetSpeed || 200)) continue;  // 刚出筒的那段拦不到
        const dx = m.x - this.x, dy = m.y - this.y, dz = m.z - this.z;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < bd) { bd = d2; best = m; }
      }
      if (!best) return;
      this.admTarget = best;
      this.admCool = A.cooldown;
      this.admSalvo = A.salvo;
      this.admGap = 0;
    }

    _launchAdm(target) {
      const A = CFG.sea.adm;
      this.toWorldXZ(U.rand(-this.beam * 0.25, this.beam * 0.25),
        -this.len * 0.40, _w);
      const x = _w.x, y = this.y + this.deckY + 2.2, z = _w.z;
      const dx = target.x - x, dy = target.y - y, dz = target.z - z;
      const l = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
      AC.Projectiles.launchMissile({
        owner: this.isAlly ? 'ally' : 'enemy',
        x: x, y: y, z: z,
        dx: dx / l, dy: dy / l, dz: dz / l,
        speed: A.speed, life: A.life, damage: 0,
        target: target,
        armDelay: A.armDelay,
        spec: {
          turnRate: A.turnRate, maxSpeed: A.maxSpeed, accel: A.accel,
          proximity: A.proximity, blastRadius: 22, damage: 0,
          isAdm: 1
        }
      });
      AC.Effects.damageSmoke({ x: x, y: y, z: z }, 0.4);
    }

    notifyMissileThreat() { }

    dispose(scene) {
      if (scene && this.group.parent) scene.remove(this.group);
      this.group.traverse(function (o) {
        if (o.geometry) o.geometry.dispose();
      });
    }
  }

  /* ============================================================ 弹射 */
  /* 一条轨道、一个活动槽：`active` 非空时队列里谁也别想上。 */
  function makeCatapult(carrier) {
    return { carrier: carrier, queue: [], active: null };
  }

  /* ============================================================ 关卡 */
  const Sea = {
    active: false,
    started: false,
    scene: null,

    ships: [],
    enemyShips: [],
    allyShips: [],
    allyTargets: [],        // 给友方 AI 的候选：敌机 + 敌舰
    enemyTargets: [],       // 给敌方 AI 的候选：玩家 + 友机 + 我舰

    cats: { enemy: null, ally: null },
    playerLaunch: null,
    camMode: 'cockpit',

    stats: { enemySunk: 0, enemyTotal: 0, allySunk: 0, allyTotal: 0, time: 0 },
    home: { x: 0, y: 800, z: 5200 },
    _uid: 0,
    _allyUid: 0,
    _ended: false,
    _winPending: false,
    _supplyT: 0,
    _refillEnemy: false,
    _refillAlly: false,

    /* 初始化（`Game.init` 里调一次）。
       ⚠⚠ 【第 51 轮补】以前**根本没有这个方法** —— `Tracer.init` 从来没被
       调用过，近防炮的曳光池一直是空的（屏幕上看到的弹道其实是舰炮实弹）。
       现在曳光池与近炸炮弹池都在这里建好，CIWS 才真的有"弹幕"。 */
    init(scene) {
      this.scene = scene;
      Tracer.init(scene);
      Shell.init(scene);
      return this;
    },

    carrierOf(faction) {
      const list = faction === 'ally' ? this.allyShips : this.enemyShips;
      for (let i = 0; i < list.length; i++) {
        if (list[i].isCarrier && !list[i].sunk) return list[i];
      }
      return null;
    },

    remaining() {
      let n = 0;
      for (let i = 0; i < this.enemyShips.length; i++) {
        const s = this.enemyShips[i];
        if (!s.sunk && !s.sinking) n++;
      }
      return n;
    },

    /* ------------------------------------------------------ 开局 */
    start() {
      const G = AC.Game;
      const S = CFG.sea;
      this.stop();
      this.active = true;
      this.started = true;
      this._ended = false;
      this._winPending = false;
      this.ships = [];
      this.enemyShips = [];
      this.allyShips = [];
      this.allyTargets = [];
      this.enemyTargets = [];
      this.cats = { enemy: null, ally: null };
      this.playerLaunch = null;
      this.camMode = 'cockpit';
      this._supplyT = 0;
      this._refillEnemy = false;
      this._refillAlly = false;
      /* 第 49 轮：弹射计数（任务分工用）+ "无法返航"标记 */
      this._launchCount = { ally: 0, enemy: 0 };
      /* 【第 50 轮】离舰程序队列（已离舰、还在做两段左偏航的飞机）。
         这段时间它们不在 G.allies/G.enemies 里 —— 也就是"已经离舰但还没
         交给 AI"，用来保证弹射轨迹与玩家完全一致。 */
      this.departing = [];
      this._enemyLaunchT = 0;
      this._allyLaunchT = 0;
      this._roleT = 0;
      this.noRTB = false;
      this._scoreAcc = 0;
      this._earned = 0;
      this._uid = 0;
      this._allyUid = 0;

      this.home.x = S.supply.x;
      this.home.y = S.supply.y;
      this.home.z = S.supply.z;

      this._buildFleet('enemy', S.fleet.enemyZ, S.fleet.formation.enemy, G.scene);
      this._buildFleet('ally', S.fleet.allyZ, S.fleet.formation.ally, G.scene);

      this.stats.enemyTotal = this.enemyShips.length;
      this.stats.allyTotal = this.allyShips.length;
      this.stats.enemySunk = 0;
      this.stats.allySunk = 0;
      this.stats.time = 0;

      this.cats.enemy = makeCatapult(this.carrierOf('enemy'));
      this.cats.ally = makeCatapult(this.carrierOf('ally'));

      /* 开局：8 架友机已经在空中编队（省掉等弹射的时间） */
      const WA = S.wingAlly;
      for (let i = 0; i < WA.initialAirborne; i++) this.spawnAllyAirborne(i);

      Tracer.clear();
      Shell.clear();
      return this;
    },

    _buildFleet(faction, fleetZ, formation, scene) {
      const arr = faction === 'ally' ? this.allyShips : this.enemyShips;
      for (let i = 0; i < formation.length; i++) {
        const p = formation[i];
        const s = new Ship(p.type, p, faction, fleetZ);
        arr.push(s);
        this.ships.push(s);
        scene.add(s.group);
      }
    },

    stop() {
      const G = AC.Game;
      for (let i = 0; i < this.ships.length; i++) this.ships[i].dispose(G ? G.scene : null);
      this.ships.length = 0;
      this.enemyShips.length = 0;
      this.allyShips.length = 0;
      const cats = [this.cats.enemy, this.cats.ally];
      for (let c = 0; c < cats.length; c++) {
        const cat = cats[c];
        if (!cat) continue;
        if (cat.active && cat.active.a && cat.active.a.dispose) {
          cat.active.a.dispose(G ? G.scene : null);
        }
        for (let i = 0; i < cat.queue.length; i++) {
          const it = cat.queue[i];
          if (it && it.a && it.a.dispose) it.a.dispose(G ? G.scene : null);
        }
        cat.queue.length = 0;
        cat.active = null;
      }
      this._disposeRig();
      this.playerLaunch = null;
      this.camMode = 'cockpit';
      if (AC.Player) {
        AC.Player.launchLock = false;
        AC.Player.camOverride = null;
      }
      Tracer.clear();
      Shell.clear();
      this.active = false;
      this.started = false;
    },

    /* -------------------------------------------------- AI 目标表 */
    /* 每帧由 12-game 调用：填好两张表（含舰艇），飞行 AI 读它选目标。 */
    fillTargets(ectx) {
      const G = AC.Game;
      const at = this.allyTargets;
      const et = this.enemyTargets;
      at.length = 0;
      et.length = 0;

      for (let i = 0; i < G.enemies.length; i++) {
        if (G.enemies[i].alive) at.push(G.enemies[i]);
      }
      for (let i = 0; i < this.enemyShips.length; i++) {
        const s = this.enemyShips[i];
        if (!s.sunk && !s.sinking) at.push(s);
      }
      if (AC.Player && AC.Player.alive) et.push(AC.Player);
      for (let i = 0; i < G.allies.length; i++) {
        if (G.allies[i].alive) et.push(G.allies[i]);
      }
      for (let i = 0; i < this.allyShips.length; i++) {
        const s = this.allyShips[i];
        if (!s.sunk && !s.sinking) et.push(s);
      }

      if (ectx) {
        ectx.allyTargets = at;
        ectx.enemyTargets = et;
      }
      return { allyTargets: at, enemyTargets: et };
    },

    /* ---------------------------------------------------- 计分 */
    /* 对海模式的**唯一加分出口**。
       为什么不让各处直接写 Game.score：
         · 需要统一取整（Game.score 会被阻尼显示，小数会渗进 UI）；
         · 需要一个地方统计"这一局的分都是哪儿来的"（结算用）；
         · 只有玩家动作才给分，友军战果一律不计 —— 判定收在一处，
           不会出现某个调用点忘了判 owner 就白送分。
       label 非空时弹一条飘字（击沉之类的里程碑），普通伤害传空。 */
    award(points, label) {
      const G = AC.Game;
      if (!G || !(points > 0)) return 0;
      /* 累计到小数位，避免"每发 0.6 分"被逐次取整抹成 0 */
      this._scoreAcc = (this._scoreAcc || 0) + points;
      const whole = Math.floor(this._scoreAcc);
      if (whole >= 1) {
        this._scoreAcc -= whole;
        G.score += whole;
      }
      this._earned = (this._earned || 0) + points;
      if (label) G.toast('+' + Math.round(points), label + ' 战果', 1100, 'kill');
      return points;
    },

    /* ---------------------------------------------------- 船被击沉 */
    onShipDown(ship) {
      const G = AC.Game;
      if (ship.faction === 'ally') {
        this.stats.allySunk++;
        if (G) G.toast(ship.name + ' 被击沉', '我方舰队损失', 1800, 'warn');
        /* 【第 49 轮】我方航母被击沉**不再立刻结束**：
           战斗继续 —— 空中的战机已经回不去了，但它们还在打。
           玩家被击落时因为"无处复活"才判定任务失败（见 12-game）。
           这样玩家还有翻盘机会：把敌舰打光，哪怕自己回不来。 */
        if (ship.isCarrier && G && !this._ended && !this.noRTB) {
          this.noRTB = true;
          if (G.toast) {
            G.toast('我方航母被击沉', '战机已无法返航　你被击落即任务失败', 3200, 'warn');
          }
        }
        return;
      }
      this.stats.enemySunk++;
      /* 【第 52 轮】击沉奖励只记**最后一击属于玩家**的那一次：
         友军收尾的舰，玩家已经从"按伤害比例"那部分拿到了分，
         再给一份击沉奖会让"抢人头"变成主要得分方式。 */
      if (ship.sunkBy === 'player') {
        const sc = CFG.sea.score || {};
        const pts = ship.isCarrier ? (sc.carrierKill || 700) : (sc.shipKill || 260);
        this.award(pts, ship.name);
      }
      if (G) {
        G.toast(ship.name + ' 已被击沉',
          '目标剩余 ' + this.remaining(), 1800, 'kill');
      }
      if (this.remaining() === 0 && G && !this._ended) {
        this._winPending = true;      // 等最后一艘沉完再结算
      }
    },

    /* ---------------------------------------------------- 命中接口 */
    hitByBullet(b) {
      /* 只打对面阵营：玩家/友军的子弹不会伤到自己的船（也避免"误击航母"） */
      const friendlyShot = (b.owner === 'player' || b.owner === 'ally');
      for (let i = 0; i < this.ships.length; i++) {
        const s = this.ships[i];
        if (!s.alive || s.sinking) continue;
        if (friendlyShot === s.isAlly) continue;
        if (Math.abs(b.x - s.x) > s.len * 0.6 || Math.abs(b.z - s.z) > s.len * 0.6) continue;
        const hit = s.hitTest(b.x, b.y, b.z);
        if (!hit) continue;
        if (hit.turret) {
          s.hitTurret(hit.turret, b.damage * CFG.sea.turret.gunDamageMul, b.owner);
          if (AC.Audio) AC.Audio.hitArmor(120);
        } else {
          /* 【第 47 轮】机炮对舰体不再是"蹭伤 0.08"，系数进 CFG（0.12）。
             42 发/秒 × 6 伤 × 0.12 ≈ 30 DPS：能打出压力、能补刀，
             但不像导弹那样一发见效 —— 机炮在海上仍是"拆炮塔"的工具。 */
          s.damageHull(
            Math.max(0.6, b.damage * (CFG.sea.gunHullMul || 0.12)),
            b.x, b.y, b.z, b.owner);
        }
        return true;
      }
      return false;
    },

    shipAt(x, y, z, extra) {
      let best = null, bd = 1e18;
      const ex = extra || 0;
      for (let i = 0; i < this.ships.length; i++) {
        const s = this.ships[i];
        if (!s.alive || s.sinking) continue;
        const dx = x - s.x, dy = y - (s.y + s.deckY * 0.5), dz = z - s.z;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz) - s.hitRadius;
        if (d <= ex && d < bd) { bd = d; best = s; }
      }
      return best;
    },

    /* 导弹爆炸的范围伤害：只打**对面阵营**的舰 */
    splashMissile(m, damage, blast, side) {
      const friendly = (side === 'ally') || (m && (m.owner === 'player' || m.owner === 'ally'));
      const list = friendly ? this.enemyShips : this.allyShips;
      let any = false;
      for (let i = 0; i < list.length; i++) {
        const s = list[i];
        if (!s.alive || s.sinking) continue;
        const dx = s.x - m.x, dz = s.z - m.z;
        const dy = (s.y + s.deckY * 0.5) - m.y;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (d > blast + s.hitRadius) continue;
        const k = U.clamp(1 - (d - s.hitRadius) / (blast * 3), 0.35, 1);
        s.damageHull(damage * k, m.x, m.y, m.z, m ? m.owner : null);
        any = true;
      }
      return any;
    },

    /* ---------------------------------------------------- 舰载机 */
    _makeAircraft(typeId, faction) {
      const def = (faction === 'ally'
        ? (CFG.allyTypes && CFG.allyTypes[typeId])
        : CFG.enemyTypes[typeId]) || CFG.enemyTypes.scout;
      const a = new AC.Aircraft(def, {
        hp: 1, rof: 1, aim: faction === 'ally' ? 0.10 : 0.14
      }, faction);
      a.alive = true;
      a.mesh.visible = false;
      a._seaWing = true;
      return a;
    },

    /* 开局就在空中的友机：铺在我方航母前方 1.2~3km 的散开编队 */
    spawnAllyAirborne(idx) {
      const G = AC.Game;
      const cv = this.carrierOf('ally');
      const a = this._makeAircraft('wingman', 'ally');
      const ang = (idx / 8) * Math.PI * 2;
      const rad = 260 + (idx % 3) * 160;
      const x = (cv ? cv.x : 0) + Math.cos(ang) * rad;
      /* ⚠ 母舰 z 不能写死：舰队位置本轮拉到了 ±4800，
         写死 4200 会让开局的 8 架友机凭空出现在航母后方一千多米。 */
      const z = (cv ? cv.z : CFG.sea.fleet.allyZ + 260)
        - 1200 - (idx % 4) * 420;
      const y = 620 + (idx % 3) * 90;
      a.spawn(x, y, z, _v.set(0, 0, -1), 210);
      a.missileAmmo = a.def.missile ? a.def.missile.ammo : 0;
      /* 一半执行对海攻击（按奇偶分配，稳定可预期） */
      a.strikeRole = (idx % 2 === 0);
      G.scene.add(a.mesh);
      a.mesh.visible = true;
      G.allies.push(a);
      return a;
    },

    /* ---------------------------------------------------- 弹射队列 */
    _queueLaunch(faction, who, typeId) {
      const cat = this.cats[faction];
      if (!cat || !cat.carrier || cat.carrier.sunk) return false;

      if (who === 'player') {
        /* 玩家插到队首之前：只等**当前那一架**弹完，不被打断 */
        cat.queue.unshift({ who: 'player', typeId: null, a: null });
        return true;
      }
      const a = this._makeAircraft(typeId, faction);
      AC.Game.scene.add(a.mesh);
      cat.queue.push({ who: who, typeId: typeId, a: a });
      return true;
    },

    /* ==================== 弹射轨道（唯一真值） ====================
       玩家与脚本机共用这一条：位置、抬头、离舰速度全部从这里出。
       ⚠⚠ 【第 50 轮】旧实现的 `lz` 在 phase='air' 时**落回初始值 sternZ**，
       于是脚本机弹到舰艏后瞬间被传回舰艉起飞，而玩家是从舰艏继续往前飞的
       —— 这就是用户说的"脚本战机的弹射轨迹和玩家不一样"。
       现在 air 阶段 lz 固定在行程终点。
       ============================================================ */
    _catTrack(cv, t, laneX) {
      const C = CFG.sea.cat;
      const sternZ = cv.len * 0.30;
      const bowZ = -cv.len * 0.47;
      let lz, phase;
      if (t < C.hookTime) {
        phase = 'hook';
        lz = sternZ;
      } else if (t < C.hookTime + C.strokeTime) {
        phase = 'stroke';
        const k = U.clamp01((t - C.hookTime) / C.strokeTime);
        lz = sternZ + (bowZ - sternZ) * (k * k);      // 弹射是加速的
      } else {
        phase = 'air';
        lz = bowZ;                                    // ← 停在行程终点，不许回退
      }
      const lane = (laneX === undefined) ? (cv.catX || 0) : laneX;
      cv.toWorldXZ(lane, lz, _wl);
      return {
        t: t, phase: phase, lz: lz,
        ly: cv.deckY + 1.6,
        wx: _wl.x, wz: _wl.z
      };
    },

    _updateCat(faction, dt) {
      const G = AC.Game;
      const cat = this.cats[faction];
      if (!cat) return;
      if (!cat.carrier || cat.carrier.sunk) { cat.active = null; cat.queue.length = 0; return; }
      const C = CFG.sea.cat;

      if (!cat.active) {
        if (!cat.queue.length) return;
        cat.active = cat.queue.shift();
        cat.active.t = 0;
        /* 【第 51 轮】弹射音效已按用户要求**移除**（"不好听，回头再做"）。
           `Audio.catapult` 与试听台条目 `fx.catapult` 保留，方便以后重做。 */
      }

      const act = cat.active;
      const cv = cat.carrier;
      act.t += dt;

      /* 玩家固定用右道，脚本机用左道 —— 两条道互不占位 */
      const lane = (act.who === 'player') ? (cv.catXPlayer || 0) : (cv.catX || 0);
      const st = this._catTrack(cv, act.t, lane);
      act.phase = st.phase;
      const wy = cv.y + st.ly;

      if (act.who === 'player') {
        this._playerLaunchStep(act, st, wy, cv, dt);
        return;
      }

      const a = act.a;
      if (!a) { cat.active = null; return; }

      /* LOD：玩家远时不写网格（只推时间），接近后按当前进度摆位 */
      const P = AC.Player;
      const near = P
        ? (Math.abs(P.pos.x - st.wx) < 2600 && Math.abs(P.pos.z - st.wz) < 2600)
        : true;

      if (st.phase !== 'air') {
        if (near) {
          a.mesh.visible = true;
          a.mesh.position.set(st.wx, wy, st.wz);
          /* 甲板段抬头必须与玩家同值：旧版这里是 0（完全水平），
             看起来是"趴着被弹出去"，与第一人称的 3° 抬头对不上。 */
          a.mesh.quaternion.setFromEuler(_eul.set(C.deckPitch || 0, cv.heading, 0));
        } else if (a.mesh.visible) {
          a.mesh.visible = false;
        }
        return;
      }

      /* 离舰：进入**离舰程序**（初始状态与玩家完全一致），
         程序跑完再交给 AI —— 见 _updateDepart。 */
      this._beginDepart(a, faction, cv, st, wy);
      cat.active = null;
    },

    /* 离舰瞬间的初始状态 + 挂进离舰程序队列。
       【第 50 轮】统一：位置 = 行程终点、抬头 = exitPitch、速度 = endSpeed。
       旧版脚本机是 dir 水平、速度 96、第一帧就交给 AI，
       AI 的转向逻辑立刻把机头拉向目标 —— 弹射轨迹因此和玩家完全不同。 */
    _beginDepart(a, faction, cv, st, wy) {
      const C = CFG.sea.cat;
      const WR = faction === 'ally' ? CFG.sea.wingAlly : CFG.sea.wingEnemy;
      const li = this._launchCount[faction]++;
      a.seaRole = (li < (WR.guard || 0)) ? 'guard' : 'push';
      a.seaRoleT = 0;
      a.missileAmmo = a.def.missile ? a.def.missile.ammo : 0;

      const base = new V3(0, 0, -1).applyAxisAngle(UP, cv.heading);
      a.x = st.wx;
      a.y = wy;
      a.z = st.wz;
      a.speed = C.endSpeed;
      a.targetSpeed = C.exitSpeed || 230;
      a.dir.set(base.x, Math.sin(C.exitPitch || 0), base.z).normalize();
      a.vx = a.dir.x * a.speed;
      a.vy = a.dir.y * a.speed;
      a.vz = a.dir.z * a.speed;
      a.mesh.position.set(a.x, a.y, a.z);
      a.mesh.visible = true;
      /* 离舰程序的数据挂在机体自己身上，Sea._updateDepart 每帧推进 */
      a.depart = { t: 0, base: base };
      this.departing.push(a);
      if (faction === 'ally' && AC.Audio) AC.Audio.wingmanRadio('ready');
    },

    /* ---- 离舰滑跑：程序化两段左偏航（只给脚本机，玩家自己操纵） ----
       用户要求："所有飞机弹射出去后都要先向左偏航避开弹射方向的延长线，
       然后再向左偏航（玩家的飞机由玩家控制）"。
       为什么必须偏：弹射方向是舰艏轴线的延长线，正前方就是下一架
       正在弹射的飞机与舰艏结构，直飞一定擦上去。
         第一段 yaw1（短促）—— 脱离延长线；
         第二段 yaw2（继续）  —— 转入离场航向。
       左 = 绕 +Y（机头从 −Z 转向 −X，−X 就是左舷）。 */
    _updateDepart(dt) {
      if (!this.departing || !this.departing.length) return;
      const C = CFG.sea.cat;
      const D = C.depart || { yaw1: 16, yaw1T: 1.1, yaw2: 44, yaw2T: 3.0, dur: 3.4 };
      const G = AC.Game;
      const exitPitch = Math.sin(C.exitPitch || 0);
      for (let i = this.departing.length - 1; i >= 0; i--) {
        const a = this.departing[i];
        if (!a.alive) { this.departing.splice(i, 1); continue; }
        const d = a.depart;
        d.t += dt;

        /* 两段式左偏航角 */
        let yaw;
        if (d.t <= D.yaw1T) {
          yaw = U.rad(D.yaw1) * U.clamp01(d.t / Math.max(0.01, D.yaw1T));
        } else {
          const k = U.clamp01((d.t - D.yaw1T) / Math.max(0.01, (D.yaw2T || 3) - D.yaw1T));
          yaw = U.lerp(U.rad(D.yaw1), U.rad(D.yaw2), k);
        }
        const cs = Math.cos(yaw), sn = Math.sin(yaw);
        const bx = d.base.x, bz = d.base.z;
        _v.set(bx * cs + bz * sn, exitPitch, -bx * sn + bz * cs).normalize();
        a.dir.copy(_v);
        /* 速度向 exitSpeed 收敛 —— 与玩家同一个 tau */
        a.speed = U.dampTau(a.speed, C.exitSpeed || 230, 1.6, dt);
        a.x += a.dir.x * a.speed * dt;
        a.y += a.dir.y * a.speed * dt;
        a.z += a.dir.z * a.speed * dt;
        a.vx = a.dir.x * a.speed;
        a.vy = a.dir.y * a.speed;
        a.vz = a.dir.z * a.speed;
        /* 左转时给一点坡度，看着像在"压杆转弯" */
        a._latTarget = U.dampTau(a._latTarget || 0,
          U.clamp01(yaw / U.rad(D.yaw2 || 44)) * 0.55, 0.25, dt);
        a.mesh.position.set(a.x, a.y, a.z);
        if (a._syncOrientation) a._syncOrientation(dt);

        if (d.t >= (D.dur || 3.4)) {
          a.depart = null;
          this.departing.splice(i, 1);
          if (a.isAlly) {
            a.strikeRole = ((this._allyUid++) % 2 === 0);
            G.allies.push(a);
          } else {
            a.strikeRole = ((this._uid++) % 3 === 0);   // 约 1/3 的敌机参与对舰攻击
            G.enemies.push(a);
          }
        }
      }
    },

    /* 玩家弹射：钩挂 → 行程 → 离舰滑跑，位置全部由这里驱动。
       【第 47 轮：全程第一人称】
         旧版把玩家按在弹射位上、再用一个第三人称机位围着航母转 ——
         那台机位只能看到"甲板上有个小飞机在滑"，既看不清姿态，
         也没有任何速度感，是"弹射动画粗糙"的根因。
         现在镜头就在座舱里：钩挂时看得到前方甲板标线，
         行程中被加速度按在座椅上（机身抖动 + FOV 拉宽），
         离舰后机头抬起、甲板往后飞走。演出全部来自"位置真的在动"。 */
    _playerLaunchStep(act, st, wy, cv, dt) {
      const P = AC.Player;
      const C = CFG.sea.cat;
      if (!P) return;
      const step = dt || 0.016;
      const phase = st.phase;
      if (this.playerLaunch) this.playerLaunch.phase = phase;

      /* ---- 甲板段：钩挂 / 弹射行程 —— 位置由轨道写死 ---- */
      if (phase !== 'air') {
        /* 【第 52 轮】位置完全由轨道给出（自己的道、自己的行程），
           不再有"从等待位滑入"——那一步会让机体穿过喷流挡板。 */
        P.pos.set(st.wx, wy, st.wz);
        /* 第一人称弹射时视线要略微上仰：平视只能看见仪表台和远海，
           看不到脚下的甲板与前方的弹射轨道 —— 那正是"速度感"的来源。
           抬头值与脚本机**同源**（CFG.sea.cat.deckPitch）。 */
        _q.setFromEuler(_eul.set(C.deckPitch || 0.055, cv.heading, 0));
        P.quat.copy(_q);
        P.forward.set(0, 0, -1).applyQuaternion(P.quat);
        P.right.set(1, 0, 0).applyQuaternion(P.quat);
        P.up.set(0, 1, 0).applyQuaternion(P.quat);
        P.velDir.copy(P.forward);
        P.burnUp.copy(P.forward).negate();

        if (phase === 'stroke') {
          const k = U.clamp01((st.t - C.hookTime) / C.strokeTime);
          P.speed = U.lerp(0, C.endSpeed, k);
          /* 弹射过载：真实蒸汽弹射约 3~4 g，机身是"被踹出去"的。 */
          P.shake = Math.max(P.shake, 0.35 * (1 - k * 0.5));
          /* 【第 50 轮】高频抖振（用户："幅度不要太大，但频率非常高"）。
             catShake 走的是**另一条**抖动通道（见 10-player updateCamera），
             频率 8~17 Hz、幅度只有一两厘米 —— 这才是"被蒸汽推着走"的颤。
             越到行程末段越凶（轮子在轨道上滚得最快）。 */
          P.catShake = U.clamp01(0.30 + k * 0.85);
          /* 轨道两侧的蒸汽：跟着机轮位置喷，速度感来自掠过的东西 */
          if (Math.random() < 0.55) {
            AC.Effects.damageSmoke(
              { x: st.wx, y: cv.deckY + 0.5, z: st.wz }, 0.55);
          }
        } else {
          /* 钩挂：发动机已到军推，整机在刹车里抖 */
          P.speed = 0;
          P.shake = Math.max(P.shake, 0.10);
          P.catShake = 0.35;
        }
        P.throttle = phase === 'stroke' ? 0.9 : 0.2;
        return;
      }

      /* ---- 离舰段：自己往前飞，**操作仍锁定**，直到离舰 handoff 米 ----
         ⚠ 这里不能再写甲板坐标（旧版就是每帧把位置按回舰艏，
           于是"离舰距离"永远到不了 handoff，只能靠超时解锁）。 */
      if (this.camMode !== 'cockpit') {
        this.camMode = 'cockpit';
        P.camOverride = null;
      }
      /* 【第 50 轮】离舰后**快速恢复稳定**：高频抖振用 0.22 s 时间常数
         掉到 0（约 0.8 s 就完全看不出来），比低频 shake 掉得快得多。 */
      P.catShake = U.dampTau(P.catShake || 0, 0, 0.22, step);
      if (this.playerRig) this._disposeRig();
      P.speed = U.dampTau(P.speed, C.exitSpeed || 230, 1.6, step);
      /* 沿 forward 整体推进（含抬头分量）—— 与脚本机同一条曲线。
         旧版是"水平前进 + 每帧硬加 7 m/s 垂直速度"，
         两边的爬升剖面因此对不上。 */
      P.pos.addScaledVector(P.forward, P.speed * step);
      P.velDir.copy(P.forward);
      P.throttle = 0.85;

      const dx = P.pos.x - cv.x, dz = P.pos.z - cv.z;
      const far = Math.sqrt(dx * dx + dz * dz);

      if (far >= C.handoff || st.t > C.hookTime + C.strokeTime + 8) {
        P.launchLock = false;
        P.speed = Math.max(P.speed, 170);
        P.throttle = 0.8;
        this.playerLaunch = null;
        this.cats.ally.active = null;
        if (AC.Game) AC.Game.toast('已离舰', '现在可以操纵', 1400, 'info');
      }
    },

    /* ---------------------------------------------------- 玩家进场 */
    /* 把玩家放到我方航母的弹射位并进入弹射流程。
       reset=true 时先把血量弹药复位（复活走这条路）。
       甲板上正有一架在弹射时：**等它弹完**（插到队首），
       等待期间镜头就在座舱里（能看到前机离舰 —— 比切第三人称更直观）。 */
    placePlayer(reset) {
      const P = AC.Player;
      if (!P) return;
      if (reset) P.reset();

      /* 拉起告警闩锁复位（第 96 轮）：上甲板 = 重新进入"起飞豁免"阶段，
         爬升越过告警线后闩锁才重新武装（12-game._pullArmed）。 */
      if (AC.Game) AC.Game._pullArmed = false;

      const cat = this.cats.ally;
      const cv = this.carrierOf('ally');
      /* 航母已沉 → 没有弹射位可站：玩家直接进入"无处返航"状态，
         绝不能把他锁在弹射位上（launchLock 永不为假 = 玩家被卡死）。 */
      if (!cv || cv.sunk) {
        this.playerLaunch = null;
        P.launchLock = false;
        P.alive = true;
        return;
      }
      this.playerLaunch = { phase: 'wait', t: 0, carrier: cv };
      P.launchLock = true;
      P.alive = true;
      P.deathTimer = 0;
      P.speed = 0;
      P.throttle = 0.2;

      if (cv) {
        /* 【第 52 轮】玩家固定停在**自己的弹射道**（右道）+0.30L：
           · 不和正在弹射的脚本机（左道）重叠；
           · 位置在喷流挡板（+0.352L）**之前**，任何阶段都不会穿过挡板。
           旧的"后方 +0.40L 等待位 + 滑入"整条链路已经删除 ——
           那正是用户报的"出生在挡流板后面、弹射时穿模"。 */
        cv.toWorldXZ(cv.catXPlayer || 0, cv.len * 0.30, _w);
        P.pos.set(_w.x, cv.deckY + 1.6, _w.z);
        /* 【第 58 轮】复活兜底：把等待位记下来，等待阶段每帧写回（见 _updatePlayerLaunch）。
           复活穿模坠海的成因是"位置只写一次" —— 只要之后有任何一处
           （AI 抢弹射位时把座舱挤进甲板、物理漏跑一帧、相机抖动改写 pos）
           动了它，玩家就会从甲板里掉下去，而 launchLock 期间没有任何东西会纠回来。 */
        if (!isFinite(P.pos.x) || !isFinite(P.pos.y) || !isFinite(P.pos.z)) {
          P.pos.set(cv.x, cv.deckY + 1.6, cv.z);
        }
        this._holdPoint = { x: P.pos.x, y: P.pos.y, z: P.pos.z };
        this.playerHold = null;
        P.quat.setFromEuler(_eul.set(0.05, cv.heading, 0));
        P.forward.set(0, 0, -1).applyQuaternion(P.quat);
        P.right.set(1, 0, 0).applyQuaternion(P.quat);
        P.up.set(0, 1, 0).applyQuaternion(P.quat);
        P.velDir.copy(P.forward);
        P.burnUp.copy(P.forward).negate();
      }
      /* 第一人称：镜头跟着座舱，不再挂第三人称机位。
         camMode 保留 'cockpit'（HUD 照常显示、触控层由 launchLock 关掉）。 */
      this.camMode = 'cockpit';
      P.camOverride = null;
      /* 第一人称看不到自己，替身机不再需要（旧版留着它会挡在镜头前） */
      this._disposeRig();

      if (cat) this._queueLaunch('ally', 'player', null);
    },

    _disposeRig() {
      const rig = this.playerRig;
      if (!rig) return;
      if (rig.dispose) rig.dispose(AC.Game ? AC.Game.scene : null);
      this.playerRig = null;
    },

    /* 第三人称机位：围着我方航母慢慢转，能看见甲板与弹射位 */
    _carrierCam(cam) {
      const cv = Sea.carrierOf('ally');
      if (!cv) return;
      const t = (AC.Game ? AC.Game.time : 0);
      const P = AC.Player;
      /* 机位贴着舰体（0.55 倍舰长）而不是远景：要能看清"飞机挂在弹射位上"。
         镜头缓慢横移，始终看向玩家所在的弹射位。 */
      /* 机位在舰艉后上方（ang≈0 就是 +Z = 舰艉方向），顺着甲板看过去：
         飞机在弹射轨上、甲板标线往舰艏延伸 —— 这是最能读懂"要弹射了"的角度。 */
      const ang = 0.26 + Math.sin(t * 0.12) * 0.10;
      const rad = cv.len * 0.42;
      cam.position.set(cv.x + Math.sin(ang) * rad, cv.deckY + 13 + Math.sin(t * 0.19) * 2,
        cv.z + Math.cos(ang) * rad);
      const tx = P ? P.pos.x : cv.x;
      const ty = P ? P.pos.y + 2 : cv.deckY + 6;
      const tz = P ? P.pos.z : cv.z - cv.len * 0.10;
      _camM.lookAt(cam.position, _w2.set(tx, ty, tz), UP);
      cam.quaternion.setFromRotationMatrix(_camM);
    },

    /* ---------------------------------------------------- 每帧 */
    update(dt) {
      if (!this.active) return;
      this.stats.time += dt;
      const G = AC.Game;

      /* 甲板标线：白天白漆、夜间压成暗青灰。
         每帧只在**模式真的变了**时改一次材质（userData 存上一次的状态）。
         夜间同时给甲板/舰体一点自发光：全黑的海面上，一艘 320 m 长的
         航母只剩几个灯点，玩家根本看不出"母舰在哪"——
         这不是隐蔽，是读不出来。 */
      const night = !!(CFG.mode && CFG.mode.current === 'night');
      const M2 = mats();
      if (M2.markLine.userData.night !== night) {
        M2.markLine.userData.night = night;
        M2.markLine.color.setHex(night ? 0x4e5c56 : 0xdfe8e4);
        const eg = night ? 0x0c1512 : 0x000000;
        /* 甲板现在是贴图：夜战把整张图压暗（白天必须回到纯白，否则贴图发灰） */
        if (M2.deckCvDS.map) M2.deckCvDS.color.setHex(night ? 0x6e7777 : 0xffffff);
        M2.deckCvDS.emissive.setHex(eg);
        M2.deck.emissive.setHex(eg);
        M2.hull.emissive.setHex(night ? 0x060a0b : 0x000000);
        M2.hullAlly.emissive.setHex(night ? 0x060a0b : 0x000000);
      }

      /* 弹射/等待期间隐藏触控层：这段时间玩家操作不了，
         屏幕上留着一个摇杆会让人以为"怎么按都没反应"。
         （12-game.setState 只在状态切换时设一次，这里按帧纠正。） */
      if (AC.Touch && AC.Touch.setGameVisible) {
        const locked = this.camMode === 'carrier' || !!(AC.Player && AC.Player.launchLock);
        const want = !locked;
        if (this._touchShown !== want) {
          this._touchShown = want;
          AC.Touch.setGameVisible(want);
        }
      }

      for (let i = 0; i < this.ships.length; i++) this.ships[i].update(dt);

      this._updateCat('enemy', dt);
      this._updateCat('ally', dt);
      this._updateDepart(dt);
      this._updateWingEnemy(dt);
      this._updateWingAlly(dt);
      this._updateSeaRoles(dt);
      this._updateFront(dt);
      this._updatePlayerLaunch(dt);
      this._updateAllyRTB(dt);
      this._updateSupply(dt);
      Tracer.update(dt, G && G.camera);
      Shell.update(dt);

      /* 敌方全灭：等最后一艘沉完再结算 */
      if (this._winPending && this.remaining() === 0) {
        let allDown = true;
        for (let i = 0; i < this.enemyShips.length; i++) {
          if (!this.enemyShips[i].sunk) { allDown = false; break; }
        }
        if (allDown) {
          this._winPending = false;
          this._ended = true;
          if (G) G.endSeaMission(true);
        }
      }
    },

    _updatePlayerLaunch(dt) {
      const P = AC.Player;
      const cat = this.cats.ally;
      if (!this.playerLaunch) return;
      if (!P) return;
      this.playerLaunch.t += dt;
      if (this.playerLaunch.phase === 'wait') {
        /* 第一人称等待：镜头留在座舱，看着前机被弹出去。
           【第 58 轮】等待位每帧写回 —— launchLock 期间没有物理积分，
           位置全靠这里维持；一旦被别的逻辑改坏（复活时的竞态最常见），
           座舱就会跟着甲板/海面穿插，表现为"从航母里穿出去直接坠海"。 */
        if (this._holdPoint) {
          P.pos.set(this._holdPoint.x, this._holdPoint.y, this._holdPoint.z);
          P.speed = 0;
          if (P.velDir && P.forward) P.velDir.copy(P.forward);
        }
        if (cat && cat.active && cat.active.who === 'player') {
          this.playerLaunch.phase = 'hook';
        } else if (!cat) {
          /* 弹射位不存在（航母沉没 / 队列被清空）：不能把玩家锁死在甲板上 */
          this.playerLaunch = null;
          this._holdPoint = null;
          P.launchLock = false;
        }
      }
    },

    /* ---- 友机返航补给 ----
       导弹打空 → 置 seaRTB（09-enemy 的 _seaReturn 负责飞回来）→
       靠近母舰后停 rearmTime 秒补满导弹与机体 → 解除，重新出击。
       只有"攻击手"会返航（护航机没有对舰任务，留空才有意义）。 */
    _updateAllyRTB(dt) {
      const G = AC.Game;
      const cv = this.carrierOf('ally');
      const W = CFG.sea.wingAlly;
      /* 航母沉了就没有母舰可回：友机留在战场上继续打，
         不再往沉船那儿飞（第 49 轮"无法返航"的统一口径）。 */
      if (!cv || cv.sunk) return;
      for (let i = 0; i < G.allies.length; i++) {
        const a = G.allies[i];
        if (!a.alive) continue;
        if (!a.seaRTB) {
          const ammo = (typeof a.missileAmmo === 'number') ? a.missileAmmo : 1;
          if (a.strikeRole && ammo <= W.rtbAmmo) {
            a.seaRTB = true;
            a._seaHome = cv;
            a._rearmT = 0;
          }
          continue;
        }
        a._seaHome = cv;
        const dx = a.x - cv.x, dz = a.z - cv.z;
        if (dx * dx + dz * dz < 760 * 760) {
          a._rearmT = (a._rearmT || 0) + dt;
          if (a._rearmT >= W.rearmTime) {
            a.missileAmmo = a.def.missile ? a.def.missile.ammo : 0;
            a.health = a.maxHealth;
            a.seaRTB = false;
            a._seaHome = null;
            a._rearmT = 0;
            if (AC.Audio) AC.Audio.wingmanRadio('ready');
          }
        } else {
          a._rearmT = 0;
        }
      }
    },

    /* 敌方舰载机：上限 31，跌破 24 才补；**一架一架弹射**（第 49 轮）。
       节奏由 W.launchGap 控制 —— 31 架要一分多钟才全部升空，
       玩家在中间空战区迎敌时看到的是"敌机陆续扑过来"，不是"凭空冒出 31 架"。 */
    _updateWingEnemy(dt) {
      const G = AC.Game;
      const W = CFG.sea.wingEnemy;
      const cat = this.cats.enemy;
      if (!cat || !cat.carrier || cat.carrier.sunk) return;

      this._enemyLaunchT = (this._enemyLaunchT || 0) - dt;
      const airborne = G.enemies.length;
      /* 【第 50 轮】离舰程序里的飞机也算"已升空" —— 否则弹射器会
         在它们还没交给 AI 的那 3.4 秒里继续排队，把 31 架的额度冲爆。 */
      const pending = cat.queue.length +
        (cat.active && cat.active.who !== 'player' ? 1 : 0) +
        this._departingCount(false);
      if (!this._refillEnemy && airborne < W.keep) this._refillEnemy = true;
      if (this._refillEnemy && (airborne + pending) >= W.max) this._refillEnemy = false;
      if (!this._refillEnemy) return;
      if (this._enemyLaunchT > 0) return;
      if (cat.queue.length > 0) return;
      if (airborne + pending >= W.max) return;

      const typeId = W.types[this._uid % W.types.length];
      this._queueLaunch('enemy', 'enemy', typeId);
      this._enemyLaunchT = W.launchGap || 2.4;
    },

    /* 我方舰载机：空中 30 架（+玩家 = 31），**一架一架弹射**（第 49 轮）。
       玩家是第一架（placePlayer 把它插到队首），其余按 launchGap 陆续升空。 */
    _updateWingAlly(dt) {
      const G = AC.Game;
      const W = CFG.sea.wingAlly;
      const cat = this.cats.ally;
      if (!cat || !cat.carrier || cat.carrier.sunk) return;

      this._allyLaunchT = (this._allyLaunchT || 0) - dt;
      let alive = 0;
      for (let i = 0; i < G.allies.length; i++) {
        if (G.allies[i].alive) alive++;
      }

      const pending = cat.queue.length + (cat.active ? 1 : 0) + this._departingCount(true);
      if (!this._refillAlly && alive < W.refillAt) this._refillAlly = true;
      if (this._refillAlly && (alive + pending) >= W.max) this._refillAlly = false;
      if (!this._refillAlly) return;
      if (this._allyLaunchT > 0) return;
      if (cat.queue.length > 0) return;
      if (alive + pending >= W.max) return;

      this._queueLaunch('ally', 'ally', 'wingman');
      this._allyLaunchT = W.launchGap || 2.2;
    },

    /* 离舰程序里还活着几架（isAlly 区分阵营） */
    _departingCount(isAlly) {
      if (!this.departing) return 0;
      let n = 0;
      for (let i = 0; i < this.departing.length; i++) {
        const a = this.departing[i];
        if (a.alive && a.isAlly === isAlly) n++;
      }
      return n;
    },

    /* ---- 任务分工的实时调度（第 49 轮）----
       规则（用户原话）："其余的全部向前，如果遭遇敌机，抽出其中的一半战机，
       先狠狠地阻击对方的飞机"。
       实现：每 0.4 s 扫一次 —— 敌机与我方前进群的最近距离 < engageRange
       就算"遭遇"，此时把最靠近敌人的一半前进机转成 'intercept'（阻击）；
       战斗结束再转回 'push'。 */
    _updateSeaRoles(dt) {
      const G = AC.Game;
      this._roleT = (this._roleT || 0) - dt;
      if (this._roleT > 0) return;
      this._roleT = 0.4;
      const W = CFG.sea.wingAlly;

      let en = null, ed = 1e9;
      for (let i = 0; i < G.enemies.length; i++) {
        const e = G.enemies[i];
        if (!e.alive) continue;
        const dx = e.x - AC.Player.pos.x, dz = e.z - AC.Player.pos.z;
        const d = dx * dx + dz * dz;
        if (d < ed) { ed = d; en = e; }
      }
      const push = [];
      const inter = [];
      for (let i = 0; i < G.allies.length; i++) {
        const a = G.allies[i];
        if (!a.alive) continue;
        if (a.seaRole === 'intercept') inter.push(a);
        else if (a.seaRole === 'push') push.push(a);
      }
      if (!en || !push.length) return;

      /* 敌机与我方前进群的最近距离 */
      let near = 1e9;
      for (let i = 0; i < push.length; i++) {
        const a = push[i];
        const dx = a.x - en.x, dz = a.z - en.z;
        const d = dx * dx + dz * dz;
        if (d < near) near = d;
      }
      const engaged = near < (W.engageRange || 7000) * (W.engageRange || 7000);
      /* "抽出其中的一半" 是**比例**，不是固定架数：
         开局只有十几架在场时，固定 12 架会把推进群整个抽空（push=0），
         "其余的全部向前"就变成了"全部去阻击"。上限仍是 W.intercept。 */
      const nonGuard = push.length + inter.length;
      const want = engaged
        ? Math.min(W.intercept || 12, Math.max(1, Math.round(nonGuard * 0.5)))
        : 0;

      if (inter.length < want) {
        /* 把最靠近敌人的前进机提成阻击机 */
        push.sort(function (x, y) {
          const ax = x.x - en.x, az = x.z - en.z;
          const bx = y.x - en.x, bz = y.z - en.z;
          return (ax * ax + az * az) - (bx * bx + bz * bz);
        });
        for (let i = 0; i < push.length && inter.length < want; i++) {
          push[i].seaRole = 'intercept';
          inter.push(push[i]);
        }
      } else if (inter.length > want) {
        for (let i = 0; i < inter.length && inter.length > want; i++) {
          inter[i].seaRole = 'push';
        }
      }
    },

    /* ==================== 战线（第 51 轮） ====================
       用户要求："根据双方的突防情况，系统划定一个战线（不用告诉玩家），
       双方战机需要先突破战线才能继续进攻敌方；玩家强制突破战线 →
       马上有对方战机死死咬尾，直至击落。"

       实现：
         · 战线 z = 两舰队之间按**力量对比**插值（飞机数 + 舰队剩余血量）；
           我方强 → 战线往敌人家门口推，反之往后退（每 0.6 s 重算一次，带阻尼）；
         · 09-enemy 的目标评分里，"越过战线的目标"加权优先 —— 于是
           深入敌境的一方会立刻被截击；
         · 玩家若越过战线 700 m，指定 3 架敌机进入 `seaHunt`，
           它们只咬玩家，直到玩家退回来（或被打下来）。
         · 战线**不显示**给玩家（用户明确要求）。
       ============================================================ */
    _fleetHpFrac(faction) {
      const list = faction === 'ally' ? this.allyShips : this.enemyShips;
      let hp = 0, max = 0;
      for (let i = 0; i < list.length; i++) {
        const s = list[i];
        if (!s) continue;
        max += s.maxHp || 1;
        if (s.alive && !s.sunk) hp += s.hp;
      }
      return max > 0 ? hp / max : 0;
    },

    _updateFront(dt) {
      const G = AC.Game;
      if (!G) return;
      this._frontT = (this._frontT || 0) - dt;
      if (this._frontT > 0) return;
      this._frontT = 0.6;

      /* 力量对比：飞机数量 + 舰队血量（航母被打掉，战线会整段后退） */
      let aAir = 0, eAir = 0;
      for (let i = 0; i < G.allies.length; i++) if (G.allies[i].alive) aAir++;
      for (let i = 0; i < G.enemies.length; i++) if (G.enemies[i].alive) eAir++;
      const aPow = aAir + 20 * this._fleetHpFrac('ally');
      const ePow = eAir + 20 * this._fleetHpFrac('enemy');

      const S = CFG.sea.fleet;
      const kAlly = aPow / Math.max(0.001, aPow + ePow);
      /* 我方越强 → 战线越靠敌方（z 越小） */
      let want = S.allyZ + (S.enemyZ - S.allyZ) * kAlly;
      const lo = S.enemyZ + 1600, hi = S.allyZ - 1600;
      want = U.clamp(want, lo, hi);
      this.frontZ = (this.frontZ === undefined)
        ? want : U.dampTau(this.frontZ, want, 2.0, 1);   // 每 0.6 s 一步，别抖

      /* 玩家强制突防 → 指定 3 架敌机死咬 */
      const P = AC.Player;
      if (P && P.alive) {
        if (P.pos.z < this.frontZ - 700) this.playerIntruder = true;
        else if (P.pos.z > this.frontZ + 150) this.playerIntruder = false;
      } else {
        this.playerIntruder = false;
      }
      if (this.playerIntruder && G.enemies.length) {
        /* 按"离玩家距离"挑最近的 3 架去咬 */
        const cand = [];
        for (let i = 0; i < G.enemies.length; i++) {
          const e = G.enemies[i];
          if (!e || !e.alive) continue;
          const dx = e.x - P.pos.x, dz = e.z - P.pos.z;
          cand.push({ e: e, d: dx * dx + dz * dz });
        }
        cand.sort(function (x, y) { return x.d - y.d; });
        for (let i = 0; i < G.enemies.length; i++) G.enemies[i].seaHunt = false;
        for (let i = 0; i < cand.length && i < 3; i++) cand[i].e.seaHunt = true;
      } else if (this._huntOn) {
        for (let i = 0; i < G.enemies.length; i++) G.enemies[i].seaHunt = false;
      }
      this._huntOn = this.playerIntruder;
    },

    /* 某个位置是否落在**威胁方**舰队的防空覆盖里。
       用来实现"越靠近敌方舰队的战机越容易被集火"（用户第 5 条）。 */
    coverAt(x, z, threatFaction) {
      const r = CFG.sea.ciws.range;
      const list = threatFaction === 'ally' ? this.allyShips : this.enemyShips;
      for (let i = 0; i < list.length; i++) {
        const s = list[i];
        if (!s.alive || s.sinking) continue;
        const dx = x - s.x, dz = z - s.z;
        if (dx * dx + dz * dz < r * r) return true;
      }
      return false;
    },

    /* ---------------------------------------------------- 后方补给 */
    _updateSupply(dt) {
      const P = AC.Player;
      if (!P || !P.alive) { this._supplyT = 0; return; }
      const S = CFG.sea.supply;
      const dx = P.pos.x - this.home.x;
      const dy = P.pos.y - this.home.y;
      const dz = P.pos.z - this.home.z;
      if (dx * dx + dy * dy + dz * dz > S.radius * S.radius) {
        this._supplyT = 0;
        return;
      }
      this._supplyT += dt;
      if (this._supplyT < S.time) return;
      this._supplyT = 0;
      P.health = CFG.player.maxHealth;
      P.missileCount = CFG.player.missile.count;
      P.flareCount = CFG.player.flare.max;
      P.energy = CFG.player.energy.max;
      P.heat = 0;
      P.overheated = false;
      if (AC.Audio) AC.Audio.uiConfirm();
      if (AC.Game) AC.Game.toast('补给完成', '机体修复 弹药已满', 1600, 'info');
    },

    inSupplyZone() {
      const P = AC.Player;
      if (!P || !P.alive) return false;
      const S = CFG.sea.supply;
      const dx = P.pos.x - this.home.x;
      const dy = P.pos.y - this.home.y;
      const dz = P.pos.z - this.home.z;
      return dx * dx + dy * dy + dz * dz <= S.radius * S.radius;
    },

    /* 探针用：当前活跃曳光条数（只读，不影响渲染） */
    __tracerProbe() {
      const L = Tracer.life;
      if (!L) return 0;
      let n = 0;
      for (let i = 0; i < L.length; i++) if (L[i] > 0) n++;
      return n;
    },

    /* 探针用：所有活跃曳光的仰角（度）。验证"最低射角"用 —— 
       直接读池子里的方向向量，不依赖任何视觉。 */
    __tracerAngles() {
      const L = Tracer.life;
      if (!L) return [];
      const out = [];
      for (let i = 0; i < L.length; i++) {
        if (L[i] <= 0) continue;
        const vx = Tracer.vx[i], vy = Tracer.vy[i], vz = Tracer.vz[i];
        const l = Math.sqrt(vx * vx + vy * vy + vz * vz) || 1;
        out.push(Math.asin(vy / l) * 180 / Math.PI);
      }
      return out;
    },

    carrierAlly() { return this.carrierOf('ally'); },
    carrierEnemy() { return this.carrierOf('enemy'); },

    /* 当前该做什么（显示在 HUD 航母血条下方）。
       这一关原本最大的问题是"我不知道该干什么" —— 玩家打不打、
       都在看友机和敌舰自己打。给它一句话的指令，局面立刻有目标感。 */
    objectiveHint() {
      const cv = this.carrierOf('ally');
      if (!cv) return '';
      if (this.noRTB || cv.sunk) return '航母已沉 无法返航　你被击落即任务失败';
      /* ① 我方航母正被敌方反舰导弹瞄准 —— 最紧急 */
      const ms = AC.Projectiles ? AC.Projectiles.missiles : null;
      if (ms) {
        for (let i = 0; i < ms.length; i++) {
          const m = ms[i];
          if (!m.active || m.owner !== 'enemy') continue;
          if (m.target && m.target.isShip && m.target.isAlly) {
            return '航母被反舰导弹锁定　打爆它';
          }
        }
      }
      /* ② 母舰失血过半 —— 该回去守 */
      if (cv.hp < cv.maxHp * 0.6) {
        return '航母受损　回防拦截';
      }
      /* ③ 敌舰防空还在工作 —— 提示去拆炮塔 */
      let ciws = 0;
      for (let i = 0; i < this.enemyShips.length; i++) {
        const s = this.enemyShips[i];
        if (s.alive && !s.sinking) ciws += s.ciwsLeft();
      }
      if (ciws > 0) return '敌舰防空 ' + ciws + ' 座　机炮拆炮塔为友军开路';
      return '敌舰防空已压制　导弹齐射';
    }
  };

  AC.Ship = Ship;
  AC.Sea = Sea;

})(window.AC = window.AC || {});
