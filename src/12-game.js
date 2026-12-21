/* ============================================================================
 * 12-game.js —— 主循环 / 状态机 / 波次编排 / 伤害结算
 *
 * 【波次与实际兵力（本轮明确要求）】
 *   · 敌军：第 n 波 = 3n + 1（4 / 7 / 10 / 13 …），机型配比随波次演进；
 *   · 友军：第 n 波累计 = 2n（2 / 4 / 6 / 8 …）。友军**被击落不补充**，
 *     只在每波开始时把差额补齐 —— 所以损失是有代价的，保僚机是有意义的；
 *   · 同屏飞机数有上限（性能闸门），超出的批次排队入场，
 *     因此"每波总数递增"的体感成立，而不会一次性涌出几十架把帧率打崩；
 *   · 敌我双方子弹只对敌对阵营结算 → 没有友伤，这条约束同时体现在
 *     AI 的"射线上有友机就不开火"上（见 09-enemy.js 的 _laneBlocked）。
 * ========================================================================== */
(function (AC) {
  'use strict';

  const U = AC.U;
  const CFG = AC.CFG;

  const Game = {

    /* ------------------------------------------------------------ 基础 */
    renderer: null,
    scene: null,
    camera: null,
    glCanvas: null,
    hudCanvas: null,
    clock: null,

    state: 'loading',        // loading | menu | playing | paused | dying | dead
    time: 0,

    /* 低空拉起告警的"武装闩锁"（第 96 轮）：航母弹射起飞后离地高度本来就
       低于告警线，直接响是误报。起飞/重生时复位为 false（未武装 → 不响），
       玩家爬升越过告警线后才置 true；之后再次掉回线以下才响。
       HUD 的「拉起」文字与音频共用这一把闩锁（音画同口径）。 */
    _pullArmed: false,

    enemies: [],
    allies: [],
    pendingQueue: [],        // 敌机待入场
    pendingAllies: [],       // 友军待入场
    spawnTimer: 0,
    allySpawnTimer: 0,
    wave: 0,
    waveTotal: 0,
    waveRemaining: 0,
    waveState: 'idle',
    waveTimer: 0,
    maxConcurrent: 6,

    score: 0,
    displayScore: 0,
    kills: 0,
    allyLosses: 0,
    shotsFired: 0,
    hits: 0,

    incomingMissiles: [],
    missileProximity: 0,     // 0 远 → 1 眼前（驱动蜂鸣器）

    /* RWR 威胁列表 —— 座舱右侧 MFD 的 RWR 页与「新威胁」提示音的**唯一真源**
       （见 _updateThreats）。threats 与 _thrPool 是同一批对象的两份引用，
       运行期零 new：每帧只改字段、不建对象。 */
    threats: [],
    _thrPool: [],
    _threatSeen: null,       // Map：威胁键 → 最后一次"在场"的游戏时间
    _threatFresh: null,      // Set：本帧在场的键（用来清掉已经消失的目标）

    _ctx: null,
    _playerTargets: [],      // [玩家, ...存活友军]，敌机的候选目标表
    _everLocked: false,
    _handlers: null,
    _acc: 0,
    _prCap: 2,
    _perfSum: 0,
    _perfN: 0,
    fps: 0,                  // 上一统计窗口的实测帧率（1s 刷新，HUD 右下角读数）
    _fpsFrames: 0,
    _fpsAcc: 0,

    /* ============================================================ init */
    init(opt) {
      this.glCanvas = opt.glCanvas;
      this.hudCanvas = opt.hudCanvas;

      /* ---- 作品名统一走 CFG.meta ----
         改名只需要动 01-config.js 的 meta.title 一处；index.html 的 <title>
         是静态文本，保持与 meta.title 一致即可（e2e 会校对两者相同）。 */
      if (CFG.meta && CFG.meta.title) document.title = CFG.meta.title;

      /* ---- 渲染器 ---- */
      const renderer = new THREE.WebGLRenderer({
        canvas: this.glCanvas,
        antialias: true,
        alpha: false,
        stencil: false,
        powerPreference: 'high-performance'
      });
      this._prCap = Math.min(window.devicePixelRatio || 1, CFG.perf.maxPixelRatio);
      renderer.setPixelRatio(this._prCap);
      renderer.autoClear = true;
      renderer.sortObjects = true;
      this.renderer = renderer;

      /* ---- 场景与相机 ---- */
      this.scene = new THREE.Scene();
      this.camera = new THREE.PerspectiveCamera(
        CFG.player.camera.fov,
        window.innerWidth / Math.max(1, window.innerHeight),
        0.4,
        30000
      );
      this.camera.rotation.order = 'YXZ';
      this.scene.add(this.camera);

      AC.Game = this;

      /* ---- 各子系统 ---- */
      AC.TX.preload();
      AC.Effects.init(this.scene);
      AC.Projectiles.init(this.scene);
      AC.Trails.init(this.scene);          // 航迹云（低模对象池，1 次 draw call）
      /* 对海：曳光池与关卡对象池都要在场景建好后初始化
         ⚠ 漏掉这一步的表现是"近防炮打得热闹但看不见弹道"——
           曳光池没建，fire() 直接 return。 */
      if (AC.Sea && AC.Sea.init) AC.Sea.init(this.scene);
      AC.HUD.init(this.hudCanvas);

      /* 材质档位：Lobby.bind() 在本函数之后才跑，所以这里直接读一次本机存档
         —— 否则会先用默认的"精致"把海面与岛屿建一遍，再被设置重建一次。 */
      if (AC.Lobby && AC.Lobby.readMaterialPref) {
        CFG.world.materialQuality = AC.Lobby.readMaterialPref();
      }
      AC.World.init(this.scene, renderer);

      const cockpitGroup = AC.Cockpit.build();
      this.scene.add(cockpitGroup);

      /* 机尾模型：只在后视时显示。
         旧版按 V 后视只是把座舱藏起来 —— 画面里除了天和海什么都没有，
         既读不出姿态，也没有"我在驾驶什么"的实感。
         这里补一组机尾（尾翼 + 平尾 + 双发喷口），
         与座舱共用同一个机体位姿（Player._syncCockpit 每帧同步）。 */
      const tailGroup = AC.Cockpit.buildTail();
      this.scene.add(tailGroup);

      AC.Player.init(this.scene, this.camera, AC.Cockpit);
      AC.Player.bindInput(this.glCanvas);

      this.clock = new THREE.Clock();

      this._ctx = {
        player: AC.Player,
        enemies: this.enemies,
        allies: this.allies,
        playerTargets: this._playerTargets,
        projectiles: AC.Projectiles,
        world: AC.World,
        handlers: this._makeHandlers()
      };

      this.resize();
      window.addEventListener('resize', this.resize.bind(this));

      this.setState('menu');
      this._loop = this._loop.bind(this);
      requestAnimationFrame(this._loop);

      return this;
    },

    resize() {
      /* 【白屏 2026-11】尺寸必须夹紧。
         移动端 WebView 在某些时刻会报出 0 或极小的 innerWidth/Height
         （横竖屏切换中途、软键盘弹出、地址栏收起）。一旦 w=0，
         aspect = 0 → 透视矩阵里出现 1/0 → 整个投影 NaN →
         **3D 全灭、只剩 2D 的 HUD 与触控层**，这就是用户截图那张"白屏"。
         这里把 w/h 夹到合法区间，宁可短暂拉伸也不许出 NaN。 */
      const w = U.clamp(window.innerWidth || 0, 320, 8192);
      const h = U.clamp(window.innerHeight || 0, 240, 8192);
      const dpr = this._prCap;

      this.renderer.setPixelRatio(dpr);
      this.renderer.setSize(w, h, false);

      const aspect = U.clamp(w / h, 0.2, 5.0);
      if (isFinite(aspect) && aspect > 0) this.camera.aspect = aspect;
      this.camera.updateProjectionMatrix();

      AC.HUD.resize();
      AC.Effects.onResize(h * dpr, this.camera.fov);
    },

    /* ==================================================== 自适应画质
     * 渲染分辨率是这类"全屏大场景 + 几十架飞机"最有效的一根性能旋钮：
     * 降 25% 像素比约等于省下 40% 的填充开销，而画面只是稍微软一点。
     * 这里只在**连续 60 帧的平均帧耗时**越界时才动一档，并且有上下滞回，
     * 避免出现"降一档→帧率好→升一档→又卡"的来回抖。 */
    _adaptPerf(rawDt) {
      const P = CFG.perf;
      if (!P.adaptivePixelRatio) return;
      const ms = rawDt * 1000;
      if (ms <= 0 || ms > 250) return;       // 切标签页回来的离谱值直接丢弃
      this._perfSum += ms;
      this._perfN++;
      if (this._perfN < P.sampleFrames) return;

      const avg = this._perfSum / this._perfN;
      this._perfSum = 0;
      this._perfN = 0;
      this.lastAvgFrameMs = avg;

      const devMax = Math.min(window.devicePixelRatio || 1, P.maxPixelRatio);
      let cap = this._prCap;
      if (avg > P.downshiftMs && cap > P.minPixelRatio + 1e-3) {
        cap = Math.max(P.minPixelRatio, cap - 0.25);
      } else if (avg < P.upshiftMs && cap < devMax - 1e-3) {
        cap = Math.min(devMax, cap + 0.25);
      }
      if (Math.abs(cap - this._prCap) > 1e-3) {
        this._prCap = cap;
        this.resize();
      }
    },

    /* 画质档位（大厅设置面板用）。
       直接改的是"像素比上限" —— 这是全屏大场景里最有效的一根性能旋钮。
       同时写回 CFG.perf.maxPixelRatio，让 _adaptPerf 的自动升档不会越过它。 */
    setQuality(cap) {
      const v = U.clamp(Number(cap) || 1, 0.5, 3);
      CFG.perf.maxPixelRatio = v;
      this._prCap = Math.min(window.devicePixelRatio || 1, v);
      this.resize();
      return this._prCap;
    },

    /* 是否允许按帧耗时自动升降渲染分辨率 */
    setAdaptive(on) {
      CFG.perf.adaptivePixelRatio = !!on;
      this._perfSum = 0;
      this._perfN = 0;
      return CFG.perf.adaptivePixelRatio;
    },

    /* 材质档位：流畅 / 精致 / 极致（默认）。一次调用同时落到三处 ——
       海面材质、岛屿几何与云层（05-world）、机尾模型（06-cockpit）。
       设在 CFG.world.materialQuality 上，刷新页面后由启动流程复用它，
       避免"先按默认建一遍再重建一次"。白名单之外一律回落到 ultra。 */
    setMaterialQuality(mode) {
      const m = (mode === 'smooth' || mode === 'fine') ? mode : 'ultra';
      CFG.world.materialQuality = m;
      if (AC.World && AC.World.setMaterialQuality) AC.World.setMaterialQuality(m);
      if (AC.Cockpit && AC.Cockpit.setMaterialQuality) AC.Cockpit.setMaterialQuality(m);
      return m;
    },

    /* ======================================================= 伤害结算 */
    _makeHandlers() {
      const self = this;
      return {
        /* 【本轮新增 owner 参数】伤害归属：player / ally。
           旧版不管谁打的，命中与击落的提示、击杀数、得分、音效全都记给
           玩家 —— 友军击落的敌机也会跳"+200 击落"，这就是"不是我打的
           却有击杀提示"的根源。现在只有**玩家自己**造成的伤害才走玩家的
           反馈链路；友军的战绩不再加给玩家（也不发击落音效与飘字）。 */
        onEnemyDamaged(enemy, damage, x, y, z, owner, cause, shooter) {
          if (!enemy.alive) return;
          if (self._mpBattle && self._mpBattle.noteGameDamage) self._mpBattle.noteGameDamage(enemy, owner, shooter, cause);
          if (owner !== 'player') {
            // 友军造成的伤害：照常结算血量，但不进玩家的任何统计与提示
            const splashed = enemy.applyDamage(damage, x, y, z, cause);
            /* 僚机通讯（氛围音）：'kill' = 友军报"已击落"。
               ⚠ 只在 owner === 'ally' 时响 —— 这个分支也可能来自别的非玩家
               来源（未来的环境伤害/友军误伤），那些不该被听成"僚机在报点"。
               结算逻辑零改动：applyDamage 的返回值原来就没人接。 */
            if (splashed && owner === 'ally') AC.Audio.wingmanRadio('kill');
            if (splashed && enemy && self._mpBattle && self._mpBattle.onEnemyKilled) self._mpBattle.onEnemyKilled(enemy, owner, shooter, cause);
            return;
          }
          const killed = enemy.applyDamage(damage, x, y, z, cause);
          self.hits++;

          if (killed) {
            if (self._mpBattle && self._mpBattle.onEnemyKilled) self._mpBattle.onEnemyKilled(enemy, owner, shooter, cause);
            self.kills++;
            /* 【第 57 轮】对海模式的空战收益按 `sea.score.airKillMul` 折算：
               31 vs 31 的目标密度下击落远比无尽波次容易，不打折的话
               同等时长内对海的分数会明显压过对空。对空模式恒为 1。 */
            const mul = (AC.Sea && AC.Sea.active)
              ? (((AC.CFG.sea || {}).score || {}).airKillMul || 1) : 1;
            const pts = Math.round(enemy.def.score * mul);
            self.score += pts;
            AC.Audio.killChime();
            AC.HUD.markHit(true);
            self.toast('+' + pts, enemy.def.name + ' 击落', 1100, 'kill');
          } else {
            AC.HUD.markHit(false);
            const d = Math.sqrt(
              (x - AC.Player.pos.x) * (x - AC.Player.pos.x) +
              (y - AC.Player.pos.y) * (y - AC.Player.pos.y) +
              (z - AC.Player.pos.z) * (z - AC.Player.pos.z)
            );
            AC.Audio.hitArmor(d);
          }
        },

        /* kind = 伤害来源（'missile' / undefined）。导弹命中要用战斗部爆炸
           音，与机炮命中的"叮"明确区分 —— 所以这里只做透传。 */
        onPlayerDamaged(damage, x, y, z, kind, attacker) {
          if (!AC.Player.alive) return;
          if (self._mpBattle && self._mpBattle.noteGameDamage) self._mpBattle.noteGameDamage(AC.Player, 'enemy', attacker, kind);
          if (self._mpBattle && self._mpBattle.noteAttacker) self._mpBattle.noteAttacker(attacker, kind);
          const before = AC.Player.health;
          AC.Player.applyDamage(damage, x, y, z, kind);
          if (before > 0 && AC.Player.health <= 0) {
            // onPlayerDestroyed 由 player 内部回调
          } else if (AC.Player.health / CFG.player.maxHealth < 0.25 && Math.random() < 0.35) {
            self.toast('机体严重受损', '立即脱离交火', 900, 'warn');
          }
        },

        /* 友军受伤：不给玩家 +分数，但要有明确反馈 —— 友军是资源，
           损失掉的是"帮你分担火力的人"。 */
        onAllyDamaged(ally, damage, x, y, z, shooter, cause) {
          if (!ally.alive) return;
          if (self._mpBattle && self._mpBattle.noteGameDamage) self._mpBattle.noteGameDamage(ally, 'enemy', shooter, cause);
          const killed = ally.applyDamage(damage, x, y, z, cause);
          if (killed) {
            if (self._mpBattle && self._mpBattle.onAllyKilled) self._mpBattle.onAllyKilled(ally, shooter, cause);
            self.allyLosses++;
            AC.HUD.markAllyLoss();
            /* 僚机通讯（氛围音）：'loss' = 三声急促的"Mayday" */
            AC.Audio.wingmanRadio('loss');
            /* 【第 58 轮】对海模式不再播"友机被击落"文字提示：
               这个模式两边各 31 架，改由 HUD 的编队计数承担信息量；
               逐架弹字会把屏幕刷满（用户明确要求）。音效保留。 */
            if (!(AC.Sea && AC.Sea.active)) {
              self.toast('友机被击落', ally.def.name + ' 损失', 1200, 'warn');
            }
          }
        },

        /* 导弹被机炮打爆（或其它主动防御手段摧毁） */
        onMissileDefeated(m, how) {
          AC.Projectiles.killMissile(m, how);
          AC.HUD.markMissileDown();
          AC.Effects.explosion({ x: m.x, y: m.y, z: m.z }, 1.2, { warm: 1.0 });
          /* 【第 52 轮】机炮反导计分。
             只有 `how === 'gun'` 是**玩家自己打的**（08-projectiles 的机炮
             反导分支只对 player 的子弹生效）；`adm` 是舰载反导拦截，
             不属于玩家战果，不给分。 */
          if (how === 'gun') {
            const pts = (AC.CFG.sea && AC.CFG.sea.score && AC.CFG.sea.score.intercept) || 40;
            if (AC.Sea && AC.Sea.active && AC.Sea.award) AC.Sea.award(pts, '反导');
            else { self.score += pts; self.toast('+' + pts, '机炮反导成功', 1100, 'kill'); }
            AC.Audio.killChime();
          } else if (m && m.target === AC.Player) {
            /* 【第 86 轮 · 修"没拦截也一直提示导弹已拦截"】
               旧版这里是 `else { toast('导弹已拦截') }` —— 只要 how !== 'gun' 就弹，
               而 how === 'adm' 是**舰载反导**，对海模式 31v31 两支舰队互相打，
               每分钟几十次拦截，全部广播到玩家屏幕上（跟玩家一点关系都没有）。
               现在只在"被拦下的那枚弹**本来是冲我来的**"时才提示 ——
               那才是对玩家有信息量的事件（有东西要打你，被舰载反导拦了）。
               舰队之间的拦截仍然有爆炸、有 HUD 计数，只是不再弹字。 */
            self.toast('导弹已拦截', '', 900, 'info');
          }
        }
      };
    },

    onPlayerDestroyed() {
      if (this._mpBattle && this._mpBattle.onLocalDeath) this._mpBattle.onLocalDeath();
      if (this.theater === 'sea') {
        this.toast('机体被击落', '正在从后方重新进场', 1800, 'warn');
      }
      this.setState('dying');
    },

    /* 导弹来袭：只对"瞄着玩家"的导弹报警，瞄友军的不吵玩家 */
    onMissileIncoming(enemy, target) {
      if (target && target !== AC.Player) return;
      this.warnMissileTimer = 2.0;
    },

    onMissileLaunched(target) {
      /* 【第 59 轮】按用户要求删除"导弹已离架 / FOX-2"文字提示：
         发射动作本身已经有离架机械音 + 发射音，再加一行字属于重复播报。
         保留这个钩子（10-player 每发都会调），将来要恢复只改这一处。 */
    },

    /* 干扰弹生效：只在自己骗走来袭导弹时报喜 */
    onFlareSuccess(m) {
      if (m && m.owner !== 'enemy') return;
      AC.HUD.markFlare();
      this.toast('干扰成功', '干扰弹成功诱骗来袭导弹', 1400, 'clear');
    },

    onMissileEvaded(m) {
      if (m && m.owner !== 'enemy') return;
      this.toast('摆脱成功', '机动甩掉了来袭导弹', 1300, 'clear');
    },

    onPointerLockChange(locked) {
      if (this._mpBattle) {
        /* 第 150 轮：浏览器在第一次按 Esc 时只派发 pointerlockchange 而不派发 keydown；
           因此丢失指针锁定时主动通知联机层打开菜单，而不是等第二次 Esc。绝不暂停。 */
        if (!locked) { this._everLocked = false; if (this._mpBattle.onPointerLockLost) this._mpBattle.onPointerLockLost(); }
        return;
      }
      if (locked) { this._everLocked = true; return; }
      // 只有「曾经锁定成功、随后失去锁定」才自动暂停（等价于玩家按 Esc 或切走窗口）。
      // 若从未锁定成功（file:// / 窗口未聚焦 / 浏览器拒绝），绝不能暂停 ——
      // 否则开局瞬间就会被误暂停，表现为「点了开始却卡在暂停界面」。
      const lostExisting = this._everLocked;
      this._everLocked = false;
      if (lostExisting && this.state === 'playing') { if (AC.Audio) AC.Audio.gunStop(0.04); this.setState('paused'); }
    },

    /* ========================================================== 波次 */
    /* 敌军编成：总数 3n+1，按权重分到各机型（最大余数法保证总数精确）。
       后期把杂兵权重逐渐压低，让强机占比上升，难度曲线更自然。 */
    buildWaveComposition(n) {
      const w = CFG.wave;
      const total = Math.min(w.maxEnemyTotal, w.enemyBase + (n - 1) * w.enemyPerWave);
      const order = ['scout', 'fighter', 'gunship', 'ace'];
      const weights = Object.create(null);
      let any = false;
      for (let i = 0; i < order.length; i++) {
        const id = order[i];
        const tw = w.typeWeights[id];
        if (!tw || n < tw.from) continue;
        const decay = id === 'scout' ? Math.pow(0.93, n - 1) : 1;
        weights[id] = tw.weight * decay;
        any = true;
      }
      if (!any) weights.scout = 1;

      const alloc = U.allocate(total, weights);
      const list = [];
      for (let i = 0; i < order.length; i++) {
        const id = order[i];
        const c = alloc[id] || 0;
        for (let k = 0; k < c; k++) list.push(id);
      }
      // 打散顺序，避免"先全是杂兵后全是王牌"的机械节奏
      for (let i = list.length - 1; i > 0; i--) {
        const j = (Math.random() * (i + 1)) | 0;
        const t = list[i]; list[i] = list[j]; list[j] = t;
      }
      return list;
    },

    /* 友军编成：累计 2n 架，只补差额（被击落的不复活） */
    buildAllyReinforcement(n) {
      const w = CFG.wave;
      const wantTotal = Math.min(w.maxAllyTotal, w.allyBase + (n - 1) * w.allyPerWave);
      const alive = this.allies.length + this.pendingAllies.length;
      const deficit = Math.max(0, wantTotal - alive);
      const weights = n >= 3 ? { wingman: 60, guard: 40 } : { wingman: 1 };
      const alloc = U.allocate(deficit, weights);
      const list = [];
      const keys = Object.keys(alloc);
      for (let i = 0; i < keys.length; i++) {
        for (let k = 0; k < alloc[keys[i]]; k++) list.push(keys[i]);
      }
      return list;
    },

    /* ===================================================== 指挥系统
       【口径】全局广播：一条指令管全队，玩家是编队长。
       四种指令与结束条件（用户拍板）：
         focus 集火 —— 目标被击杀才结束
         cover 掩护 —— 长期生效，直到换指令或本轮结束
         break 撤离 —— 20 秒后自动返场
         free  自由 —— 默认
       **所有指令在波次边界清空**（startWave / endWave 各清一次）。
       ⚠ 指令只作为友机打分与战术的"强倾向"，不直接改它们的 target ——
         见 09-enemy._orderBias()，那里解释了为什么不能硬接管。 */
    squadOrder: null,

    _resetSquadOrder() {
      const o = this.squadOrder || (this.squadOrder = {});
      o.kind = 'free';
      o.target = null;
      o.t = 0;
      o.ttl = 0;
    },

    /* 下达指令。kind: 'focus' | 'cover' | 'free' | 'break' */
    setSquadOrder(kind, target) {
      if (this._mpBattle) return;   /* 第 141 轮：联机模式禁用指挥，保留单人逻辑原样 */
      const o = this.squadOrder || (this.squadOrder = { kind: 'free', target: null, t: 0, ttl: 0 });
      const prev = o.kind;
      const SQ = CFG.squad;

      if (kind === 'focus') {
        const tgt = target || AC.Player.lockTarget;
        if (!tgt || !tgt.alive) {
          /* 没锁目标就等于没下令 —— 直接退回自由，给玩家一句说明 */
          o.kind = 'free'; o.target = null; o.t = 0; o.ttl = 0;
          this.toast('没有锁定目标', '先用准星锁住一架敌机，再下集火令', 2000, 'warn');
          return o.kind;
        }
        o.kind = 'focus'; o.target = tgt;
      } else if (kind === 'cover') {
        o.kind = 'cover'; o.target = null;
      } else if (kind === 'break') {
        o.kind = 'break'; o.target = null;
        o.ttl = SQ.breakTime;
      } else {
        o.kind = 'free'; o.target = null;
      }
      o.t = 0;

      if (o.kind === 'focus') {
        this.toast('集火', '全队攻击你锁定的目标', 1800, 'info');
      } else if (o.kind === 'cover') {
        this.toast('掩护', '优先拦截正在攻击你的敌机', 1800, 'info');
      } else if (o.kind === 'break') {
        this.toast('撤离', '僚机脱离交战 ' + SQ.breakTime + ' 秒后返场', 1800, 'warn');
      } else if (prev !== 'free') {
        this.toast('自由交战', '僚机恢复自主接战', 1500, 'info');
      }
      /* 应答音：不同指令给不同节奏，玩家不用看 HUD 也知道下达成功 */
      if (AC.Audio) {
        if (AC.Audio.radioOrder) AC.Audio.radioOrder(o.kind);
        else if (AC.Audio.uiClick) AC.Audio.uiClick();
      }
      return o.kind;
    },

    updateSquadOrder(dt) {
      const o = this.squadOrder;
      if (!o || o.kind === 'free') return;
      o.t += dt;
      if (o.kind === 'break' && o.t >= o.ttl) {
        this.setSquadOrder('free');
        this.toast('僚机返场', '撤离时间到，恢复自由交战', 1800, 'info');
        return;
      }
      if (o.kind === 'focus' && (!o.target || !o.target.alive)) {
        this.setSquadOrder('free');
        this.toast('目标已击落', '集火结束，僚机恢复自由交战', 1800, 'info');
      }
    },

    startWave() {
      this.wave++;
      this._resetSquadOrder();
      const list = this.buildWaveComposition(this.wave);
      this.pendingQueue = list;
      this.waveTotal = list.length;
      this.waveRemaining = list.length;
      this.spawnTimer = 0;
      this.waveState = 'active';

      // 友军增援（差额补齐，击落的不回来）
      const rein = this.buildAllyReinforcement(this.wave);
      for (let i = 0; i < rein.length; i++) this.pendingAllies.push(rein[i]);
      this.allySpawnTimer = 0;
      this.allyTotalThisWave = this.allies.length + this.pendingAllies.length;

      const w = CFG.wave;
      this.maxConcurrent = Math.min(
        w.maxConcurrentCap,
        Math.max(4, Math.floor(w.maxConcurrentBase + (this.wave - 1) * w.maxConcurrentPerWave))
      );

      // 难度缩放（有上限，防止后期彻底不可战胜）
      this.diff = {
        hp: 1 + Math.min(CFG.wave.hpScaleCap, (this.wave - 1) * CFG.wave.hpScalePerWave),
        rof: 1 + Math.min(CFG.wave.rofScaleCap, (this.wave - 1) * CFG.wave.rofScalePerWave),
        aim: Math.min(CFG.wave.aimScaleCap, (this.wave - 1) * CFG.wave.aimScalePerWave)
      };
      // 友军不随难度膨胀，只给一点点补强，避免后期变成"友军推平"
      this.allyDiff = {
        hp: 1 + Math.min(0.30, (this.wave - 1) * 0.022),
        rof: 1 + Math.min(0.20, (this.wave - 1) * 0.016),
        aim: Math.min(0.22, 0.08 + (this.wave - 1) * 0.018)
      };

      AC.Audio.waveStart();
      /* 波次自检继电器（氛围音）：延后 0.42s，与上面那串开波三连音错开 ——
         同时响的话继电器瞬态会把 523Hz 的音头吃掉。 */
      AC.Audio.relayCheck(0.42);
      AC.HUD.flashWave = 1.4;
      const allyLine = this.allyTotalThisWave > 0
        ? '  我方 ' + this.allyTotalThisWave + ' 架'
        : '';
      this.toast('第 ' + U.pad(this.wave, 2) + ' 波', this.waveTotal + ' 架敌机接近中' + allyLine, 2000, 'wave');
    },

    endWave() {
      this._resetSquadOrder();
      this.waveState = 'countdown';
      this.waveTimer = CFG.wave.interWaveDelay;

      /* 波次结束的自检继电器（氛围音）：语义是"重新挂弹、系统复位"。 */
      AC.Audio.relayCheck();

      /* ---- 【本轮·夜间补给检定】----
         夜间 + 玩家关着灯 ⇒ 不立刻发，先给 graceTime 秒的补时并醒目倒计时；
         期间开灯立刻发放，超时这一轮直接作废（结构 / 导弹 / 干扰弹一件都不给）。
         白天完全不走这条分支。 */
      if (this.night && AC.Player.lightsOn === false) {
        this._supplyPending = { t: CFG.supply.graceTime };
        if (AC.HUD) AC.HUD.supplyGrace = CFG.supply.graceTime;
        this.toast('第 ' + U.pad(this.wave, 2) + ' 波 清空',
          '航行灯未开 补给暂缓发放', 2400, 'warn');
        return;
      }
      this._grantSupply();
    },

    /* 发放一轮补给（白天 / 夜间开灯 / 倒计时内开灯 都走这里） */
    _grantSupply() {
      AC.Player.addHealth(CFG.player.healthPerWave);
      // 补充机制：每波结束把导弹与干扰弹一次补满
      AC.Player.refillMissiles();
      AC.Player.refillFlares();
      this.toast('第 ' + U.pad(this.wave, 2) + ' 波 清空',
        '结构 +' + CFG.player.healthPerWave + '  导弹已补满  干扰弹已补满',
        2400, 'clear');
    },

    /* 夜间补给倒计时：每帧推进，开灯即发放、超时即作废 */
    _updateSupplyGrace(dt) {
      const sp = this._supplyPending;
      if (!sp) return;
      /* 玩家已经在倒计时里被击落 / 任务结束 ⇒ 这条挂账直接作废，
         否则结算画面后面还会飘一条"补给已发放"。 */
      if (!AC.Player || AC.Player.alive === false) {
        this._supplyPending = null;
        if (AC.HUD) AC.HUD.supplyGrace = 0;
        return;
      }
      if (AC.Player.lightsOn) {
        this._supplyPending = null;
        if (AC.HUD) AC.HUD.supplyGrace = 0;
        this._grantSupply();
        this.toast('补给已发放', '航行灯已开 补给正常接收', 1600, 'clear');
        return;
      }
      sp.t -= dt;
      if (AC.HUD) AC.HUD.supplyGrace = Math.max(0, sp.t);
      if (sp.t <= 0) {
        this._supplyPending = null;
        if (AC.HUD) AC.HUD.supplyGrace = 0;
        this.toast('本轮补给作废', CFG.supply.graceTime + ' 秒内未打开航行灯', 2600, 'warn');
        if (AC.Audio && AC.Audio.uiClick) AC.Audio.uiClick();
      }
    },

    /* 在玩家周围一个环形区域里取一个出生点 */
    _spawnPos(ringDist, altMin, altMax, spread) {
      const p = AC.Player.pos;
      const ang = Math.random() * Math.PI * 2;
      const dist = ringDist * U.rand(0.78, 1.25) + U.rand(0, spread);
      const x = p.x + Math.cos(ang) * dist;
      const z = p.z + Math.sin(ang) * dist;
      let y = p.y + U.rand(-520, 980);
      y = U.clamp(y, altMin, altMax + 900);
      y = Math.max(y, AC.World.groundHeightAt(x, z) + 260);
      return { x: x, y: y, z: z };
    },

    spawnEnemy(typeId) {
      const def = CFG.enemyTypes[typeId];
      if (!def) return null;

      const w = CFG.wave;
      const sp = this._spawnPos(w.spawnDistance, w.spawnAltMin, w.spawnAltMax, w.spawnSpread);
      const p = AC.Player.pos;

      const enemy = new AC.Aircraft(def, this.diff, 'enemy');
      const dx = p.x - sp.x, dy = p.y - sp.y, dz = p.z - sp.z;
      const dl = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
      DIR_TMP.set(dx / dl, dy / dl, dz / dl);

      enemy.spawn(sp.x, sp.y, sp.z, DIR_TMP, def.speedMax * 0.85);
      this.scene.add(enemy.mesh);
      this.enemies.push(enemy);
      return enemy;
    },

    /* 友军从己方侧后方加入 —— 一开战就出现在你身后两侧，视觉上是"僚机就位" */
    spawnAlly(typeId) {
      const def = CFG.allyTypes[typeId] || CFG.allyTypes.wingman;
      const w = CFG.wave;
      const p = AC.Player.pos;
      const f = AC.Player.forward;

      const ang = U.rand(-0.9, 0.9) + (Math.random() < 0.5 ? Math.PI * 0.5 : -Math.PI * 0.5);
      const dist = w.allySpawnDistance * U.rand(0.8, 1.3);
      const rx = -f.z, rz = f.x;                    // 机体右向的水平分量
      const side = Math.random() < 0.5 ? -1 : 1;
      const x = p.x - f.x * dist * 0.5 + rx * side * dist * 0.8;
      const z = p.z - f.z * dist * 0.5 + rz * side * dist * 0.8;
      let y = p.y + U.rand(-140, 320);
      y = U.clamp(y, w.allySpawnAltMin, w.allySpawnAltMax);
      y = Math.max(y, AC.World.groundHeightAt(x, z) + 300);

      const ally = new AC.Aircraft(def, this.allyDiff, 'ally');
      const dx = p.x - x, dy = p.y - y, dz = p.z - z;
      const dl = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
      DIR_TMP.set(dx / dl, dy / dl, dz / dl);

      ally.spawn(x, y, z, DIR_TMP, def.speedMax * 0.8);
      this.scene.add(ally.mesh);
      this.allies.push(ally);
      /* 僚机通讯（氛围音）：'ready' = "我已就位"。一波补多架时由
         Audio 内部的 radioThrottle(1.1s) 节流，只会响一次。 */
      AC.Audio.wingmanRadio('ready');
      void ang;
      return ally;
    },

    /* 敌方逐批入场 */
    updateWave(dt) {
      if (this.waveState === 'countdown') {
        this.waveTimer -= dt;
        if (this.waveTimer <= 0) this.startWave();
        return;
      }
      if (this.waveState !== 'active') return;

      if (this.pendingQueue.length > 0 && this.enemies.length < this.maxConcurrent) {
        this.spawnTimer -= dt;
        if (this.spawnTimer <= 0) {
          this.spawnTimer = 0.75;
          this.spawnEnemy(this.pendingQueue.shift());
        }
      }

      if (this.pendingQueue.length === 0 && this.enemies.length === 0) {
        this.endWave();
      }
    },

    /* 友军增援不受波次状态限制（波间休息时也会陆续就位） */
    _updateReinforcements(dt) {
      if (this.pendingAllies.length === 0) return;
      const cap = Math.min(CFG.wave.maxConcurrentCap, 8);
      if (this.allies.length >= cap) return;
      this.allySpawnTimer -= dt;
      if (this.allySpawnTimer <= 0) {
        this.allySpawnTimer = 0.45;
        this.spawnAlly(this.pendingAllies.shift());
      }
    },

    /* ========================================================= 状态 */
    setState(s) {
      /* 【第 116 轮】**黑屏只在"死亡"这一个状态里存在**。
         之前只在 startGame / 对海复活里清，漏了"返回大厅"——
         用户回到大厅看到的是一片黑（大厅底色是半透明的，黑屏把它整个压黑）。
         统一在这里收口：任何非 dead 的状态切换都立刻亮屏。 */
      if (s !== 'dead' && this._blackout) this.setBlackout(false);
      const prev = this.state;
      this.state = s;

      const el = function (id) { return document.getElementById(id); };
      const menu = el('menu'), pause = el('pause'), over = el('gameover'), ui = el('ui');

      if (menu) menu.classList.toggle('hidden', s !== 'menu');
      if (pause) pause.classList.toggle('hidden', s !== 'paused');
      if (over) over.classList.toggle('hidden', s !== 'dead');
      if (ui) ui.classList.toggle('hidden', s === 'loading');
      /* 第 126 轮：模式选择不再是挂在 #ui 上的弹窗，而是和 menu/pause/dead
         平级的一整页（state = 'select'）。显示/隐藏统一在这里收口。 */
      const modePick = el('modePick');
      if (modePick) modePick.classList.toggle('hidden', s !== 'select');

      if (s === 'menu') {
        /* 大厅数据全部交给 Lobby 刷新。
           历史问题：这里额外写过 lobbyLast 与 lobbyBest，而 lobbyLast 用的
           是**内存里的 lastRun**（只在本会话有效），与 Lobby 从 localStorage
           读出的「上一局得分」互相覆盖 —— 刷新一次显示一种值。现在只有一个
           数据源：Lobby.refresh() / refreshRecords()。 */
        if (AC.Lobby && AC.Lobby.refresh) AC.Lobby.refresh();
      }

      if (s === 'playing') {
        AC.Audio.resume();
      } else if (s === 'menu' || s === 'select' || s === 'paused' || s === 'dead') {
        if (document.pointerLockElement && document.exitPointerLock) {
          document.exitPointerLock();
        }
        AC.Audio.stopEngine();
        /* 氛围音一并闭嘴 —— 否则"暂停了还有座舱咔哒"。
           回到 playing 时 updateAmbient 会把它淡回来，这里不用管恢复。 */
        AC.Audio.quietAmbient();
      }

      /* ---- 触控层显隐：只在飞行中显示（15-touch.js）---- */
      if (AC.Touch && AC.Touch.setGameVisible) {
        AC.Touch.setGameVisible(s === 'playing');
      }
      /* 选择页也要在竖屏时提示横屏（用户要求：横屏提示提前到这里，
         这样进了游戏就不用再提示）。setGameVisible(false) 会先把遮罩收起，
         所以这里补一次重算。 */
      if (s === 'select' && AC.Touch && AC.Touch.refreshRotateOverlay) {
        AC.Touch.refreshRotateOverlay();
      }

      /* ---- 键位提示：仅"键鼠"操作模式、飞行中显示（右下角）---- */
      const kbh = el('kbHints');
      if (kbh) {
        const kbm = AC.Touch && AC.Touch.isKbm && AC.Touch.isKbm();
        kbh.classList.toggle('hidden', !(s === 'playing' && kbm));
      }

      /* ---- Toy 排行榜：暂停时也上报一次（14-toy.js 内部有节流与去重）---- */
      if (s === 'paused' && AC.Toy && AC.Toy.report) {
        AC.Toy.report('pause', this._sessionStats());
      }

      void prev;
    },

    /* 本局会话统计快照（排行榜上报用） */
    _sessionStats() {
      return {
        score: this.score,
        kills: this.kills,
        time: this.time,
        /* 对海没有波次系统：报 0，波次榜（board 4）因此不会被写入 ——
           否则每打一局对海都会往波次榜塞一条"第 1 波"。 */
        wave: this.theater === 'sea' ? 0 : Math.max(1, this.wave),
        /* 开局时本机的最高纪录：得分/波次榜"破自己纪录才传"的门槛之一 */
        startScore: this._startBestScore || 0,
        startWave: this._startBestWave || 0
      };
    },

    /* 战区：'air'（对空，默认）| 'sea'（对海）。
       与 mode（日/夜）**正交**：海战也能夜战，两套光照逻辑完全复用。 */
    theater: 'air',

    /* mode: 'day' | 'night'。缺省沿用上一次的选择（CFG.mode.current）。
       theater 同样缺省沿用上一局 —— 暂停界面的「重新开始」不会再问一遍。 */
    startGame(mode, theater) {
      /* 新开一局：无论上一次是怎么死的，先把死亡黑屏清掉 */
      this.setBlackout(false);
      /* 【本轮·作战模式】只切三件事：世界光照、灯具初始状态、补给检定。
         战斗数值一概不动 —— 夜间不是另一套物理。 */
      const m = (mode === 'night' || mode === 'day')
        ? mode : (CFG.mode.current === 'night' ? 'night' : 'day');
      const th = (theater === 'sea' || theater === 'air' || theater === 'coast' || theater === 'bay' || theater === 'coast_hd')
        ? theater : (this.theater || 'air');
      this.mode = m;
      this.theater = th;
      this.night = m === 'night';
      /* 第 208 轮：第三版海岸线可见陆地深达约 136km。只有 coast_hd 放开相机远裁，
         其他地图保持原来的 30000m，避免影响海战、群岛和海湾的景深与性能。 */
      if (this.camera) {
        const _camFar = (th === 'coast_hd') ? 220000 : 30000;
        if (this.camera.far !== _camFar) { this.camera.far = _camFar; this.camera.updateProjectionMatrix(); }
      }
      /* 战区先切：它会重建岛屿（对海 = 0 座岛），之后 applyMode 再扫一遍
         新材质补光照 —— 顺序反了会给一片已经删掉的岛算光照。 */
      if (AC.World && AC.World.setTheater) {
        AC.World.setTheater(th === 'sea' ? 'sea' : (th === 'coast' ? 'coast' : (th === 'bay' ? 'bay' : (th === 'coast_hd' ? 'coast_hd' : 'islands'))));
      }
      if (AC.World && AC.World.applyMode) AC.World.applyMode(m);
      /* 座舱内部是**反向**的：外面越黑，仪表越亮（见 Cockpit.applyMode） */
      if (AC.Cockpit && AC.Cockpit.applyMode) AC.Cockpit.applyMode(m);
      AC.Player.lightsOn = true;          // 每局开局灯默认开
      CFG.lights.playerOn = true;
      this._supplyPending = null;
      this._resetSquadOrder();
      if (AC.HUD) { AC.HUD.supplyGrace = 0; AC.HUD.flashLights = 0; }

      // 清场
      for (let i = 0; i < this.enemies.length; i++) this.enemies[i].dispose(this.scene);
      this.enemies.length = 0;
      for (let i = 0; i < this.allies.length; i++) this.allies[i].dispose(this.scene);
      this.allies.length = 0;
      AC.Projectiles.clear();
      AC.Effects.clear();
      AC.Trails.clear();                   // 航迹云也一并清空（两个重置出口共用）
      this.pendingQueue.length = 0;
      this.pendingAllies.length = 0;
      this.incomingMissiles.length = 0;

      this.score = 0;
      this.displayScore = 0;
      this.kills = 0;
      this.allyLosses = 0;
      this.shotsFired = 0;
      this.hits = 0;
      this.wave = 0;
      this.waveTotal = 0;
      this.waveRemaining = 0;
      /* 对海模式没有波次系统：置 idle、计时器推到无穷，由 Sea.start() 接管 */
      this.waveState = th === 'sea' ? 'idle' : 'countdown';
      this.waveTimer = th === 'sea' ? 1e9 : CFG.wave.firstDelay;
      this.time = 0;
      this.missileProximity = 0;
      this._seaEnded = false;
      /* RWR：新开一局，上一局的目标不能算"新威胁"（否则开局第一帧
         会把上一局残留的锁定/导弹当成新增，白响一声） */
      this.threats.length = 0;
      if (this._threatSeen) this._threatSeen.clear();
      if (this._threatFresh) this._threatFresh.clear();
      /* 氛围音：重掷零散继电器的倒计时 —— 否则新一局的第一个咔哒会
         承接上一局的剩余时间。 */
      AC.Audio.resetAmbient();
      this.allyDiff = { hp: 1, rof: 1, aim: 0.08 };

      AC.Player.reset();
      AC.Audio.resume();
      this._pullArmed = false;   // 拉起告警闩锁：每次开局重新武装（起飞阶段豁免）

      /* 对海：建舰队 + 把玩家放到后方进场点；回对空时把舰队拆掉。
         两件事都发生在 Player.reset() 之后 —— placePlayer 要覆盖 reset 的随机位置。 */
      if (th === 'sea' && AC.Sea && AC.Sea.start) {
        AC.Sea.start();
        AC.Sea.placePlayer(false);
      } else if (AC.Sea && AC.Sea.active) {
        AC.Sea.stop();
      }

      /* 记下开局时的本机纪录（得分/波次榜的"破纪录才传"门槛） */
      this._startBestScore = this._loadBest();
      this._startBestWave = (AC.Lobby && AC.Lobby.stats) ? (AC.Lobby.stats.bestWave || 0) : 0;

      const self = this;
      const enterBattle = () => {
        self.setState('playing');

        // startGame 由用户点击触发，此时请求指针锁定是合法的。
        // 走 Player.requestLock()：它会把 Promise 拒绝一并吞掉，避免未处理的
        // 运行期错误（file:// / 窗口未聚焦时 Pointer Lock 必然失败）。
        // 失败也不影响可玩性 —— 鼠标会退回到"画面内绝对位置"操纵。
        // 触控模式（15-touch.js）不需要指针锁定：操纵全在触控按钮上。
        if (!(AC.Touch && AC.Touch.isActive())) {
          if (AC.Player.requestLock) AC.Player.requestLock();
          else {
            try {
              if (self.glCanvas.requestPointerLock) self.glCanvas.requestPointerLock();
            } catch (e) { /* 忽略 */ }
          }
        }

        self.toast('任务开始', '保持机动 直线飞行是最好打的目标', 2600, 'info');
      };

      /* Toy 排行榜（桌面端）：首次开局的两道授权弹窗 ——
         ①个人信息(getUserProfile 昵称/头像) ②公开成绩(首次提交确认) ——
         全部在大厅里消化完再进战斗。此前是进游戏后异步发起，
         弹窗出现时鼠标已被指针锁定占用、飞机失控。
         gateStart 必须在本点击的同步调用栈里发起（首次授权依赖用户手势）；
         触控端没有鼠标占用问题，维持「进游戏后异步消化」路径。 */
      if (AC.Toy && AC.Toy.gateStart && !(AC.Touch && AC.Touch.isActive())) {
        if (this._gateBusy) return;            // 授权等待期间忽略重复开局请求
        this._gateBusy = true;
        AC.Toy.gateStart().then(() => {
          this._gateBusy = false;
          enterBattle();
        });
      } else {
        /* 触控 / 无 Toy 环境：授权 + 初始化上报挂开局手势，异步不拦截 */
        if (AC.Toy && AC.Toy.onGameStart) AC.Toy.onGameStart();
        enterBattle();
      }
    },

    /* =========================================================== 循环 */
    _loop() {
      requestAnimationFrame(this._loop);

      const raw = this.clock.getDelta();
      /* 【白屏 2026-11】U.clamp 是 `v < a ? a : (v > b ? b : v)` ——
         NaN 两头都不满足，会**原样穿透**。而 dt=NaN 会顺着
         speed → _fovCur → camera.fov 一路污染，最后投影矩阵全 NaN。
         所以这里显式兜底，绝不让非有限值或 0 进主循环。 */
      let dt = U.clamp(raw, 0, 1 / 24);
      if (!isFinite(dt) || dt <= 0) dt = 1 / 60;

      this._sampleFps(raw);

      if (this.state === 'playing' || this.state === 'dying') {
        this.update(dt);
      } else if (this.state === 'menu' || this.state === 'select') {
        /* 选择页背后仍是大厅的巡航画面（只是被整页盖住），继续动更好看。 */
        this.updateAttract(dt);
      }

      this.render(dt);
      this._adaptPerf(raw);
    },

    /* ---- 帧率采样：按固定时间窗统计"真实提交帧数" ----
       刻意不用 1/raw 的瞬时值：瞬时值在 144Hz 屏上会疯狂跳动，
       也没法反映长帧。这里累计固定窗口内的帧数，窗口到点才算一次，
       HUD 每秒读一次 fps 字段 —— 读数稳定、且是"每秒多少帧"的字面意思。
       用 raw（未裁剪）并且**不受自适应分辨率影响**：降分辨率之后帧率
       回升这件事本身就是要被看见的。 */
    _sampleFps(raw) {
      const win = (CFG.hud && CFG.hud.fpsInterval) || 1.0;
      this._fpsFrames = (this._fpsFrames || 0) + 1;
      this._fpsAcc = (this._fpsAcc || 0) + raw;
      if (this._fpsAcc >= win) {
        this.fps = Math.round(this._fpsFrames / this._fpsAcc);
        this._fpsFrames = 0;
        this._fpsAcc = 0;
      }
    },

    /* 菜单背景：飞机自动巡航，画面是活的 */
    updateAttract(dt) {
      const p = AC.Player;
      p._readInput(dt);
      p.throttle = 0.55;
      p.input.pitch = 0;
      p.input.roll = 0;
      p.input.yaw = 0;
      p.updateFlight(dt, AC.World);
      p.updateCamera(dt, AC.World);
      // 缓慢滚转，展示机体姿态
      p.quat.multiply(_ATTRACT_Q.setFromAxisAngle(_ATTRACT_AXIS, 0.052 * dt));
      AC.World.update(dt, this.camera, p.pos);
      AC.Effects.update(dt, this.camera);
      if (AC.EnemyDebris) AC.EnemyDebris.update(dt, AC.World);   // 解体残骸（第 109 轮）
      AC.Trails.update(dt, this.camera);   // 近镜头航迹渐隐，穿烟不挡视野
      this._updateTrails(dt);              // 巡航展示也有航迹，画面更活
      AC.Cockpit.updateInstruments(dt);
      /* 大厅/地图选择由 BGM 接管，不再播放菜单巡航的引擎声与风噪。 */
    },

    /* 【第 58 轮】玩家状态的最后一道数值闸。
       症状：对海模式（多为手机端）偶发"3D 全黑、HUD/触控正常"，
       被击落再复活又恢复 —— 这是**相机矩阵变 NaN**的典型表现：
       只要 P.pos 出现一个非有限值，整个 first-person 相机与投影都会失效，
       而 HUD 画在 2D canvas 上，照旧渲染。
       这里不等它自己恢复：检测到非有限值就地重放一次复活（对海）
       或重置（对空），把状态拉回有限域。每局最多尝试 3 次，避免
       在真有硬 bug 时每帧刷屏重建。 */
    _guardPlayerState() {
      const P = AC.Player;

      /* ---- 第一道：相机自愈（白屏 2026-11 新增）----
         症状："3D 全灭、只剩 HUD 与触控"（用户截图那张浅蓝底）。
         成因是相机参数变 NaN —— fov / aspect / 投影矩阵任一项失效，
         three 的顶点变换就全 NaN，所有三角形都画不出来；而 HUD 画在
         2D canvas 上、触控是 DOM，所以看起来"游戏还在，只是没画面"。
         ⚠ 最阴的地方：**恢复逻辑本身会被 NaN 短路**。
           10-player 里写回 fov 的条件是
             `Math.abs(cam.fov - this._fovCur) > 0.02`
           两边都是 NaN 时这个比较恒为 false ⇒ 永远不写回 ⇒
           一帧坏掉就是**永久白屏**。所以这里不依赖任何比较，
           每帧无条件体检，坏就整个拉回基准。 */
      const cam = this.camera;
      if (cam) {
        const badFov = !isFinite(cam.fov) || cam.fov < 5 || cam.fov > 170;
        const badAspect = !isFinite(cam.aspect) || cam.aspect < 0.2 || cam.aspect > 5;
        let badProj = false;
        const pe = cam.projectionMatrix.elements;
        for (let i = 0; i < 16; i++) { if (!isFinite(pe[i])) { badProj = true; break; } }
        if (badFov || badAspect || badProj) {
          const baseFov = (CFG.player.camera && CFG.player.camera.fov) || 74;
          cam.fov = baseFov;
          const vw = U.clamp(window.innerWidth || 0, 320, 8192);
          const vh = U.clamp(window.innerHeight || 0, 240, 8192);
          cam.aspect = U.clamp(vw / vh, 0.2, 5);
          cam.updateProjectionMatrix();
          /* 玩家侧的平滑量必须一起拉回 —— 否则下一帧 updateCamera
             又会用坏的 _fovCur 把 fov 写回 NaN。 */
          if (P) {
            P._fovBase = baseFov;
            P._fovCur = baseFov;
            P._fovZoom = baseFov;
          }
          this._camHeals = (this._camHeals || 0) + 1;
          try { console.warn('[Guard] 相机参数失效，已复位', this._camHeals); } catch (e) {}
        }
      }

      if (!P || !P.alive) return;
      const bad = !isFinite(P.pos.x) || !isFinite(P.pos.y) || !isFinite(P.pos.z) ||
        !isFinite(P.speed) || !isFinite(P.quat.x) || !isFinite(P.quat.w);
      if (!bad) { this._guardTries = 0; return; }
      /* ⚠ 原来是"累计 3 次就永久放弃"。而 NaN 一旦持续存在（源头没除），
         三次之后引擎就再也不救了 —— 用户看到的"白屏卡死"正是这么来的。
         改成**时间窗限流**：每 1.2 s 最多救一次，但永不放弃。 */
      const nowT = this.time || 0;
      if (nowT - (this._guardT || 0) < 1.2) return;
      this._guardT = nowT;
      this._guardTries = (this._guardTries || 0) + 1;
      try { console.warn('[Guard] 玩家状态出现非有限值，已重置', this._guardTries); } catch (e) {}
      if (this.theater === 'sea' && AC.Sea && AC.Sea.active) {
        AC.Sea.placePlayer(true);
      } else {
        P.reset();
        P.pos.set(0, 900, 0);
        P.speed = 260;
      }
    },

    update(dt) {
      this.time += dt;

      if (this.state === 'playing') {
        if (this._mpBattle) {
          /* 第 138 轮联机：继续在原版 Game 里飞 —— 飞控/座舱/HUD/世界/音效全走原版；
             跳过单人波次、对海任务脚本与僚机指挥，由联机层另行管理。 */
        } else if (this.theater === 'sea') {
          /* 对海：波次/夜间补给检定全部不参与，交给舰队关卡脚本 */
          if (AC.Sea) AC.Sea.update(dt);
        } else {
          this.updateWave(dt);
          this._updateSupplyGrace(dt);
        }
        if (!this._mpBattle) this.updateSquadOrder(dt);
      }
      if (!this._mpBattle) this._updateReinforcements(dt);

      /* ---- 玩家 ---- */
      AC.Player.update(dt, AC.World, this.enemies);
      this._guardPlayerState();
      AC.Cockpit.updateInstruments(dt);
      /* 第 138 轮：原版玩家/座舱每帧更新之后，联机桥接发/收状态（不替换任何原版表现）。 */
      if (this._mpBattle && this._mpBattle.update) this._mpBattle.update(dt);

      /* ---- AI（敌我共用一套更新，只是对手表不同） ---- */
      const ectx = this._ctx;
      ectx.player = AC.Player;
      ectx.enemies = this.enemies;
      ectx.allies = this.allies;
      ectx.playerTargets = this._playerTargets;
      ectx.projectiles = AC.Projectiles;

      /* 敌机的候选目标 = 玩家 + 存活友军。复用同一个数组，避免每帧 new。
         注意：友军不是在无敌状态 —— 敌军会真的去打它们，这正是"分担火力"。 */
      const pt = this._playerTargets;
      pt.length = 0;
      pt.push(AC.Player);
      for (let i = 0; i < this.allies.length; i++) {
        if (this.allies[i].alive) pt.push(this.allies[i]);
      }

      /* ---- 对海：给飞行 AI 的候选表加上"对面阵营的舰艇" ----
         两张表由 18-sea 每帧重填（复用数组，不分配）。
         对空模式下这两个字段不存在，AI 走原来的 enemies / playerTargets。 */
      if (this.theater === 'sea' && AC.Sea) AC.Sea.fillTargets(ectx);

      // 目标占用统计（去叠队）：用上一帧的指派结果做一次统计即可
      this._updateClaims();

      for (let i = this.enemies.length - 1; i >= 0; i--) {
        const e = this.enemies[i];
        if (e.mpProxy) continue;   /* 第 139 轮：远程玩家代理由联机层喂位置，不跑本地 AI */
        e.update(dt, ectx);
        if (e.removeMe) {
          e.dispose(this.scene);
          this.enemies.splice(i, 1);
        }
      }
      for (let i = this.allies.length - 1; i >= 0; i--) {
        const a = this.allies[i];
        if (a.mpProxy) continue;   /* 第 139 轮：远程玩家代理不跑本地 AI */
        a.update(dt, ectx);
        if (a.removeMe) {
          a.dispose(this.scene);
          this.allies.splice(i, 1);
        }
      }
      this.waveRemaining = this.enemies.length + this.pendingQueue.length;

      /* ---- 弹药 ---- */
      AC.Projectiles.update(dt, ectx);
      if (this._mpBattle && this._mpBattle.maskCiwsBullets) this._mpBattle.maskCiwsBullets();

      /* ---- 世界与特效 ---- */
      AC.World.update(dt, this.camera, AC.Player.pos);
      AC.Effects.update(dt, this.camera);
      if (AC.EnemyDebris) AC.EnemyDebris.update(dt, AC.World);   // 解体残骸（第 109 轮）
      AC.Trails.update(dt, this.camera);   // 近镜头航迹渐隐，穿烟不挡视野
      this._updateTrails(dt);              // 生成航迹云（玩家/友军/敌军/导弹）
      this._cullAircraft();

      /* ---- 引擎尾焰 ----
         发射点 = **两个喷口的世界坐标**（`AC.Cockpit.NOZZLES` 是机体局部坐标，
         与机尾建模同一组真值）。旧实现从 Player.pos（机体中心）发射，
         后视时相机就在中心后方 10cm，粒子直接在镜头前炸开 —— 机动时
         看起来像"尾焰跑到机头前面去了"。 */
      if (AC.Player.alive) {
        const P = AC.Player;
        const nz = AC.Cockpit && AC.Cockpit.NOZZLES;
        /* 【第 79 轮】**只在机外视角喷尾焰**。
           驾驶舱视角下喷口在相机身后 4~5 m，粒子本身没错，但玩家会看到
           "尾焰糊在眼前" —— 尤其在机头与航迹分离（大迎角）时，喷口的世界
           位置会甩到视锥边缘。真实座舱里根本看不见自己的尾焰，直接不喷最干净。
           后视（V）与航母弹射的第三人称机位属于"机外"，照常喷。 */
        const camOutside = !!(P.input && P.input.rearView) ||
          !!(AC.Sea && AC.Sea.camMode === 'carrier');
        if (AC.Effects.updateEnginePlume) AC.Effects.updateEnginePlume(P, nz, camOutside);
        /* 【第 83 轮】**粒子焰羽恢复了，但改成机体系锚定**。
           第 82 轮为了止住"尾焰横过来"把粒子整段删掉，那是我理解偏了 ——
           用户要的是"把粒子也焊死"，不是删掉。
           现在 `Effects.engineFlame()` 生成的是 `anchor:true` 粒子：
           位置每帧由 `P.pos + P.quat·loc` 反算（见 07-effects 的 psUpdate），
           所以它和锥体一样**只随机体转**，局部速度也只有 9~20 m/s、
           焰羽 1~3 m，紧咬喷口。驾驶舱视角仍在 updateEnginePlume 里整体跳过。 */
      }

      /* ---- 音效 ---- */
      /* 只要 BGM 处于应播放状态（大厅/选择/载入部署/结算/暂停），就静音引擎、风噪与座舱氛围；飞行中 BGM 退出后才恢复。 */
      const bgmOn = !!(AC.Bgm && AC.Bgm.state && AC.Bgm.state().want);
      if (bgmOn) { AC.Audio.stopEngine(); AC.Audio.quietAmbient(); }
      else {
        AC.Audio.updateEngine(
          dt, AC.Player.throttle, AC.Player.burnerActive,
          AC.Player.speed, AC.Player.alive
        );
      }

      /* ---- 来袭导弹检测 + 蜂鸣器告警 ---- */
      this._updateIncomingMissiles(dt);
      /* RWR 威胁列表与「新威胁」提示音（内部自带节流，每帧都跑） */
      this._updateThreats(dt);
      this._updateKbHints();
      /* 触控按钮灯语与余量读数（内部 12Hz 节流；非触屏模式直接返回） */
      if (AC.Touch && AC.Touch.updateCues) AC.Touch.updateCues(dt);

      /* ---- 告警音效 ----
         危险级（重复）互相盖住就听不出重点，所以按危险度**择一**：
         来袭导弹 > 失速 > 低空拉起。
         RWR（被锁定）不参与这个择一 —— 它音型完全不同（上行叮-叮），
         而且"被咬住"与"要撞地"经常同时发生，两条都必须在。
         **机体完好度告警也不参与**（用户要求可与导弹告警共存）：
         它的音色与低空拉起同源，但有自己的节拍，越残血越急。
         提示级（过热 / 导弹·干扰·能量耗尽）走状态翻转，只响一次。 */
      const P = AC.Player;
      const threat = this.incomingMissiles.length ? this.missileProximity : 0;
      /* 失速：速度阈值 + 迎角失速（气动层）。三处（HUD / 仪表灯 / 告警音）同口径 */
      const stalling = P.speed < CFG.player.speed.stall * 1.12 || !!P.aeroStall;
      /* 拉起告警闩锁（第 96 轮）：越过告警线即武装；只有已武装时
         掉回线以下才响 —— 航母弹射起飞的爬升段整段豁免。 */
      if (P.altitudeAGL !== undefined &&
          P.altitudeAGL >= (CFG.hud.pullUpAgl || 220)) this._pullArmed = true;
      const lowAlt = this._pullArmed &&
        P.altitudeAGL !== undefined &&
        P.altitudeAGL < (CFG.hud.pullUpAgl || 220);

      /* 【第 113 轮】判定死亡 ≠ 真正死亡：只要还在坠落（尚未撞毁），
         告警、RWR、机体告警全部照常 —— 用户要求"坠毁过程中警报要响"。 */
      const inFall = !P.alive && P._dieStage === 'fall';
      if (P.alive || inFall) {
        if (threat > 0) {
          AC.Audio.missileWarning(dt, this.missileProximity);
        } else if (stalling) {
          AC.Audio.stallWarning(dt);
        } else if (lowAlt) {
          AC.Audio.pullUp(dt, P.altitudeAGL);
        }
        /* 锁定进度由 HUD 统一算出（_drawLockAlarm），音频直接取用，
           避免两处各算一套、阈值还不一致。 */
        AC.Audio.rwr(dt, (AC.HUD && AC.HUD._lockAlarm) || 0);

        /* 机体完好度（< 50% 告警）。
           ⚠️ 玩家**没有** `P.maxHealth` 字段（只有 Enemy 才有）—— 满血口径
           唯一真值是 `CFG.player.maxHealth`（10-player 全篇也是这么用的）。
           这里一度写成 `P.maxHealth` → undefined → 表达式恒走 `: 1` 分支，
           告警**永远不会响**；`probe-hull-alarm` 的链路断言当场抓到。
           传 NaN/非有限值时内部按"满血"处理，不会误响。 */
        AC.Audio.hullWarn(dt, CFG.player.maxHealth > 0
          ? P.health / CFG.player.maxHealth : 1);

        AC.Audio.overheatAlarm(P.overheated);
        AC.Audio.ammoOutAlarm('missile', P.missileCount <= 0);
        AC.Audio.ammoOutAlarm('flare', P.flareCount <= 0);
        AC.Audio.ammoOutAlarm('energy', P.energy < 2);
      }

      /* ---- 座舱氛围音 + 让路门 ----
         氛围音是纯氛围层（刻意零游戏后果），但必须给危险级告警让路：
         danger 为真时整条氛围总线压低到 ambientDuck 倍，并且不再排新音。
         判据刻意**复用上面已经算好的** threat / stalling / lowAlt，再加
         "被锁定"与"残血"这两条已在响的告警 —— 不在别处另算一套，否则
         "哪几条算危险"会变成两份真值、改一处漏一处。
         ⚠ 放在 if (P.alive) 之外：玩家已死时 danger 也为真（氛围音闭嘴）。 */
      {
        const hullFrac = CFG.player.maxHealth > 0
          ? P.health / CFG.player.maxHealth : 1;
        const lockAlarm = (AC.HUD && AC.HUD._lockAlarm) || 0;
        const danger = (!P.alive && P._dieStage !== 'fall') || threat > 0 || stalling || lowAlt ||
          lockAlarm > 0.10 ||
          hullFrac < (CFG.audio.hullWarnFrac === undefined
            ? 0.50 : CFG.audio.hullWarnFrac);
        if (bgmOn) AC.Audio.quietAmbient();
        else AC.Audio.updateAmbient(dt, danger, this.enemies.length > 0);
      }

      /* ---- 计分滚动 ---- */
      this.displayScore = U.dampTau(this.displayScore, this.score, 0.25, dt);

      /* ---- 兜底：已经判死但结算面板还藏着（任何路径漏了 setState）---- */
      if (this.state === 'dead') {
        const over = document.getElementById('gameover');
        if (over && over.classList.contains('hidden')) {
          over.classList.remove('hidden');
          if (this._fillResult) this._fillResult();
        }
      }

      /* ---- 死亡过渡 ---- */
      if (this.state === 'dying' && AC.Player.deathTimer <= 0) {
        if (this._mpBattle && this._mpBattle.onDeathTimer) { this._mpBattle.onDeathTimer(); return; }
        /* 对海：**不结算**，从后方补给点重新进场（按要求"被击落自动复活"）。
           这里必须挡住 setState('dead')，否则会弹出结算窗口。
           【第 49 轮】但如果我方航母**已经沉了**（noRTB），就没有地方复活 ——
           玩家被击落即判定任务失败。 */
        if (this.theater === 'sea') {
          if (AC.Sea && AC.Sea.noRTB) {
            if (AC.Sea) AC.Sea._ended = true;
            this.endSeaMission(false);
            return;
          }
          if (AC.Sea && AC.Sea.placePlayer) AC.Sea.placePlayer(true);
          this._pullArmed = false;   // 重新进场 = 再弹射一次，起飞阶段重新豁免
          this.setBlackout(false);   // 复活 = 亮屏
          this.setState('playing');
          this.toast('重新进场', '机体已修复 弹药已补充', 1600, 'info');
          return;
        }
        this.setState('dead');
        this._fillResult();
      }
    },

    /* 目标占用统计：每个候选目标被多少同阵营飞机同时盯着。
       AI 用它给"已经有人的猎物"降权，从而自然分成几个小编队。 */
    _updateClaims() {
      const e = this.enemies, a = this.allies;
      let i;
      for (i = 0; i < e.length; i++) e[i].claimed = 0;
      for (i = 0; i < a.length; i++) a[i].claimed = 0;
      for (i = 0; i < e.length; i++) {
        const t = e[i].target;
        if (t && t.claimed !== undefined && t !== AC.Player) t.claimed++;
      }
      for (i = 0; i < a.length; i++) {
        const t = a[i].target;
        if (t && t.claimed !== undefined) t.claimed++;
      }
    },

    /* 远距飞机不提交渲染。同屏飞机数量上去之后，这是最省的一刀 ——
       两万米外的目标在雾里只是一个像素，但它背后是十几个 draw call。 */
    _cullAircraft() {
      const cam = this.camera.position;
      const maxD2 = CFG.perf.aircraftCullDistance * CFG.perf.aircraftCullDistance;
      const lists = [this.enemies, this.allies];
      for (let L = 0; L < 2; L++) {
        const list = lists[L];
        for (let i = 0; i < list.length; i++) {
          const a = list[i];
          if (a.mpProxy) continue;   /* 第 141 轮：联机代理的显隐由 Battle 统一管理，避免死亡代理被剔除逻辑重新显示 */
          const dx = a.x - cam.x, dy = a.y - cam.y, dz = a.z - cam.z;
          const vis = (dx * dx + dy * dy + dz * dz) < maxD2;
          if (a.mesh.visible !== vis) a.mesh.visible = vis;
        }
      }
    },

    /* =========================================================== 航迹云 */
    /* 所有飞机与导弹按各自的间隔采样，每对相邻采样点用 spawnSeg 连成
       一节连续段（16-trails.js 对象池负责渲染与渐隐）。
       在采样之上还有两道闸门：
       ① 低空不出凝结尾迹 —— 真机尾迹要高空低温才能让排气里的水汽凝结，
          低于 CFG.trail.minAlt 完全不生成，之上用 altFade 带宽平滑接入；
       ② 采样点延迟 startDelay 秒才发布 ⇒ 航迹头与飞机之间留出一段空档
          （真尾迹是排气流在机后冷凝出来的，不贴着机尾），
          而且空档是沿真实航路弯的，不是一条直缝。
       采样状态挂在发射体自身（_trailT 计时器 + _tq 采样队列），随对象销毁。 */
    _updateTrails(dt) {
      const T = AC.Trails;
      if (!T || !T.ready || T._off) return;
      const C = CFG.trail;
      const MAXJUMP = 1500;   // 瞬移保护：两点距离超此值（开局重生等）直接丢弃

      /* 玩家：采样点在机尾 —— 沿 -forward 后移 playerTail 米。
         pos 是机体中心（第一视角下≈相机位置），从中心生成会把
         半透明云球糊在镜头上；从尾点生成则云带完整留在身后。
         玩家在座舱里看不到生成过程，所以用专属参数：采样更稀
         （playerInterval）、截面更细（playerCross）、点更靠后，
         且航迹节带 own 标记 —— 近镜头用 160m 渐隐半径彻底藏掉。 */
      const p = AC.Player;
      if (p.alive) {
        p._trailT = (p._trailT || 0) - dt;
        if (p._trailT <= 0) {
          p._trailT = C.playerInterval;
          const k = this._altK(C, p.pos.y);
          /* 低于阈值：不生成，并且**把采样队列丢掉** —— 否则爬回高空后
             会把低空那两个陈旧的采样点和当前点连成一条几十公里的长段
             （MAXJUMP 只挡得住特别夸张的瞬移，挡不住这种）。 */
          if (k <= 0) p._tq = null;
          else {
            const tx = p.pos.x - p.forward.x * C.playerTail;
            const ty = p.pos.y - p.forward.y * C.playerTail;
            const tz = p.pos.z - p.forward.z * C.playerTail;
            this._seg(T, p, tx, ty, tz,
                      C.playerCross * k, C.life, MAXJUMP, true,
                      C.startDelay, C.playerInterval);
          }
        }
      }

      /* 友军 + 敌军（x/y/z 为机体中心，AI 机不在镜头前，中心即可；
         dying 的失控机也继续拉烟 —— 拖着尾烟栽进海里更有戏） */
      const planes = [this.enemies, this.allies];
      for (let s = 0; s < 2; s++) {
        const list = planes[s];
        for (let i = 0; i < list.length; i++) {
          const a = list[i];
          if (!a.alive && !a.dying) continue;
          a._trailT = (a._trailT || 0) - dt;
          if (a._trailT > 0) continue;
          a._trailT = C.planeInterval;
          const k = this._altK(C, a.y);
          if (k <= 0) { a._tq = null; continue; }
          this._seg(T, a, a.x, a.y, a.z,
                    C.planeCross * k, C.life, MAXJUMP, false,
                    C.startDelay, C.planeInterval);
        }
      }

      /* 导弹（x/y/z 数字）。自己的导弹尾烟从机体位置开始拉，
         同样标 own —— 出生在座舱边上的节也会被激进渐隐。
         导弹走的是发动机烟而不是凝结尾迹：低空照留，也不留尾后空档。 */
      const ms = AC.Projectiles.missiles;
      for (let i = 0; i < ms.length; i++) {
        const m = ms[i];
        if (!m.active) continue;
        m._trailT = (m._trailT || 0) - dt;
        if (m._trailT > 0) continue;
        m._trailT = C.missileInterval;
        this._seg(T, m, m.x, m.y, m.z, C.missileCross, C.life, MAXJUMP,
                  m.owner === 'player',
                  C.missileStartDelay, C.missileInterval);
      }
    },

    /* 低空不出尾迹的平滑系数：≤ minAlt 完全没有，≥ minAlt+altFade 完整。
       中间走 smoothstep —— 贴着 1500m 飞时航迹是渐渐淡出/淡入，
       而不是开一下关一下地跳。 */
    _altK(C, y) {
      const m = C.minAlt || 0, f = C.altFade || 0;
      if (y <= m) return 0;
      if (f <= 0 || y >= m + f) return 1;
      const k = (y - m) / f;
      return k * k * (3 - 2 * k);
    },

    /* 采样点入队，并把"delay 秒之前的那一点"作为航迹头发布出去。
       采样是等时间间隔的（每 interval 一个点），所以 delay 秒 ≙ 小数个采样点；
       在队列里**按分数下标插值**取头点。这样：
         · 实际空档严格等于 delay（不会量化到采样间隔的整数倍 —— 用
           "每 k 个点才发布"的写法，0.35s 的诉求会被吸到 0.22s 或 0.44s）；
         · 头点沿真实航路（转弯时跟着弯），不是把两个远点直连；
         · delay = 0 退化成"上次点 → 本次点"，即不留空档的原始行为。
       发布的是"上一个头点 → 这个头点"，所以段与段永远首尾相接。 */
    _seg(T, o, x, y, z, cross, life, maxJump, own, delay, interval) {
      let q = o._tq;
      if (!q) { q = o._tq = []; o._thOK = 0; }   // 队列重建 ⇒ 上一次的头点作废
      q.push(x, y, z);

      const n = q.length / 3;                       // 队列里的点数
      if (n < 2) return;
      const m = (delay > 0 && interval > 0) ? delay / interval : 0;
      /* 目标下标 = 最新点往回 m 个采样点。
         ⚠ 只在 m→0（delay < 一个采样间隔）时才需要夹到 n−2：那时目标
           就是"上一个采样点"。**不能无条件夹** —— m<1 是常态，
           一夹就把空档从一个间隔的 0.7 变成整整 1.0 个间隔
           （实测 0.35s 会变成 0.5s、空档 87.5m 变成 137.5m）。 */
      let ti = (n - 1) - m;
      let i0 = Math.floor(ti);
      if (i0 > n - 2) { i0 = n - 2; ti = n - 2; }
      if (i0 < 0) { i0 = 0; ti = 0; }
      const f = ti - i0;
      const a = i0 * 3, b = a + 3;
      const hx = q[a] + (q[b] - q[a]) * f;
      const hy = q[a + 1] + (q[b + 1] - q[a + 1]) * f;
      const hz = q[a + 2] + (q[b + 2] - q[a + 2]) * f;

      /* 上一个头点用三个标量存（不是数组）—— 航迹系统刻意保持运行期零 GC */
      if (o._thOK) {
        const dx = hx - o._thx, dy = hy - o._thy, dz = hz - o._thz;
        if (dx * dx + dy * dy + dz * dz <= maxJump * maxJump) {
          /* interval 同时当"出生生长时长"：生长前沿的空间速度 = 段长/间隔
             ≈ 飞行速度 ⇒ 云看起来是匀速从机身后方流出来的，不会一顿一顿。
             （段长 = |p1p2| + segOverlap，比一个间隔的路程多一点点，
               前沿因此略快于飞机几个百分点，肉眼无感。） */
          T.spawnSeg(o._thx, o._thy, o._thz, hx, hy, hz, cross, life, own,
                     interval);
        }
      }
      o._thx = hx; o._thy = hy; o._thz = hz; o._thOK = 1;

      /* 只留插值够用的尾巴：需要下标 n−1−m−1 … n−1 ⇒ 共 ceil(m)+2 个点 */
      const keep = Math.ceil(m) + 2;
      while (q.length > keep * 3) q.splice(0, 3);
    },

    /* 键位提示（仅键鼠模式）：导弹逼近时把 X 干扰弹那行点亮成红色闪烁，
       提醒新手该放干扰弹了。只在类名变化时碰 DOM，平时零开销。 */
    _updateKbHints() {
      const el = this._kbX || (this._kbX = document.getElementById('kbX'));
      if (!el) return;
      /* 第 199 轮：被锁定阶段就点亮 X 干扰弹提示，不再等到导弹已经逼近。联机锁定由房主快照同步进 B.locked。 */
      const mpLocked = !!(this._mpBattle && this._mpBattle.state && this._mpBattle.state().locked);
      const danger = this.state === 'playing' && (this.missileProximity > 0.35 || mpLocked || !!(AC.HUD && AC.HUD._lockAlarm > 0.10));
      if (danger !== this._kbXDanger) {
        this._kbXDanger = danger;
        el.classList.toggle('danger', danger);
      }
    },

    _updateIncomingMissiles(dt) {      const list = this.incomingMissiles;
      list.length = 0;
      const p = AC.Player;
      this.nearestMissileDist = Infinity;
      if (!p.alive) { this.missileProximity = 0; return; }

      const ms = AC.Projectiles.missiles;
      for (let i = 0; i < ms.length; i++) {
        const m = ms[i];
        if (!m.active || m.owner === 'player' || m.owner === 'ally') continue;
        if (m.harmless) continue;                       // 已被骗走 / 被甩掉的不会再报警
        if (m.target && m.target !== p) continue;       // 追别人导弹不吵玩家
        const dx = m.x - p.pos.x, dy = m.y - p.pos.y, dz = m.z - p.pos.z;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < 3000 * 3000) list.push(m);
        const d = Math.sqrt(d2);
        if (d < this.nearestMissileDist) this.nearestMissileDist = d;
      }

      /* 第 158 轮：联机把房主判定的导弹来袭状态注入原版告警清单；访客沿用同一套蜂鸣器、HUD 图形与危险判定。 */
      if (this._mpBattle && this._mpBattle.state && this._mpBattle.state().incoming) { list.push({ _mp: true, x: p.pos.x, y: p.pos.y - 200, z: p.pos.z - 350, owner: 'enemy', target: p, uid: 991122 }); this.nearestMissileDist = Math.min(this.nearestMissileDist, 420); }

      /* 接近度 0 → 1 驱动蜂鸣器的音高与节奏：3000m 外最慢最低，
         150m 内最快最高 —— 玩家不用看仪表也能听出"还剩多少时间"。 */
      const NEAR = 150, FAR = 3000;
      this.missileProximity = U.clamp01(1 - (this.nearestMissileDist - NEAR) / (FAR - NEAR));
      void dt;
    },

    /* ============================================== RWR 威胁列表（唯一真源）
       座舱右侧 MFD 的 RWR 页（06-cockpit.updateRecon）与「新威胁」提示音
       都读这一份 —— 和"HUD 把锁定进度统一算进 _lockAlarm 供音频取用"是
       同一个理由：两处各算一套的话，盘面符号和提示音迟早会对不上。

       三类威胁（kind）：
         0 搜索照射     敌机带弹、机头大致对着我（CFG.rwr.searchCone），还没锁定
         1 跟踪照射     missileTelegraph / missileLock 抬头（与 HUD 四角括号同判据）
         2 主动雷达导弹  已经在追我的导弹（this.incomingMissiles）

       每条字段：kind / id（稳定标识，供"新威胁"判定）/ lvl（0~1 紧迫度）/
                 brg（相对机头方位，rad，顺时针为正）/ ele（俯仰，>0 在头顶）/
                 dist（m）

       ⚠ 复用 this._thrPool 里的对象：本函数每帧都跑，不能每帧 new。 */
    _updateThreats(dt) {
      void dt;
      const list = this.threats;
      list.length = 0;
      if (!this._threatSeen) { this._threatSeen = new Map(); this._threatFresh = new Set(); }
      const P = AC.Player;
      const R = CFG.rwr;
      if (!P || !P.alive) { this._threatSeen.clear(); this._threatFresh.clear(); return; }

      /* 方位基：相对**机头水平投影**（与底部雷达、NAV 页同一约定）。
         不跟相机滚转 —— 否则盘面会跟着翻滚，"几点钟方向"就没法读了。 */
      let fx = P.forward ? P.forward.x : 0, fz = P.forward ? P.forward.z : -1;
      const fl = Math.hypot(fx, fz) || 1;
      fx /= fl; fz /= fl;
      const rx = -fz, rz = fx;

      let n = 0;
      const pool = this._thrPool;
      const push = (kind, id, ox, oy, oz, lvl) => {
        const dx = ox - P.pos.x, dy = oy - P.pos.y, dz = oz - P.pos.z;
        const dh = Math.hypot(dx, dz);
        let t = pool[n];
        if (!t) t = pool[n] = {};
        t.kind = kind; t.id = id; t.lvl = lvl;
        t.brg = Math.atan2(dx * rx + dz * rz, dx * fx + dz * fz);
        t.ele = Math.atan2(dy, dh || 1e-6);
        t.dist = Math.hypot(dh, dy);
        list[n++] = t;
      };

      /* ---- 敌机：同一架只上一次盘，跟踪（高）优先于搜索（低）----
         ⚠ 敌机（AC.Aircraft）**没有 `pos` 字段**，只有 x / y / z。
           这里一度写成 `e.pos.x` —— 与旧 NAV 页同款错误：`!e.pos` 恒真，
           整个循环被 continue 掉，盘面上一个接触点都不会出现。 */
      const es = this.enemies;
      const coneCos = Math.cos(U.rad(R.searchCone));
      for (let i = 0; i < es.length; i++) {
        const e = es[i];
        if (!e || !e.alive || !e.def || !e.def.missile) continue;
        const dx = e.x - P.pos.x, dy = e.y - P.pos.y, dz = e.z - P.pos.z;
        const d3 = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (d3 > R.range) continue;

        if (e.missileTelegraph > 0 || e.missileLock > 0) {
          const need = e.def.missile.lockTime || 1;
          push(1, e.uid, e.x, e.y, e.z, U.clamp01(e.missileLock / need));
          continue;
        }
        /* 搜索档要求"它还打得出来"：弹打光的敌机只剩机炮，
           对 RWR（雷达告警）来说已经不是一个辐射源了。 */
        if (e.missileAmmo <= 0) continue;
        /* ⚠ 符号陷阱：dx/dy/dz 是**玩家→敌机**的方向，而判据要问的是
           "敌机的机头有没有指向我"，也就是 dot(e.dir, 玩家−敌机)。
           两者差一个负号 —— 漏掉这个负号会把判据整个反过来：
           正对着我的敌机全被滤掉，机尾对着我的反而全部上盘。 */
        if (d3 > 1e-3 && e.dir) {
          const cos = -(dx * e.dir.x + dy * e.dir.y + dz * e.dir.z) / d3;
          if (cos < coneCos) continue;
        }
        push(0, e.uid, e.x, e.y, e.z, 1 - U.clamp01(d3 / R.range));
      }

      /* ---- 来袭导弹：主动雷达导引头，最高威胁 ----
         ⚠ 导弹同样是 x / y / z（对象池里没有 `pos`）。 */
      const ms = this.incomingMissiles;
      for (let i = 0; i < ms.length; i++) {
        const m = ms[i];
        if (!m) continue;
        const dx = m.x - P.pos.x, dy = m.y - P.pos.y, dz = m.z - P.pos.z;
        const d3 = Math.sqrt(dx * dx + dy * dy + dz * dz);
        /* 紧迫度与蜂鸣器同一标尺：3000m 外 0 → 150m 内 1 */
        push(2, m.uid || 0, m.x, m.y, m.z,
          U.clamp01(1 - (d3 - 150) / (3000 - 150)));
      }

      /* 联机锁定状态注入原版 RWR 威胁表（kind 1 表示跟踪照射），复用原版平显与告警音。 */
      if (this._mpBattle && this._mpBattle.state && this._mpBattle.state().locked && P.forward) push(1, 991123, P.pos.x + P.forward.x * 1600, P.pos.y, P.pos.z + P.forward.z * 1600, 1);

      if (list.length > R.maxContacts) list.length = R.maxContacts;

      /* ---- 「新威胁」提示音 ----
         只在威胁集合**新增**时响一次。触发源只取跟踪照射与来袭导弹：
         这两类有天然的状态跃迁（"它开始锁我了" / "导弹发射了"），事件清楚；
         搜索照射随敌机机头扫动会反复进出，拿它触发会叮个不停 ——
         真机 RWR 的"新辐射源"提示也有同样的取舍。
         同一个目标离开后 newContactHold 秒内再出现，只当它抖了一下。

         ⚠ rwrNewThreat() 返回 false 表示被全局节流吞了 —— 那一次**不记账**，
         下一帧还会再试，新目标因此不会被静默丢弃。 */
      const seen = this._threatSeen, fresh = this._threatFresh;
      fresh.clear();
      const now = this.time;
      let due = false;
      for (let i = 0; i < list.length; i++) {
        const t = list[i];
        const key = t.kind * 1000000 + t.id;
        fresh.add(key);
        if (t.kind > 0) {
          const last = seen.get(key);
          if (last === undefined || now - last > R.newContactHold) due = true;
        }
        seen.set(key, now);
      }
      /* 清掉离开很久的键，否则 Map 会随整局出现过的目标数一直长下去 */
      seen.forEach((t0, key) => {
        if (!fresh.has(key) && now - t0 > R.newContactHold) seen.delete(key);
      });
      if (due) AC.Audio.rwrNewThreat();
    },

    /* =========================================================== 渲染 */
    /* 【第 113 轮】死亡黑屏。撞海/撞地那一帧打开，复活或开新局时关掉。
       直接操作 DOM：它是纯视觉层，不需要进 3D 管线。 */
    setBlackout(on) {
      /* ⚠ 每次都用**内联样式**重建一遍关键属性：
         这个层已经因为"CSS 被客户端缓存成旧版（z-index 62 挂在 body 上）"
         而把结算弹窗盖住过一次。内联样式不会被旧 CSS 覆盖，从机制上免疫。
         层级取 3：高于 #gl(1) / #hud(2)，低于 #ui(5) —— 界面层永远压在它上面。 */
      let el = document.getElementById('deathBlack');
      if (!el) {
        el = document.createElement('div');
        el.id = 'deathBlack';
        document.body.appendChild(el);
      }
      el.style.position = 'fixed';
      el.style.left = '0';
      el.style.top = '0';
      el.style.right = '0';
      el.style.bottom = '0';
      el.style.background = '#000';
      el.style.pointerEvents = 'none';
      el.style.transition = 'opacity .35s linear';
      el.style.zIndex = '3';
      el.classList.toggle('on', !!on);
      el.style.opacity = on ? '1' : '0';
      this._blackout = !!on;
      /* 亮屏时若已经不在死亡态，顺手把结算面板藏掉（复活流程用） */
      if (!on) {
        const over = document.getElementById('gameover');
        if (over && this.state !== 'dead') over.classList.add('hidden');
      }
    },

    render(dt) {
      const r = this.renderer;
      /* 【第 118 轮】天空穹顶必须始终以**当前相机**为球心：
         任何绕过 World.update 的相机移动（吊舱、截图脚本…）都会让穹顶偏心，
         远侧被远裁面切掉 → 天空出现一块黑楔形（实测由射线检测定位到 sky）。
         World.update 里本来就有这一行，这里在 render 时再兜一次底（幂等）。 */
      if (AC.World && AC.World._sky) AC.World._sky.position.copy(this.camera.position);
      /* 侦察吊舱先渲（低清 RenderTarget），再渲主画面 ——
         主画面不能被 setRenderTarget 打断，先出吊舱帧再回主目标。 */
      if (AC.Cockpit && AC.Cockpit.updateRecon) AC.Cockpit.updateRecon(dt, this);
      if (AC.Cockpit && AC.Cockpit.renderPod) {
        AC.Cockpit.renderPod(dt, r, this.scene, AC.Player, this);
      }
      r.render(this.scene, this.camera);
      /* 大厅态不画飞行仪表：背景是"活的 3D 巡航画面"，但仪表带会和大厅
         四周的功能按钮挤在同一个边角上。这里只清一次屏，避免每帧重绘。 */
      if (this.state === 'menu' || this.state === 'select') {
        if (!this._hudIdle) { AC.HUD.clear(); this._hudIdle = true; }
      } else {
        this._hudIdle = false;
        AC.HUD.render(dt, this, this.camera, AC.Player);
      }
    },

    /* ========================================================== UI */
    toast(title, sub, ms, kind) {
      const el = document.getElementById('toast');
      if (!el) return;
      el.className = 'hidden';
      void el.offsetWidth;                   // 强制重排以重启动画
      el.innerHTML =
        '<div class="toast-title">' + title + '</div>' +
        (sub ? '<div class="toast-sub">' + sub + '</div>' : '');
      el.className = 'toast-' + (kind || 'info');
      clearTimeout(this._toastTimer);
      this._toastTimer = setTimeout(function () {
        el.className = 'hidden';
      }, ms || 1800);
    },

    /* 对海：舰队全灭 → 走结算（**不写排行榜、不写累计战绩**） */
    /* 对海：win=true 歼灭敌舰队；win=false 我方航母被击沉 */
    endSeaMission(win) {
      if (this.state === 'dead' || this._seaEnded) return;
      this._seaEnded = true;
      this._seaWin = !!win;
      AC.Audio.uiConfirm();
      if (win) this.toast('任务完成', '敌方舰队已被歼灭', 2400, 'info');
      else this.toast('任务失败', '我方航母被击沉', 2600, 'warn');
      this.setState('dead');
      this._fillResult();
    },

    _fillResult() {
      const el = function (id) { return document.getElementById(id); };
      const acc = this.shotsFired > 0 ? (this.hits / this.shotsFired * 100) : 0;
      const set = function (id, v) { const n = el(id); if (n) n.textContent = v; };

      set('rWave', '第 ' + U.pad(Math.max(1, this.wave), 2) + ' 波');
      set('rScore', U.comma(this.score));
      set('rKills', String(this.kills));
      set('rLoss', String(this.allyLosses));
      set('rAcc', acc.toFixed(1) + '%');
      set('rTime', this._fmtTime(this.time));

      /* ---- 对海作战：字段口径不同，但**从第 52 轮起参与排行榜** ----
         旧版这里直接 return（不写累计战绩、不上榜）。现在对海有了分：
         击落敌机 + 舰体伤害 + 击沉/拆塔 + 反导拦截，
         所以它和空战走同一条结算尾部：最高分、累计战绩、Toy 上报全都要跑。
         只有"波次"这一栏没有意义（换成击沉数）。 */
      if (this.theater === 'sea') {
        const sea = AC.Sea;
        const total = sea ? sea.stats.enemyTotal : 6;
        const sunk = sea ? sea.stats.enemySunk : 0;
        const l1 = el('rL1');
        if (l1) l1.textContent = '舰艇';
        set('rTitle', this._seaWin === false ? '任务失败' : '任务完成');
        /* ---- 战斗评定（第 48 轮新增）----
           对海不参与排行榜，但"打完什么都不给"等于告诉玩家这局不算数。
           这里按**用时 / 我方损失 / 航母剩余血量**给一个 S~D：
           打得快、护得住母舰、少沉船，才是"会打"。
           （分数不进任何存档，纯局内评价。） */
        const cv = sea && sea.carrierOf ? sea.carrierOf('ally') : null;
        const cvFrac = cv ? U.clamp01(cv.hp / cv.maxHp) : 0;
        let pt = 70 + U.clamp((300 - this.time) / 10, -30, 30)
          - (sea ? sea.stats.allySunk : 0) * 12
          + Math.round(30 * cvFrac);
        if (this._seaWin === false) pt -= 40;
        pt = U.clamp(pt, 0, 100);
        const rank = pt >= 90 ? 'S' : (pt >= 75 ? 'A' : (pt >= 55 ? 'B'
          : (pt >= 35 ? 'C' : 'D')));
        set('rSub', (this._seaWin === false
          ? (AC.Sea && AC.Sea.noRTB
            ? '我方航母被击沉 无处返航 你被击落即任务失败'
            : '我方航母被击沉 舰队失去空中掩护')
          : '敌方舰队已被歼灭') + '　战斗评定 ' + rank +
          '（' + Math.round(pt) + '）');
        set('rWave', sunk + ' / ' + total + ' 击沉');
        this.lastRun = { wave: sunk, score: this.score };
      } else {
        /* 从对海模式打回来时，第一行标签要还原（否则会一直写着"舰艇"） */
        const l1b = el('rL1'); if (l1b) l1b.textContent = '波次';
      }

      const best = this._loadBest();
      const isBest = this.score > best;
      if (isBest) this._saveBest(this.score);
      set('rBest', U.comma(Math.max(best, this.score)));
      const bestTag = el('rBestTag');
      if (bestTag) bestTag.classList.toggle('hidden', !isBest);

      this.lastRun = { wave: Math.max(1, this.wave), score: this.score };

      /* ---- 累计战绩落盘 ----
         历史 bug：Lobby.recordRun() 定义了却**从来没有人调用**，于是
         ac3d_stats_v1 永远是初始值 —— 大厅「战绩记录」里除了最高分
         （由 _saveBest 单独维护）之外，出勤 / 击落 / 损失 / 时间 / 波次
         全是 0，正是"大部分数据不能被保存"的现象。
         结算（_fillResult）是一局结束的唯一出口，在这里补上写入；
         累计逻辑本身留在 Lobby 里，本模块不碰 localStorage 的细节。 */
      if (AC.Lobby && AC.Lobby.recordRun) {
        AC.Lobby.recordRun({
          score: this.score,
          kills: this.kills,
          losses: this.allyLosses,
          time: this.time,
          /* 对海没有波次：传 0，Lobby 里只取最大值，不会污染"最高波次" */
          wave: this.theater === 'sea' ? 0 : Math.max(1, this.wave)
        });
      }

      /* ---- Toy 排行榜：结算上报 + 回填"我的排名" ----
         report 内部自带授权复用探测、节流与"不高于已上报值不发"的闸门；
         「数据不上榜」开启时 Toy.report 内部整条跳过，这里也不再做排名回填，
         直接给一句明确说明（本地战绩照常记录，只是不外传）。 */
      const noUpload = AC.Lobby && AC.Lobby.settings && AC.Lobby.settings.noUpload;
      if (AC.Toy && AC.Toy.report && !noUpload) {
        const self2 = this;
        AC.Toy.report('end', this._sessionStats());
        const rr = el('rRanks');
        if (rr) {
          rr.textContent = '排行榜数据同步中…';
          AC.Toy.loadMineAll().then(function (mine) {
            if (!mine) {
              rr.textContent = AC.Toy.available()
                ? '排行榜暂不可达 稍后可在排行榜页查看'
                : '本机记录模式（B站内打开可参与排行榜）';
              return;
            }
            const fmtScore = function (v) { return AC.U.comma(v); };
            const fmtTime = function (v) { return self2._fmtTime(v); };
            /* 全部用 textContent 写入，避免榜单数据注入 */
            rr.textContent = '';
            const rows = [
              ['得分榜', AC.Toy.myRankLine(mine.score, fmtScore)],
              ['击落榜', AC.Toy.myRankLine(mine.kills, function (v) { return v + ' 架'; })],
              ['时长榜', AC.Toy.myRankLine(mine.time, fmtTime)]
            ];
            /* 波次榜只在对空模式有意义（对海没有波次） */
            if (self2.theater !== 'sea') {
              rows.push(['波次榜',
                AC.Toy.myRankLine(mine.wave, function (v) { return '第 ' + v + ' 波'; })]);
            }
            for (let i = 0; i < rows.length; i++) {
              const line = document.createElement('div');
              line.className = 'r-rank-line';
              const k = document.createElement('b');
              k.textContent = rows[i][0];
              const v = document.createElement('span');
              v.textContent = rows[i][1];
              line.appendChild(k);
              line.appendChild(v);
              rr.appendChild(line);
            }
          });
        }
      } else if (noUpload && AC.Toy) {
        const rr = el('rRanks');
        if (rr) rr.textContent = '已开启「数据不上榜」 本局成绩仅保存在本机';
      }

      /* 结算标题：**坠毁/被击落一律"任务结束"**，用副标题区分两种收场。
         旧版打的是"任务失败" —— 但玩家只是被打下来，不是操作失误挨罚；
         "结束"更中性，也不与"任务完成"构成刺眼的成败对立。 */
      if (this.theater !== 'sea') {
        const t = el('rTitle');
        if (t) t.textContent = this.wave >= 10 ? '任务完成' : '任务结束';
        const s = el('rSub');
        if (s) {
          s.textContent = this.wave >= 10
            ? '你守住了空域 共 ' + this.wave + ' 波攻势'
            : '在第 ' + Math.max(1, this.wave) + ' 波被击落';
        }
      }
    },

    _fmtTime(sec) {
      const total = Math.max(0, Math.floor(sec || 0));
      const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
      if (h > 0) return h + ':' + U.pad(m, 2) + ':' + U.pad(s, 2);
      return m + ':' + U.pad(s, 2);
    },

    _loadBest() {
      try {
        const v = window.localStorage.getItem('ac3d_best');
        return v ? parseInt(v, 10) || 0 : 0;
      } catch (e) { return 0; }
    },
    _saveBest(v) {
      try { window.localStorage.setItem('ac3d_best', String(v)); } catch (e) { /* 忽略 */ }
    },

    /* 全局按键 */
    onKeyDown(code, e) {
      if (code === 'Escape') {
        if (this._mpBattle) { if (this._mpBattle.onMenuKey) this._mpBattle.onMenuKey(); return; }   /* 联机 Escape 打开/关闭原版游戏菜单，禁止暂停 */
        if (this.state === 'playing') { if (AC.Audio) AC.Audio.gunStop(0.04); this.setState('paused'); }
        else if (this.state === 'paused') this.resumeGame();
        return;
      }
      if (code === 'Enter') {
        if (this.state === 'menu') {
          /* 第 126 轮：菜单 Enter = 点击「开始任务」→ 先到整页模式选择 */
          const sb = document.getElementById('btnStart');
          if (sb) sb.click();
        } else if (this.state === 'select') {
          const stb = document.getElementById('btnModeStart');
          if (stb && !stb.disabled) stb.click();
        } else if (this.state === 'dead') {
          AC.Audio.uiConfirm();
          this.startGame();
        } else if (this.state === 'paused') {
          this.resumeGame();
        }
        return;
      }
      if (code === 'KeyR' && (this.state === 'dead' || this.state === 'paused')) {
        AC.Audio.uiConfirm();
        this.startGame();
        return;
      }
      if (code === 'KeyP') {
        if (this._mpBattle) { if (this._mpBattle.onMenuKey) this._mpBattle.onMenuKey(); return; }   /* 联机 P 打开/关闭游戏菜单，禁止暂停 */
        if (this.state === 'playing') { if (AC.Audio) AC.Audio.gunStop(0.04); this.setState('paused'); }
        else if (this.state === 'paused') this.resumeGame();
      }
      void e;
    },

    resumeGame() {
      if (this.state !== 'paused') return;
      this.setState('playing');
      AC.Audio.resume();
      /* 触控模式：没有指针锁定的概念，直接回战斗 */
      if (AC.Touch && AC.Touch.isActive()) return;
      if (this.glCanvas && this.glCanvas.requestPointerLock) {
        const pr = this.glCanvas.requestPointerLock();
        if (pr && typeof pr.catch === 'function') pr.catch(function () {});
      }
    },

    /* 第 126 轮：大厅 → 整页模式选择（state='select'）。 */
    openModeSelect() { this.setState('select'); },

    /* opts.keepDisplay=true：只清理本局并切回选择页，不退全屏、不请求竖屏。
       联机结束本局返回联机设置时用，避免手机端弹出取消全屏/旋转提示。 */
    quitToMenu(opts) {
      const keepDisplay = !!(opts && opts.keepDisplay);
      for (let i = 0; i < this.enemies.length; i++) this.enemies[i].dispose(this.scene);
      this.enemies.length = 0;
      for (let i = 0; i < this.allies.length; i++) this.allies[i].dispose(this.scene);
      this.allies.length = 0;
      AC.Projectiles.clear();
      AC.Effects.clear();
      AC.Trails.clear();                   // 航迹云也一并清空（两个重置出口共用）
      this.pendingQueue.length = 0;
      this.pendingAllies.length = 0;
      /* 对海：把舰队与还在升降机上的舰载机一起拆掉。
         不做这一步的话，回到大厅后海面上还留着三艘船（背景里能看到）。 */
      if (AC.Sea && AC.Sea.active) AC.Sea.stop();
      AC.Player.reset();

      /* 回大厅默认切回竖屏并退出全屏；联机返回房间设置时保留当前横屏与全屏状态。 */
      if (!keepDisplay) {
        /* 回大厅：容器切回竖屏（「自动横屏」开启时 Toy 内部会保持横屏） */
        if (AC.Toy && AC.Toy.requestPortrait) AC.Toy.requestPortrait();
        /* 第 126 轮：手机端回大厅要退出全屏（浏览器 Fullscreen API + 方向锁）。
           Toy 容器的沉浸态由上面 requestPortrait() 的 immersive:false 一起退掉。
           PC 端 AC.Display.exitFullscreen() 直接 no-op。 */
        if (AC.Display && AC.Display.exitFullscreen) AC.Display.exitFullscreen();
      }

      this.setState('menu');
    },

    /* 供测试 / 调试读取的兵力快照 */
    forceSnapshot() {
      return {
        wave: this.wave,
        enemies: this.enemies.length,
        allies: this.allies.length,
        pendingEnemies: this.pendingQueue.length,
        pendingAllies: this.pendingAllies.length
      };
    }
  };

  const _ATTRACT_Q = new THREE.Quaternion();
  const _ATTRACT_AXIS = new THREE.Vector3(0, 1, 0);
  const DIR_TMP = new THREE.Vector3();
  /* 尾焰发射点的临时坐标（两个喷口每帧复用，避免分配） */
  const _burnV = new THREE.Vector3();

  AC.Game = Game;

})(window.AC = window.AC || {});
