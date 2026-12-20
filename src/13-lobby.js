/* ============================================================================
 * XBAOS海上空战模拟
 * 13-lobby.js —— 入场大厅（抽屉 / 记录 / 设置）
 *
 * 职责边界：
 *   · 只管 UI 层（DOM）：底部按钮 → 抽屉开合、战绩记录读写、设置项读写；
 *     主页只留标题与一行按钮，兵力编成 / 交战要点 / 战绩等数据全在抽屉里；
 *   · 不碰游戏逻辑。需要改飞行/渲染参数时，一律走各模块已公开的方法
 *     （Player.setInvertY / Audio.setVolume / Game.setQuality …），
 *     避免两处各写一份状态而产生不一致。
 *
 * 持久化：
 *   ac3d_settings_v1 —— 玩家设置（灵敏度、俯仰方向、音量、画质）
 *   ac3d_stats_v1    —— 累计战绩（出勤、击落、损失、时间、最高波次）
 *   ac3d_best        —— 历史最高分（由 12-game.js 维护，这里只读）
 * ========================================================================== */
(function (AC) {
  'use strict';

  const CFG = AC.CFG;

  const K_SET = 'ac3d_settings_v1';
  const K_STATS = 'ac3d_stats_v1';
  const K_BEST = 'ac3d_best';

  /* 默认设置：与 CFG 的出厂值保持一致 */
  const DEFAULTS = {
    sens: 100,        // 鼠标灵敏度百分比（基准 = CFG.player.control.mouseSens）
    invert: true,     // 杆式：前推俯冲 后移拉升
    vol: 62,          // 主音量百分比
    bgmVol: 60,       // 背景音乐音量百分比（大厅 部署 结算 单人暂停）
    quality: 2,       // 像素比上限
    material: 'ultra', // 材质：smooth 流畅 / fine 精致 / ultra 极致（默认，写实山峦与云层；老存档保存的档位不变）
    fps: true,        // 帧率显示：右下角实时帧率，每秒刷新一次
    adaptive: true,   // 帧率不足时自动降分辨率
    panels: false,    // 四周数据面板（默认关闭，读数由座舱仪表盘提供）
    ambient: true,    // 座舱氛围音（自检继电器 / 僚机通讯 / 零散继电器；纯氛围，无游戏后果）
    ambVol: 100,      // 氛围音量百分比（唯一入口 CFG.audio.ambientGain。响度是主观量，给旋钮而不是逼玩家改代码）
    autoLandscape: false, // 自动横屏（唯一在线保存项：B站云存储同步一份）
    noUpload: false,      // 数据不上榜（默认关=照常上榜）。仅存本机，绝不写入云存储
    battleThrottle: false,// 战斗油门（B 包：自动管理油门，仅触屏，默认关）
    autoLevel: false,     // 双击摇杆自动改出（仅触控，默认关闭，避免误触）
    touchLayout: 'ergo',  // 触控布局：ergo 人体工学（默认）/ classic 经典五键竖排
    leftHanded: false,    // 镜像操控：整套触控左右互换
    trailQuality: 'ultra' // 航迹云画质：第 118 轮起默认 = 极致（用户要求默认也用最细）
  };

  function $(id) { return document.getElementById(id); }

  function readJSON(key, fallback) {
    try {
      const raw = window.localStorage.getItem(key);
      if (!raw) return fallback;
      const v = JSON.parse(raw);
      return v && typeof v === 'object' ? v : fallback;
    } catch (e) { return fallback; }
  }

  function writeJSON(key, obj) {
    try { window.localStorage.setItem(key, JSON.stringify(obj)); } catch (e) { /* 忽略 */ }
  }

  /* 时长显示：不足 1 小时用 m:ss，满 1 小时改为 h:mm:ss；后端始终存秒，仅改显示。 */
  function fmtTime(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
    if (h > 0) return h + ':' + (m < 10 ? '0' : '') + m + ':' + (ss < 10 ? '0' : '') + ss;
    return m + ':' + (ss < 10 ? '0' : '') + ss;
  }

  const Lobby = {

    settings: null,
    stats: null,
    _bound: false,
    opMode: 'auto',          // 操作方式覆盖（auto|kbm|touch）——只存会话，不落盘
    _rankBoard: 0,           // 排行榜抽屉当前显示的榜位

    /* ============================================================ 绑定 */
    /* 只读一次本机存档里的材质档位。
       存在的理由：Game.init（建海面/岛屿/机尾）跑在 Lobby.bind 之前，
       直接读存档就能"一次性按玩家的选择建"，不必先按默认建一遍再重建。 */
    /* 读本机的材质偏好（启动流程要在建世界之前拿到它）。
       白名单：smooth / fine / ultra，其余（含旧存档里删掉的档名）→ ultra。
       【本轮】默认由 fine 改为 ultra —— 新玩家/脏存档默认进极致档；
       存档里明确保存过 'fine'/'smooth' 的老玩家不受影响。 */
    readMaterialPref() {
      /* 第 188 轮：材质统一以极致为基线；旧设备浏览器缓存里的 smooth/fine 也一律强制切回 ultra。 */
      return 'ultra';
    },

    bind() {
      if (this._bound) return this;
      this._bound = true;

      this.settings = Object.assign({}, DEFAULTS, readJSON(K_SET, {}));
      /* ---- 两个已从设置面板隐去的项：强制回出厂值 ----
         「画面数据面板」与「触控布局」的 DOM 和功能代码都保留（删了容易出
         连锁 bug），但它们不再暴露给玩家。老存档里可能存着用户当年调过的值
         （面板开 / 经典布局），所以每次启动都写回初值并落盘 ——
         "看不见却仍然生效"是最难排查的一类状态。
         初值一律取 DEFAULTS，不写字面量：改默认值只改一处。 */
      this.settings.panels = DEFAULTS.panels;
      this.settings.touchLayout = DEFAULTS.touchLayout;
      /* 材质选项已从界面隐藏：旧本地缓存无论保存了什么档位，启动即强制极致。 */
      this.settings.material = 'ultra';
      /* 旧档位迁移：low/medium/high 三档已删除，统一映射到新基础档 */
      if ([ 'low', 'medium', 'high' ].indexOf(this.settings.trailQuality) >= 0) {
        this.settings.trailQuality = 'basic';
      }
      /* 灵敏度量程改过（40~180 → 30~160）：老存档可能留着越界值。
         不夹的话浏览器会把滑块停在 160，而旁边文字仍写着 180% ——
         "滑块和读数不一致"。量程从 DOM 读，别在这里再写一份常量。 */
      (function clampSens(settings) {
        const el = document.getElementById('setSens');
        if (!el) return;
        const lo = Number(el.min), hi = Number(el.max);
        const v = Number(settings.sens);
        settings.sens = Math.min(hi, Math.max(lo, isFinite(v) ? v : 100));
      })(this.settings);
      this.stats = Object.assign(
        { sorties: 0, kills: 0, losses: 0, time: 0, bestWave: 0, lastScore: 0 },
        readJSON(K_STATS, {})
      );

      this._bindButtons();
      this._bindSheets();
      this._bindSettings();
      this._bindSetGroups();
      this._bindGuide();
      this._bindRanks();
      this._syncSettingsUI();

      /* 立刻把设置应用到引擎，避免"设置面板显示的值"与"实际生效的值"不一致 */
      this.applySettings();
      this.refresh();
      /* 第 131 轮：页面加载后就在后台把排行榜缓存读一次（4 榜位 × 4 周期 + 我的排名）。
         之后点榜位 / 周期切换只读内存缓存，不再碰 SDK；只有结算上报成功或手动
         「刷新榜单」才会重新拉。prefetchRanks 内部等 Toy.init()，本地环境直接返回。 */
      if (AC.Toy && AC.Toy.prefetchRanks) AC.Toy.prefetchRanks();
      /* 第 201 轮：大厅右上角玩家资料；静默复用 Toy 已有授权，不为了显示头像而弹授权窗。 */
      this._updateProfile();
      if (AC.Toy && AC.Toy.onProfileChange) AC.Toy.onProfileChange(function () { if (AC.Lobby) AC.Lobby._updateProfile(); });
      if (AC.Toy && AC.Toy.refreshProfile) { try { AC.Toy.refreshProfile().then(function () { if (AC.Lobby) AC.Lobby._updateProfile(); }, function () {}); } catch (e) {} }
      return this;
    },

    /* --------------------------------------------------- 底部功能按钮 */
    _bindButtons() {
      const self = this;
      const btns = document.querySelectorAll('.lb-btn[data-sheet]');
      for (let i = 0; i < btns.length; i++) {
        btns[i].addEventListener('click', function (e) {
          e.preventDefault();
          if (AC.Audio) { AC.Audio.resume(); AC.Audio.uiClick(); }
          self.openSheet(this.getAttribute('data-sheet'));
        });
      }
    },

    /* ---------------------------------------------------------- 抽屉 */
    _bindSheets() {
      const self = this;
      const layer = $('sheetLayer');
      if (!layer) return;

      // 关闭按钮
      const closes = layer.querySelectorAll('.sheet-close');
      for (let i = 0; i < closes.length; i++) {
        closes[i].addEventListener('click', function (e) {
          e.preventDefault();
          if (AC.Audio) AC.Audio.uiClick();
          self.closeSheets();
        });
      }

      // 点遮罩空白处关闭（点抽屉内部不关）
      layer.addEventListener('click', function (e) {
        if (e.target === layer) {
          if (AC.Audio) AC.Audio.uiClick();
          self.closeSheets();
        }
      });

      /* Esc 关闭抽屉。
         必须挂在 **window 的捕获阶段**：Player 是挂在 document 上监听 keydown 的，
         两者都在冒泡链上时 document 的监听会先执行，Esc 就会被游戏逻辑吃掉
         （菜单态虽然无事发生，但暂停态下会误触"继续"）。
         捕获阶段挂在 window 上可以稳定抢先。 */
      window.addEventListener('keydown', function (e) {
        if (!self.isSheetOpen()) return;
        if (e.key === 'Escape' || e.code === 'Escape' || e.code === 'Enter') {
          self.closeSheets();
          e.preventDefault();
          e.stopPropagation();
        }
      }, true);
    },

    /* ------------------------------------------------------ 设置分组折叠 */
    /* 每个大类是一个按钮，点开才露出组内设置。
       展开动画**必须**写 max-height 的 px 值：CSS 没法从 0 过渡到"内容高度"，
       写死一个上限（比如 900px）会让动画在内容还没展开完时就结束。
       所以展开时先量 scrollHeight 再写回，transitionend 之后再把
       max-height 交回 none —— 以后组内增加行也不会被旧高度裁掉。 */
    _bindSetGroups() {
      const self = this;
      const groups = document.querySelectorAll('.set-group');
      if (!groups.length) return;

      const setOpen = function (g, open, animate) {
        const body = g.querySelector('.set-group-body');
        if (!body) return;
        const head = g.querySelector('.set-group-head');
        if (open) {
          g.classList.add('is-open');
          if (head) head.setAttribute('aria-expanded', 'true');
          if (!animate) { body.style.maxHeight = 'none'; return; }
          body.style.maxHeight = body.scrollHeight + 'px';
          body.addEventListener('transitionend', function te(ev) {
            if (ev.propertyName !== 'max-height') return;
            body.removeEventListener('transitionend', te);
            if (g.classList.contains('is-open')) body.style.maxHeight = 'none';
          });
          /* 兜底：某些环境（页面被切到后台、系统关掉动画）transitionend
             可能不触发，那样 max-height 会永远停在量出来的 px 上，
             以后组内加行就被裁掉了。380ms 后强制交回 none。
             token 用来防止"快速连点"时上一次的定时器把这一次的动画截断。 */
          const token = (g.__grpToken = (g.__grpToken || 0) + 1);
          setTimeout(function () {
            if (g.__grpToken === token && g.classList.contains('is-open')) {
              body.style.maxHeight = 'none';
            }
          }, 380);
        } else {
          g.classList.remove('is-open');
          if (head) head.setAttribute('aria-expanded', 'false');
          if (!animate) { body.style.maxHeight = '0px'; return; }
          /* 从 none 收起时先落成 px，否则 0 是唯一可插值的起点，动画会跳变 */
          if (!body.style.maxHeight || body.style.maxHeight === 'none') {
            body.style.maxHeight = body.scrollHeight + 'px';
            void body.offsetHeight;
          }
          body.style.maxHeight = '0px';
        }
      };

      for (let i = 0; i < groups.length; i++) {
        const g = groups[i];
        const head = g.querySelector('.set-group-head');
        if (head) {
          head.addEventListener('click', function () {
            if (AC.Audio) AC.Audio.uiClick();
            setOpen(g, !g.classList.contains('is-open'), true);
          });
        }
      }
      /* 设置第一组默认展开；操作说明全部默认收起，包括它的第一组。 */
      const firstSet = document.querySelector('.sheet[data-sheet="settings"] .set-group');
      if (firstSet) setOpen(firstSet, true, false);
      self._setGroupOpen = setOpen;
    },

    /* ------------------------------------------------------ 操作说明页签 */
    _bindGuide() {
      const self = this;
      const btns = document.querySelectorAll('.guide-mode-btn');
      for (let i = 0; i < btns.length; i++) {
        btns[i].addEventListener('click', function (e) {
          e.preventDefault();
          if (AC.Audio) AC.Audio.uiClick();
          self._setGuideMode(this.getAttribute('data-guide-mode'));
        });
      }
    },
    _setGuideMode(mode) {
      const m = mode === 'touch' ? 'touch' : 'pc';
      const btns = document.querySelectorAll('.guide-mode-btn');
      for (let i = 0; i < btns.length; i++) {
        const on = btns[i].getAttribute('data-guide-mode') === m;
        btns[i].classList.toggle('on', on);
        btns[i].setAttribute('aria-selected', on ? 'true' : 'false');
      }
      const panels = document.querySelectorAll('.guide-panel');
      for (let i = 0; i < panels.length; i++) panels[i].classList.toggle('hidden', panels[i].getAttribute('data-guide-panel') !== m);
    },

    /* ---------------------------------------------------------- 设置 */
    _bindSettings() {
      const self = this;

      const sens = $('setSens');
      if (sens) {
        sens.addEventListener('input', function () {
          self.settings.sens = Number(this.value) || 100;
          const out = $('setSensVal');
          if (out) out.textContent = self.settings.sens + '%';
          self.applySettings();
        });
      }

      const inv = $('setInvert');
      if (inv) {
        inv.addEventListener('change', function () {
          self.settings.invert = !!this.checked;
          self.applySettings();
        });
      }

      const vol = $('setVol');
      if (vol) {
        vol.addEventListener('input', function () {
          self.settings.vol = Number(this.value) || 0;
          const out = $('setVolVal');
          if (out) out.textContent = self.settings.vol + '%';
          self.applySettings();
        });
      }

      const bgmv = $('setBgmVol');
      if (bgmv) {
        bgmv.addEventListener('input', function () {
          self.settings.bgmVol = Number(this.value);
          const out = $('setBgmVolVal');
          if (out) out.textContent = self.settings.bgmVol + '%';
          self.applySettings();
        });
      }

      const q = $('setQuality');
      if (q) {
        q.addEventListener('change', function () {
          self.settings.quality = Number(this.value) || 2;
          self.applySettings();
        });
      }

      const ad = $('setAdaptive');
      if (ad) {
        ad.addEventListener('change', function () {
          self.settings.adaptive = !!this.checked;
          self.applySettings();
        });
      }

      /* 材质：流畅（轻量旧模型）/ 精致（默认，细致海面/岛屿/机尾）/
         极致（精致 + 微涟漪海面 + 写实山峦 + 写实积云，需手动开启）。
         只存本机 ac3d_settings_v1 —— 设备性能偏好不做云同步。
         切换即重建（海面材质 / 岛屿几何 / 云层 / 机尾模型），设置面板里
         操作时没有战斗在跑，重建的一瞬无感。 */
      const mt = $('setMaterial');
      if (mt) {
        mt.addEventListener('change', function () {
          self.settings.material = 'ultra';
          self.applySettings();
          self._syncSettingsUI();
        });
      }

      /* 帧率显示：右下角实时帧率，每秒刷新一次，默认开 */
      const fp = $('setFps');
      if (fp) {
        fp.addEventListener('change', function () {
          self.settings.fps = !!this.checked;
          self.applySettings();
          if (AC.Audio) AC.Audio.uiClick();
        });
      }

      const pn = $('setPanels');
      if (pn) {
        pn.addEventListener('change', function () {
          self.settings.panels = !!this.checked;
          self.applySettings();
        });
      }

      /* 座舱氛围音（默认开）：纯氛围层、无游戏后果 —— 但一定会有玩家嫌吵，
         所以给开关。只存本机 ac3d_settings_v1（听感偏好不做云同步）。 */
      const amb = $('setAmbient');
      if (amb) {
        amb.addEventListener('change', function () {
          self.settings.ambient = !!this.checked;
          self.applySettings();
          if (AC.Audio) AC.Audio.uiClick();
        });
      }

      /* 氛围音量（50~250%，默认 100%）：唯一入口是 CFG.audio.ambientGain。
         存在的理由 —— 用户反馈过两次"听不到"，而响度是主观量（耳机 / 外放 /
         环境噪声差很多），与其替他定档，不如给旋钮。0 由上面的开关负责。 */
      const ambv = $('setAmbVol');
      if (ambv) {
        ambv.addEventListener('input', function () {
          self.settings.ambVol = Number(this.value);
          const out = $('setAmbVolVal');
          if (out) out.textContent = self.settings.ambVol + '%';
          self.applySettings();
        });
      }

      /* 自动横屏：默认关（竖屏载入 大厅不横屏）；开启后所有界面横屏。
         本地随 settings 落盘之外 再调云存储保存一份 —— 这是唯一在线项。
         在线保存失败完全静默（大概率不是在 B站内打开）。 */
      const al = $('setAutoLandscape');
      if (al) {
        al.addEventListener('change', function () {
          self.settings.autoLandscape = !!this.checked;
          self.applySettings();
          if (AC.Toy && AC.Toy.cloudSaveAutoLandscape) {
            AC.Toy.cloudSaveAutoLandscape(self.settings.autoLandscape);
          }
          if (AC.Audio) AC.Audio.uiClick();
        });
      }

      /* 数据不上榜：默认关（照常上榜）。开启后战绩/最高分不再上传排行榜。
         只随 settings 落盘到本机（ac3d_settings_v1）—— 刻意不做云存储同步：
         云里不留任何"我选择了不上榜"的痕迹。上报闸门在 14-toy.js。 */
      const nu = $('setNoUpload');
      if (nu) {
        nu.addEventListener('change', function () {
          self.settings.noUpload = !!this.checked;
          self.applySettings();
          if (AC.Audio) AC.Audio.uiClick();
        });
      }

      /* 战斗油门（B 包）：自动管理油门，仅触屏生效，默认关 */
      const bt = $('setBattleThrottle');
      if (bt) {
        bt.addEventListener('change', function () {
          self.settings.battleThrottle = !!this.checked;
          self.applySettings();
          if (AC.Audio) AC.Audio.uiClick();
        });
      }

      /* 双击摇杆自动改出：默认关；开启后保持当前双击检测逻辑。 */
      const alv = $('setAutoLevel');
      if (alv) {
        alv.addEventListener('change', function () {
          self.settings.autoLevel = !!this.checked;
          self.applySettings();
          if (AC.Audio) AC.Audio.uiClick();
        });
      }

      /* 触控布局：ergo 人体工学（默认）/ classic 经典五键竖排。
         切换立即生效（改 #touchLayer 的 class），只存本机 ac3d_settings_v1
         —— 触屏手感偏好不做云同步。 */
      const tl = $('setTouchLayout');
      if (tl) {
        tl.addEventListener('change', function () {
          self.settings.touchLayout = (this.value === 'classic') ? 'classic' : 'ergo';
          self.applySettings();
          self._syncSettingsUI();
          if (AC.Audio) AC.Audio.uiClick();
          if (AC.Game && AC.Game.toast) {
            AC.Game.toast('触控布局已切换',
              self.settings.touchLayout === 'ergo' ? '人体工学 拇指弧形' : '经典 五键竖排',
              1400, 'info');
          }
        });
      }

      /* 镜像操控：整套触控左右互换 */
      const lhd = $('setLeftHanded');
      if (lhd) {
        lhd.addEventListener('change', function () {
          self.settings.leftHanded = !!this.checked;
          self.applySettings();
          if (AC.Audio) AC.Audio.uiClick();
        });
      }

      const reset = $('btnResetSettings');
      if (reset) {
        reset.addEventListener('click', function (e) {
          e.preventDefault();
          if (AC.Audio) AC.Audio.uiClick();
          self.settings = Object.assign({}, DEFAULTS);
          self.opMode = 'auto';
          self._syncSettingsUI();
          self.applySettings();
          if (AC.Toy && AC.Toy.cloudSaveAutoLandscape) {
            AC.Toy.cloudSaveAutoLandscape(false);   // 云端同步重置
          }
          if (AC.Game && AC.Game.toast) AC.Game.toast('设置已恢复默认', '', 1200, 'info');
        });
      }

      /* 操作方式：手动覆盖 自动/键鼠/触控。
         【明确要求】此项只改本会话，不写入 localStorage ——
         所以它不在 settings 对象里，applySettings 也不会把它写进 K_SET。 */
      const op = $('setOpMode');
      if (op) {
        op.addEventListener('change', function () {
          self.opMode = this.value || 'auto';
          if (AC.Touch) AC.Touch.setMode(self.opMode);
          if (AC.Audio) AC.Audio.uiClick();
        });
      }

      /* 航迹云画质：auto/low/medium/high，落盘，切换立即生效 */
      const tq = $('setTrailQuality');
      if (tq) {
        tq.addEventListener('change', function () {
          self.settings.trailQuality = this.value || 'auto';
          self.applySettings();
          if (AC.Audio) AC.Audio.uiClick();
        });
      }

      const clear = $('btnClearRecords');
      if (clear) {
        clear.addEventListener('click', function (e) {
          e.preventDefault();
          if (AC.Audio) AC.Audio.uiClick();
          self.clearRecords();
        });
      }

      /* 「自动横屏」云端恢复：本地缓存可能被清，云端有值且与本地不同时
         以云为准回填（读不到/失败 → null → 完全静默）。 */
      if (AC.Toy && AC.Toy.cloudLoadAutoLandscape) {
        AC.Toy.cloudLoadAutoLandscape().then(function (v) {
          if (v === null || v === self.settings.autoLandscape) return;
          self.settings.autoLandscape = v;
          self.applySettings();          // 落盘 + 请求容器横竖屏
          self._syncSettingsUI();
        });
      }
    },

    /* 把 settings 落到各子系统的真实参数上 */
    applySettings() {
      const s = this.settings;
      const ctrl = CFG.player.control;

      /* 灵敏度：以 mouseSensBase 为 100% 基准线性缩放。
         ⚠️ 基准值必须从 CFG 读，**不要再硬编码** —— 这里过去写死 0.0066，
         与 01-config 的 mouseSens 构成两份真值，改一处漏一处等于没改。 */
      ctrl.mouseSens = ctrl.mouseSensBase * (s.sens / 100);

      if (AC.Player && AC.Player.setInvertY) AC.Player.setInvertY(s.invert);
      if (AC.Audio && AC.Audio.setVolume) AC.Audio.setVolume(s.vol / 100);
      /* 背景音乐音量：独立于音效主音量，0~100，默认 60。 */
      {
        const bv = Number(s.bgmVol);
        if (AC.Bgm && AC.Bgm.setVolume) AC.Bgm.setVolume((isFinite(bv) ? bv : 60) / 100);
      }
      if (AC.Game && AC.Game.setQuality) AC.Game.setQuality(s.quality);
      if (AC.Game && AC.Game.setAdaptive) AC.Game.setAdaptive(s.adaptive);
      /* 材质：流畅/精致/极致。落点是「海面材质 + 岛屿几何 + 云层 + 机尾模型」
         四件事，由 12-game 统一转发（它同时持有 World 与 Cockpit 的引用）。 */
      s.material = 'ultra';   /* 第 188 轮：不再允许旧缓存或界面把材质切到流畅/精致。 */
      if (AC.Game && AC.Game.setMaterialQuality) AC.Game.setMaterialQuality('ultra');
      /* 帧率显示：HUD 只读 CFG.hud.fps，所以由它把值写回去 */
      if (AC.HUD && AC.HUD.setFps) AC.HUD.setFps(s.fps !== false);
      else if (CFG.hud) CFG.hud.fps = (s.fps !== false);
      /* 四周数据面板：HUD 只认 CFG.hud.panels，所以由它把值写回去 */
      if (AC.HUD && AC.HUD.setPanels) AC.HUD.setPanels(s.panels);
      else if (CFG.hud) CFG.hud.panels = !!s.panels;
      /* 氛围音量：写进 CFG.audio.ambientGain（**唯一入口**），再让 setAmbient
         用新值立刻刷新总线增益。范围 50~250% —— 0 由开关负责。
         脏值（NaN / <=0）退回 100%，与别处的存档防御同一个口径。 */
      {
        const av = Number(s.ambVol);
        CFG.audio.ambientGain = (isFinite(av) && av > 0 ? av : 100) / 100;
      }
      /* 座舱氛围音：Audio 自己持有总线，setAmbient 会把值写回 CFG.audio.ambient */
      if (AC.Audio && AC.Audio.setAmbient) AC.Audio.setAmbient(s.ambient !== false);

      /* 操作方式（会话级，不落盘）：触控层由 15-touch.js 接管 */
      if (AC.Touch) {
        AC.Touch.setMode(this.opMode || 'auto');
        /* 触控布局与镜像操控：只改 #touchLayer 的 class，位置全交给 CSS */
        AC.Touch.setLayout(s.touchLayout || 'ergo', !!s.leftHanded);
      }

      /* 航迹云画质：auto 按设备解析（触屏=低 键鼠=中），任何设备不默认"精致" */
      if (AC.Trails && AC.Trails.setQuality) AC.Trails.setQuality(s.trailQuality || 'auto');

      /* 自动横屏：开启时全界面（含大厅）请求容器横屏；
         关闭时回竖屏（开始任务时会单独再请求横屏，不受影响） */
      if (AC.Toy && AC.Toy.setAutoLandscape) {
        AC.Toy.setAutoLandscape(!!s.autoLandscape);
      }

      writeJSON(K_SET, s);
      return s;
    },

    /* 反向同步：把 settings 回填到面板控件上 */
    _syncSettingsUI() {
      const s = this.settings;

      const sens = $('setSens');
      if (sens) sens.value = String(s.sens);
      const sensOut = $('setSensVal');
      if (sensOut) sensOut.textContent = s.sens + '%';

      const inv = $('setInvert');
      if (inv) inv.checked = !!s.invert;

      const vol = $('setVol');
      if (vol) vol.value = String(s.vol);
      const volOut = $('setVolVal');
      if (volOut) volOut.textContent = s.vol + '%';
      const bgmVal = Math.max(0, Math.min(100, isFinite(Number(s.bgmVol)) ? Number(s.bgmVol) : 60));
      const bgmv = $('setBgmVol');
      if (bgmv) bgmv.value = String(bgmVal);
      const bgmvOut = $('setBgmVolVal');
      if (bgmvOut) bgmvOut.textContent = bgmVal + '%';

      const q = $('setQuality');
      if (q) q.value = String(s.quality);

      const mt = $('setMaterial');
      if (mt) mt.value = 'ultra';

      const fp = $('setFps');
      if (fp) fp.checked = (s.fps !== false);

      const ad = $('setAdaptive');
      if (ad) ad.checked = !!s.adaptive;

      const pn = $('setPanels');
      if (pn) pn.checked = !!s.panels;

      const amb = $('setAmbient');
      if (amb) amb.checked = (s.ambient !== false);

      const ambv = Number(s.ambVol);
      const ambvVal = (isFinite(ambv) && ambv > 0) ? ambv : 100;
      const ambvEl = $('setAmbVol');
      if (ambvEl) ambvEl.value = String(ambvVal);
      const ambvOut = $('setAmbVolVal');
      if (ambvOut) ambvOut.textContent = ambvVal + '%';

      const al = $('setAutoLandscape');
      if (al) al.checked = !!s.autoLandscape;

      const nu = $('setNoUpload');
      if (nu) nu.checked = !!s.noUpload;

      const bt = $('setBattleThrottle');
      if (bt) bt.checked = !!s.battleThrottle;

      const alv = $('setAutoLevel');
      if (alv) alv.checked = !!s.autoLevel;

      const tl = $('setTouchLayout');
      if (tl) tl.value = (s.touchLayout === 'classic') ? 'classic' : 'ergo';

      const lhd = $('setLeftHanded');
      if (lhd) lhd.checked = !!s.leftHanded;

      const tq = $('setTrailQuality');
      if (tq) tq.value = s.trailQuality || 'auto';

      const op = $('setOpMode');
      if (op) op.value = this.opMode || 'auto';
    },

    /* ======================================================== 抽屉开合 */
    openSheet(name) {
      const layer = $('sheetLayer');
      if (!layer) return;
      /* 第 131 轮：大厅里的功能弹窗全部改成独立整页（带安全区）；
         只有暂停中打开的设置 / 开发面板仍然是原来的居中弹窗。 */
      layer.classList.toggle('sheet-page', !!(AC.Game && AC.Game.state === 'menu'));
      const sheets = layer.querySelectorAll('.sheet');
      for (let i = 0; i < sheets.length; i++) {
        sheets[i].classList.toggle('open', sheets[i].getAttribute('data-sheet') === name);
      }
      layer.classList.remove('hidden');
      /* 操作说明每次打开都从键鼠页开始，所有分组收起。 */
      if (name === 'controls') {
        this._setGuideMode('pc');
        if (this._setGroupOpen) {
          const cg = document.querySelectorAll('.sheet[data-sheet="controls"] .set-group');
          for (let i = 0; i < cg.length; i++) this._setGroupOpen(cg[i], false, false);
        }
      }
      /* 设置抽屉：抽屉刚显示时才有真实布局，已展开的组重新量一次高度 ——
         否则窗口缩放 / 上一次收起留下的 px 会把组内容裁掉。 */
      if (name === 'settings' && this._setGroupOpen) {
        const opened = document.querySelectorAll('.sheet[data-sheet="settings"] .set-group.is-open');
        for (let i = 0; i < opened.length; i++) this._setGroupOpen(opened[i], true, false);
      }
      /* 个人战绩并入排行榜页：打开排行榜时一起刷新本机战绩。 */
      if (name === 'ranks') { this.refreshRecords(); this.openRanks(); }
    },

    closeSheets() {
      const layer = $('sheetLayer');
      if (!layer) return;
      layer.classList.add('hidden');
      layer.classList.remove('sheet-page');
      const sheets = layer.querySelectorAll('.sheet');
      for (let i = 0; i < sheets.length; i++) sheets[i].classList.remove('open');
    },

    isSheetOpen() {
      const layer = $('sheetLayer');
      return !!layer && !layer.classList.contains('hidden');
    },

    /* ======================================================== 排行榜抽屉 */
    /* 【额度纪律】只在「打开抽屉」或「用户点刷新」时拉榜，绝不轮询；
       昵称一律 textContent 写入，头像挂 onerror 兜底。 */
    _bindRanks() {
      const self = this;
      const tabs = document.querySelectorAll('.rank-tabs .rt');
      for (let i = 0; i < tabs.length; i++) {
        tabs[i].addEventListener('click', function (e) {
          e.preventDefault();
          if (AC.Audio) AC.Audio.uiClick();
          self._rankBoard = Number(this.getAttribute('data-board')) || 1;
          const all = document.querySelectorAll('.rank-tabs .rt');
          for (let k = 0; k < all.length; k++) {
            all[k].classList.toggle('on',
              Number(all[k].getAttribute('data-board')) === self._rankBoard);
          }
          self._renderRanks(false);
        });
      }
      /* 第 131 轮：榜单周期（总榜 / 周榜 / 月榜 / 日榜）。切换只改缓存视图，不碰网络；
         loadRank / loadMine 以 board|period 为 key 读预取缓存。 */
      const periods = document.querySelectorAll('.rank-periods .rp');
      for (let i = 0; i < periods.length; i++) {
        periods[i].addEventListener('click', function (e) {
          e.preventDefault();
          if (AC.Audio) AC.Audio.uiClick();
          const p = this.getAttribute('data-period') || 'all';
          if (self._rankPeriod === p) return;
          self._rankPeriod = p;
          const all = document.querySelectorAll('.rank-periods .rp');
          for (let k = 0; k < all.length; k++) {
            all[k].classList.toggle('on', all[k].getAttribute('data-period') === p);
          }
          self._renderRanks(false);
        });
      }
      const refresh = $('btnRankRefresh');
      if (refresh) {
        refresh.addEventListener('click', function (e) {
          e.preventDefault();
          if (AC.Audio) AC.Audio.uiClick();
          self._renderRanks(true);
        });
      }
    },

    openRanks() {
      if (AC.Toy) this._rankBoard = AC.Toy.boards.score;
      if (!this._rankBoard) this._rankBoard = 1;
      this._rankPeriod = 'all';                       /* 每次打开默认总榜 */
      const all = document.querySelectorAll('.rank-tabs .rt');
      for (let k = 0; k < all.length; k++) {
        all[k].classList.toggle('on',
          Number(all[k].getAttribute('data-board')) === this._rankBoard);
      }
      const allP = document.querySelectorAll('.rank-periods .rp');
      for (let k = 0; k < allP.length; k++) {
        allP[k].classList.toggle('on', allP[k].getAttribute('data-period') === 'all');
      }
      this._renderRanks(false);
    },

    _fmtRankValue(board, v) {
      if (board === 3) return fmtTime(v);      // 时长榜：秒 → m:ss 或 h:mm:ss
      if (board === 2) return AC.U.comma(v) + ' 架';
      if (board === 4) return '第 ' + v + ' 波';
      return AC.U.comma(v);
    },

    /* 排行榜环境行：B站环境名 + 昵称 / 未授权。
       会话内没确认过授权 ≠ 未授权（老玩家的平台授权一直在，只是本会话
       没发起过请求）→ 先静默复用探测（不弹窗），探测期间只显示中性环境名；
       探测回来重渲染一次定稿。reuseAuth 内部自带去重，反复渲染不重复打请求。 */
    _renderRankEnv() {
      const envEl = $('rankEnv');
      if (!envEl) return;
      let env = AC.Toy ? AC.Toy.envLabel() : '普通网页（排行榜不可用）';
      if (AC.Toy && AC.Toy.available()) {
        if (AC.Toy.isAuthed() && AC.Toy.nickname()) {
          env += ' ' + AC.Toy.nickname();
        } else {
          const self = this;
          AC.Toy.reuseAuth().then(function () { self._renderRankEnv(); });
        }
      }
      envEl.textContent = env;
    },

    _renderRanks(force) {
      const listEl = $('rankList');
      const mineEl = $('rankMine');
      const envEl = $('rankEnv');
      if (!listEl) return;
      const board = this._rankBoard || 1;
      const period = this._rankPeriod || 'all';
      const lobby = this;
      const reqToken = this._rankReq = (this._rankReq || 0) + 1;

      if (envEl) this._renderRankEnv();

      /* 【第 54 轮】自愈：SDK 迟到 / 首次探测偶发失败时（本轮修的"偶发接不上
         Toy"），第一次打开榜单或点「刷新榜单」就重新等一次 SDK 再探测，
         成功后原地重渲染。`_rankSelfHeal` 保证会话内只补一次，不会反复发请求。 */
      if (AC.Toy && AC.Toy.retry && !AC.Toy.available()) {
        const st = AC.Toy.status() || '';
        const self = this;
        if (st === 'loading' || st === 'probing') {
          /* 探测还在路上：等它收敛后重渲染，不再另起一次探测 */
          AC.Toy.init().then(function () { self._renderRanks(force); });
          return;
        }
        /* 普通网页（SDK 脚本已经明确 404/被拦）没有再试的意义，直接出提示 */
        const hopeless = (st === 'notoy' && window.__toySdkError);
        if (!hopeless && !this._rankSelfHeal &&
            (st === 'notoy' || st === 'degraded' || st === 'unsupported')) {
          this._rankSelfHeal = true;
          AC.Toy.retry().then(function () { self._renderRanks(force); });
          return;
        }
      }

      if (!AC.Toy || !AC.Toy.available()) {
        listEl.textContent = '';
        const p = document.createElement('p');
        p.className = 'rank-empty';
        p.textContent = AC.Toy && AC.Toy.degraded()
          ? '平台暂时没有响应 已降级为离线模式 稍后再试'
          : '在 B站 App 内打开本页即可查看排行榜与提交成绩';
        listEl.appendChild(p);
        if (mineEl) mineEl.textContent = '';
        return;
      }

      listEl.textContent = '';
      const wait = document.createElement('p');
      wait.className = 'rank-empty';
      wait.textContent = '正在读取排行榜…';
      listEl.appendChild(wait);

      AC.Toy.loadRank(board, force, period).then(function (list) {
        if (reqToken !== lobby._rankReq) return;      /* 快速切换：旧响应不许覆盖新榜 */
        if (!list) {
          listEl.textContent = '';
          const p = document.createElement('p');
          p.className = 'rank-empty';
          p.textContent = '读取失败 请点「刷新榜单」重试';
          listEl.appendChild(p);
          return;
        }
        listEl.textContent = '';
        if (!list.length) {
          const p = document.createElement('p');
          p.className = 'rank-empty';
          p.textContent = '榜上暂无数据 快来抢占第一名';
          listEl.appendChild(p);
        }
        for (let i = 0; i < list.length; i++) {
          const it = list[i];
          const row = document.createElement('div');
          row.className = 'rank-row';

          const no = document.createElement('span');
          no.className = 'rank-no' + (it.rank <= 3 ? ' top' : '');
          no.textContent = String(it.rank);

          const av = document.createElement('img');
          av.className = 'rank-av';
          av.alt = '';
          av.loading = 'lazy';
          if (it.avatar) av.src = it.avatar;
          av.addEventListener('error', function () { av.style.display = 'none'; });

          const nm = document.createElement('span');
          nm.className = 'rank-name';
          nm.textContent = it.nickname || '匿名飞行员';   // 防注入：只走 textContent

          const sc = document.createElement('b');
          sc.className = 'rank-score';
          sc.textContent = Lobby._fmtRankValue(board, it.score);

          row.appendChild(no);
          row.appendChild(av);
          row.appendChild(nm);
          row.appendChild(sc);
          listEl.appendChild(row);
        }
      });

      if (mineEl) {
        mineEl.textContent = '我的排名：读取中…';
        AC.Toy.loadMine(board, force, period).then(function (mine) {
          if (reqToken !== lobby._rankReq) return;
          if (!mine) { mineEl.textContent = '我的排名：读取失败'; return; }
          mineEl.textContent = '我的排名：' +
            AC.Toy.myRankLine(mine, function (v) {
              return Lobby._fmtRankValue(board, v);
            });
        });
      }
    },

    /* ============================================================ 刷新 */
    _updateProfile() {
      const nameEl = $('lbProfileName'), img = $('lbProfileAvatar'), box = $('lbProfile');
      if (!nameEl || !img) return;
      let name = ''; try { name = (AC.Toy && AC.Toy.nickname && AC.Toy.nickname()) || ''; } catch (e) {}
      name = String(name || '').trim() || '飞行员';
      let url = ''; try { url = (AC.Toy && AC.Toy.avatar && AC.Toy.avatar()) || ''; } catch (e) {}
      const safe = (AC.MP && AC.MP.Tags && AC.MP.Tags.safeAvatar) ? AC.MP.Tags.safeAvatar(url) : '';
      const fallback = (AC.MP && AC.MP.Tags && AC.MP.Tags.defaultAvatar) ? AC.MP.Tags.defaultAvatar(name) : '';
      nameEl.textContent = name; nameEl.title = name;
      img.alt = name + ' 的头像';
      const src = safe || fallback;
      if (src && img.getAttribute('src') !== src) { img.onerror = function () { this.onerror = null; if (fallback && this.src !== fallback) this.src = fallback; }; img.src = src; }
      if (box) box.setAttribute('aria-label', '当前玩家 ' + name);
    },

    /* 进入大厅 / 结算后调用：更新记录与兵力编成展示 */
    refresh() {
      const best = $('recBest');
      let b = 0;
      try { b = parseInt(window.localStorage.getItem(K_BEST), 10) || 0; } catch (e) { b = 0; }
      if (best) best.textContent = AC.U.comma(b);

      // 兵力编成（首波）—— 现在在「任务简报」抽屉里
      const ally = $('lobbyAlly');
      const foe = $('lobbyFoe');
      const note = $('lobbyForceNote');
      if (ally) ally.textContent = String(CFG.wave.allyBase);
      if (foe) foe.textContent = String(CFG.wave.enemyBase);
      if (note) {
        note.textContent = '首波编成 此后每波友军 +' + CFG.wave.allyPerWave +
          ' 敌军 +' + CFG.wave.enemyPerWave;
      }

      if (this.isSheetOpen()) this.refreshRecords();
      return this;
    },

    refreshRecords() {
      const s = this.stats;
      const set = function (id, v) { const n = $(id); if (n) n.textContent = v; };
      let b = 0;
      try { b = parseInt(window.localStorage.getItem(K_BEST), 10) || 0; } catch (e) { b = 0; }
      set('recBest', AC.U.comma(b));
      set('lobbyLast', s.sorties > 0 ? AC.U.comma(s.lastScore || 0) : '暂无记录');
      set('recWave', String(s.bestWave || 0));
      set('recSorties', String(s.sorties || 0) + ' 次');
      set('recKills', AC.U.comma(s.kills || 0));
      set('recLosses', String(s.losses || 0));
      set('recTime', fmtTime(s.time));
      return this;
    },

    /* 由 12-game.js 在结算时调用一次 */
    recordRun(r) {
      if (!r) return;
      if (!this.stats) {
        this.stats = Object.assign(
          { sorties: 0, kills: 0, losses: 0, time: 0, bestWave: 0, lastScore: 0 },
          readJSON(K_STATS, {})
        );
      }
      const s = this.stats;
      s.sorties += 1;
      s.lastScore = Math.max(0, r.score || 0);   // 「上一局得分」只保留最近一次
      s.kills += Math.max(0, r.kills || 0);
      s.losses += Math.max(0, r.losses || 0);
      s.time += Math.max(0, r.time || 0);
      s.bestWave = Math.max(s.bestWave || 0, r.wave || 0);
      writeJSON(K_STATS, s);
      return s;
    },

    clearRecords() {
      this.stats = { sorties: 0, kills: 0, losses: 0, time: 0, bestWave: 0, lastScore: 0 };
      writeJSON(K_STATS, this.stats);
      try { window.localStorage.removeItem(K_BEST); } catch (e) { /* 忽略 */ }
      this.refreshRecords();
      this.refresh();
      return this;
    }
  };

  AC.Lobby = Lobby;

})(window.AC = window.AC || {});
