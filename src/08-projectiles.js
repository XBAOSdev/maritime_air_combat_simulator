/* ============================================================================
 * 08-projectiles.js —— 曳光弹 / 导弹 / 干扰弹（对象池 + 连续碰撞检测）
 *
 * 关键设计：
 *  · 子弹用"曳光条"表现（拖长的发光几何体），高速下不会出现断点虚线；
 *  · 碰撞用 上一帧位置→当前位置 的线段做点线距离检测，
 *    避免 1300 m/s 的弹丸在一帧内(约 21 m)穿过目标造成"穿模漏判"；
 *  · 全部走对象池，运行期零 new，避免 GC 造成的掉帧。
 *
 * 【阵营规则】owner 三选一：player / ally / enemy。
 *  · player / ally 的子弹只打 "enemy"（无友伤：玩家的子弹永远不会误伤友军）；
 *  · enemy 的子弹只打玩家与友军；
 *  · 玩家子弹额外可以打爆来袭导弹（机炮反导）。
 *
 * 【导弹对抗】来袭导弹在接近到 checkRange 时做**一次**终局判定，掷骰顺序：
 *    1) 干扰弹欺骗 —— 每发诱饵独立掷骰（p = 1 − (1 − p单发)^n），
 *       p单发 由"来袭方位"决定：纯尾追 0.14 / 迎头 0.012。
 *       因为要连撒成一片才有高概率，所以"按住 X"是有意义的动作，
 *       而"迎头来的导弹撒干扰弹基本没用"这条战术判断依然成立。
 *    2) 机动摆脱 —— 概率随玩家角活动量上升（0.05 → 0.42）。
 *    3) 都不成立 → 正常命中。
 *  被欺骗 / 被摆脱的导弹标记为 harmless，只会炸出特效，不造成任何伤害。
 * ========================================================================== */
