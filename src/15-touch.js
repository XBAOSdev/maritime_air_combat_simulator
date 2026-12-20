/* ============================================================================
 * 15-touch.js —— 移动端触控操作层 / 输入模式检测 / 横屏提示
 *
 * 【输入模式】
 *   · 自动识别：pointer: coarse（触屏主指针）即触控模式；
 *   · 大厅「系统设置 → 操作方式」可手动覆盖为 键鼠/触控（只改本会话，
 *     不写入 localStorage —— 换设备/刷新后回到自动识别）。
 *
 * 【触控布局】两套共存，由 settings.touchLayout 切换 —— setLayout() 把 class
 *   写到 #touchLayer 上，控件位置全部交给 styles.css：
 *     · ergo（默认）人体工学：右手三键成拇指弧（机炮 / 干扰 / 导弹），
 *       加力与后视移到左手摇杆上方，油门右缘垂直居中，所有控件距底 ≥58px；
 *     · classic 经典：五键竖排在右下、全部贴右缘与底边（原布局，可切回）。
 *   可叠加 lay-lh（settings.leftHanded，设置项「镜像操控」）整套左右镜像。
 *
 * 【共同操作】
 *   左下  虚拟摇杆    上推=俯冲 下拉=拉升 左右=滚转（与鼠标"杆式"同映射）
 *                     支持浮动摇杆，但只在「飞行区」内触发：右手布局取屏宽
 *                     左 62%、镜像布局取右 62%（CFG.touch.auxLockY）—— 另一侧
 *                     留给武器键，拇指在按钮旁掠过时不会误把摇杆搬过去
 *                     杆面尺寸由 CSS 的 --stk-sz 统一决定（17vw/36vh 取小，
 *                     全面屏放到 20vw/40vh）：杆面越大，行程 R 越长，
 *                     同样的手指位移对应越小舵量 —— 精细操作靠它 + 下面的曲线
 *                     非线性曲线（curveExp）：中心精细 推满才满舵
 *                     双击摇杆区（两次轻点）= 一键自动改出（配平回水平）
 *                     中心输出环 = 曲线后的实际舵量（可视化）
 *   横向大杆量自动带方向舵（yawBlendFrom），独立舵按钮已退役
 *   油门滑条          垂直拖动直接设定油门绝对值（跟手）
 *                     「战斗油门」开启时自动管理，手动碰滑条优先 2.5s
 *   按钮              机炮按住连射；导弹点按（带去抖）；干扰/加力/后视按住
 *   暂停按钮          对应 Esc
 *
 * 【按钮灯语】updateCues() 由帧循环调用（12Hz 节流，只翻转 class，不写 style）：
 *   机炮  cue-lock 锥内锁定 / cue-danger 过热
 *   导弹  cue-lock 锁定成立 / cue-ready 可发射（加速呼吸）/ cue-empty 无弹
 *   干扰  cue-danger 导弹逼近红闪（与键鼠端 X 键同信号同阈值）/ cue-empty 用尽
 *   加力  cue-empty 能量不足或锁定中
 *   读数  导弹与干扰弹剩余发数印在按钮角标，机炮内嵌过热条
 *
 * 【实现要点】
 *   · Pointer Events + setPointerCapture：多点同时操作（摇杆+机炮+油门）；
 *   · 摇杆位移直接写 P.stickX/stickY —— 俯仰方向设置（杆式/直连）自动生效；
 *   · PC 的鼠标事件在触控模式下被短路（Player.bindInput 里加守卫），
 *     避免点按钮时合成 mousedown 误触机炮。
 * ========================================================================== */
