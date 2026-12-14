/* ============================================================================
 * 07-effects.js —— 粒子 / 爆炸 / 冲击波 / 拖尾
 *
 * 实现要点：
 *  · 两套粒子流：additive（火球、火花、尾焰）与 alpha（烟雾、扬尘）。
 *  · 采用"紧凑数组 + swap-remove"，活跃粒子始终位于 [0, count)，
 *    配合 setDrawRange 只上传有效数据，无对象分配、无 GC 抖动。
 *  · 自定义 ShaderMaterial 支持逐粒子尺寸/颜色/透明度 + 手动雾混合。
 * ========================================================================== */
(function (AC) {
  'use strict';

  const U = AC.U;
  const CFG = AC.CFG;

  /* ------------------------------------------------------------ 粒子着色器 */
  const VERT = [
    'attribute float aSize;',
    'attribute float aAlpha;',
    'attribute vec3 aColor;',
    'uniform float uScale;',
    'uniform float uFogNear;',
    'uniform float uFogFar;',
    'varying vec3 vColor;',
    'varying float vAlpha;',
    'varying float vFog;',
    'void main() {',
    '  vColor = aColor;',
    '  vAlpha = aAlpha;',
    '  vec4 mv = modelViewMatrix * vec4(position, 1.0);',
    '  float dist = max(-mv.z, 1.0);',
    '  vFog = clamp((dist - uFogNear) / (uFogFar - uFogNear), 0.0, 1.0);',
    '  gl_PointSize = clamp(aSize * uScale / dist, 1.0, 420.0);',
    '  gl_Position = projectionMatrix * mv;',
    '}'
  ].join('\n');

  const FRAG = [
    'uniform sampler2D uMap;',
    'uniform vec3 uFogColor;',
    'uniform float uOpacity;',
    'varying vec3 vColor;',
    'varying float vAlpha;',
    'varying float vFog;',
    'void main() {',
    '  vec4 tex = texture2D(uMap, gl_PointCoord);',
    '  float a = tex.a * vAlpha * uOpacity;',
    '  if (a < 0.008) discard;',
    '  vec3 c = mix(vColor, uFogColor, vFog);',
    '  gl_FragColor = vec4(c, a);',
    '}'
  ].join('\n');

  /* =========================================================== 粒子池 */
  function ParticleSystem(max, tex, blending) {
    const geo = new THREE.BufferGeometry();
    const pos = new Float32Array(max * 3);
    const col = new Float32Array(max * 3);
    const size = new Float32Array(max);
    const alpha = new Float32Array(max);

    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('aColor', new THREE.BufferAttribute(col, 3));
    geo.setAttribute('aSize', new THREE.BufferAttribute(size, 1));
    geo.setAttribute('aAlpha', new THREE.BufferAttribute(alpha, 1));
    geo.setDrawRange(0, 0);
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);

    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uMap: { value: tex },
        uScale: { value: 700 },
        uFogColor: { value: new THREE.Color(0xa9c6dd) },
        uFogNear: { value: CFG.world.fogNear },
        uFogFar: { value: CFG.world.fogFar * 0.55 },
        uOpacity: { value: 1 }
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: blending,
      fog: false
    });

    const points = new THREE.Points(geo, mat);
    points.frustumCulled = false;

    return {
      points: points, geo: geo, mat: mat, max: max, count: 0,
      pos: pos, col: col, size: size, alpha: alpha,
      vel: new Float32Array(max * 3),
      life: new Float32Array(max),
      maxLife: new Float32Array(max),
      size0: new Float32Array(max),
      size1: new Float32Array(max),
      alpha0: new Float32Array(max),
      drag: new Float32Array(max),
      grav: new Float32Array(max),
      rise: new Float32Array(max),
      /* ---- 锚定粒子（第 83 轮）----
         anch=1 表示这颗粒子的位置由"**机体坐标系**里的 loc"决定，
         每帧用 P.pos + P.quat·loc 反算世界坐标 —— 于是它**永远跟随机体转**，
         不可能横过来。引擎尾焰用它；其余所有特效 anch 恒 0（走世界系）。 */
      anch: new Uint8Array(max),
      loc: new Float32Array(max * 3),
      lvel: new Float32Array(max * 3)
    };
  }

  function psSwapRemove(ps, i) {
    const n = --ps.count;
    if (i !== n) {
      const i3 = i * 3, n3 = n * 3;
      ps.pos[i3] = ps.pos[n3]; ps.pos[i3 + 1] = ps.pos[n3 + 1]; ps.pos[i3 + 2] = ps.pos[n3 + 2];
      ps.col[i3] = ps.col[n3]; ps.col[i3 + 1] = ps.col[n3 + 1]; ps.col[i3 + 2] = ps.col[n3 + 2];
      ps.vel[i3] = ps.vel[n3]; ps.vel[i3 + 1] = ps.vel[n3 + 1]; ps.vel[i3 + 2] = ps.vel[n3 + 2];
      ps.size[i] = ps.size[n];
      ps.alpha[i] = ps.alpha[n];
      ps.life[i] = ps.life[n];
      ps.maxLife[i] = ps.maxLife[n];
      ps.size0[i] = ps.size0[n];
      ps.size1[i] = ps.size1[n];
      ps.alpha0[i] = ps.alpha0[n];
      ps.drag[i] = ps.drag[n];
      ps.grav[i] = ps.grav[n];
      ps.rise[i] = ps.rise[n];
      ps.anch[i] = ps.anch[n];
      ps.loc[i3] = ps.loc[n3]; ps.loc[i3 + 1] = ps.loc[n3 + 1]; ps.loc[i3 + 2] = ps.loc[n3 + 2];
      ps.lvel[i3] = ps.lvel[n3]; ps.lvel[i3 + 1] = ps.lvel[n3 + 1]; ps.lvel[i3 + 2] = ps.lvel[n3 + 2];
    }
  }

  const _pv = new THREE.Vector3();      // 锚定粒子换算用的临时向量（不分配）

  function psUpdate(ps, dt, host) {
    const pos = ps.pos, vel = ps.vel;
    const live = !!(host && host.alive && host.quat && host.pos);
    let i = 0;
    while (i < ps.count) {
      const l = ps.life[i] - dt;
      if (l <= 0) { psSwapRemove(ps, i); continue; }
      ps.life[i] = l;

      const i3 = i * 3;
      if (ps.anch[i]) {
        /* 锚定粒子：只在**机体系**里积分，再把局部坐标变换到世界。
           机体怎么滚、怎么偏、怎么翻，它都跟着一起转 —— 这就是"焊死"。 */
        if (live) {
          const d = Math.exp(-ps.drag[i] * dt);
          const lv = ps.lvel, lc = ps.loc;
          lv[i3] *= d; lv[i3 + 1] *= d; lv[i3 + 2] *= d;
          lc[i3] += lv[i3] * dt;
          lc[i3 + 1] += lv[i3 + 1] * dt;
          lc[i3 + 2] += lv[i3 + 2] * dt;
          _pv.set(lc[i3], lc[i3 + 1], lc[i3 + 2]).applyQuaternion(host.quat).add(host.pos);
          pos[i3] = _pv.x; pos[i3 + 1] = _pv.y; pos[i3 + 2] = _pv.z;
        } else {
          /* 宿主没了（阵亡/重生）：原地停下淡出，不能跟着新机体跑 */
          ps.anch[i] = 0;
          vel[i3] = 0; vel[i3 + 1] = 0; vel[i3 + 2] = 0;
        }
      } else {
        const d = Math.exp(-ps.drag[i] * dt);
        vel[i3] *= d; vel[i3 + 1] *= d; vel[i3 + 2] *= d;
        vel[i3 + 1] += ps.grav[i] * dt;
        vel[i3 + 1] += ps.rise[i] * dt;

        pos[i3] += vel[i3] * dt;
        pos[i3 + 1] += vel[i3 + 1] * dt;
        pos[i3 + 2] += vel[i3 + 2] * dt;
      }

      const t = 1 - l / ps.maxLife[i];      // 0 → 1 生命进度
      ps.size[i] = ps.size0[i] + (ps.size1[i] - ps.size0[i]) * t;
      // 透明度：先短暂保持再淡出，视觉上更有"余烬"感
      const fade = t < 0.12 ? (t / 0.12) : (1 - (t - 0.12) / 0.88);
      ps.alpha[i] = ps.alpha0[i] * U.clamp01(fade);
      i++;
    }

    ps.geo.setDrawRange(0, ps.count);
    if (ps.count > 0) {
      ps.geo.attributes.position.needsUpdate = true;
      ps.geo.attributes.aColor.needsUpdate = true;
      ps.geo.attributes.aSize.needsUpdate = true;
      ps.geo.attributes.aAlpha.needsUpdate = true;
    }
  }

  function psSpawn(ps, opt) {
    if (ps.count >= ps.max) {
      // 池满时淘汰最老的粒子，保证新特效永远可见
      psSwapRemove(ps, 0);
    }
    const i = ps.count++;
    const i3 = i * 3;
    ps.pos[i3] = opt.x; ps.pos[i3 + 1] = opt.y; ps.pos[i3 + 2] = opt.z;
    ps.vel[i3] = opt.vx || 0; ps.vel[i3 + 1] = opt.vy || 0; ps.vel[i3 + 2] = opt.vz || 0;
    ps.col[i3] = opt.r; ps.col[i3 + 1] = opt.g; ps.col[i3 + 2] = opt.b;
    ps.size0[i] = opt.size0;
    ps.size1[i] = opt.size1 !== undefined ? opt.size1 : opt.size0;
    ps.size[i] = opt.size0;
    ps.alpha0[i] = opt.alpha !== undefined ? opt.alpha : 1;
    ps.alpha[i] = ps.alpha0[i];
    ps.maxLife[i] = opt.life;
    ps.life[i] = opt.life;
    ps.drag[i] = opt.drag || 0;
    ps.grav[i] = opt.grav || 0;
    ps.rise[i] = opt.rise || 0;
    if (opt.anchor) {
      ps.anch[i] = 1;
      ps.loc[i3] = opt.lx || 0; ps.loc[i3 + 1] = opt.ly || 0; ps.loc[i3 + 2] = opt.lz || 0;
      ps.lvel[i3] = opt.lvx || 0; ps.lvel[i3 + 1] = opt.lvy || 0; ps.lvel[i3 + 2] = opt.lvz || 0;
    } else {
      ps.anch[i] = 0;
    }
    return i;
  }

  /* ============================================================ 冲击波环 */
  function makeRingPool(n) {
    const tex = AC.TX.ring();
    const list = [];
    for (let i = 0; i < n; i++) {
      const mat = new THREE.MeshBasicMaterial({
        map: tex, transparent: true, depthWrite: false, depthTest: true,
        blending: THREE.AdditiveBlending, side: THREE.DoubleSide, opacity: 0
      });
      const m = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat);
      m.visible = false;
      m.frustumCulled = false;
      list.push({ mesh: m, life: 0, maxLife: 0, s0: 0, s1: 0, a0: 0 });
    }
    return list;
  }

  /* ============================================================= Effects */
  const Effects = {

    scene: null,
    sparks: null,
    smoke: null,
    rings: null,
    _ringIdx: 0,
    _exBudget: 4,

    init(scene) {
      this.scene = scene;
      this.sparks = ParticleSystem(1500, AC.TX.spark(), THREE.AdditiveBlending);
      this.smoke = ParticleSystem(1100, AC.TX.smoke(), THREE.NormalBlending);
      scene.add(this.sparks.points);
      scene.add(this.smoke.points);

      this.rings = makeRingPool(12);
      for (let i = 0; i < this.rings.length; i++) scene.add(this.rings[i].mesh);

      /* ---- 引擎尾焰：**挂在机体坐标上的锥体**（第 80 轮）----
         旧版用粒子：每帧在喷口生成、速度方向 = 机体 -Z。粒子生成之后就"脱钩"了，
         飞机一转，粒子还按原来的世界速度飞，于是尾焰看起来会**横过来**、
         甚至甩到视野里。矢量喷口也不该这样 —— 尾焰的轴线永远是机尾方向。
         现在改成两个锥体 Mesh：位置/朝向每帧直接抄 `Player.pos/quat`，
         方向与机体**刚性绑定**，旋得再快也不会歪。粒子只保留给机外视角的
         火花点缀（那点飘散反而好看，且不影响"主焰"的方向感）。 */
      this._plumes = [];
      const plumeGeo = new THREE.ConeGeometry(0.30, 1, 14, 1, true);
      plumeGeo.rotateX(Math.PI / 2);     // 轴从 +Y 转到 +Z（机体后方）
      plumeGeo.translate(0, 0, 0.5);     // 锥尖落在原点（喷口），锥体向后延伸
      for (let i = 0; i < 2; i++) {
        const mat = new THREE.MeshBasicMaterial({
          color: 0xffb066, transparent: true, opacity: 0,
          blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide
        });
        const m = new THREE.Mesh(plumeGeo, mat);
        m.name = 'enginePlume' + i;
        m.visible = false;
        m.frustumCulled = false;
        scene.add(m);
        this._plumes.push(m);
      }

      return this;
    },

    /* 更新两股尾焰。throttle 0..1、burner 布尔；outside=false 时整体隐藏
       （驾驶舱视角看不见自己的尾焰）。 */
    updateEnginePlume(P, nozzles, outside) {
      const pl = this._plumes;
      if (!pl || !pl.length) return;
      if (!outside || !P || !P.alive || !nozzles || !nozzles.length) {
        for (let i = 0; i < pl.length; i++) pl[i].visible = false;
        return;
      }
      const th = U.clamp01(P.throttle);
      const burn = !!P.burnerActive;
      const t = (window.performance ? performance.now() : Date.now()) * 0.001;
      const baseLen = (0.7 + th * 1.9) * (burn ? 2.0 : 1);
      const baseOp = (0.12 + th * 0.5) * (burn ? 1.4 : 1);
      for (let i = 0; i < pl.length; i++) {
        const m = pl[i];
        const nz = nozzles[i] || nozzles[0];
        if (!nz) { m.visible = false; continue; }
        /* 位置/朝向**只由 pos+quat 决定**，一帧都不掺别的东西 ——
           这就是"焊死"。唯一在动的是长度与亮度的抖动（火焰本身的呼吸感），
           幅度 ±12%，肉眼只觉得在跳动，不会觉得"方向在变"。 */
        const flick = 0.94 + 0.06 * Math.sin(t * 47 + i * 1.7)
          + 0.05 * Math.sin(t * 113 + i * 0.9);
        m.position.set(nz.x, nz.y, nz.z).applyQuaternion(P.quat).add(P.pos);
        m.quaternion.copy(P.quat);
        m.scale.set(burn ? 1.35 : 1.1, burn ? 1.35 : 1.1, baseLen * flick);
        m.material.opacity = Math.min(baseOp * flick, burn ? 0.72 : 0.85);
        m.material.color.setHex(burn ? 0xffdcae : 0xffab5c);
        m.visible = true;

        /* 粒子焰羽：与锥体走**同一套机体系**（第 83 轮）。
           锥体给"主焰"的形体，粒子给"在抖、在散"的那层细节 ——
           两者都被 P.quat 焊死，谁也横不过来。 */
        if (this.engineFlame) this.engineFlame(P, nz, burn);
      }
    },

    onResize(heightPx, fovDeg) {
      const s = heightPx / (2 * Math.tan(U.rad(fovDeg) / 2));
      this.sparks.mat.uniforms.uScale.value = s;
      this.smoke.mat.uniforms.uScale.value = s;
    },

    /* --------------------------------------------------------- 基础发射 */
    _spawnSpark(x, y, z, vx, vy, vz, size0, size1, life, r, g, b, alpha, drag) {
      return psSpawn(this.sparks, {
        x: x, y: y, z: z, vx: vx, vy: vy, vz: vz,
        size0: size0, size1: size1, life: life,
        r: r, g: g, b: b, alpha: alpha,
        drag: drag === undefined ? 1.2 : drag
      });
    },

    _spawnSmoke(x, y, z, vx, vy, vz, size0, size1, life, shade, alpha, rise, drag) {
      const v = shade === undefined ? 0.45 : shade;
      return psSpawn(this.smoke, {
        x: x, y: y, z: z, vx: vx, vy: vy, vz: vz,
        size0: size0, size1: size1, life: life,
        r: v, g: v, b: v * 1.02, alpha: alpha === undefined ? 0.5 : alpha,
        drag: drag === undefined ? 0.9 : drag,
        rise: rise || 0
      });
    },

    /* ------------------------------------------------------------ 爆炸 */
    explosion(pos, scale, opt) {
      opt = opt || {};
      /* 削峰：多机同帧被击落时，如果每个都放满粒子，会在那一帧产生一个
         几十毫秒的尖刺（表现为"卡一下"）。超过预算的爆炸降级为小火花。 */
      if (this._exBudget <= 0) {
        this.hitSpark(pos, 0, 0, 0, 1.0, 0.82, 0.5, 8);
        return;
      }
      this._exBudget--;

      const s = U.clamp(scale || 1, 0.3, 6);
      const warm = opt.warm !== undefined ? opt.warm : 1.0;    // 1=橙黄, 0.3=偏蓝白
      const nBall = Math.round(CFG.fx.explosionParticles * U.clamp(s, 0.5, 3) * 0.7);
      const nSpark = Math.round(nBall * 1.4);
      const nSmoke = Math.round(nBall * 0.7);

      // ——火球：缓慢外扩、快速衰减
      for (let i = 0; i < nBall; i++) {
        const a = Math.random() * Math.PI * 2;
        const e = U.rand(-0.6, 0.95);
        const sp = U.rand(6, 34) * s;
        const cy = Math.sqrt(Math.max(0, 1 - e * e));
        const r = U.lerp(1.0, 0.98, warm);
        const g = U.lerp(1.0, 0.72, warm) * U.rand(0.72, 1.0);
        const b = U.lerp(1.0, 0.42, warm) * U.rand(0.35, 0.8);
        this._spawnSpark(
          pos.x, pos.y, pos.z,
          Math.cos(a) * cy * sp, e * sp + U.rand(2, 14), Math.sin(a) * cy * sp,
          U.rand(4, 12) * s, U.rand(14, 30) * s,
          U.rand(0.20, 0.46),
          r, g, b, 0.95, 2.6
        );
      }

      // ——火花：小而快，抛物线飞散
      for (let i = 0; i < nSpark; i++) {
        const a = Math.random() * Math.PI * 2;
        const e = U.rand(-0.35, 1.0);
        const sp = U.rand(26, 110) * s;
        const cy = Math.sqrt(Math.max(0, 1 - e * e));
        this._spawnSpark(
          pos.x, pos.y, pos.z,
          Math.cos(a) * cy * sp, e * sp, Math.sin(a) * cy * sp,
          U.rand(1.0, 2.6), U.rand(0.3, 1.0),
          U.rand(0.35, 1.05),
          1.0, U.rand(0.72, 0.95), U.rand(0.28, 0.55),
          1.0, 0.55
        );
      }

      // ——烟雾：膨胀、上浮、长残留
      for (let i = 0; i < nSmoke; i++) {
        const a = Math.random() * Math.PI * 2;
        const sp = U.rand(4, 26) * s;
        const cy = Math.cos(U.rand(-0.6, 1.0));
        this._spawnSmoke(
          pos.x + U.rand(-2, 2) * s, pos.y + U.rand(-2, 2) * s, pos.z + U.rand(-2, 2) * s,
          Math.cos(a) * cy * sp, U.rand(3, 16), Math.sin(a) * cy * sp,
          U.rand(6, 14) * s, U.rand(26, 62) * s,
          U.rand(1.3, 2.6),
          U.rand(0.14, 0.40), U.rand(0.28, 0.52),
          3.2, 0.55
        );
      }

      this.ring(pos, 6 * s, 26 * s, 0.42, 0.85);
      if (s >= 2) this.ring(pos, 4 * s, 40 * s, 0.6, 0.45);
    },

    /* --------------------------------------------------- 干扰弹燃烧特效 */
    /* 干扰弹的"本体"是 Projectiles 里的一个 Sprite（billboard 亮点），
       这里补的是它拖在身后的火星与白烟 —— 这两样是红外诱饵最直观的视觉符号。 */
    flareBurn(pos, vx, vy, vz) {
      this._spawnSpark(
        pos.x, pos.y, pos.z,
        vx * 0.15 + U.rand(-4, 4), vy * 0.15 + U.rand(-4, 4), vz * 0.15 + U.rand(-4, 4),
        U.rand(2.0, 4.2), U.rand(0.4, 1.2),
        U.rand(0.20, 0.42),
        1.0, U.rand(0.86, 0.98), U.rand(0.46, 0.72),
        1.0, 1.6
      );
      if (Math.random() < 0.55) {
        this._spawnSmoke(
          pos.x, pos.y, pos.z,
          U.rand(-2, 2), U.rand(-1, 2), U.rand(-2, 2),
          U.rand(1.0, 2.2), U.rand(5, 11),
          U.rand(0.5, 1.1),
          U.rand(0.62, 0.86), U.rand(0.20, 0.34),
          0.4, 1.0
        );
      }
    },

    /* -------------------------------------------------------- 命中火花 */
    hitSpark(pos, dirX, dirY, dirZ, r, g, b, count) {
      const n = count || CFG.fx.hitSparkParticles;
      for (let i = 0; i < n; i++) {
        const a = Math.random() * Math.PI * 2;
        const sp = U.rand(14, 52);
        const cy = Math.cos(U.rand(-0.5, 1.0));
        this._spawnSpark(
          pos.x, pos.y, pos.z,
          dirX * U.rand(2, 16) + Math.cos(a) * cy * sp,
          dirY * U.rand(2, 16) + Math.sin(a) * cy * sp * 0.6,
          dirZ * U.rand(2, 16) + Math.sin(a) * cy * sp,
          U.rand(0.8, 2.0), U.rand(0.2, 0.7),
          U.rand(0.16, 0.42),
          r === undefined ? 1.0 : r,
          g === undefined ? 0.85 : g,
          b === undefined ? 0.42 : b,
          1.0, 0.9
        );
      }
    },

    /* 装甲命中（无爆炸，只有细碎火花） */
    armorSpark(pos) {
      this.hitSpark(pos, 0, 0, 0, 1.0, 0.92, 0.72, 5);
    },

    /* ---------------------------------------------------------- 冲击波 */
    ring(pos, s0, s1, life, alpha) {
      const pool = this.rings;
      const it = pool[this._ringIdx % pool.length];
      this._ringIdx++;
      it.mesh.position.copy(pos);
      it.mesh.visible = true;
      it.life = life;
      it.maxLife = life;
      it.s0 = s0;
      it.s1 = s1;
      it.a0 = alpha === undefined ? 0.8 : alpha;
      it.mesh.scale.set(s0, s0, 1);
      it.mesh.material.opacity = it.a0;
      return it;
    },

    /* ------------------------------------------------- 引擎尾焰 / 拖尾
       【本轮修·尾焰跑到机头前面】发射点过去传的是 `Player.pos`（**机体中心**），
       不是喷口。后视时相机就在机体中心后方约 10cm，粒子直接在镜头前炸开，
       做机动（机尾甩动）时看起来就是"尾焰跑到前面去了"。
       现在由 12-game 按 `AC.Cockpit.NOZZLES`（机体局部坐标）算出**每个喷口的
       世界坐标**逐个调用 —— 双发就是两股，跟着机尾一起动。

       参数直接给 x/y/z（不传 Vector3）：两个喷口每帧各调一次，
       走 Vector3 会每帧两次分配。抖动 ±0.12 ≈ 喷口半径的一半。 */
    /* 【第 83 轮 · 重写】引擎尾焰粒子 —— 参数从"世界速度"改成"**机体系局部速度**"。
       旧版传的是世界系速度（backX*30~70 m/s），粒子一生成就与机体脱钩：
       飞机一滚，它们还按原方向飞 ⇒ 玩家看到"尾焰横过来"。
       现在每颗粒子都带 `anchor:true`，位置由 `P.pos + P.quat·loc` 每帧反算，
       局部速度只有 9~20 m/s、寿命 0.10~0.24 s ⇒ 焰羽只有 1~3 m 长，
       机体怎么转它都咬在喷口后面。 */
    engineFlame(P, nz, afterburner) {
      if (!P || !nz || !P.pos || !P.quat) return;
      const burn = !!afterburner;
      const n = burn ? 2 : 1;
      const warm = burn ? 1 : 0.78;
      for (let i = 0; i < n; i++) {
        const lx = nz.x + U.rand(-0.075, 0.075);
        const ly = nz.y + U.rand(-0.075, 0.075);
        const lz = nz.z + U.rand(-0.02, 0.06);
        /* 生成时先把世界坐标算好，避免第一帧出现在原点 */
        _pv.set(lx, ly, lz).applyQuaternion(P.quat).add(P.pos);
        psSpawn(this.sparks, {
          x: _pv.x, y: _pv.y, z: _pv.z,
          vx: 0, vy: 0, vz: 0,
          size0: U.rand(0.85, 1.45),
          size1: U.rand(1.9, 3.2),
          life: U.rand(0.10, burn ? 0.24 : 0.19),
          r: U.lerp(0.92, 1.0, warm),
          g: U.lerp(0.58, 0.92, warm),
          b: U.lerp(0.24, 0.70, warm),
          alpha: 0.75,
          drag: 1.7,
          anchor: true,
          lx: lx, ly: ly, lz: lz,
          lvx: U.rand(-1.2, 1.2),
          lvy: U.rand(-1.2, 1.2),
          lvz: U.rand(9, 20) * (burn ? 1.5 : 1)   // 机体系 +Z = 机尾方向
        });
      }
    },

    /* 导弹尾迹：以固定间隔调用，形成一条烟带 */
    missileTrail(pos, vx, vy, vz, damage) {
      const k = damage ? 0.6 : 1.0;
      this._spawnSmoke(
        pos.x, pos.y, pos.z,
        U.rand(-3, 3), U.rand(-2, 2), U.rand(-3, 3),
        U.rand(1.6, 3.0) * k, U.rand(8, 16) * k,
        U.rand(0.7, 1.3),
        U.rand(0.55, 0.82), U.rand(0.30, 0.46),
        0.9, 1.4
      );
      this._spawnSpark(
        pos.x, pos.y, pos.z, 0, 0, 0,
        U.rand(1.4, 2.6), U.rand(0.2, 0.6), 0.16,
        1.0, 0.72, 0.34, 0.95, 2.0
      );
    },

    /* 受损拖烟（敌机重伤 / 玩家重伤） */
    damageSmoke(pos, intensity) {
      const k = intensity === undefined ? 1 : intensity;
      this._spawnSmoke(
        pos.x, pos.y, pos.z,
        U.rand(-2, 2), U.rand(-1, 1), U.rand(-2, 2),
        U.rand(2.4, 5.0), U.rand(14, 30),
        U.rand(0.9, 1.7),
        U.rand(0.10, 0.26) * (2 - k),
        U.rand(0.30, 0.52) * k,
        1.5, 1.1
      );
      if (Math.random() < 0.45) {
        this._spawnSpark(
          pos.x, pos.y, pos.z, U.rand(-6, 6), U.rand(-3, 3), U.rand(-6, 6),
          U.rand(0.8, 1.8), 0.2, U.rand(0.10, 0.24),
          1.0, 0.5, 0.2, 0.8, 1.6
        );
      }
    },

    /* 舰艇尾流：白色泡沫。低矮、横向散开、缓慢消散 ——
       舰艇没有尾流会像"停在海上"，这是最便宜的一条"船在动"的线索。
       用 alpha 烟池（不是火花池）：泡沫是漫反射的白色，不该走加法混合。 */
    wake(x, y, z, spread) {
      const sp = spread || 8;
      this._spawnSmoke(
        x + U.rand(-5, 5), y + 0.5, z + U.rand(-5, 5),
        U.rand(-sp, sp), U.rand(0.5, 3), U.rand(-sp, sp),
        U.rand(7, 13), U.rand(22, 40),
        U.rand(1.5, 2.6),
        U.rand(0.84, 0.96), U.rand(0.90, 0.99), U.rand(0.94, 1.0),
        1.8, 1.6
      );
    },

    /* 水面/地面命中水花 */
    splash(pos, scale) {
      const s = scale || 1;
      for (let i = 0; i < 14 * s; i++) {
        const a = Math.random() * Math.PI * 2;
        const sp = U.rand(12, 52) * s;
        this._spawnSmoke(
          pos.x, pos.y + 1, pos.z,
          Math.cos(a) * sp, U.rand(14, 42), Math.sin(a) * sp,
          U.rand(3, 8) * s, U.rand(16, 34) * s,
          U.rand(0.7, 1.5),
          U.rand(0.62, 0.88), U.rand(0.28, 0.55),
          0, 1.3
        );
      }
    },

    /* ------------------------------------------------------------ update */
    update(dt, camera) {
      // 每帧重置爆炸预算：削峰只在"同一帧内"生效，跨帧不累计
      this._exBudget = CFG.fx.maxExplosionsPerFrame;
      psUpdate(this.sparks, dt, AC.Player);
      psUpdate(this.smoke, dt);

      const pool = this.rings;
      for (let i = 0; i < pool.length; i++) {
        const it = pool[i];
        if (it.life <= 0) { if (it.mesh.visible) it.mesh.visible = false; continue; }
        it.life -= dt;
        const t = 1 - Math.max(0, it.life) / it.maxLife;
        const s = U.lerp(it.s0, it.s1, Math.pow(t, 0.55));
        it.mesh.scale.set(s, s, 1);
        it.mesh.material.opacity = it.a0 * (1 - t) * (1 - t);
        it.mesh.quaternion.copy(camera.quaternion);
        if (it.life <= 0) it.mesh.visible = false;
      }
    },

    clear() {
      this.sparks.count = 0;
      this.smoke.count = 0;
      this.sparks.geo.setDrawRange(0, 0);
      this.smoke.geo.setDrawRange(0, 0);
      for (let i = 0; i < this.rings.length; i++) {
        this.rings[i].life = 0;
        this.rings[i].mesh.visible = false;
      }
    }
  };

  AC.Effects = Effects;

})(window.AC = window.AC || {});
