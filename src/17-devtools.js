/* ============================================================================
 * 17-devtools.js —— 开发者工具（当前：音效试听台）
 *
 * 入口（**全程无提示**，不弹 toast、不改光标、不加动画）：
 *   大厅 / 暂停 → 「系统设置」抽屉 → 3 秒内点 5 次标题「系统设置」。
 *
 * 为什么要有：音效优化的沟通成本几乎全在"我说的是哪一个声音"上。
 * 这里给每个音效一个**稳定 ID**，以后只报 ID（例如 alarm.hull），
 * 不需要描述音色，也不会因为"那个叮叮声"指错对象。
 *
 * 约定：
 *   · ID 一旦发布就不再改名（改名等于让历史沟通记录失效）；
 *   · 新增音效 = 在 CATALOG 里加一行，不需要动其它文件；
 *   · 不做手机窄屏适配（按需求，本工具只给开发者用）。
 * ========================================================================== */
(function (AC) {
  'use strict';

  const CFG = AC.CFG;

  /* ---------------------------------------------------------------- 工具 */
  /* 播放前统一解锁音频上下文（浏览器要求用户手势后才能出声）。
     单条失败不许影响整台：任何一个音效参数写错都只吞掉它自己。 */
  function go(fn) {
    return function () {
      const a = AC.Audio;
      if (!a || !a.ready) { if (a) a.resume(); if (!a || !a.ready) return; }
      a.resume();
      try { fn(a); } catch (e) { /* ignore */ }
    };
  }

  /* 状态型告警（内部有节拍器）：先把计时器清零，否则点击会被"上一拍还没到"吞掉。 */
  function alarm(setup, fn) {
    return go(function (a) {
      setup(a);
      fn(a);
    });
  }

  /* 座舱氛围族：被 CFG.audio.ambient=false 静音时也允许试听，听完还原。 */
  function amb(fn) {
    return go(function (a) {
      const was = CFG.audio.ambient;
      CFG.audio.ambient = true;
      if (a._last) { delete a._last.radio; delete a._last.relay; }
      try { fn(a); } finally { CFG.audio.ambient = was; }
    });
  }

  /* 边沿触发型（_edgeFire）：先置 false 再置 true，才能每次都响 */
  function edge(fn) {
    return go(function (a) { fn(a); });
  }

  /* -------------------------------------------------------------- 音效表 */
  /* g = 分组；id = 沟通用的唯一标识；n = 中文名称；run = 播放 */
  const CATALOG = [
    /* ---------------- 武器 ---------------- */
    { g: '武器', id: 'wpn.gun.player', n: '机炮 玩家', run: go(a => a.gun(0.9, 0.024)) },
    { g: '武器', id: 'wpn.gun.ai', n: '机炮 敌机 近距', run: go(a => a.enemyGun(200, 0.05)) },
    { g: '武器', id: 'wpn.gun.ai.far', n: '机炮 敌机 远距 1200 米', run: go(a => a.enemyGun(1200, 0.05)) },
    { g: '武器', id: 'wpn.missile.launch', n: '导弹发射', run: go(a => a.missileLaunch(220)) },
    { g: '武器', id: 'wpn.missile.rail', n: '导弹离架 机械音', run: go(a => a.missileRail(10)) },
    { g: '武器', id: 'wpn.flare.release', n: '干扰弹释放', run: go(a => a.flareRelease(160)) },
    { g: '武器', id: 'wpn.ciws', n: '近防炮弹幕', run: go(a => a.ciws(320)) },
    { g: '武器', id: 'wpn.vls', n: '舰载垂发 出筒', run: go(a => a.vlsLaunch(700)) },
    { g: '武器', id: 'fx.catapult', n: '航母弹射', run: go(a => a.catapult()) },

    /* ---------------- 爆炸与命中 ---------------- */
    { g: '爆炸与命中', id: 'fx.boom.small', n: '爆炸 小 击落轻型机', run: go(a => a.explosion(0.7, 260)) },
    { g: '爆炸与命中', id: 'fx.boom.mid', n: '爆炸 中', run: go(a => a.explosion(1.2, 200)) },
    { g: '爆炸与命中', id: 'fx.boom.big', n: '爆炸 大 贴脸', run: go(a => a.explosion(2.4, 120)) },
    { g: '爆炸与命中', id: 'fx.boom.far', n: '爆炸 远距 800 米 闷响', run: go(a => a.explosion(1.6, 800)) },
    { g: '爆炸与命中', id: 'fx.hit.armor', n: '命中 敌机装甲', run: go(a => a.hitArmor(150)) },
    { g: '爆炸与命中', id: 'fx.hit.player', n: '玩家被机炮击中', run: go(a => a.playerHit()) },
    { g: '爆炸与命中', id: 'fx.hit.playerMissile', n: '玩家被导弹击中', run: go(a => a.playerMissileHit()) },
    { g: '爆炸与命中', id: 'fx.missile.defeated', n: '导弹被干扰诱爆', run: go(a => a.missileDefeated()) },
    { g: '爆炸与命中', id: 'fx.flare.success', n: '干扰生效', run: go(a => a.flareSuccess()) },

    /* ---------------- 告警 ---------------- */
    { g: '告警', id: 'alarm.missile', n: '导弹来袭',
      run: alarm(a => { a._buzzTimer = 0; }, a => a.missileWarning(0.016, 0.85)) },
    { g: '告警', id: 'alarm.missile.far', n: '导弹来袭 远距',
      run: alarm(a => { a._buzzTimer = 0; }, a => a.missileWarning(0.016, 0.12)) },
    { g: '告警', id: 'alarm.stall', n: '失速',
      run: alarm(a => { a._warnTimer = 0; }, a => a.stallWarning(0.016)) },
    { g: '告警', id: 'alarm.pullup', n: '低空拉起',
      run: alarm(a => { a._pullTimer = 0; }, a => a.pullUp(0.016, 80)) },
    { g: '告警', id: 'alarm.rwr', n: '被锁定 RWR',
      run: alarm(a => { a._rwrTimer = 0; }, a => a.rwr(0.016, 0.8)) },
    { g: '告警', id: 'alarm.rwr.new', n: '新威胁出现', run: go(a => a.rwrNewThreat()) },
    { g: '告警', id: 'alarm.hull', n: '机体受损',
      run: alarm(a => { a._hullTimer = 0; }, a => a.hullWarn(0.016, 0.2)) },
    { g: '告警', id: 'alarm.overheat', n: '机炮过热',
      run: edge(a => { a.overheatAlarm(false); a.overheatAlarm(true); }) },
    { g: '告警', id: 'alarm.ammo.missile', n: '导弹耗尽',
      run: edge(a => { a.ammoOutAlarm('missile', false); a.ammoOutAlarm('missile', true); }) },
    { g: '告警', id: 'alarm.ammo.flare', n: '干扰弹耗尽',
      run: edge(a => { a.ammoOutAlarm('flare', false); a.ammoOutAlarm('flare', true); }) },
    { g: '告警', id: 'alarm.ammo.energy', n: '能量耗尽',
      run: edge(a => { a.ammoOutAlarm('energy', false); a.ammoOutAlarm('energy', true); }) },

    /* ---------------- 锁定与提示 ---------------- */
    { g: '锁定与提示', id: 'lock.acquiring', n: '锁定 捕获中', run: go(a => a.lockAcquiring()) },
    { g: '锁定与提示', id: 'lock.acquired', n: '锁定 完成', run: go(a => a.lockAcquired()) },
    { g: '锁定与提示', id: 'lock.lost', n: '锁定 丢失', run: go(a => a.lockLost()) },
    { g: '锁定与提示', id: 'ui.click', n: '界面 点击', run: go(a => a.uiClick()) },
    { g: '锁定与提示', id: 'ui.confirm', n: '界面 确认', run: go(a => a.uiConfirm()) },
    { g: '锁定与提示', id: 'ui.kill', n: '击落奖励', run: go(a => a.killChime()) },
    { g: '锁定与提示', id: 'ui.wave', n: '波次开始', run: go(a => a.waveStart()) },

    /* ---------------- 座舱氛围 ---------------- */
    { g: '座舱氛围', id: 'amb.relay', n: '座舱继电器自检', run: amb(a => a.relayCheck(0)) },
    { g: '座舱氛围', id: 'amb.radio.basic', n: '僚机通讯 简讯', run: amb(a => a.wingmanRadio('basic')) },
    { g: '座舱氛围', id: 'amb.radio.ready', n: '僚机通讯 就绪', run: amb(a => a.wingmanRadio('ready')) },
    { g: '座舱氛围', id: 'amb.radio.loss', n: '僚机通讯 损失', run: amb(a => a.wingmanRadio('loss')) }
  ];

  /* ------------------------------------------------------- 引擎持续音 */
  /* 引擎不是"一声"，是每帧驱动的循环层，所以单独做成开关：
     开 → 起一条 rAF 循环按满油门喂 updateEngine；关 → stopEngine()。 */
  let engRAF = 0, engPrev = 0, engOn = false, engBtn = null;

  function engineToggle() {
    const a = AC.Audio;
    if (!a) return;
    if (!a.ready) { a.resume(); return; }
    engOn = !engOn;
    if (engOn) {
      a.resume();
      a.stopEngine();                 // 先把上一次的尾巴压掉
      engPrev = performance.now();
      const tick = function () {
        if (!engOn) return;
        const now = performance.now();
        const dt = Math.min(0.05, Math.max(0.001, (now - engPrev) / 1000));
        engPrev = now;
        a.updateEngine(dt, 0.92, false, 260, true);
        engRAF = requestAnimationFrame(tick);
      };
      engRAF = requestAnimationFrame(tick);
    } else {
      if (engRAF) cancelAnimationFrame(engRAF);
      engRAF = 0;
      a.stopEngine();
    }
    if (engBtn) engBtn.textContent = engOn ? '停止' : '播放';
  }

  /* ------------------------------------------------------------ 构建面板 */
  function build() {
    const host = document.getElementById('devSfxList');
    if (!host || host.getAttribute('data-built') === '1') return;
    host.setAttribute('data-built', '1');

    const frag = document.createDocumentFragment();
    let lastG = '';

    const addRow = function (id, name, onPlay, isToggle) {
      const row = document.createElement('div');
      row.className = 'dev-row';

      const nm = document.createElement('span');
      nm.className = 'dev-name';
      nm.textContent = name;

      const idEl = document.createElement('code');
      idEl.className = 'dev-id';
      idEl.textContent = id;

      const btn = document.createElement('button');
      btn.className = 'dev-play';
      btn.type = 'button';
      btn.textContent = '播放';
      btn.addEventListener('click', function (e) {
        e.preventDefault();
        if (isToggle) { engineToggle(); return; }
        onPlay();
        /* 极短的按下反馈：只改按钮自身，不是"提示" */
        btn.classList.add('on');
        setTimeout(function () { btn.classList.remove('on'); }, 120);
      });

      row.appendChild(nm);
      row.appendChild(idEl);
      row.appendChild(btn);
      frag.appendChild(row);
      return btn;
    };

    for (let i = 0; i < CATALOG.length; i++) {
      const it = CATALOG[i];
      if (it.g !== lastG) {
        const h = document.createElement('div');
        h.className = 'dev-group';
        h.textContent = it.g;
        frag.appendChild(h);
        lastG = it.g;
      }
      addRow(it.id, it.n, it.run, false);
    }

    /* 持续音组放在最后 */
    const h = document.createElement('div');
    h.className = 'dev-group';
    h.textContent = '持续音';
    frag.appendChild(h);
    engBtn = addRow('loop.engine', '引擎 满油门（再按停止）', null, true);

    host.appendChild(frag);
  }

  /* --------------------------------------------------------- 五连击入口 */
  function bindGesture() {
    const h2 = document.querySelector('.sheet[data-sheet="settings"] .sheet-head h2');
    if (!h2 || h2.getAttribute('data-dev-tap') === '1') return;
    h2.setAttribute('data-dev-tap', '1');

    const taps = [];
    /* 暴露出去只为探针可读（tests/probe-dev.js 检查"点击是否被计入"）；
       对玩家没有任何可见影响。 */
    AC.Dev._taps = taps;
    h2.addEventListener('click', function () {
      const now = performance.now();
      taps.push(now);
      /* 严格按"3 秒内 5 次"：以**第 1 次**为起点算窗口，
         慢悠悠点 5 下（累计 > 3s）不会打开。 */
      while (taps.length && now - taps[0] > 3000) taps.shift();
      if (taps.length >= 5) {
        taps.length = 0;
        if (AC.Lobby && AC.Lobby.openSheet) AC.Lobby.openSheet('dev');
      }
    });
  }

  function init() {
    build();
    bindGesture();
  }

  AC.Dev = { init: init, catalog: CATALOG };

  /* 自己的初始化：DOM 解析完就能建（面板是静态 DOM，不依赖 Game/Lobby）。
     ⚠ 不要等 AC.Lobby.bind()：它在 index.html 的 boot 里，跑在 DOMContentLoaded
     的另一个回调上，顺序不保证。这里只挂事件与建行，点击时才用 Lobby。 */
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

})(window.AC = window.AC || {});