(function (AC) {
  'use strict';

  var CFG = AC.CFG;

  function $(id) { return document.getElementById(id); }

  /* 高精度时刻：长按判定按毫秒比较（performance.now 在降频页面也准） */
  function nowMs() {
    return (window.performance && window.performance.now()) || Date.now();
  }

  var Touch = {

    mode: 'auto',          // auto | kbm | touch（设置覆盖，不持久化）
    _coarse: false,
    active: false,
    _gameVisible: false,   // 游戏层当前是否要求显示触控（仅 playing）；弹窗可临时覆盖为隐藏
    _overlayBlocked: false,
    _layout: 'ergo',       // 触控布局：ergo 人体工学 / classic 经典（settings.touchLayout）
    _lh: false,            // 镜像操控（settings.leftHanded）
    _cueT: 0,              // 灯语节流计时器（秒）
    _radarHoldT: 0,        // 「雷达」按钮按下时刻（performance.now）；0 = 未按住
    _radarHoldId: null,    // 按住「雷达」的那根手指（用于过滤他人的结束事件）

    /* ============================================================ 初始化 */
    init() {
      /* 触屏主指针 = 移动端（PC 触屏笔记本的精确指针不算） */
      var coarse = false;
      try {
        coarse = window.matchMedia &&
          window.matchMedia('(pointer: coarse)').matches;
      } catch (e) { /* 老 IE 忽略 */ }
      if (!coarse && 'ontouchstart' in window && navigator.maxTouchPoints > 0) {
        coarse = true;                       // 无 matchMedia 的兜底
      }
      this._coarse = coarse;

      this._bindStick();
      this._bindThrottle();
      this._bindButtons();
      this._updateActive();

      window.addEventListener('resize', this._checkOrientation.bind(this));
      window.addEventListener('orientationchange', this._checkOrientation.bind(this));
      this._checkOrientation();
      return this;
    },

    isCoarse() { return this._coarse; },

    /* 设置面板的手动覆盖（不落盘） */
    setMode(m) {
      this.mode = (m === 'touch' || m === 'kbm') ? m : 'auto';
      this._updateActive();
      this._checkOrientation();
      return this.mode;
    },

    _updateActive() {
      this.active = this.mode === 'touch' ||
        (this.mode === 'auto' && this._coarse);
      /* 大厅底部的键鼠提示（点击画面锁定鼠标 / Esc / I 反转）在触屏上没有意义 */
      var hint = document.querySelector('.lb-hint');
      if (hint) hint.classList.toggle('hidden', this.active);
      this._syncLayer();
    },

    /* 第 191 轮：弹窗/菜单/设置抽屉可见时临时隐藏整个触控层，关闭后恢复。 */
    _syncLayer() {
      var layer = $('touchLayer'); if (!layer) return;
      var ids = ['mpMatchMenu', 'mpModal', 'mpConfirm', 'mpResult', 'mpDisconnectPage', 'mpMidTeam', 'mpDeploy', 'mpLoading', 'sheetLayer', 'pause', 'rotateOverlay', 'mpRespawn'];
      var blocked = false;
      for (var i = 0; i < ids.length; i++) {
        var el = document.getElementById(ids[i]); if (!el) continue;
        if (!el.classList.contains('hidden') && getComputedStyle(el).display !== 'none') { blocked = true; break; }
      }
      this._overlayBlocked = blocked;
      var show = !blocked && this.active && this._gameVisible;
      layer.classList.toggle('hidden', !show);
    },
    syncOverlay() { this._syncLayer(); },

    isActive() { return this.active; },

    /* 当前生效的操作模式是否为"键鼠"（手动选了 kbm，或自动识别为非触屏）。
       键位提示等键鼠专属功能以此为开关。 */
    isKbm() {
      return this.mode === 'kbm' || (this.mode === 'auto' && !this._coarse);
    },

    /* ------------------------------------------------------- 触控布局 */
    /* settings.touchLayout / leftHanded 落到 #touchLayer 的 class 上，
       控件位置全部由 styles.css 的 .lay-ergo / .lay-classic / .lay-lh 决定
       —— 这里只切 class 与记录状态（浮动摇杆的飞行区判定要用 leftHanded）。
       ergo => 拇指弧 + 左手区辅助键；classic => 五键竖排（原布局，保留可切回）。 */
    setLayout(layout, leftHanded) {
      this._layout = (layout === 'classic') ? 'classic' : 'ergo';
      this._lh = !!leftHanded;
      var layer = $('touchLayer');
      if (layer) {
        layer.classList.toggle('lay-ergo', this._layout === 'ergo');
        layer.classList.toggle('lay-classic', this._layout === 'classic');
        layer.classList.toggle('lay-lh', this._lh);
      }
      return this._layout;
    },

    layout() { return this._layout; },
    leftHanded() { return this._lh; },

    /* --------------------------------------------------------- 横屏遮罩 */
    /* 新策略：默认竖屏载入，大厅不提示横屏；
       只有「触控模式 + 正在战斗 + 本机竖屏 + 容器未确认横屏」才显示遮罩
       —— 游戏必须横屏，B站容器接口没生效（非 B站 / 旧客户端）就要求手动横屏。
       容器状态推送（onContainerChange，订阅后即收到一次全量）确认了横屏
       就以它为准，绝不遮。 */
    _checkOrientation() {
      this._applyRotateOverlay();
    },

    _applyRotateOverlay() {
      var ov = $('rotateOverlay');
      if (!ov) return;
      var st = (AC.Toy && AC.Toy.orientation) ? AC.Toy.orientation() : null;
      var localPortrait = window.innerHeight > window.innerWidth * 1.02;
      var show = this.active &&
                 AC.Game && (AC.Game.state === 'playing' || AC.Game.state === 'select') &&
                 localPortrait &&
                 st !== 'landscape';
      ov.classList.toggle('hidden', !show);
    },

    /* 第 126 轮：12-game.setState 切到 'select' 后要立刻重算一次遮罩
       （setGameVisible(false) 会把遮罩隐藏；选择页本身也要在竖屏时提示横屏）。 */
    refreshRotateOverlay() { this._applyRotateOverlay(); },

    /* Toy 容器状态通知（14-toy.js 转发） */
    onContainerState(state) {
      if (!state) return;
      if (state.orientation) this._applyRotateOverlay();
    },

    /* ============================================================ 摇杆 */
    /* 固定摇杆 + 浮动摇杆 + 松手缓慢归中：
       · 按在摇杆本体上 → 以摇杆中心为原点（原有方式，指针捕获收拢事件）；
       · 按在任意空白处（非按钮/控件）→ 浮动摇杆：把摇杆本体搬到按下处，
         以按下点为原点，松手后摇杆本体回左下角的家；
       · 松手后杆量不归零，而是按指数曲线"缓慢归中"（stickReturnTau），
         飞机随之带惯性回稳，不会瞬间定住。

       实现说明：
       · #touchLayer 是 pointer-events:none 的容器，空白处的指针事件
         实际落在 #gl 画布上 —— 所以浮动入口挂在 document 捕获阶段，
         以「target 是 #gl 画布」判定空白区域（按钮/控件有自己的 target）；
       · 浮动模式【不】用 setPointerCapture：真机上画布手势识别与捕获
         的交互会触发 pointercancel / lostpointercapture，摇杆刚搬家
         就被重置（"闪回"bug）。改为 document 捕获阶段的 move/up/cancel
         按 pointerId 全程跟手，不依赖任何捕获行为；
       · 固定模式（按在摇杆本体上）保持捕获方案 —— 实测无问题。 */
    _bindStick() {
      var zone = $('tcStick');
      var knob = $('tcStickKnob');
      var pow = $('tcStickPow');           // A3 舵量可视化：中心输出强度环
      if (!zone || !knob) return;

      var self = this;
      var pid = null;
      var cx = 0, cy = 0, R = 1;
      var floatMode = false;          // 本次按下是否为浮动摇杆
      var glideId = 0;                // 松手归中动画的 rAF 句柄
      var DEAD = (CFG.touch && CFG.touch.deadzone) || 0.10;
      var CURVE = (CFG.touch && CFG.touch.curveExp) || 1;

      /* ---- C2 一键改出：双击检测（两次"快按快抬且几乎没推杆"）---- */
      var downAt = 0, maxMag = 0, lastTapAt = 0;
      /* 自由视角：手指上一次的位置（绕杆是"绝对位置映射"，
         转头必须是"增量" —— 否则按在哪儿决定转到哪儿，完全不可控） */
      var lookLX = 0, lookLY = 0;

      function setPow(effMag) {
        if (!pow) return;
        var k = Math.max(0, Math.min(1, effMag));
        pow.style.transform =
          'translate(-50%,-50%) scale(' + (0.12 + 0.88 * k).toFixed(3) + ')';
        pow.style.opacity = k > 0.02 ? '0.9' : '0';
      }

      function apply(e) {
        /* ---- 自由视角：滑动 = 转头 ----
           按增量喂给 Player.lookDelta，同时把杆量压回 0 ——
           否则"一边转头一边满舵盘旋"，玩家以为自己在看仪表，飞机在打转。
           maxMag 置 1：顺手挡掉"双击摇杆自动改出"，免得看仪表时误触。 */
        var P = AC.Player;
        if (P && P.lookOn) {
          P.stickX = 0; P.stickY = 0;
          var LK = (CFG.player && CFG.player.camera && CFG.player.camera.look) || {};
          if (P.lookDelta) {
            P.lookDelta(e.clientX - lookLX, e.clientY - lookLY, LK.sensTouch);
          }
          lookLX = e.clientX; lookLY = e.clientY;
          maxMag = 1;
          setPow(0);
          return;
        }

        var dx = (e.clientX - cx) / R;
        var dy = (e.clientY - cy) / R;
        var len = Math.sqrt(dx * dx + dy * dy);
        if (len > 1) { dx /= len; dy /= len; len = 1; }
        /* 死区：区内归零，区外线性放大回满量程（避免中位漂移） */
        var mag = Math.sqrt(dx * dx + dy * dy);
        if (mag < DEAD) {
          dx = 0; dy = 0;
        } else {
          var k = (mag - DEAD) / (1 - DEAD) / mag;
          dx *= k; dy *= k;
          mag = mag * k;                        // 死区后的原始杆量
        }
        if (mag > maxMag) maxMag = mag;
        /* A1 非线性曲线：舵面 = 杆量^curveExp —— 中心精细 边缘猛烈。
           只缩幅值不改方向，杆头视觉位置仍跟手（真实位移）。

           注意：放大视场的灵敏度折扣**不在这里做**。摇杆是绝对位置映射，
           在这里抬指数会和"锁定锥内 fineSens + 死区"叠加出无响应带；
           统一放在 10-player 的 _readInput 死区之后（Player.zoomSensGain）。 */
        var eff = mag;
        if (eff > 0 && CURVE > 1) {
          var mc = Math.pow(eff, CURVE);
          dx *= mc / eff; dy *= mc / eff;
          eff = mc;
        }
        var P = AC.Player;
        if (P) {
          /* 推上（dy<0）= stickY<0 = 杆式前推 = 俯冲，与键位表一致 */
          P.stickX = dx;
          P.stickY = dy;
        }
        knob.style.transform =
          'translate(-50%,-50%) translate(' + (dx * R) + 'px,' + (dy * R) + 'px)';
        /* A3：输出强度环 = 曲线后的实际舵量（精细挡时肉眼可见变小） */
        setPow(eff);
      }

      /* 松手缓慢归中：杆量指数衰减（tau 来自 CFG.touch.stickReturnTau），
         杆头动画跟随杆量走 —— 飞机带惯性回稳，杆头滑回中心。 */
      function startGlide() {
        var P = AC.Player;
        if (!P) return;
        if (glideId) { cancelAnimationFrame(glideId); glideId = 0; }
        var last = (window.performance && performance.now()) || Date.now();
        var tick = function (now) {
          glideId = 0;
          if (pid !== null) return;              // 归中途中又按下：交给新操作
          var dt = Math.min(0.05, (now - last) / 1000);
          last = now;
          var tau = (CFG.touch && CFG.touch.stickReturnTau) || 0.28;
          var f = Math.exp(-dt / tau);
          P.stickX *= f;
          P.stickY *= f;
          var mag = Math.sqrt(P.stickX * P.stickX + P.stickY * P.stickY);
          if (mag < 0.02) {                      // 收尾：吸附归零
            P.stickX = 0; P.stickY = 0;
            knob.style.transform = 'translate(-50%,-50%)';
            setPow(0);
            return;
          }
          knob.style.transform =
            'translate(-50%,-50%) translate(' + (P.stickX * R) + 'px,' + (P.stickY * R) + 'px)';
          setPow(mag);
          glideId = requestAnimationFrame(tick);
        };
        glideId = requestAnimationFrame(tick);
      }

      function begin(e, fx, fy) {
        pid = e.pointerId;
        downAt = (window.performance && performance.now()) || Date.now();
        maxMag = 0;
        /* 转头增量从这里起算：按下点即原点，滑动多少转多少 */
        lookLX = e.clientX; lookLY = e.clientY;
        if (glideId) { cancelAnimationFrame(glideId); glideId = 0; }
        if (fx == null) {
          /* 固定摇杆：以本体中心为原点（捕获收拢后续事件，实测可靠） */
          floatMode = false;
          zone.classList.add('tc-stick-live');
          try { zone.setPointerCapture(pid); } catch (err) { /* 忽略 */ }
          var r = zone.getBoundingClientRect();
          cx = r.left + r.width * 0.5;
          cy = r.top + r.height * 0.5;
          R = Math.min(r.width, r.height) * 0.42;
        } else {
          /* 浮动摇杆：以按下点为原点，本体整体搬过去（夹在视口内不出屏）。
             不做 setPointerCapture —— move/up 走 document 捕获阶段跟手。 */
          floatMode = true;
          if (!(AC.Player && AC.Player.lookOn)) zone.classList.add('tc-stick-live');
          var hw = zone.offsetWidth * 0.5;
          var hh = zone.offsetHeight * 0.5;
          var x = Math.max(hw + 6, Math.min(window.innerWidth - hw - 6, fx));
          var y = Math.max(hh + 6, Math.min(window.innerHeight - hh - 6, fy));
          cx = x; cy = y;
          R = Math.min(zone.offsetWidth, zone.offsetHeight) * 0.42;
          /* 镜像布局下摇杆由 right 锚定，搬家时要把 right 让开 */
          /* 镜像整层是 scaleX(-1)：浮动摇杆的布局 left 也要换到镜像坐标，
             否则视觉位置会跑到屏幕另一侧，和手指位置对不上。 */
          var _layLeft = self._lh ? (window.innerWidth - x - hw) : (x - hw);
          zone.style.left = _layLeft + 'px';
          zone.style.right = 'auto';
          zone.style.top = (y - hh) + 'px';
          zone.style.bottom = 'auto';
        }
        apply(e);
      }

      function reset() {
        pid = null;
        /* C2 一键改出：双击检测 —— 本次是"快按快抬+几乎没推杆"的轻点，
           且距上次轻点 < 400ms → 触发自动配平改出（带冷却，防误触） */
        var now = (window.performance && performance.now()) || Date.now();
        if (now - downAt < 250 && maxMag < 0.15) {
          /* 用户反馈误触：只有设置里明确打开「双击自动改出」才响应；默认关闭。 */
          var autoLevelOn = !!(AC.Lobby && AC.Lobby.settings && AC.Lobby.settings.autoLevel);
          if (!autoLevelOn) {
            lastTapAt = 0;
          } else if (now - lastTapAt < 400) {
            lastTapAt = 0;
            if (AC.Player && AC.Player.requestAutoLevel) {
              AC.Player.requestAutoLevel();
              if (AC.Game && AC.Game.toast) {
                AC.Game.toast('自动改出', '', 600, 'info');
              }
            }
          } else {
            lastTapAt = now;
          }
        }
        /* 杆量不归零：交给 startGlide 缓慢归中（带惯性的回稳手感） */
        zone.classList.remove('tc-stick-live');
        if (floatMode) {
          floatMode = false;
          zone.style.left = '';
          zone.style.right = '';
          zone.style.top = '';
          zone.style.bottom = '';      // 摇杆本体立刻回家（杆头继续滑回中心）
        }
        startGlide();
      }

      /* 入口一：按在摇杆本体上（原有方式） */
      zone.addEventListener('pointerdown', function (e) {
        if (pid !== null) return;
        begin(e, null, null);
        e.preventDefault();
      });

      /* 入口二：按在空白处 → 浮动摇杆。
         捕获阶段最早介入；只认 #gl 画布（空白区的唯一 hit target），
         按钮/滑条/暂停等控件有自己的 target，不会误抢。
         飞行区只占屏幕一侧：右手布局 62% 以左、镜像布局 38% 以右。
         另一侧是武器与辅助键区，拇指在按钮附近掠过时不该把摇杆搬过去。 */
      document.addEventListener('pointerdown', function (e) {
        if (pid !== null) return;
        if (!self.active) return;
        if (!AC.Game || AC.Game.state !== 'playing') return;
        var t = e.target;
        if (!t || t.id !== 'gl') return;
        var w = window.innerWidth || 1;
        var k = (CFG.touch && CFG.touch.auxLockY) || 0.62;
        var fx = e.clientX / w;
        /* 自由视角下**整屏都能拖**：此时滑动是转头，不存在"抢摇杆"的问题，
           而限制在一侧会让玩家想转右边时手指落在武器键上（反而误开机炮）。
           按钮是真实 DOM 节点，target 不是 #gl，天然不会被这里抢走。 */
        var pk = AC.Player;
        var freeLook = !!(pk && pk.lookOn);
        if (!freeLook && (self._lh ? (fx < 1 - k) : (fx > k))) return;
        begin(e, e.clientX, e.clientY);
        e.preventDefault();
      }, true);

      /* 浮动模式的 move/up/cancel：document 捕获阶段按 pointerId 跟手。
         （固定模式的同类事件由 zone 自己的监听处理，两路按 floatMode 互斥。） */
      document.addEventListener('pointermove', function (e) {
        if (!floatMode || e.pointerId !== pid) return;
        apply(e);
        e.preventDefault();
      }, true);
      document.addEventListener('pointerup', function (e) {
        if (!floatMode || e.pointerId !== pid) return;
        reset();
      }, true);
      document.addEventListener('pointercancel', function (e) {
        if (!floatMode || e.pointerId !== pid) return;
        reset();
      }, true);

      /* 固定模式（有捕获）：move/up/cancel/lost 收拢在摇杆本体上 */
      zone.addEventListener('pointermove', function (e) {
        if (floatMode || e.pointerId !== pid) return;
        apply(e);
        e.preventDefault();
      });
      zone.addEventListener('pointerup', function (e) {
        if (floatMode || e.pointerId !== pid) return;
        reset();
      });
      zone.addEventListener('pointercancel', function () {
        if (floatMode) return;
        reset();
      });
      zone.addEventListener('lostpointercapture', function () {
        if (floatMode) return;                 // 浮动模式不依赖捕获，忽略此事件
        reset();
      });
      zone.addEventListener('contextmenu', function (e) { e.preventDefault(); });
    },

    /* ========================================================= 油门滑条 */
    /* 开局/重开时把滑条 UI 同步到真实油门值（Player.throttle）——
       进场油门是 0.55 不是满格，滑条必须如实反映，否则触控 UI 与
       游戏实际数据不符（玩家以为满油，实际速度对不上）。 */
    syncThrottle() {
      var fill = $('tcThFill');
      var knob = $('tcThKnob');
      var P = AC.Player;
      if (!fill || !knob || !P) return;
      var v = Math.max(0, Math.min(1, P.throttle || 0));
      fill.style.height = (v * 100).toFixed(1) + '%';
      knob.style.bottom = 'calc(' + (v * 100).toFixed(1) + '% - 14px)';
    },

    _bindThrottle() {
      var zone = $('tcThrottle');
      var fill = $('tcThFill');
      var knob = $('tcThKnob');
      if (!zone || !fill || !knob) return;

      var pid = null;

      function apply(e) {
        var r = zone.getBoundingClientRect();
        if (r.height < 8) return;
        /* 上=满油门 下=慢车（航空习惯：前推油门杆=加力） */
        var v = 1 - (e.clientY - r.top) / r.height;
        v = Math.max(0, Math.min(1, v));
        var P = AC.Player;
        if (P) {
          P.throttle = v;
          /* B 战斗油门：记录手动操作时刻 —— 之后 manualHoldSec 内
             自动管理让位给玩家（10-player._updateBattleThrottle 读取） */
          P._throttleManualAt =
            (window.performance && performance.now()) || Date.now();
        }
        fill.style.height = (v * 100).toFixed(1) + '%';
        knob.style.bottom = 'calc(' + (v * 100).toFixed(1) + '% - 14px)';
      }

      zone.addEventListener('pointerdown', function (e) {
        if (pid !== null) return;
        pid = e.pointerId;
        try { zone.setPointerCapture(pid); } catch (err) { /* 忽略 */ }
        apply(e);
        e.preventDefault();
      });
      zone.addEventListener('pointermove', function (e) {
        if (e.pointerId !== pid) return;
        apply(e);
        e.preventDefault();
      });
      zone.addEventListener('pointerup', function () { pid = null; });
      zone.addEventListener('pointercancel', function () { pid = null; });
      zone.addEventListener('contextmenu', function (e) { e.preventDefault(); });
    },

    /* ============================================================ 按钮 */
    /* hold：按住生效松手解除（机炮/干扰弹/加力/后视/舵）
       tap ：按下即触发一次（导弹） */
    _bindButtons() {
      var self = this;

      function hold(id, on, off) {
        var el = $(id);
        if (!el) return;
        el.addEventListener('pointerdown', function (e) {
          e.preventDefault();
          el.classList.add('on');
          try { el.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
          on();
        });
        var end = function () {
          if (!el.classList.contains('on')) return;
          el.classList.remove('on');
          if (off) off();
        };
        el.addEventListener('pointerup', end);
        el.addEventListener('pointercancel', end);
        el.addEventListener('lostpointercapture', end);
        el.addEventListener('contextmenu', function (e) { e.preventDefault(); });
      }

      function tap(id, fn) {
        var el = $(id);
        if (!el) return;
        el.addEventListener('pointerdown', function (e) {
          e.preventDefault();
          fn();
        });
        el.addEventListener('contextmenu', function (e) { e.preventDefault(); });
      }

      var P = function () { return AC.Player; };

      /* 武器区（右下） */
      hold('tcGun',
        function () { var p = P(); if (!p) return; if (p.lookOn) { if (AC.Cockpit && AC.Cockpit.clickScreenCenter) AC.Cockpit.clickScreenCenter(); return; } p.input.fire = true; },
        function () { var p = P(); if (p) p.input.fire = false; });
      /* 导弹：点按发射。加去抖 —— 触屏连点很容易瞬间把全部导弹打光 */
      var lastMsl = 0;
      tap('tcMissile', function () {
        var now = (window.performance && performance.now()) || Date.now();
        var deb = ((CFG.touch && CFG.touch.missileDebounce) || 0.16) * 1000;
        if (now - lastMsl < deb) return;
        lastMsl = now;
        var p = P(); if (p) p.input.missileFire = true;
      });
      hold('tcFlare',
        function () { var p = P(); if (p) p.input.flare = true; },
        function () { var p = P(); if (p) p.input.flare = false; });
      hold('tcBurner',
        function () { var p = P(); if (p) p.input.burner = true; },
        function () { var p = P(); if (p) p.input.burner = false; });
      hold('tcRear',
        function () { var p = P(); if (p) p.input.rearView = true; },
        function () { var p = P(); if (p) p.input.rearView = false; });
      /* 航行灯：点按开关 —— C 键在触屏上的等价物（本轮新增）。
         状态由 Player.toggleLights() 维护，按钮文案与灯色每帧跟随。 */
      tap('tcLights', function () {
        var p = P(); if (p && p.toggleLights) p.toggleLights();
      });

      /* 自由视角：点按进入/退出（F 键的触屏等价物）。
         进入后滑动屏幕改为转头，不再推杆；再点一次退出，视线平滑归零。 */
      tap('tcLook', function () {
        var p = P();
        if (!p || !p.toggleFreeLook) return;
        p.toggleFreeLook();
        var el = $('tcLook');
        if (el) el.classList.toggle('on', !!p.lookOn);
      });

      /* 瞄准（29 轮）：点按在 1 倍 ↔ 最高档（1.72 倍）视场间切换。
         复用滚轮变焦的档位表（CFG.player.camera.zoom.levels）与
         Player.updateCamera 的平滑过渡 —— 不新造 FOV 通道。 */
      tap('tcAim', function () {
        var p = P(); if (!p) return;
        var Z = (CFG.player && CFG.player.camera && CFG.player.camera.zoom) || {};
        var top = (Z.levels && Z.levels.length - 1) || 2;
        p.zoomIndex = (p.zoomIndex === top) ? 0 : top;
        /* 第 177 轮：瞄准视场仅改变 zoomIndex，不再弹中下方提示（PC 早已无提示，触屏同步移除）。 */
      });

      /* 雷达按钮（第 77 轮：一钮两义）
         · **短按** → 切换锁定目标（键盘 Z 的等价物）
         · **长按**（≥ 380 ms）→ 雷达量程循环（键盘 R 的等价物）
         长按在"按满 380 ms"的那一刻就动作，不等抬手 —— 否则玩家按住不动
         却什么反馈都没有，会以为按钮坏了。抬手时若已经按长按处理过，
         就吞掉这次短按，不会一次点出两个动作。
         量程状态仍然只存在 AC.Radar 里（与仪表雷达 / HUD 雷达 / R 键同源），
         这里不做任何本地副本。 */
      (function () {
        var el = $( 'tcRadar' );
        if (!el) return;
        /* ⚠ 长按判定**不用 setTimeout**：页面降频/后台时定时器会被拖到 1 s 以上，
           按下半天没反应（实测无头环境里 380 ms 的定时器 600 ms 后才跑）。
           改成"按下记时刻、每帧 updateCues 里比较时长" —— 帧率就是判定精度。 */
        el.addEventListener('pointerdown', function (e) {
          e.preventDefault();
          if (el.setPointerCapture) { try { el.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ } }
          self._radarHoldT = nowMs();
          self._radarHoldId = e.pointerId;
          el.classList.add('on');
        });
        var end = function (e) {
          /* ⚠ 只认"按下那根手指"的结束事件：上一根手指的 lostpointercapture
             会在下一根手指按下时补发，不挡就会把新按下的计时清掉
             （表现是长按永远不生效）。 */
          if (e && e.pointerId !== undefined && e.pointerId !== self._radarHoldId) return;
          var t0 = self._radarHoldT;
          self._radarHoldT = 0;
          el.classList.remove('on');
          if (!t0) return;
          /* 抬手时还没到阈值 → 这是短按：切锁定目标（键盘 Z） */
          if (nowMs() - t0 < 380) {
            var p = P();
            if (p && p.requestLockSwitch) p.requestLockSwitch();
          }
        };
        el.addEventListener('pointerup', end);
        el.addEventListener('pointercancel', end);
        el.addEventListener('lostpointercapture', end);
        el.addEventListener('contextmenu', function (e) { e.preventDefault(); });
      })();

      /* 方向舵已并入摇杆（C1：横向大杆量自动带舵，见 10-player._readInput），
         独立舵按钮退役 —— 隐藏节点保留 DOM，回滚只删一行。 */
      var yl = $('tcYawL'), yr = $('tcYawR');
      if (yl) yl.style.display = 'none';
      if (yr) yr.style.display = 'none';
      var rd = document.querySelector('.tc-rudder');
      if (rd) rd.style.display = 'none';

      /* 暂停（对应 Esc） */
      tap('tcPause', function () {
        /* 第 175 轮：只要从房间启动（Game._mpBattle 存在），暂停键必须交给联机菜单，禁止进入单人 paused。 */
        if (AC.Game && AC.Game._mpBattle) return;
        if (AC.Game && AC.Game.state === 'playing') AC.Game.setState('paused');
      });

      /* ---------------- 指挥 ----------------
         点"指挥"→ 展开横条（按钮让位）；
         点条里的指令 → 下达 + 收回；点 × → 只收回。
         ⚠ 条本身 pointer-events:none（见 styles.css），只有按钮接管事件 ——
           所以"点条外不收回"是天然成立的，不需要额外监听 document。 */
      var orderBar = $('orderBar');
      var tcOrder = $('tcOrder');
      var self = this;
      var closeBar = function () {
        if (orderBar) orderBar.classList.add('hidden');
        if (tcOrder) tcOrder.classList.remove('hidden');
      };
      this._closeOrderBar = closeBar;
      tap('tcOrder', function () {
        if (AC.MP && AC.MP.Battle && AC.MP.Battle.isActive && AC.MP.Battle.isActive()) return;   /* 第 141 轮：联机禁用指挥 */
        if (!orderBar) return;
        orderBar.classList.remove('hidden');
        if (tcOrder) tcOrder.classList.add('hidden');
      });
      if (orderBar) {
        var obb = orderBar.querySelectorAll('.ob-btn');
        for (var oi = 0; oi < obb.length; oi++) {
          (function (btn) {
            btn.addEventListener('pointerdown', function (ev) {
              ev.preventDefault();
              ev.stopPropagation();
              if (AC.MP && AC.MP.Battle && AC.MP.Battle.isActive && AC.MP.Battle.isActive()) return;   /* 联机禁用指挥条 */
              var kind = btn.getAttribute('data-order');
              if (kind === 'close') { closeBar(); return; }
              /* "自由"不是取消，是一条正式指令（僚机恢复自主接战） */
              if (AC.Game && AC.Game.setSquadOrder) AC.Game.setSquadOrder(kind);
              closeBar();
            }, { passive: false });
          })(obb[oi]);
        }
      }
    },

    /* 游戏状态切换时由 12-game.js 调用：只在 playing 显示触控层 */
    setGameVisible(v) {
      this._gameVisible = !!v;
      this._syncLayer();
      if (v) {
        this.syncThrottle();           // 进战斗：滑条对齐真实油门（非满格）
        this._applyRotateOverlay();    // 进入战斗：立刻判定是否需要横屏遮罩
      } else {
        var ov = $('rotateOverlay');
        if (ov) ov.classList.add('hidden');   // 离开战斗：遮罩一定收起
        this._clearCues();                    // 离开战斗：灯语全灭
      }
    },

    /* ====================================================== 灯语与读数 */
    /* 由 12-game.js 的帧循环调用（内置 12Hz 节流）。只翻转 class、只在数值
       变化时写 textContent —— 绝不每帧写 style，避免样式重算与 layout 抖动。

       全部复用已有运行时信号，不新造判定：
         Player.gunTarget / gunLocked    机炮锥锁定
         Player.heat / overheated        机炮过热
         Player.locked / lockTarget      导弹锁定成立
         Player.missileCooldown / missileCount / flareCount
         Game.missileProximity           导弹逼近（与键鼠端 X 键同一阈值 0.35）
         Player.energy / burnerLockout   加力可用性 */
    updateCues(dt) {
      this._syncLayer();
      if (!this.active) return;
      var layer = $('touchLayer');
      if (!layer || layer.classList.contains('hidden')) return;
      var P = AC.Player;
      if (!P || !P.alive) { this._clearCues(); return; }

      /* ---- 「雷达」长按 → 切换量程（第 77 轮的一钮两义）----
         按住满 380 ms 就在**这一帧**动作，不等抬手，全程不碰 setTimeout。
         ⚠ 必须放在下面那条灯语节流（cueHz 12 Hz）**之前**：
         放后面的话动作会被节流推迟最多 83 ms，而且测试里"只跑一帧"根本进不去。 */
      if (this._radarHoldT && nowMs() - this._radarHoldT >= 380) {
        this._radarHoldT = 0;                 // 只触发一次
        if (AC.Radar) AC.Radar.cycle();
      }

      this._cueT -= (dt || 0);
      if (this._cueT > 0) return;
      this._cueT = 1 / ((CFG.touch && CFG.touch.cueHz) || 12);

      var G = AC.Game || {};

      /* ---- 机炮：锁定呼吸 / 过热红闪（过热时按下无效，用红闪表达不可用） ---- */
      var _gunBtn = $('tcGun');
      if (_gunBtn && _gunBtn.firstChild && _gunBtn.firstChild.nodeType === 3) { var _glab = P.lookOn ? '点击' : '机炮'; if (_gunBtn.firstChild.nodeValue !== _glab) _gunBtn.firstChild.nodeValue = _glab; }
      this._cue('tcGun', 'cue-lock', !!(P.gunTarget || P.gunLocked));
      this._cue('tcGun', 'cue-danger', !!P.overheated);

      /* ---- 导弹：锁定成立 → 呼吸；可发射（有目标+有弹+冷却完）→ 加速呼吸 ---- */
      var hasTgt = !!(P.locked && P.lockTarget && P.lockTarget.alive);
      var mslEmpty = (P.missileCount || 0) <= 0;
      var mslReady = hasTgt && !mslEmpty && (P.missileCooldown || 0) <= 0;
      this._cue('tcMissile', 'cue-lock', hasTgt && !mslReady);
      this._cue('tcMissile', 'cue-ready', mslReady);
      this._cue('tcMissile', 'cue-empty', mslEmpty);

      /* ---- 干扰弹：导弹逼近红闪（最紧急的键，给最强提示） ---- */
      var _flareDanger = (G.missileProximity || 0) > 0.35 || !!(G._mpBattle && G._mpBattle.state && G._mpBattle.state().locked) || !!(AC.HUD && AC.HUD._lockAlarm > 0.10);
      this._cue('tcFlare', 'cue-danger', _flareDanger);
      this._cue('tcFlare', 'cue-empty', (P.flareCount || 0) <= 0);

      /* ---- 加力：能量不足或锁定中 → 灰化 ---- */
      this._cue('tcBurner', 'cue-empty',
        (P.burnerLockout || 0) > 0 || (P.energy || 0) < 8);

      /* ---- 瞄准：放大激活 → 常亮（cue-ready） ---- */
      this._cue('tcAim', 'cue-ready', (P.zoomIndex || 0) > 0);

      /* ---- 自由视角：进入后常亮（.on = 激活态，与按住型按钮同一套灯语） ---- */
      this._cue('tcLook', 'on', !!P.lookOn);

      /* ---- 航行灯：开=绿边 / 关=红边，文案直接写状态 ---- */
      var lb = $('tcLights');
      if (lb) {
        var lit = P.lightsOn !== false;
        if (lb.classList.contains('tc-on') !== lit) {
          lb.classList.toggle('tc-on', lit);
          lb.classList.toggle('tc-off', !lit);
          lb.textContent = lit ? '灯 开' : '灯 关';
        }
      }

      /* ---- 雷达量程：文案直接写当前倍率档（1 = 最广，3 = 最放大）。
              非最广档给一条常亮边，和"瞄准已放大"是同一套灯语。 ---- */
      var rb = $('tcRadar');
      if (rb && AC.Radar) {
        var rd = AC.Radar.dots();
        var rt = rd > 1 ? '雷达 ' + rd : '雷达';
        if (rb.textContent !== rt) rb.textContent = rt;
        this._cue('tcRadar', 'cue-ready', rd > 1);
      }

      /* ---- 余量读数：导弹/干扰弹剩余发数 + 机炮过热条 ---- */
      this._ammo('tcMslN', P.missileCount);
      this._ammo('tcFlareN', P.flareCount);
      var heat = $('tcGunHeat');
      if (heat) {
        var mx = (CFG.player.gun && CFG.player.gun.maxHeat) || 100;
        var k = Math.max(0, Math.min(1, (P.heat || 0) / mx));
        var wpc = (k * 100).toFixed(0) + '%';
        if (heat.style.width !== wpc) heat.style.width = wpc;
        heat.classList.toggle('over', !!P.overheated);
      }
    },

    /* 只在状态翻转时切 class（同值重复调用零开销） */
    _cue(id, cls, on) {
      var el = $(id);
      if (!el) return;
      if (el.classList.contains(cls) === !!on) return;
      el.classList.toggle(cls, !!on);
    },

    /* 余量角标：只在数值变化时写文本 */
    _ammo(id, n) {
      var el = $(id);
      if (!el) return;
      var v = String(Math.max(0, Math.round(n || 0)));
      if (el.textContent !== v) el.textContent = v;
    },

    _clearCues() {
      var ids = ['tcGun', 'tcMissile', 'tcFlare', 'tcBurner', 'tcAim', 'tcLights', 'tcRadar'];
      var cls = ['cue-lock', 'cue-ready', 'cue-danger', 'cue-empty'];
      for (var i = 0; i < ids.length; i++) {
        var el = $(ids[i]);
        if (!el) continue;
        for (var j = 0; j < cls.length; j++) el.classList.remove(cls[j]);
      }
      /* 自由视角是**开关型**（.on 常亮），死亡/离场时必须一并熄灭 ——
         Player.destroy / reset 会把 lookOn 清掉，按钮不能还亮着。 */
      var lk = $('tcLook');
      if (lk) lk.classList.remove('on');
    }
  };

  AC.Touch = Touch;

})(window.AC = window.AC || {});