(function (AC) {
  'use strict';

  const U = AC.U;
  const CFG = AC.CFG;

  const MAX_BULLETS = 460;      // 射速翻倍 + 同屏飞机变多，池子相应放大
  /* 【第 51 轮】72 → 110：垂发改成 18 km 射程 + 35 s 弹道之后，
     两支舰队 15 艘舰的齐射在空中的数量就有 50 发以上，
     72 发的池子会被舰载弹占满 → 玩家那发**根本发不出去**
     （用户报的"导弹射出后什么都没碰到就没了"，有一部分就是这个）。
     空中上限同时靠 vls.cooldown 18→24 压住，别让池子长期贴着上限。 */
  const MAX_MISSILES = 110;
  /* 干扰弹池：干扰弹改成 10 发/秒连发后，单机在 4.2s 燃烧期内最多同时存在
     42 发。320 的池子能容纳"玩家连撒 + 两三架 AI 同时在躲导弹"的峰值，
     再往上才走"回收最老一发"的兜底路径。 */
  const MAX_FLARES = 320;

  /* 导弹的唯一序号。导弹是对象池复用的（同一个对象会被反复发射），
     引用本身不能当身份 —— RWR 的「新威胁」判定需要"这一发"和"上一发"
     区分得开，所以每次发射都盖一个新号。 */
  let MISSILE_UID = 1;

  /* --------------------------------------------------------------- 几何 */
  let BULLET_GEO = null;
  function bulletGeometry() {
    if (BULLET_GEO) return BULLET_GEO;
    const g = new THREE.CylinderGeometry(0.26, 0.26, 1, 5, 1, true);
    g.rotateX(Math.PI / 2);      // 沿 +Z 方向延伸，配合 lookAt 使用
    BULLET_GEO = g;
    return g;
  }

  function missileMesh(accentColor) {
    const grp = new THREE.Group();

    const bodyMat = new THREE.MeshPhongMaterial({
      color: 0xd6dade, specular: 0x50565c, shininess: 60, flatShading: true
    });
    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.15, 2.0, 7), bodyMat);
    body.rotation.x = Math.PI / 2;
    grp.add(body);

    const noseMat = new THREE.MeshPhongMaterial({
      color: 0x9aa2ab, specular: 0x60666c, shininess: 70, flatShading: true
    });
    const nose = new THREE.Mesh(new THREE.ConeGeometry(0.15, 0.55, 7), noseMat);
    nose.rotation.x = -Math.PI / 2;
    nose.position.z = -1.27;
    grp.add(nose);

    const finMat = new THREE.MeshPhongMaterial({
      color: accentColor || 0x5a6168, specular: 0x33383d, shininess: 30, flatShading: true
    });
    for (let i = 0; i < 4; i++) {
      const fin = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.05, 0.5), finMat);
      fin.position.z = 0.82;
      fin.rotation.z = (Math.PI / 4) + (i * Math.PI / 2);
      fin.rotation.y = 0;
      const holder = new THREE.Group();
      holder.rotation.z = i * Math.PI / 2;
      holder.add(fin);
      grp.add(holder);
    }

    // 尾焰
    const flameMat = new THREE.MeshBasicMaterial({
      color: 0xffc46a, transparent: true, opacity: 0.92,
      blending: THREE.AdditiveBlending, depthWrite: false
    });
    const flame = new THREE.Mesh(new THREE.ConeGeometry(0.17, 1.5, 7), flameMat);
    flame.rotation.x = Math.PI / 2;
    flame.position.z = 1.7;
    grp.add(flame);
    grp.userData.flame = flame;

    return grp;
  }

  /* =============================================================== 主体 */
  const Projectiles = {

    scene: null,

    bullets: [],
    bulletsAlive: 0,
    missiles: [],
    missilesAlive: 0,
    flares: [],
    flaresAlive: 0,
    /* 联机：由 24-mp-battle 每帧从快照写入的其他玩家/房主的干扰弹，格式 [x,y,z,redFlag,scale,owner]。只用于红外诱饵判定。 */
    foreignFlares: [],

    matPlayer: null,
    matEnemy: null,
    matAlly: null,
    matFlareBlue: null,
    matFlareRed: null,

    _flareIdx: 0,

    init(scene) {
      this.scene = scene;

      // 玩家曳光弹：偏荧光绿黄，与 HUD 同色系
      this.matPlayer = new THREE.MeshBasicMaterial({
        color: 0xb6ff6e, transparent: true, opacity: 0.92,
        blending: THREE.AdditiveBlending, depthWrite: false, fog: false
      });
      // 敌方曳光弹：橙红，一眼区分敌我
      this.matEnemy = new THREE.MeshBasicMaterial({
        color: 0xff7038, transparent: true, opacity: 0.92,
        blending: THREE.AdditiveBlending, depthWrite: false, fog: false
      });
      // 友军曳光弹：青蓝（和敌方橙红、玩家黄绿都不同）
      this.matAlly = new THREE.MeshBasicMaterial({
        color: 0x6fd8ff, transparent: true, opacity: 0.92,
        blending: THREE.AdditiveBlending, depthWrite: false, fog: false
      });

      const geo = bulletGeometry();

      for (let i = 0; i < MAX_BULLETS; i++) {
        const mesh = new THREE.Mesh(geo, this.matPlayer);
        mesh.visible = false;
        mesh.frustumCulled = false;
        mesh.renderOrder = 20;
        scene.add(mesh);
        this.bullets.push({
          active: false, mesh: mesh, owner: 'player',
          px: 0, py: 0, pz: 0,          // 上一帧位置（用于连续碰撞）
          x: 0, y: 0, z: 0,
          vx: 0, vy: 0, vz: 0,
          life: 0, damage: 0, radius: 0.3, tracer: 22
        });
      }

      for (let i = 0; i < MAX_MISSILES; i++) {
        const mesh = missileMesh(i % 2 === 0 ? 0x4a525a : 0x6a4a5a);
        mesh.visible = false;
        mesh.renderOrder = 19;
        scene.add(mesh);
        this.missiles.push({
          active: false, mesh: mesh, owner: 'player',
          uid: 0,
          x: 0, y: 0, z: 0,
          dx: 0, dy: 0, dz: -1,
          speed: 0, life: 0, damage: 0,
          target: null, spec: null,
          trailTimer: 0, armed: 0,
          /* 对抗状态 */
          terminalDone: false, decoy: null, evaded: false, harmless: false,
          ownerSide: 'blue'
        });
      }

      /* ---- 干扰弹 ----
         共用两个 Sprite 材质（蓝方 / 红方），靠"随生命衰减的缩放"来做熄灭，
         而不是每个实例一份材质 —— 240 个 Sprite 只有 2 次材质切换。 */
      const flareTex = AC.TX.flare();
      this.matFlareBlue = new THREE.SpriteMaterial({
        map: flareTex, transparent: true, depthWrite: false, depthTest: true,
        blending: THREE.AdditiveBlending, color: 0xfff4d8, fog: false
      });
      this.matFlareRed = new THREE.SpriteMaterial({
        map: flareTex, transparent: true, depthWrite: false, depthTest: true,
        blending: THREE.AdditiveBlending, color: 0xffc07a, fog: false
      });
      for (let i = 0; i < MAX_FLARES; i++) {
        const sp = new THREE.Sprite(this.matFlareBlue);
        sp.visible = false;
        sp.renderOrder = 21;
        scene.add(sp);
        this.flares.push({
          active: false, mesh: sp, side: 'blue',
          x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0,
          life: 0, maxLife: 1, scale0: 6,
          ax: 0, ay: 0, az: 0, ejectT: 0, ejectMax: 1, age: 0, seed: 0
        });
      }

      return this;
    },

    /* ------------------------------------------------------- 发射曳光弹 */
    fireBullet(opt) {
      let b = null;
      for (let i = 0; i < this.bullets.length; i++) {
        const it = this.bullets[i];
        if (!it.active) { b = it; break; }
      }
      if (!b) return null;    // 池满则丢弃（正常不会发生）

      b.active = true;
      b.owner = opt.owner; b.shooter = opt.shooter || null;
      b.mesh.material = opt.owner === 'player' ? this.matPlayer
        : (opt.owner === 'ally' ? this.matAlly : this.matEnemy);
      b.mesh.visible = true;

      b.x = opt.x; b.y = opt.y; b.z = opt.z;
      b.px = b.x; b.py = b.y; b.pz = b.z;
      b.vx = opt.vx; b.vy = opt.vy; b.vz = opt.vz;
      b.life = opt.life;
      b.damage = opt.damage;
      b.tracer = opt.tracer || 22;

      const len = Math.sqrt(b.vx * b.vx + b.vy * b.vy + b.vz * b.vz) || 1;
      b.mesh.lookAt(b.x + b.vx / len, b.y + b.vy / len, b.z + b.vz / len);
      b.mesh.scale.set(1, 1, b.tracer);
      b.mesh.position.set(b.x, b.y, b.z);

      this.bulletsAlive++;
      return b;
    },

    /* 玩家开火：从枪口发射，带散布与速度继承
     * aimDir（可选）—— 机炮自动锁定时算出的**提前量方向**。
     *   给了它就用它当弹道基准，否则用机头方向。扳机不在这里判断：
     *   锁定只决定"枪口指哪"，什么时候开火仍然由玩家决定。
     */
    playerFire(origin, forward, right, up, inheritVx, inheritVy, inheritVz, aimDir) {
      const g = CFG.player.gun;
      const spread = U.rad(g.spread);

      /* 弹道基准 + 散布正交基。
         散布锥必须建在**基准方向自己**的两轴上：若只把 forward 换成提前量
         方向而沿用机体的 right/up，两轴与基准不再正交，锥会被斜着压扁
         （散布从圆变成歪椭圆，竖直方向明显偏窄）。 */
      let bx, by, bz, rx, ry, rz, ux, uy, uz;
      if (aimDir) {
        bx = aimDir.x; by = aimDir.y; bz = aimDir.z;
        const bl = Math.sqrt(bx * bx + by * by + bz * bz) || 1;
        bx /= bl; by /= bl; bz /= bl;
        const t = Math.abs(by) < 0.9 ? UP : RIGHT;
        RX.crossVectors(aimDir, t).normalize();
        UY.crossVectors(RX, aimDir).normalize();
        rx = RX.x; ry = RX.y; rz = RX.z;
        ux = UY.x; uy = UY.y; uz = UY.z;
      } else {
        bx = forward.x; by = forward.y; bz = forward.z;
        rx = right.x; ry = right.y; rz = right.z;
        ux = up.x; uy = up.y; uz = up.z;
      }

      // 在准直方向的小锥内随机偏置
      const a = Math.random() * Math.PI * 2;
      const r = Math.sqrt(Math.random()) * spread;
      const ca = Math.cos(a) * Math.tan(r), sa = Math.sin(a) * Math.tan(r);

      let dx = bx + rx * ca + ux * sa;
      let dy = by + ry * ca + uy * sa;
      let dz = bz + rz * ca + uz * sa;
      const dl = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
      dx /= dl; dy /= dl; dz /= dl;

      const inh = g.inheritVelocity;
      return this.fireBullet({
        owner: 'player',
        x: origin.x, y: origin.y, z: origin.z,
        vx: dx * g.speed + inheritVx * inh,
        vy: dy * g.speed + inheritVy * inh,
        vz: dz * g.speed + inheritVz * inh,
        life: g.life,
        damage: g.damage,
        tracer: 24
      });
    },

    /* 敌/友机开火：origin 为机头位置，aimDir 为已算好提前量的方向
     * opt.owner       —— 'enemy' | 'ally'
     * opt.spreadMul   —— 散布倍率（由 AI 依据"目标机动强度 + 距离"给出）
     * opt.damageScale —— 伤害缩放（后期波次用）
     */
    enemyFire(origin, aimDir, gunSpec, opt) {
      opt = opt || {};
      const spreadMul = opt.spreadMul === undefined ? 1 : opt.spreadMul;
      const spread = U.rad(gunSpec.spread * spreadMul);
      const a = Math.random() * Math.PI * 2;
      const r = Math.sqrt(Math.random()) * spread;
      const ca = Math.cos(a) * Math.tan(r), sa = Math.sin(a) * Math.tan(r);

      /* 构造与 aimDir 垂直的两个基向量。
         这里刻意复用模块级临时向量：旧版每发子弹 new 三个 Vector3，
         在"22 发/s × 十几个目标"的规模下会变成持续的 GC 压力。 */
      const t1 = Math.abs(aimDir.y) < 0.9 ? UP : RIGHT;
      RX.crossVectors(aimDir, t1).normalize();
      UY.crossVectors(RX, aimDir).normalize();

      let dx = aimDir.x + RX.x * ca + UY.x * sa;
      let dy = aimDir.y + RX.y * ca + UY.y * sa;
      let dz = aimDir.z + RX.z * ca + UY.z * sa;
      const dl = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;

      return this.fireBullet({
        owner: opt.owner || 'enemy',
        x: origin.x, y: origin.y, z: origin.z,
        vx: (dx / dl) * gunSpec.speed,
        vy: (dy / dl) * gunSpec.speed,
        vz: (dz / dl) * gunSpec.speed,
        life: gunSpec.life,
        damage: gunSpec.damage * (opt.damageScale || 1),
        tracer: 20,
        shooter: opt.shooter || null
      });
    },

    /* ----------------------------------------------------------- 导弹 */
    launchMissile(opt) {
      let m = null;
      for (let i = 0; i < this.missiles.length; i++) {
        const it = this.missiles[i];
        if (!it.active) { m = it; break; }
      }
      if (!m) return null;

      m.active = true;
      m.uid = MISSILE_UID++;     // 每次发射换新号（RWR 用它区分"新来袭"）
      /* 导弹是对象池复用的：航迹采样状态必须清干净，否则本次发射
         会拿上一次的航迹头连线，在发射点拉出一条几十上百米的假烟。 */
      m._tq = null; m._thOK = 0; m._trailT = 0;
      m.owner = opt.owner; m.shooter = opt.shooter || null;
      m.ownerSide = opt.owner === 'enemy' ? 'red' : 'blue';
      m.mesh.visible = true;
      m.x = opt.x; m.y = opt.y; m.z = opt.z;
      m.dx = opt.dx; m.dy = opt.dy; m.dz = opt.dz;
      m.speed = opt.speed;
      m.life = opt.life;
      m.damage = opt.damage;
      m.target = opt.target || null;
      m.spec = opt.spec;
      m.trailTimer = 0;
      m.armed = opt.armDelay || 0.12;
      m.terminalDone = false;
      m.decoy = null;
      m.evaded = false;
      m.harmless = false;
      /* alive：与飞机/舰艇一致的"还活着"语义。
         反导导弹（ADM）的目标**就是另一枚导弹**，制导逻辑要读目标的 alive，
         所以导弹自己也得有这个字段。 */
      m.alive = true;
      m.isAdm = (opt.spec && opt.spec.isAdm) ? 1 : 0;
      m.weaveT = 0;
      /* ---- 【第 51 轮】垂发分段弹道 ----
         profile 只有舰载垂发弹带：apex/boostSpeed/cruiseSpeed/arcTurnRate/
         terminalDist/terminalSpeed。飞机射出的导弹不带，走原来那条弹道。 */
      m.prof = opt.profile || null;
      m.phase = m.prof ? 'boost' : null;
      m.pt = 0;
      /* 近防炮拦弹的两段判定点：必须随每次发射复位 ——
         对象池复用时不清，第二发导弹会带着上一发的"已判定"标记，
         等于整支舰队的近防炮对它完全失效。 */
      m._ciwsFar = false;
      m._ciwsNear = false;

      m.mesh.position.set(m.x, m.y, m.z);
      m.mesh.lookAt(m.x + m.dx, m.y + m.dy, m.z + m.dz);

      this.missilesAlive++;
      return m;
    },

    /* 玩家 / 友军释放干扰弹（一条红外诱饵） */
    releaseFlare(opt) {
      let f = null;
      for (let i = 0; i < this.flares.length; i++) {
        const it = this.flares[this._flareIdx % this.flares.length];
        this._flareIdx++;
        if (!it.active) { f = it; break; }
      }
      if (!f) {
        // 池满：强制回收最老的一发（干扰弹允许无限连放，不能因为池子满而失效）
        f = this.flares[this._flareIdx % this.flares.length];
        this._flareIdx++;
      }

      f.active = true;
      f.side = opt.side || 'blue';
      f.mesh.material = f.side === 'red' ? this.matFlareRed : this.matFlareBlue;
      f.mesh.visible = true;
      f.x = opt.x; f.y = opt.y; f.z = opt.z;
      f.vx = opt.vx; f.vy = opt.vy; f.vz = opt.vz;
      f.life = CFG.player.flare.life;
      f.maxLife = f.life;
      f.scale0 = opt.scale || 6;
      const _EA = CFG.player.flare.ejectAccel || {};
      f.ax = opt.ax || 0; f.ay = opt.ay || 0; f.az = opt.az || 0;
      f.ejectMax = _EA.time == null ? 0.42 : _EA.time; f.ejectT = f.ejectMax;
      f.age = 0; f.seed = Math.random() * Math.PI * 2;
      f.mesh.position.set(f.x, f.y, f.z);
      f.mesh.scale.setScalar(f.scale0);
      return f;
    },

    /* ----------------------------------------------------------- update */
    update(dt, ctx) {
      this._updateBullets(dt, ctx);
      this._updateMissiles(dt, ctx);
      this._updateFlares(dt);
    },

    _updateBullets(dt, ctx) {
      const player = ctx.player;
      const enemies = ctx.enemies;
      const allies = ctx.allies;
      const world = ctx.world;
      const handlers = ctx.handlers;
      const list = this.bullets;
      const seaLevel = CFG.world.seaLevel;
      const interceptR = CFG.combat.gunInterceptRadius;
      const missiles = this.missiles;

      let alive = 0;

      for (let i = 0; i < list.length; i++) {
        const b = list[i];
        if (!b.active) continue;

        b.life -= dt;
        if (b.life <= 0) { this._killBullet(b); continue; }

        // 记录上一帧位置（连续碰撞检测的起点）
        b.px = b.x; b.py = b.y; b.pz = b.z;
        b.x += b.vx * dt;
        b.y += b.vy * dt;
        b.z += b.vz * dt;

        // ——地形 / 海面命中
        const gh = world.groundHeightAt(b.x, b.z);
        if (b.y <= Math.max(seaLevel, gh)) {
          const ground = gh > 0.5;
          AC.Effects.hitSpark(
            { x: b.x, y: b.y, z: b.z }, 0, 1, 0,
            ground ? 0.95 : 0.72, ground ? 0.82 : 0.92, ground ? 0.55 : 1.0, 4
          );
          if (!ground && Math.random() < 0.4) {
            AC.Effects.splash({ x: b.x, y: 0, z: b.z }, 0.6);
          }
          this._killBullet(b);
          continue;
        }

        // ——世界边界外自动消失（防止无限飞行）
        if (Math.abs(b.x) > 26000 || Math.abs(b.z) > 26000 || b.y > CFG.world.hardCeiling + 2000) {
          this._killBullet(b);
          continue;
        }

        let hit = false;

        if (b.owner === 'enemy') {
          /* ---- 敌军子弹：只能打玩家与友军（不会误伤友机） ---- */
          if (player && player.alive) {
            const d = U.distPointSegment(
              player.x, player.y, player.z,
              b.px, b.py, b.pz, b.x, b.y, b.z
            );
            if (d <= CFG.player.hitRadius) {
              /* 玩家挨 AI 机炮：单发伤害按 CFG.combat.playerGunHitDamage（5）
                 固定结算，不再随机型/伤害缩放浮动 —— 数值语义一目了然，
                 调平衡只动 CFG。 */
              handlers.onPlayerDamaged(
                CFG.combat.playerGunHitDamage || b.damage, b.x, b.y, b.z, 'gun', b.shooter);
              hit = true;
            }
          }
          if (!hit && allies) {
            for (let k = 0; k < allies.length; k++) {
              const a = allies[k];
              if (!a.alive) continue;
              const d = U.distPointSegment(a.x, a.y, a.z, b.px, b.py, b.pz, b.x, b.y, b.z);
              if (d <= a.hitRadius) {
                handlers.onAllyDamaged(a, b.damage, b.x, b.y, b.z, b.shooter, 'gun');
                hit = true;
                break;
              }
            }
          }
        } else {
          /* ---- 玩家 / 友军子弹：只能打敌机 ---- */
          for (let k = 0; k < enemies.length; k++) {
            const e = enemies[k];
            if (!e.alive) continue;
            const d = U.distPointSegment(
              e.x, e.y, e.z,
              b.px, b.py, b.pz, b.x, b.y, b.z
            );
            if (d <= e.hitRadius) {
              /* 【本轮新增】把子弹归属传给结算层 —— 友军击落的敌机
                 不能再记到玩家头上（命中/击杀提示与得分都按归属分流）。 */
              handlers.onEnemyDamaged(e, b.damage, b.x, b.y, b.z, b.owner, 'gun', b.shooter);
              hit = true;
              break;
            }
          }

          /* ---- 对海：舰体也能吸收子弹 ----
             舰体只吃很小比例的伤害（Sea.hitByBullet 里乘 0.08），
             机炮在这个模式里的真正用途是**拆炮塔**（炮塔有独立血量，
             被拆 2 分钟后由舰员修复）。对空模式里 AC.Sea.active 为假，
             这一段完全不执行。 */
          if (!hit && AC.Sea && AC.Sea.active && AC.Sea.hitByBullet) {
            if (AC.Sea.hitByBullet(b)) hit = true;
          }

          /* ---- 机炮反导 ----
             只有玩家自己（不是友军）能打爆来袭导弹：这是玩家的一项主动防御手段，
             判定半径给得比较宽（3.6m + 弹径），否则在 1300m/s 的弹速下太难命中。 */
          if (!hit && b.owner === 'player') {
            for (let k = 0; k < missiles.length; k++) {
              const m = missiles[k];
              if (!m.active || m.owner !== 'enemy' || m.armed > 0) continue;
              const d = U.distPointSegment(m.x, m.y, m.z, b.px, b.py, b.pz, b.x, b.y, b.z);
              if (d <= interceptR) {
                handlers.onMissileDefeated(m, 'gun');
                this._killBullet(b);
                hit = true;
                break;
              }
            }
          }
        }

        if (hit) { this._killBullet(b); continue; }

        // 同步渲染体
        const len = Math.sqrt(b.vx * b.vx + b.vy * b.vy + b.vz * b.vz) || 1;
        b.mesh.position.set(b.x, b.y, b.z);
        b.mesh.lookAt(b.x + b.vx / len, b.y + b.vy / len, b.z + b.vz / len);
        alive++;
      }

      this.bulletsAlive = alive;
    },

    _killBullet(b) {
      b.active = false;
      b.mesh.visible = false;
    },

    /* ------------------------------------------------------- 干扰弹更新 */
    _updateFlares(dt) {
      const list = this.flares;
      let alive = 0;
      for (let i = 0; i < list.length; i++) {
        const f = list[i];
        if (!f.active) continue;
        f.life -= dt;
        if (f.life <= 0) {
          f.active = false;
          f.mesh.visible = false;
          continue;
        }

        /* 第 188 轮：空气阻力 + 重力 + 出舱短时喷射加速度。
           发射初速已经在 releaseFlare 里继承载机前向速度；前 0.42s 再按发射瞬间机体系向后/外/下加速，
           随后喷射结束，只剩与速度反向的空气阻力和重力，诱饵逐渐减速、下沉、变暗熄灭。 */
        const FF = CFG.player.flare || {};
        const grav = FF.gravity == null ? 18 : FF.gravity;
        let ax = 0, ay = -grav, az = 0;
        if (f.ejectT > 0) {
          const burn = Math.min(dt, f.ejectT);
          const u = Math.max(0, Math.min(1, f.ejectT / Math.max(1e-4, f.ejectMax || 0.42)));
          const kBoost = 0.35 + 0.65 * u;
          ax += f.ax * kBoost; ay += f.ay * kBoost; az += f.az * kBoost;
          f.ejectT -= burn;
        }
        f.vx += ax * dt; f.vy += ay * dt; f.vz += az * dt;
        const d = Math.exp(-(FF.drag == null ? 1.05 : FF.drag) * dt);
        f.vx *= d; f.vz *= d; f.vy *= d;
        f.x += f.vx * dt; f.y += f.vy * dt; f.z += f.vz * dt;
        f.age += dt;

        const t = f.life / f.maxLife;                 // 1 → 0
        // 出舱初期亮一下 + 高频轻微脉动，之后随燃烧寿命缩小变暗（共用 2 份 SpriteMaterial）
        const flash = 1 + 0.30 * Math.exp(-f.age / 0.20);
        const pulse = 0.94 + 0.06 * Math.sin(f.age * 36 + (f.seed || 0));
        f.mesh.position.set(f.x, f.y, f.z);
        f.mesh.scale.setScalar(f.scale0 * (0.35 + 0.65 * t) * flash * pulse);

        AC.Effects.flareBurn(f, f.vx, f.vy, f.vz);
        alive++;
      }
      this.flaresAlive = alive;
    },

    /* 找出离诱饵云最近、能骗到它的干扰弹（阵营匹配）
     *
     * 【参照物修正】
     * 旧版这里量的是「诱饵 ↔ 导弹」的距离，但判定发生在导弹距目标
     * checkRange(340m) 的那一刻 —— 此时诱饵还在目标身边，与导弹隔着
     * 整整 340 m，永远落在 lureRadius 之外 → count 恒为 0 → 实战中
     * 干扰弹**根本不可能生效**（这也是"导弹拦不住"的真正原因；
     * 旧测试把导弹摆在离目标 75 m 处，所以一直没能暴露）。
     *
     * 物理上导引头看到的是"视场内偏离目标的一团红外源"，因此正确的
     * 参照物是**被攻击的目标**：诱饵只要还在目标附近，就在导引头的
     * 视场里。所以这里改成量「诱饵 ↔ 目标」。
     * 挑哪一发骗走导弹仍然用「离导弹最近」—— 那决定导弹往哪边偏，
     * 视觉上才像"被最近的那颗拉走"。 */
    _findDecoy(m, target) {
      const F = CFG.player.flare;
      const wantSide = m.ownerSide === 'red' ? 'blue' : 'red';
      const list = this.flares;
      let best = null, bestD = Infinity, count = 0;
      const lure2 = F.lureRadius * F.lureRadius;
      for (let i = 0; i < list.length; i++) {
        const f = list[i];
        if (!f.active || f.side !== wantSide) continue;
        const tx = f.x - target.x, ty = f.y - target.y, tz = f.z - target.z;
        if (tx * tx + ty * ty + tz * tz >= lure2) continue;
        count++;
        const mx = f.x - m.x, my = f.y - m.y, mz = f.z - m.z;
        const md2 = mx * mx + my * my + mz * mz;
        if (md2 < bestD) { bestD = md2; best = f; }
      }
      var ff = this.foreignFlares || [];
      for (let i = 0; i < ff.length; i++) {
        const f = ff[i]; if (!f || f.length < 4) continue;
        const side = f[3] === 1 ? 'red' : 'blue'; if (side !== wantSide) continue;
        const fx = f[0], fy = f[1], fz = f[2];
        const tx = fx - target.x, ty = fy - target.y, tz = fz - target.z;
        if (tx * tx + ty * ty + tz * tz >= lure2) continue;
        count++;
        const mx = fx - m.x, my = fy - m.y, mz = fz - m.z;
        const md2 = mx * mx + my * my + mz * mz;
        if (md2 < bestD) { bestD = md2; best = { x: fx, y: fy, z: fz }; }
      }
      return { flare: best, count: count };
    },

    /* 目标的前向单位向量（玩家是 Vector3 forward，AI 机是 dir） */
    _targetForward(target, out) {
      if (target.forward) { out.copy(target.forward); return out; }
      if (target.dir) { out.copy(target.dir); return out; }
      out.set(0, 0, -1);
      return out;
    },

    /* --------------------------------------------- 导弹终局对抗判定 ====
     * 每枚导弹只掷一次骰子（进入 checkRange 的那一刻）。
     * 这样"发射时机 + 释放干扰弹的时机"才是一个可学习的博弈，
     * 而不是每帧都在偷偷抽卡。
     *
     * 【本轮改动的概率模型】
     * 旧版是"一发代表全部"：只要附近有诱饵，就按方位取一个概率掷一次，
     * 多出来的诱饵只给一个上限 9% 的小加成 —— 于是"按住 X 连撒"
     * 与"只撒一发"的差别几乎没有，连发机制形同虚设。
     * 现在改成**每发诱饵独立掷骰**：
     *     p = 1 − (1 − p单发)^n
     * n 越多，全都失手的概率越低 —— 这正是"撒成一片"的物理意义，
     * 也是"按住 X 会真的把 220 发打光"的代价所在。
     * p单发 随方位从 pFront（迎头，几乎无效）线性升到 pTail（纯尾追）。
     *
     * 【参照物 + 方位曲线修正见 _findDecoy / 下方 tailN】 */
    _terminalCheck(m, target) {
      const F = CFG.player.flare;
      const CB = CFG.combat;

      /* --- 1) 方位：导弹是从目标尾部来的，还是迎头来的 --- */
      let px = m.x - target.x, py = m.y - target.y, pz = m.z - target.z;
      const pl = Math.sqrt(px * px + py * py + pz * pz) || 1;
      px /= pl; py /= pl; pz /= pl;
      this._targetForward(target, FORWARD);
      // back = 目标正后方；p 指向"导弹在目标的哪一侧"
      const A = -(px * FORWARD.x + py * FORWARD.y + pz * FORWARD.z);   // 1 = 正尾追
      /* 方位权重：A=1 正尾追、A=0 正侧方、A=-1 迎头。
         曲线从 (A+0.15)/1.15 放宽到 (A+0.45)/0.95 ——
         旧曲线下侧方来袭只有 0.13 的权重（单发概率 3%），
         可 AI 大部分发射都发生在侧方/侧前方，于是干扰弹"看起来没用"。
         新曲线：侧方 0.47、侧后方 (A≥0.5) 满权重，迎头仍是 0。 */
      const tailN = U.clamp01((A + 0.45) / 0.95);

      const dec = this._findDecoy(m, target);
      /* 被打的是 AI 而不是玩家时，欺骗与规避的概率都要打折 ——
         见 CFG.combat.aiFlareEffectMul 的说明。 */
      /* 联机里其他玩家以 mpProxy 代理机形式出现；它们也是真人飞机，不能按 AI 概率打折。 */
      const isPlayerProxy = !!(target && target.mpProxy && target.mpId && String(target.mpId).indexOf('npc_') !== 0);
      const vsAI = (target !== AC.Player) && !isPlayerProxy;
      let pFlare = 0;
      if (dec.flare) {
        const pSingle = U.lerp(F.pFront, F.pTail, tailN);
        const n = Math.max(1, dec.count);
        pFlare = 1 - Math.pow(1 - pSingle, n);
        if (vsAI) pFlare *= CB.aiFlareEffectMul;
        pFlare = U.clamp01(pFlare);
      }

      if (pFlare > 0 && Math.random() < pFlare) {
        // 被欺骗：制导目标改成诱饵，且完全无害
        m.decoy = dec.flare;
        m.target = dec.flare;
        m.harmless = true;
        m.life = Math.min(m.life, 3.0);
        if (AC.Audio) AC.Audio.flareSuccess();
        /* 【第 58 轮】只有"骗走的是打玩家的弹"才通知 HUD/toast。
           旧版对僚机、甚至对**舰艇**生效的干扰也照样弹"干扰成功" ——
           对海模式里敌方垂发天天被友舰干扰，玩家刚起飞就收到一堆战报，
           这是"信息广播串了"的主要来源之一。 */
        if (!vsAI && AC.Game) AC.Game.onFlareSuccess(m);
        return;
      }

      /* --- 2) 机动摆脱：平飞几乎躲不掉，满杆硬转有约 4 成机会 --- */
      const act = target.angularActivity === undefined ? 0 : target.angularActivity;
      let pEvasive = U.clamp(
        CB.missileAvoidBase + act * CB.missileAvoidPerActivity,
        0, CB.missileAvoidMax
      );
      if (vsAI) pEvasive *= CB.aiFlareEffectMul;
      if (Math.random() < pEvasive) {
        /* 甩掉：解除制导并给一个横向扰动。
           上一帧还在追你的导弹，这一帧开始"脱靶" —— 视觉上就是擦着翼尖飞过去。 */
        m.evaded = true;
        m.harmless = true;
        m.target = null;
        const sx = -m.dz, sz = m.dx;
        const sl = Math.sqrt(sx * sx + sz * sz) || 1;
        const k = U.randSign() * 0.55;
        m.dx += (sx / sl) * k; m.dz += (sz / sl) * k;
        const nl = Math.sqrt(m.dx * m.dx + m.dy * m.dy + m.dz * m.dz) || 1;
        m.dx /= nl; m.dy /= nl; m.dz /= nl;
        m.life = Math.min(m.life, 1.8);
        if (!vsAI && AC.Game) AC.Game.onMissileEvaded(m);
        return;
      }
    },

    _updateMissiles(dt, ctx) {
      const list = this.missiles;
      const handlers = ctx.handlers;
      const world = ctx.world;
      const enemies = ctx.enemies;
      const allies = ctx.allies;
      const player = ctx.player;
      const F = CFG.player.flare;

      let alive = 0;

      for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m.active) continue;

        m.life -= dt;
        if (m.life <= 0) {
          this._detonateMissile(m, handlers, world, null);
          continue;
        }

        const spec = m.spec || {};
        let turnRate = U.rad(spec.turnRate || 100);
        let maxSpeed = spec.maxSpeed || 900;
        let accel = spec.accel || 400;
        let boosting = false;

        /* ---- 垂发分段弹道（第 51 轮）----
           ① boost：垂直出筒，方向锁 +Y，速度按 boostAccel 涨；
           ② turn ：到预定高度，用很低的角速率**划圆弧**转向目标；
           ③ cruise：巡航（可带蛇形摆动）；
           ④ terminal：进到 terminalDist 以内 → 猛加速突防。
           ⚠ 垂直段必须**跳过制导**，否则第一帧就被拉向目标，弹道变成斜线。 */
        if (m.prof) {
          const P = m.prof;
          m.pt = (m.pt || 0) + dt;
          if (m.phase === 'boost') {
            boosting = true;
            m.dx = 0; m.dy = 1; m.dz = 0;
            maxSpeed = P.boostSpeed;
            if (m.y >= P.apex || m.pt > P.boostMaxT) { m.phase = 'turn'; m.pt = 0; }
          } else if (m.phase === 'turn') {
            maxSpeed = P.cruiseSpeed;
            turnRate = U.rad(P.arcTurnRate || 22);
            if (m.pt > P.turnMaxT) { m.phase = 'cruise'; m.pt = 0; }
          } else if (m.phase === 'cruise') {
            maxSpeed = P.cruiseSpeed;
          } else {
            maxSpeed = P.terminalSpeed;
            accel = P.terminalAccel || 900;
          }
          /* 末端突防判定（巡航/转弯段都算） */
          if (m.phase !== 'terminal' && m.phase !== 'boost' &&
              m.target && m.target.alive) {
            const ddx = m.target.x - m.x, ddy = m.target.y - m.y, ddz = m.target.z - m.z;
            const td = P.terminalDist || 2800;
            if (ddx * ddx + ddy * ddy + ddz * ddz < td * td) {
              m.phase = 'terminal'; m.pt = 0;
              maxSpeed = P.terminalSpeed;
              accel = P.terminalAccel || 900;
            }
          }
        }

        // ——制导：比例导引的简化形式（预测拦截点）
        if (m.target && m.target.alive && !boosting) {
          const dx = m.target.x - m.x;
          const dy = m.target.y - m.y;
          const dz = m.target.z - m.z;
          const dist = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;

          const lead = U.clamp(dist / Math.max(m.speed, 1), 0, 2.2);
          let ax = m.target.x + (m.target.vx || 0) * lead - m.x;
          let ay = m.target.y + (m.target.vy || 0) * lead - m.y;
          let az = m.target.z + (m.target.vz || 0) * lead - m.z;

          /* 【第 49 轮】蛇形机动：把目标点横向摆一下，导弹于是绕着目标画弧。
             垂发齐射时屏幕上是一群乱窜的白烟，而不是一把尺子。
             幅度来自 spec.weave（只有 VLS 弹带这个字段）。 */
          if (spec.weave && spec.weave.amp > 0) {
            m.weaveT += dt;
            const ph = (m.weaveT / spec.weave.period) * Math.PI * 2;
            const amt = Math.sin(ph) * spec.weave.amp;
            const hl = Math.sqrt(dx * dx + dz * dz) || 1;
            ax += (-dz / hl) * amt;
            az += (dx / hl) * amt;
          }
          const al = Math.sqrt(ax * ax + ay * ay + az * az) || 1;

          const from = MISSILE_A.set(m.dx, m.dy, m.dz);
          const to = MISSILE_B.set(ax / al, ay / al, az / al);
          U.rotateTowards(from, to, turnRate * dt, MISSILE_C);
          m.dx = MISSILE_C.x; m.dy = MISSILE_C.y; m.dz = MISSILE_C.z;
        } else if (m.target && m.target.alive === false) {
          // 目标已被击落：失去制导，1 s 后自毁
          if (m.life > 1.0) m.life = 1.0;
        }

        // ——推进
        m.speed = Math.min(maxSpeed, m.speed + accel * dt);
        m.x += m.dx * m.speed * dt;
        m.y += m.dy * m.speed * dt;
        m.z += m.dz * m.speed * dt;

        /* ——终局对抗判定：只对"敌方导弹攻击玩家"生效。
           玩家自己的导弹不掷骰子（否则打敌机也会莫名其妙脱靶）。
           敌人的 AI 干扰弹则直接作用在"玩家导弹 → 敌机"这一侧。 */
        if (!m.terminalDone && m.target && m.target.alive) {
          const tdx = m.target.x - m.x, tdy = m.target.y - m.y, tdz = m.target.z - m.z;
          const td = Math.sqrt(tdx * tdx + tdy * tdy + tdz * tdz);
          if (td < F.checkRange) {
            m.terminalDone = true;
            this._terminalCheck(m, m.target);
          }
        }

        // ——近炸引信 / 直接命中
        let detonated = false;
        if (m.armed <= 0) {
          if (m.isAdm) {
            /* 【第 49 轮】反导弹：引信只对"另一枚导弹"生效。
               拦下 → 把对方那枚弹在半空中打爆（音效与统计走 onMissileDefeated）。
               它绝不能顺带撞飞机 —— 所以这一支要排在"友方/敌方"判定之前。 */
            const tg = m.target;
            if (tg && tg.active) {
              const tdx = tg.x - m.x, tdy = tg.y - m.y, tdz = tg.z - m.z;
              const td = Math.sqrt(tdx * tdx + tdy * tdy + tdz * tdz);
              if (td < (spec.proximity || 34)) {
                if (tg.owner !== 'player' && handlers.onMissileDefeated) {
                  handlers.onMissileDefeated(tg, 'adm');
                }
                this._burstAdm(m);
                detonated = true;
              }
            }
          } else if (m.owner === 'player' || m.owner === 'ally') {
            /* 友方导弹 = 玩家 + 友军（/ 友方舰艇）—— 三者同一套结算。
               对海模式下还要额外对"敌舰"近炸。 */
            for (let k = 0; k < enemies.length; k++) {
              const e = enemies[k];
              if (!e.alive) continue;
              const dx = e.x - m.x, dy = e.y - m.y, dz = e.z - m.z;
              const d2 = dx * dx + dy * dy + dz * dz;
              const trigger = (spec.proximity || 14) + e.hitRadius;
              if (d2 <= trigger * trigger) {
                this._detonateMissile(m, handlers, world, e);
                detonated = true;
                break;
              }
            }
            /* ---- 对海：舰体近炸 ----
               舰艇用的是"到舰体中心距离 − 等效半径"的判据（见 Sea.shipAt），
               否则 250m 长的航母只有正中才算命中，手感会非常差。 */
            if (!detonated && AC.Sea && AC.Sea.active && AC.Sea.shipAt) {
              const sh = AC.Sea.shipAt(m.x, m.y, m.z, spec.proximity || 14);
              if (sh) {
                this._detonateMissile(m, handlers, world, sh);
                detonated = true;
              }
            }
          } else if (!m.isAdm) {
            // 敌方导弹：对玩家与友军都算命中判定
            if (player && player.alive) {
              const dx = player.x - m.x, dy = player.y - m.y, dz = player.z - m.z;
              const d2 = dx * dx + dy * dy + dz * dz;
              const trigger = (spec.hitRadius || 13) + CFG.player.hitRadius;
              if (d2 <= trigger * trigger) {
                this._detonateMissile(m, handlers, world, m.harmless ? null : player);
                detonated = true;
              }
            }
            if (!detonated && allies) {
              for (let k = 0; k < allies.length; k++) {
                const a = allies[k];
                if (!a.alive) continue;
                const dx = a.x - m.x, dy = a.y - m.y, dz = a.z - m.z;
                const d2 = dx * dx + dy * dy + dz * dz;
                const trigger = (spec.hitRadius || 13) + a.hitRadius;
                if (d2 <= trigger * trigger) {
                  this._detonateMissile(m, handlers, world, m.harmless ? null : a);
                  detonated = true;
                  break;
                }
              }
            }
            /* 敌方导弹打我方舰艇（VLS / 空射反舰） */
            if (!detonated && AC.Sea && AC.Sea.active && AC.Sea.shipAt) {
              const sh = AC.Sea.shipAt(m.x, m.y, m.z, spec.proximity || 14);
              if (sh && sh.faction === 'ally') {
                this._detonateMissile(m, handlers, world, sh);
                detonated = true;
              }
            }
          }
        } else {
          m.armed -= dt;
        }
        if (detonated) continue;

        // ——撞地 / 出水
        const gh = world.groundHeightAt(m.x, m.z);
        if (m.y <= Math.max(CFG.world.seaLevel, gh)) {
          this._detonateMissile(m, handlers, world, null);
          continue;
        }
        if (m.y > CFG.world.ceiling + 3200) {
          m.life = Math.min(m.life, 0.05);
        }

        // ——渲染同步 + 尾迹
        m.mesh.position.set(m.x, m.y, m.z);
        m.mesh.lookAt(m.x + m.dx, m.y + m.dy, m.z + m.dz);
        if (m.mesh.userData.flame) {
          m.mesh.userData.flame.visible = true;
        }

        m.trailTimer -= dt;
        if (m.trailTimer <= 0) {
          m.trailTimer = 0.016;
          AC.Effects.missileTrail({ x: m.x, y: m.y, z: m.z }, m.dx, m.dy, m.dz, false);
        }

        alive++;
      }

      this.missilesAlive = alive;
    },

    /* 导弹被机炮打爆 / 被干扰弹骗走时的统一收尾 */
    killMissile(m, how) {
      if (!m.active) return;
      AC.Effects.explosion({ x: m.x, y: m.y, z: m.z }, 1.5, { warm: 1.0 });
      AC.Audio.missileDefeated();
      m.active = false;
      m.alive = false;
      m.mesh.visible = false;
      m.target = null;
      m.decoy = null;
      void how;
    },

    _detonateMissile(m, handlers, world, directTarget) {
      const spec = m.spec || {};
      const blast = spec.blastRadius || 22;
      const pos = { x: m.x, y: m.y, z: m.z };

      AC.Effects.explosion(pos, m.harmless ? 1.4 : 2.4, { warm: 1.0 });

      /* 被干扰弹骗走 / 被机动甩掉的导弹：只炸特效，不结算任何伤害。
         这是"成功防御"的正反馈 —— 玩家能看到它在旁边炸掉。 */
      if (m.harmless) {
        m.active = false;
        m.alive = false;
        m.mesh.visible = false;
        m.target = null;
        m.decoy = null;
        this.missilesAlive--;
        return;
      }

      // 范围伤害：中心全额，边缘衰减到 35%
      if (m.owner === 'player') {
        const enemies = AC.Game && AC.Game.enemies ? AC.Game.enemies : null;
        if (enemies) {
          for (let i = 0; i < enemies.length; i++) {
            const e = enemies[i];
            if (!e.alive) continue;
            const dx = e.x - m.x, dy = e.y - m.y, dz = e.z - m.z;
            const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
            if (d > blast + e.hitRadius) continue;
            const k = U.clamp(1 - (d - e.hitRadius) / blast, 0.35, 1);
            handlers.onEnemyDamaged(e, spec.damage * k, e.x, e.y, e.z, m.owner, 'missile', m.shooter);
          }
        }
        /* 对海：舰体吃满伤（直接命中 k=1），邻近的舰按距离衰减。
           splashMissile 内部按 owner 判阵营：友方导弹只炸敌舰。 */
        if (AC.Sea && AC.Sea.active && AC.Sea.splashMissile) {
          AC.Sea.splashMissile(m, spec.damage, blast);
        }
      } else if (directTarget && directTarget.isShip) {
        /* 直接命中舰体（敌方导弹打我方舰 / 友军导弹打敌舰）。
           ⚠ 只有**空射**反舰导弹才乘倍率（spec.antiShip），垂发不乘 ——
              舰载战斗部本来就大，一发 40 伤再乘 2.6 就变 104，
              航母九发就沉，节奏全乱。
           友军 ×1.1：舰血 5 发 + CIWS 对友军突防率只有 ~16%，
              ×2 会让僚机在玩家还没看清战场时就把舰队打掉一半。
           敌方 ×2.6：旧版敌方打舰**完全不加倍**（20 左右裸伤害），
              825 HP 的航母要挨 40 发 —— 永远打不沉，玩家自然觉得
              "我不在也无所谓"。 */
        let mul = 1;
        if (spec.antiShip) {
          mul = (m.owner === 'ally')
            ? ((CFG.sea && CFG.sea.allyAirAntiShipMul) || 1.1)
            : ((CFG.sea && CFG.sea.enemyAirAntiShipMul) || 2.6);
        }
        /* 【第 52 轮】带上伤害归属：对海模式下玩家打出的舰体伤害要计分 */
        directTarget.damageHull(spec.damage * mul, m.x, m.y, m.z, m.owner);
        if (AC.Sea && AC.Sea.active && AC.Sea.splashMissile) {
          AC.Sea.splashMissile(m, spec.damage * 0.5, blast);
        }
      } else if (directTarget) {
        if (directTarget === AC.Player) {
          /* 【本轮】玩家被敌机导弹直接命中：单发统一按
             combat.playerMissileHitDamage（40）结算，不再按机型浮动。
             旧版用 spec.damage（15~26），玩家满血 100 时要挨 4~7 发，
             实战里"导弹好像打不疼"。现在三发必带走。
             注意只改"炸到玩家"这一路：友军导弹打敌机、敌机导弹打友机
             都仍走各自的 missile.damage，三者互不影响。 */
          const pd = (CFG.combat && CFG.combat.playerMissileHitDamage) || spec.damage;
          handlers.onPlayerDamaged(pd, m.x, m.y, m.z, 'missile', m.shooter);
        } else if (directTarget.isAlly) {
          handlers.onAllyDamaged(directTarget, spec.damage, m.x, m.y, m.z, m.shooter, 'missile');
        } else {
          /* 友军导弹打敌机：以前错走 onAllyDamaged（会记成"友机损失"） */
          handlers.onEnemyDamaged(directTarget, spec.damage,
            directTarget.x, directTarget.y, directTarget.z, 'ally', 'missile', m.shooter);
        }
      } else {
        /* 未直接命中的敌方导弹：近失弹对我方舰艇也有溅射 */
        if (AC.Sea && AC.Sea.active && AC.Sea.splashMissile) {
          AC.Sea.splashMissile(m, spec.damage * 0.4, blast, 'enemy');
        }
        // 未直接命中的敌方导弹：近失弹也有溅射
        if (AC.Player && AC.Player.alive) {
          const p = AC.Player;
          const dx = p.x - m.x, dy = p.y - m.y, dz = p.z - m.z;
          const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
          if (d < blast + CFG.player.hitRadius) {
            const k = U.clamp(1 - d / (blast * 2), 0.2, 0.6);
            /* 近失弹同样按玩家专用伤害折算（40 × 0.2~0.6 = 8~24） */
            const pd = (CFG.combat && CFG.combat.playerMissileHitDamage) || spec.damage;
            handlers.onPlayerDamaged(pd * k, m.x, m.y, m.z, 'missile', m.shooter);
          }
        }
      }

      m.active = false;
      m.alive = false;
      m.mesh.visible = false;
      m.target = null;
      m.decoy = null;
      this.missilesAlive--;
    },

    /* 反导弹自爆：只炸特效，**不结算任何伤害**。
       它打的是"另一枚导弹"，不该顺手把旁边的飞机也炸下去。 */
    _burstAdm(m) {
      AC.Effects.explosion({ x: m.x, y: m.y, z: m.z }, 1.1, { warm: 1.0 });
      m.active = false;
      m.alive = false;
      m.mesh.visible = false;
      m.target = null;
      m.decoy = null;
      this.missilesAlive--;
    },

    clear() {
      for (let i = 0; i < this.bullets.length; i++) this._killBullet(this.bullets[i]);
      for (let i = 0; i < this.missiles.length; i++) {
        const m = this.missiles[i];
        m.active = false;
        m.alive = false;
        m.mesh.visible = false;
        m.target = null;
        m.decoy = null;
        m.harmless = false;
        m.terminalDone = false;
      }
      for (let i = 0; i < this.flares.length; i++) {
        const f = this.flares[i];
        f.active = false;
        f.mesh.visible = false;
      }
      this.bulletsAlive = 0;
      this.missilesAlive = 0;
      this.flaresAlive = 0;
    }
  };

  /* 复用的临时向量/四元数（运行期零分配） */
  const UP = new THREE.Vector3(0, 1, 0);
  const RIGHT = new THREE.Vector3(1, 0, 0);
  const RX = new THREE.Vector3();
  const UY = new THREE.Vector3();
  const FORWARD = new THREE.Vector3();
  const MISSILE_A = new THREE.Vector3();
  const MISSILE_B = new THREE.Vector3();
  const MISSILE_C = new THREE.Vector3();

  AC.Projectiles = Projectiles;

})(window.AC = window.AC || {});
