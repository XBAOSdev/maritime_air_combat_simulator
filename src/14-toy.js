/* ============================================================================
 * 14-toy.js —— B站 Toy SDK 接入层（排行榜 / 横屏容器 / 优雅降级）
 *
 * 【设计原则】
 *   · window.toy 只在 B站 /toy/<slug>/ 页面里由平台注入；file:// / 本地
 *     http / 普通网页里一律不存在 —— 所有能力走「可用性检测 + 优雅降级」，
 *     非 B 站环境零影响、照常游玩（本模块只是静默不工作）。
 *   · 每个平台调用都套超时闸（raceTimeout）—— 平台不回包也不能卡死游戏。
 *   · isSupport 探测超时即降级（degraded）：降级后不再发任何请求、不弹授权。
 *   · 排行榜额度是整个 Toy 全部玩家共享的：上报只发生在「暂停」与「结算」
 *     两个事件节点；每个榜位有独立的最小请求间隔 + 「不高于已上报值不发」
 *     的去重闸门。
 *
 * 【榜位约定】（CFG.toy）
 *   board 1 = 得分榜（历史最高的一次得分，破自己纪录才传）
 *   board 2 = 击落榜（累计击落总数，在线基线 + 本局击落）
 *   board 3 = 飞行时长榜（累计游玩秒数，在线基线 + 本局时长）
 *   board 4 = 波次榜（历史最高到达波次，破自己纪录才传）
 * ========================================================================== */
(function (AC) {
  'use strict';

  var CFG = AC.CFG;
  var T = CFG.toy || {};

  var BOARD_SCORE = T.boardScore || 1;
  var BOARD_KILLS = T.boardKills || 2;
  var BOARD_TIME = T.boardTime || 3;
  var BOARD_WAVE = T.boardWave || 4;
  var PERIOD = T.period || 'all';
  var LIMIT = T.limit || 50;
  var MIN_GAP = T.minReqGapMs || 1500;
  var TMO = T.maxTimeoutMs || 8000;
  var AUTH_TMO = T.authTimeoutMs || 30000;

  /* ------------------------------------------------------------ 基础 */
  /* 【第 52 轮】本地开发环境：完全跳过 Toy。
     判定在 index.html 的 <head> 里做（那里还决定"要不要注入 SDK 脚本"）：
       file:// / localhost / 127.0.0.1 / ?local=1 / localStorage.ac3d_local=1
     以前本地打开时，脚本会去等 s1.hdslb.com 的响应直到超时才降级，
     每次进大厅都要干等十几秒 —— 这是本轮优化掉的体验问题。

     【第 54 轮】加一条**最高优先级的否决**：只要 `window.toy` 存在，
     就一律不算本地。原因是这一轮修的 bug —— B站 App 的 WebView 在少数
     机型/版本上会用 `file://` 或缓存域加载 Toy 页面，旧的启发式会把
     真实平台环境误判成"本地"，于是 SDK 不注入、探测不做，排行榜整条失效。
     平台桥（window.toy）是唯一权威证据，URL/存储标记只是启发式。 */
  function isLocal() {
    if (window.toy) return false;
    if (window.AC_LOCAL) return true;
    try {
      if (location.protocol === 'file:') return true;
      if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])$/.test(location.hostname)) return true;
      if (/[?&]local=1\b/.test(location.search)) return true;
      if (window.localStorage && localStorage.getItem('ac3d_local') === '1') return true;
    } catch (e) { /* 隐私模式：按非本地处理 */ }
    return false;
  }

  function sdk() { return window.toy || null; }   // 一律调用时取（defer 时序）

  /* 【第 54 轮】能力存在性检查。旧客户端（或残缺的 SDK 包）可能缺方法：
     直接 `sdk().getUserProfile()` 会在同步栈里抛 TypeError，把
     `gateStart` / 结算上报整条链路打断 —— 表现就是"接不上 Toy"。
     凡是直接调 SDK 方法的地方，先过这一道。 */
  function has(name) {
    var s = sdk();
    return !!(s && typeof s[name] === 'function');
  }

  function delay(ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  }

  /* ------------------------------------------------------------ SDK 就绪等待 */
  /* ⚠ 这一轮的核心修复点。
     `window.toy` 不一定在 `AC.Toy.init()` 那一刻就存在：
       · SDK 是 defer 脚本，解析排在后面；
       · B站 App 的 WebView 里 SDK 还要等原生桥注入完成，可能再晚几百毫秒；
       · 首包来自离线缓存时，脚本执行时机更飘。
     旧代码只看一眼 `window.toy`，没有就永久 `_probe='unsupported'`，
     于是"偶发接入失败"——同一台机器刷新一次可能就好了。
     现在：轮询 + 监听脚本 load/error，最多等 SDK_WAIT 毫秒。 */
  var SDK_WAIT = T.sdkWaitMs || 4000;
  var PROBE_TRY = T.probeRetry || 3;

  function waitSdk(ms) {
    return new Promise(function (resolve) {
      if (window.toy) return resolve(true);
      var el = document.getElementById('toySdk');
      var t0 = Date.now(), timer = null, done = false;

      function stop(v) {
        if (done) return;
        done = true;
        if (timer) { clearTimeout(timer); timer = null; }
        if (el) {
          el.removeEventListener('load', onLoad);
          el.removeEventListener('error', onError);
        }
        resolve(v);
      }
      function onLoad() { if (window.toy) stop(true); else tick(); }
      function onError() { stop(false); }
      function tick() {
        if (done) return;
        if (window.toy) return stop(true);
        /* 脚本确实挂了（404 / 断网 / 被拦）：不用再等满 4 秒 */
        if (window.__toySdkError) return stop(false);
        if (Date.now() - t0 >= ms) return stop(false);
        timer = setTimeout(tick, 80);
      }
      if (el) {
        el.addEventListener('load', onLoad);
        el.addEventListener('error', onError);
      }
      tick();
    });
  }

  /* head 里的条件注入可能因为误判而**根本没发生**。这里补一手：
     非本地、没有 window.toy、页面上也没有 #toySdk 脚本 → 重新注入一次。 */
  function ensureSdkScript() {
    if (window.toy || document.getElementById('toySdk')) return false;
    if (isLocal()) return false;
    var s = document.createElement('script');
    s.id = 'toySdk';
    s.src = '//s1.hdslb.com/bfs/seed/toy/app/sdk/toy-sdk.js';
    s.async = true;
    s.onerror = function () { window.__toySdkError = true; };
    document.head.appendChild(s);
    return true;
  }

  /* 全程限时：超时按 onTimeout 处理（'reject' = 以 timeout 错误拒绝） */
  function raceTimeout(p, ms, onTimeout) {
    return new Promise(function (resolve, reject) {
      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        if (onTimeout === 'reject') {
          var e = new Error('[ToySDK] 请求超时');
          e.type = 'timeout';
          reject(e);
        } else {
          resolve(typeof onTimeout === 'function' ? onTimeout() : onTimeout);
        }
      }, ms);
      Promise.resolve(p).then(function (v) {
        if (done) return;
        done = true; clearTimeout(timer); resolve(v);
      }, function (e) {
        if (done) return;
        done = true; clearTimeout(timer); reject(e);
      });
    });
  }

  /* ------------------------------------------------------------ 状态 */
  var _probe = 'idle';        // idle | probing | ok | unsupported | degraded
  var _authState = 'unknown'; // unknown | pending | ok | denied | nogesture
  var _authPromise = null;
  var _authProbed = false;    // 静默复用探测只做一次（无手势路径）
  var _profile = null;
  var _profileListeners = [];
  function notifyProfile() { for (var pi = 0; pi < _profileListeners.length; pi++) { try { _profileListeners[pi]({ nickname: nickname(), avatar: avatar(), userKey: userKey() }); } catch (e) {} } }
  var _bestSent = {};         // board -> 本会话已知提交成功/基线的最高值
  var _base = {};             // board -> 累计榜的在线基线（null = 未知）
  var _lastReqAt = {};        // board -> 上次请求时间戳（按榜位节流）
  var _busy = 0;
  var _init0 = 'idle';        // idle | running | done
  var _offContainer = null;
  var _containerState = null;
  var _initPromise = null;    // init 的探测链（云读取等需要等它收敛）
  /* 安全区（CSS px）。B站 App 内 Toy 是全屏展示，顶部状态栏 + 胶囊导航、
     底部互动条会**压在页面之上**，必读 SDK 的 safeArea 而不是 env()：
     App 的 WebView 里 env(safe-area-inset-*) 经常是 0，靠它会漏留白。
     这份值同时落到 :root 的 --safe-* 变量（DOM 层）与 AC.HUD（Canvas 层）。 */
  var _safe = { top: 0, right: 0, bottom: 0, left: 0 };

  /* 榜单缓存：拉一次后本地复用，只有「提交成功置脏」或「用户点刷新」才重拉 */
  /* 第 131 轮：展示缓存改为 榜位|周期 双维度，预取一次后只读内存。 */
  var _cache = { ranks: {}, mines: {}, pendingRanks: {}, pendingMines: {}, epoch: 0, prefetchPromise: null };

  function available() { return !isLocal() && !!sdk() && _probe === 'ok'; }
  function present() { return !isLocal() && !!sdk(); }
  function degraded() { return _probe === 'degraded'; }

  function envLabel() {
    if (isLocal()) return '本地测试模式（排行榜已关闭）';
    if (_probe === 'loading' || _probe === 'probing') return 'B站 Toy（正在连接…）';
    if (_probe === 'degraded') return 'B站 Toy（平台无响应 已降级离线）';
    if (available()) return 'B站 Toy';
    if (present()) return 'B站 环境（能力不可用）';
    return '普通网页（排行榜不可用）';
  }
  function status() { return _probe; }

  /* ------------------------------------------------------------ 初始化 */
  /* 探测一次（内部带重试）。
     ⚠ 旧版一次 reject 就永久 `degraded`：WebView 刚起来时原生桥还没热，
     第一次 isSupport 偶发 reject 很常见 —— 那一次就把整局排行榜判死。
     现在最多试 PROBE_TRY 次（递增退避），全失败才降级。 */
  function probe(tryIdx) {
    _probe = 'probing';
    return raceTimeout(sdk().isSupport('submitScore'), 5000, 'reject').then(
      function (ok) {
        _probe = ok ? 'ok' : 'unsupported';
        if (ok) setupContainer();
        return ok;
      },
      function (err) {
        if (tryIdx + 1 < PROBE_TRY) {
          return delay(300 * (tryIdx + 1)).then(function () { return probe(tryIdx + 1); });
        }
        _probe = 'degraded';
        try { console.warn('[Toy] 能力探测失败，已降级离线：', err && (err.type || err.message)); } catch (e) {}
        return false;
      }
    );
  }

  /* 先等 SDK 就绪，再探测。init 只跑一次；retry 可重复调用。 */
  function boot() {
    return waitSdk(SDK_WAIT).then(function (ready) {
      if (ready) return probe(0);
      /* 等情况：① 脚本报错 = 确实不是 Toy 环境；② 等满仍无 window.toy = 普通网页 */
      _probe = window.__toySdkError ? 'unsupported' : 'notoy';
      return false;
    });
  }

  function init() {
    /* 本地：一个请求都不发、一次探测都不做，立刻返回 */
    if (isLocal()) { _probe = 'local'; watchLocalBridge(); return Promise.resolve(false); }
    if (_initPromise) return _initPromise;        // 幂等：重复调用不重复探测
    var el = document.getElementById('toySdk');
    if (el) {
      /* defer 脚本的 error 在解析结束后才触发，监听必须挂在解析阶段 */
      el.addEventListener('error', function () { window.__toySdkError = true; });
    }
    _probe = 'loading';
    _initPromise = boot();
    return _initPromise;
  }

  /* 自愈入口：排行榜面板打开 / 用户点刷新 / 上报前都可以调。
     典型场景就是本轮修的 bug —— SDK 迟到或首次探测偶发失败，
     玩家点一次「刷新榜单」就能接上，不必重开页面。 */
  function retry() {
    if (isLocal()) return Promise.resolve(false);
    if (_probe === 'ok') return Promise.resolve(true);
    ensureSdkScript();
    _probe = 'loading';
    _initPromise = boot();
    return _initPromise;
  }

  /* 被判成"本地"之后仍然留一只眼睛：B站 App 的 WebView 有可能用 file://
     加载 Toy 页面、再由**平台自己**注入 window.toy。这种情况下 head 里的
     条件注入没有执行、init 也走了本地短路 —— 旧版就此永久离线。
     这里只做"看一个全局变量"的轮询（不发任何请求），5 秒内出现就接上。 */
  function watchLocalBridge() {
    var t0 = Date.now();
    (function poll() {
      if (window.toy) {
        window.AC_LOCAL = false;
        _probe = 'loading';
        _initPromise = boot();
        return;
      }
      if (Date.now() - t0 > 5000) return;
      setTimeout(poll, 250);
    })();
  }

  /* -------------------------------------------------------- 容器（横竖屏） */
  /* 新策略：默认竖屏载入，开机不请求横屏；
     「开始任务」时再请求横屏，回大厅切回竖屏；
     「自动横屏」设置开启时全界面横屏（含大厅）。 */
  function setupContainer() {
    var s = sdk();
    raceTimeout(s.isSupport('setContainerMode'), 5000, false).then(function (ok) {
      if (!ok || _offContainer) return;
      /* 只订阅不请求：订阅后会先收到一次当前完整状态，之后每次变化都推送。
         状态推送是 setContainerMode 是否生效的唯一回执。 */
      try {
        _offContainer = s.onContainerChange(function (state) {
          /* ⚠ 写**闭包**里的 _containerState（orientation() 读的就是它）。
             第 103 轮之前这里只写了导出对象的同名属性，于是
             AC.Toy.orientation() 永远返回 null —— 方向回执整条链是死的。 */
          _containerState = state;
          AC.Toy._containerState = state;
          applySafeArea(state);
          if (AC.Touch && AC.Touch.onContainerState) AC.Touch.onContainerState(state);
        });
      } catch (e) { /* 旧客户端不支持：交给本地竖屏提示兜底 */ }
    });
    /* 再主动取一次：onContainerChange 在某些旧客户端上只推"变化"，
       首帧的 safeArea 拿不到就等于没接。getContainerState 是同步快照接口。 */
    if (has('getContainerState')) {
      raceTimeout(s.getContainerState(), 4000, false).then(function (st) {
        if (!st) return;
        if (!_containerState) { _containerState = st; AC.Toy._containerState = st; }
        applySafeArea(st);
      });
    }
  }

  /* --------------------------------------------------------- 安全区 */
  /* 把容器 safeArea 落到两处：
     · :root 的 --safe-t/--safe-r/--safe-b/--safe-l（CSS px，styles.css 消费）；
     · AC.HUD.setSafeArea()（Canvas2D 的贴边面板要自己让开）。
     同一份值重复推送时直接早退 —— onContainerChange 会在每次方向/尺寸
     变化时整包推一次，没必要每次都重排 HUD。 */
  function applySafeArea(state) {
    var sa = state && state.safeArea;
    if (!sa) return false;
    var t = Math.max(0, Math.round(sa.top || 0));
    var r = Math.max(0, Math.round(sa.right || 0));
    var b = Math.max(0, Math.round(sa.bottom || 0));
    var l = Math.max(0, Math.round(sa.left || 0));
    if (t === _safe.top && r === _safe.right &&
        b === _safe.bottom && l === _safe.left) return false;
    _safe = { top: t, right: r, bottom: b, left: l };
    try {
      var root = document.documentElement;
      root.style.setProperty('--safe-t', t + 'px');
      root.style.setProperty('--safe-r', r + 'px');
      root.style.setProperty('--safe-b', b + 'px');
      root.style.setProperty('--safe-l', l + 'px');
      root.classList.toggle('has-safe', (t + r + b + l) > 0);
    } catch (e) { /* 无 document（测试桩）时忽略 */ }
    if (AC.HUD && AC.HUD.setSafeArea) {
      try { AC.HUD.setSafeArea(_safe); } catch (e2) { /* HUD 未就绪 */ }
    }
    return true;
  }

  function safeArea() {
    return { top: _safe.top, right: _safe.right, bottom: _safe.bottom, left: _safe.left };
  }

  /* 请求容器切到指定方向 + 沉浸。Promise<void> 只代表调用返回，不代表生效；
     真正的回执是 onContainerChange 推来的状态。 */
  /* 第 126 轮：immersive 可显式传 false —— 回大厅必须「解除全屏」。
     旧版永远传 immersive:true，于是 requestPortrait() 只转了竖屏、沉浸态留着了。 */
  function setOrientation(o, immersive) {
    var s = sdk();
    if (!s) return Promise.resolve(false);
    var im = (immersive === undefined) ? true : !!immersive;
    return raceTimeout(s.isSupport('setContainerMode'), 5000, false).then(function (ok) {
      if (!ok) return false;
      try {
        s.setContainerMode({ orientation: o, immersive: im });
        return true;
      } catch (e) { return false; }     // Web 端不支持容器控制：交给本地遮罩兜底
    });
  }

  /* 战斗需要横屏（开始任务时调用） */
  function requestLandscape() { return setOrientation('landscape'); }

  /* 回大厅恢复竖屏；「自动横屏」开启时保持横屏不切回 */
  function requestPortrait() {
    if (_autoLandscape) return Promise.resolve(false);
    /* 第 126 轮：回大厅不仅要回竖屏，还要退出沉浸（全屏）。 */
    return setOrientation('portrait', false);
  }

  /* 「自动横屏」设置：开启后包括大厅在内的所有界面都请求横屏。
     由 13-lobby.js 在设置变化/启动时调用。 */
  var _autoLandscape = false;
  function setAutoLandscape(v) {
    v = !!v;
    if (v === _autoLandscape) return Promise.resolve(false);
    _autoLandscape = v;
    /* 开：横屏 + 沉浸；关：回竖屏 + 退沉浸（第 126 轮）。 */
    return setOrientation(v ? 'landscape' : 'portrait', v);
  }

  /* 容器当前确认的方向（未订阅/不支持时为 null，由本地检测兜底） */
  function orientation() {
    return (_containerState && _containerState.orientation) || null;
  }

  /* ------------------------------------------------------------- 授权 */
  /* 首次授权必须由用户手势触发（开始任务按钮里调）；会话内只自动请求一次 */
  function requestAuth(force) {
    if (!available() || !has('getUserProfile')) { _authState = 'denied'; return Promise.resolve(false); }
    if (_authState === 'ok') return Promise.resolve(true);
    if (_authPromise) return _authPromise;
    if (_authState === 'denied' && !force) return Promise.resolve(false);
    _authState = 'pending';
    /* 直接同步调用 getUserProfile（不套 Promise.resolve().then）：
       首次授权必须处于用户手势的同步调用栈里，多一层微任务就可能丢手势。 */
    _authPromise = raceTimeout(sdk().getUserProfile(), AUTH_TMO, 'reject').then(
      function (p) {
        _authPromise = null;
        if (p && (p.nickname || p.toyOpenId)) {
          _authState = 'ok';
          _profile = p;
          notifyProfile();
          return true;
        }
        _authState = 'denied';
        return false;
      },
      function () {
        _authPromise = null;
        _authState = 'denied';
        return false;
      }
    );
    return _authPromise;
  }

  /* 无手势路径（结算/暂停/榜单页）的静默授权复用探测：
     平台已有未过期授权 → 直接复用不弹窗；没有 → reject（绝不弹窗）。
     失败不写 denied（那只是"需要手势"，不是用户拒绝）。 */
  function reuseAuth() {
    if (_authState === 'ok') return Promise.resolve(true);
    if (!available() || !has('getUserProfile')) return Promise.resolve(false);
    if (_authState === 'pending') return Promise.resolve(false);
    if (_authProbed) return Promise.resolve(_authState === 'ok');
    _authProbed = true;
    return raceTimeout(Promise.resolve().then(function () {
      return sdk().getUserProfile();
    }), 6000, 'reject').then(
      function (p) {
        if (p && (p.nickname || p.toyOpenId)) {
          _authState = 'ok';
          _profile = p;
          notifyProfile();
          return true;
        }
        return false;
      },
      function () { return false; }
    );
  }

  /* ------------------------------------------------- 玩家输入内容安全检测（2026-12-16） */
  /* Toy 平台 2026-12-16 公告：作品内出现自由输入框，需要接入 toy.checkInputSafety；
     接入后可自动豁免「用户内容输入」权限审核。全部 Toy 直接可用，无需申请权限点。
     · 只返回 passed + status：status 为 ok / rejected / unavailable；
       unavailable 表示检测没跑成，**不等于通过**，调用方不能放行。
     · 只校验登录态，不触发用户数据确认弹窗。
     · 有频率限制：只在玩家提交内容时调用（同一次提交多个输入框合成一次），
       不要每次 input 调用；限流错误是 type=http_error & code=307044。
     · text 非空且 ≤16384 UTF-8 字节；scene 仅 [A-Za-z0-9_.:-]、≤64 字节。
     本地 file:// 没有 SDK：返回 {passed:false,status:'unsupported'} 让调用方决定（本作只在
     Toy 环境强制拦截；本地开发走自己的测试）。 */
  function checkInputSafety(text, scene) {
    var s = sdk();
    if (!s || !has('checkInputSafety')) {
      return Promise.resolve({ passed: false, status: 'unsupported' });
    }
    var req = { text: String(text == null ? '' : text), scene: scene || 'input' };
    var p;
    try { p = s.checkInputSafety(req); }
    catch (e) { return Promise.reject(e); }
    return raceTimeout(p, TMO, 'reject');
  }

  /* ------------------------------------------------------- 提交闸门 */
  function getBest(b) { return _bestSent[b] || 0; }

  /* 「数据不上榜」设置（13-lobby.js 提供，仅存本机 ac3d_settings_v1，
     绝不上传云存储）：开启后所有榜位写入一律拒绝 —— 包括开局 0 分
     初始化与结算/暂停上报。读取（看榜/看自己名次）不受影响。 */
  function uploadBlocked() {
    return !!(AC.Lobby && AC.Lobby.settings && AC.Lobby.settings.noUpload);
  }

  function throttled(b) {
    var now = Date.now();
    if (_lastReqAt[b] && now - _lastReqAt[b] < MIN_GAP) return true;
    _lastReqAt[b] = now;
    return false;
  }

  function submitRaw(b, value, bypass) {
    if (uploadBlocked()) return Promise.resolve(false);        // 数据不上榜：拒绝一切写入
    if (!available() || !has('submitScore') || _authState !== 'ok') return Promise.resolve(false);
    if (_busy > 2) return Promise.resolve(false);              // 单请求在途保护
    if (!bypass && value <= getBest(b)) return Promise.resolve(false);  // 纯浪费额度
    if (throttled(b)) return Promise.resolve(false);
    if (value > getBest(b)) _bestSent[b] = value;              // 乐观置位
    _busy++;
    return raceTimeout(sdk().submitScore({ board: b, score: Math.round(value) }), TMO, 'reject').then(
      function (r) {
        _busy--;
        if (r && typeof r.score === 'number' && r.score > getBest(b)) {
          _bestSent[b] = r.score;                              // 服务端回填真实基线
        }
        return true;
      },
      function () { _busy--; return false; }                   // 失败不立即重试
    );
  }

  /* 累计榜：读取在线基线后累加（基线未知时先查一次，查不到就跳过本节点） */
  function submitCumulative(b, delta) {
    if (delta <= 0) return Promise.resolve(false);
    if (_base[b] !== undefined && _base[b] !== null) {
      return submitRaw(b, _base[b] + delta, false);
    }
    return fetchMine(b).then(function (base) {
      if (base === null) return false;                          // 查不到：不猜，不双计
      return submitRaw(b, base + delta, false);
    });
  }

  /* ------------------------------------------------------------ 读取 */
  function fetchMine(b) {
    if (!available() || !has('getMyRank')) return Promise.resolve(null);
    return raceTimeout(sdk().getMyRank({ board: b, period: PERIOD }), TMO, 'reject').then(
      function (mine) {
        _cache.mine[b] = mine || { ranked: false, rank: 0, score: 0 };
        _cache.mineAt = Date.now();
        /* 回填基线：累计榜的 base 与全部榜的 bestSent 都以在线成绩为准 */
        if (mine && mine.ranked) {
          var v = Math.max(0, Math.round(mine.score || 0));
          _base[b] = v;
          if (v > getBest(b)) _bestSent[b] = v;
          return v;
        }
        if (_base[b] === undefined) _base[b] = 0;
        return _base[b];
      },
      function () { return null; }
    );
  }

  /* 单榜"我的排名"（带 60s 缓存，额度友好；提交置脏后强制重取） */
  function loadMine(b) {
    if (!available()) return Promise.resolve(null);
    var c = _cache.mine[b];
    if (c && !_cache.dirty && Date.now() - _cache.mineAt < 60000) {
      return Promise.resolve(c);
    }
    return fetchMine(b).then(function () { return _cache.mine[b] || null; });
  }

  /* ------------------------------------------------------ 事件：开局 */
  /* 累计榜基线读取：纯读请求，不产生任何授权弹窗 —— 一律后台并行，不拦开局。 */
  function baselineReads() {
    fetchMine(BOARD_KILLS);
    fetchMine(BOARD_TIME);
  }

  /* 得分榜基线 + 首次 0 分提交（新用户基线为 0 时提交 0 分，把平台
     「公开成绩」授权确认弹窗提前消化；服务端只留最高分，0 分不影响名次）。
     这是开局链路里唯一可能弹授权窗的请求 —— gateStart 只等它。 */
  function scoreInitJob() {
    return fetchMine(BOARD_SCORE).then(function (base) {
      if (base === 0 && _init0 === 'idle') {
        _init0 = 'running';
        return submitRaw(BOARD_SCORE, 0, true).then(function () { _init0 = 'done'; });
      } else if (base !== null) {
        _init0 = 'done';
      }
      return null;
    });
  }

  /* 由「开始任务」按钮（用户手势）调用：授权 + 初始化上报都在这里完成，
     把平台首次提交的数据确认弹窗消化在开局过场，不落进战斗。
     （触控端路径：不拦截开局，弹窗异步消化。） */
  function onGameStart() {
    if (!present()) return Promise.resolve(false);
    /* 再要一次横屏：init 时的首次请求可能因容器未就绪而无效 */
    requestLandscape();
    return requestAuth(false).then(function (ok) {
      if (!ok) return false;
      syncAutoToCloud();
      baselineReads();
      scoreInitJob().catch(function () {});
      return true;
    });
  }

  /* 桌面端开局闸门：必须由用户手势的同步调用栈发起（startGame 直呼）。
     在大厅里串完整条授权链 ——
       ① 个人信息授权（getUserProfile 弹窗：昵称 / 头像）
       ② 公开成绩授权（首次 submitScore 的确认弹窗，由 0 分初始化触发）
     —— 全部完成（或被用户拒绝 / 超时 / 平台不可用）后才 resolve，
     调用方拿到 resolve 才进入战斗。这样授权弹窗出现期间鼠标仍归用户，
     不会出现「弹窗还没关、飞机已经在飞」。
     已授权的本会话二次开局：无弹窗，初始化后台消化、立即放行，
     不让基线查询的网络往返拖慢开局。任何失败路径都 resolve，
     绝不把玩家挡在大厅外。 */
  function gateStart() {
    if (!present()) return Promise.resolve(false);
    requestLandscape();
    var already = (_authState === 'ok');
    return requestAuth(false).then(function (ok) {
      if (!ok) return false;                    // 拒绝 / 超时 / 不可用：照常开局
      syncAutoToCloud();
      baselineReads();
      var job = scoreInitJob();
      if (already) { job.catch(function () {}); return true; }
      return job.then(function () { return true; });
    }).catch(function () { return false; });
  }

  /* ------------------------------------------------ 事件：暂停 / 结算 */
  /* st = { score, kills, time(秒), wave }（Game 的会话统计） */
  function report(phase, st) {
    if (uploadBlocked()) return Promise.resolve(false);        // 数据不上榜：整条上报链跳过
    if (!available()) return Promise.resolve(false);
    st = st || {};
    return reuseAuth().then(function (ok) {
      if (!ok) return false;
      var jobs = [];
      /* 得分榜 / 波次榜：只在打破自己的最高纪录时提交。
         门槛 = max(在线已上报基线, 开局时本机纪录) ——
         离线玩出的更高纪录同样算"自己的最高记录"。 */
      var gateScore = Math.max(getBest(BOARD_SCORE), st.startScore || 0);
      var gateWave = Math.max(getBest(BOARD_WAVE), st.startWave || 0);
      if ((st.score || 0) > gateScore) {
        jobs.push(submitRaw(BOARD_SCORE, st.score, false));
      }
      if ((st.wave || 0) > gateWave) {
        jobs.push(submitRaw(BOARD_WAVE, st.wave, false));
      }
      /* 击落榜 / 时长榜：在线基线 + 本局增量（永久累加） */
      jobs.push(submitCumulative(BOARD_KILLS, Math.max(0, st.kills || 0)));
      jobs.push(submitCumulative(BOARD_TIME, Math.max(0, Math.floor(st.time || 0))));
      return Promise.all(jobs).then(function (results) {
        /* 第 131 轮：这一局 / 这次暂停真的向 B站 写入成功（至少有一项 true）→
           展示缓存作废。下次打开排行榜 / 切到别的榜位时按需重读一次并记住。 */
        var changed = false;
        for (var i = 0; i < results.length; i++) { if (results[i] === true) { changed = true; break; } }
        if (changed) invalidateRankCache();
        return true;
      });
    });
  }

  /* ------------------------------------------------ 联机结算：只上报累计击落 + 飞行时长
     第 131 轮设计的接口，第 136 轮先落为可在下一轮战斗结算里直接调用的内部 API。
     · 联机的 score 不参与排行榜（不同模式口径不同）；波次不记不报；
     · 只提交 Board 2（累计击落）和 Board 3（累计时长），走累计递增；
     · 不能调用 report('end')：那个会顺带提交单局得分/波次；
     · 遵守「数据不上榜」设置；用当前客户端自己的登录态与 Toy 排行榜；
     · 每次正常结算调用一次；在提交前清空展示缓存拿最新基线，成功后也置失效。 */
  function reportMp(st) {
    if (uploadBlocked()) return Promise.resolve(false);
    if (!available()) return Promise.resolve(false);
    st = st || {};
    var kills = Math.max(0, Math.round(st.kills || 0));
    var time = Math.max(0, Math.floor(st.time || 0));
    if (kills <= 0 && time <= 0) return Promise.resolve(false);
    return reuseAuth().then(function (ok) {
      if (!ok) return false;
      /* 拿最新在线基线（刚才 prefetch 的缓存可能已经落后于其它模式的提交） */
      invalidateRankCache();
      var jobs = [];
      if (kills > 0) {
        jobs.push(fetchMine(BOARD_KILLS).then(function (base) {
          if (base === null) return false;
          return submitRaw(BOARD_KILLS, base + kills, false);
        }));
      }
      if (time > 0) {
        jobs.push(fetchMine(BOARD_TIME).then(function (base) {
          if (base === null) return false;
          return submitRaw(BOARD_TIME, base + time, false);
        }));
      }
      return Promise.all(jobs).then(function (rs) {
        var changed = false;
        for (var i = 0; i < rs.length; i++) if (rs[i] === true) { changed = true; break; }
        if (changed) invalidateRankCache();
        return changed;
      });
    });
  }

  /* -------------------------------------------- 云存储（仅「自动横屏」一项） */
  /* 约定：只有「自动横屏」这一个设置在线保存一份，防止本地缓存被清后丢失。
     云存储需要用户已登录（getUserProfile 授权过）；
     未登录 / 平台不可用 / 请求失败一律静默 —— 静默即说明大概率不是
     在 B站内打开本页，本地功能不受任何影响。 */
  var CLD_KEY = 'auto_landscape';
  var _cloudSynced = false;

  function cloudSaveAutoLandscape(v) {
    if (!available() || !has('setCloudStorage') || _authState !== 'ok') return Promise.resolve(false);
    var items = {};
    items[CLD_KEY] = v ? '1' : '0';
    return raceTimeout(sdk().setCloudStorage(items), TMO, 'reject').then(
      function () { return true; },
      function () { return false; }
    );
  }

  /* 云端恢复：本地缓存可能被清。返回 true/false（云端有值）或 null（无值/失败）。 */
  function cloudLoadAutoLandscape() {
    if (!present()) return Promise.resolve(null);
    var ready = _initPromise || Promise.resolve(false);
    return ready.then(function () {
      if (!available() || !has('getCloudStorage')) return null;
      return raceTimeout(sdk().getCloudStorage([CLD_KEY]), TMO, 'reject').then(
        function (r) {
          if (!r || r[CLD_KEY] === undefined) return null;
          return r[CLD_KEY] === '1';
        },
        function () { return null; }
      );
    });
  }

  /* 登录成功后补推一次当前值（用户可能在未授权时改过设置）。
     每会话只推一次，静默失败。 */
  function syncAutoToCloud() {
    if (_cloudSynced) return;
    _cloudSynced = true;
    var v = (AC.Lobby && AC.Lobby.settings) ? !!AC.Lobby.settings.autoLandscape : false;
    cloudSaveAutoLandscape(v);
  }

  /* ------------------------------------------------------- 榜单面板 */
  /* 【第 131 轮·额度】展示用榜单缓存改为「榜位|周期」全量缓存：
       · 页面加载后 prefetchRanks() 在后台把 4 榜位 × 4 周期读一次（有登录态时
         连同「我的排名」一起），相邻请求留一点间隔，避免同时发出一大把；
       · 点榜位 / 周期只读这里的 _cache.ranks / mines，不再调用 SDK；
       · 只有结算上报真正成功（report 的 jobs 有任意一项返回 true）才 invalidate，
         下次打开 / 切换按需重读；手动「刷新榜单」用 force=true 只重读当前这一格。
     数据最多 32 个 key、每格最多 50 条，纯内存，不做 localStorage / 云存储。 */
  var PERIODS = ['all', 'week', 'month', 'day'];
  function rankKey(b, p) { return String(b) + '|' + String(p || PERIOD); }
  function hasOwn(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }

  function invalidateRankCache() {
    _cache.epoch++;
    _cache.ranks = {};
    _cache.mines = {};
    _cache.pendingRanks = {};
    _cache.pendingMines = {};
    _cache.prefetchPromise = null;
  }

  /* 把 getMyRank 结果回填到提交基线（只对默认 all 周期做；其他周期只是展示）。 */
  function applyMineBaseline(b, mine) {
    if (mine && mine.ranked) {
      var v = Math.max(0, Math.round(mine.score || 0));
      _base[b] = v;
      if (v > getBest(b)) _bestSent[b] = v;
      return v;
    }
    if (_base[b] === undefined) _base[b] = 0;
    return _base[b];
  }

  /* 展示缓存读取：getRankList。失败返回 null（不写缓存，下次可按需重试）。 */
  function fetchRankNet(b, p) {
    if (!available() || !has('getRankList')) return Promise.resolve(null);
    var key = rankKey(b, p);
    if (hasOwn(_cache.pendingRanks, key)) return _cache.pendingRanks[key];
    var ep = _cache.epoch;
    var pr = raceTimeout(sdk().getRankList({ board: b, period: p, limit: LIMIT }), TMO, 'reject').then(
      function (list) {
        var out = list || [];
        if (ep === _cache.epoch) {
          delete _cache.pendingRanks[key];
          _cache.ranks[key] = out;
        }
        return out;
      },
      function () {
        if (ep === _cache.epoch) delete _cache.pendingRanks[key];
        return null;
      }
    );
    _cache.pendingRanks[key] = pr;
    return pr;
  }

  function loadRank(b, force, period) {
    var p = period || PERIOD;
    if (!available() || !has('getRankList')) return Promise.resolve(null);
    var key = rankKey(b, p);
    if (!force && hasOwn(_cache.ranks, key)) return Promise.resolve(_cache.ranks[key]);
    if (force && !hasOwn(_cache.pendingRanks, key)) delete _cache.ranks[key];
    return fetchRankNet(b, p);
  }

  function fetchMineNet(b, p) {
    if (!available() || !has('getMyRank')) return Promise.resolve(null);
    var key = rankKey(b, p);
    if (hasOwn(_cache.pendingMines, key)) return _cache.pendingMines[key];
    var ep = _cache.epoch;
    var pr = raceTimeout(sdk().getMyRank({ board: b, period: p }), TMO, 'reject').then(
      function (mine) {
        var m = mine || { ranked: false, rank: 0, score: 0 };
        if (ep === _cache.epoch) {
          delete _cache.pendingMines[key];
          _cache.mines[key] = m;
          /* 回填基线：累计榜的 base 与全部榜的 bestSent 都以在线成绩为准 */
          if (p === PERIOD) applyMineBaseline(b, m);
        }
        return m;
      },
      function () {
        if (ep === _cache.epoch) delete _cache.pendingMines[key];
        return null;
      }
    );
    _cache.pendingMines[key] = pr;
    return pr;
  }

  /* 旧的内部调用（提交基线 / 结算页）：仍返回「在线分数」这个数值。
     第 131 轮起它先看展示缓存 —— 页面加载时已预取过，就不再多打 getMyRank。 */
  function fetchMine(b) {
    var p = PERIOD;
    if (!available() || !has('getMyRank')) return Promise.resolve(null);
    var key = rankKey(b, p);
    if (hasOwn(_cache.mines, key)) return Promise.resolve(applyMineBaseline(b, _cache.mines[key]));
    return fetchMineNet(b, p).then(function (m) {
      return m ? applyMineBaseline(b, m) : null;
    });
  }

  /* 单榜「我的排名」：读缓存；force=true 时重读当前这一格。 */
  function loadMine(b, force, period) {
    var p = period || PERIOD;
    if (!available()) return Promise.resolve(null);
    var key = rankKey(b, p);
    if (!force && hasOwn(_cache.mines, key)) return Promise.resolve(_cache.mines[key]);
    if (force && !hasOwn(_cache.pendingMines, key)) delete _cache.mines[key];
    return fetchMineNet(b, p).then(function (m) {
      return m || _cache.mines[key] || null;
    });
  }

  /* 结算页「我的排名」：4 个榜。结算这一下要用最新数据（游戏刚提交完），
     显式 force=true 重读当前 4 个默认周期榜；之后缓存会被 report 的失效清掉。 */
  function loadMineAll() {
    if (!available()) return Promise.resolve(null);
    return Promise.all([
      loadMine(BOARD_SCORE, true, PERIOD), loadMine(BOARD_KILLS, true, PERIOD),
      loadMine(BOARD_TIME, true, PERIOD), loadMine(BOARD_WAVE, true, PERIOD)
    ]).then(function (arr) {
      return { score: arr[0], kills: arr[1], time: arr[2], wave: arr[3] };
    });
  }

  function delay(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  /* 后台预取：lists 按「总榜 → 周 → 月 → 日」、每个周期内 4 个榜位顺序读；
     每读完一个隔 90ms 再发下一个，避免同一瞬间一大把请求触发 307044。
     全部列表读完后再静默复用登录态，读 16 个「我的排名」（同样间隔 110ms）。
     任何一格失败就不写缓存，用户点开时 loadRank / loadMine 会按需重试一次。 */
  function prefetchRanks() {
    if (!present()) return Promise.resolve(false);
    if (_cache.prefetchPromise) return _cache.prefetchPromise;
    var p = init().then(function () {
      if (!available()) return false;
      var order = [BOARD_SCORE, BOARD_KILLS, BOARD_TIME, BOARD_WAVE];
      var tasks = [];
      for (var i = 0; i < PERIODS.length; i++) {
        for (var j = 0; j < order.length; j++) tasks.push([order[j], PERIODS[i]]);
      }
      var idx = 0;
      function nextRank() {
        if (idx >= tasks.length) return Promise.resolve(true);
        var t = tasks[idx++];
        return loadRank(t[0], false, t[1]).then(function () {
          if (idx >= tasks.length) return true;
          return delay(90).then(nextRank);
        });
      }
      return nextRank().then(function () {
        if (!available()) return false;
        return reuseAuth().then(function (ok) {
          if (!ok) return false;
          var mi = 0;
          function nextMine() {
            if (mi >= tasks.length) return true;
            var t = tasks[mi++];
            return loadMine(t[0], false, t[1]).then(function () {
              if (mi >= tasks.length) return true;
              return delay(110).then(nextMine);
            });
          }
          return nextMine();
        });
      });
    });
    _cache.prefetchPromise = p;
    p.then(function () {
      if (_cache.prefetchPromise === p) _cache.prefetchPromise = null;
    }, function () {
      if (_cache.prefetchPromise === p) _cache.prefetchPromise = null;
    });
    return p;
  }

  function myRankLine(mine, fmt) {
    if (!mine || !mine.ranked || !(mine.score > 0)) return '暂时还没有数据';
    return '第 ' + mine.rank + ' 名 ' + fmt(mine.score);
  }

  function profile() { return { nickname: nickname(), avatar: avatar(), userKey: userKey(), authed: _authState === 'ok' }; }
  function onProfileChange(fn) { if (typeof fn === 'function' && _profileListeners.indexOf(fn) < 0) _profileListeners.push(fn); }
  function refreshProfile() { return init().then(function () { return reuseAuth(); }).then(function (ok) { if (ok) notifyProfile(); return ok; }, function () { return false; }); }
  function nickname() { return (_profile && _profile.nickname) || ''; }
  function avatar() { return (_profile && _profile.avatar) || ''; }
  function userKey() { return _profile && (_profile.toyOpenId || _profile.openId || _profile.uid || _profile.mid || '') || ''; }

  /* ------------------------------------------------------------ 导出 */
  AC.Toy = {
    /* 状态查询 */
    available: available,
    present: present,
    degraded: degraded,
    envLabel: envLabel,
    status: status,                    // idle | loading | probing | ok | unsupported | notoy | degraded | local
    retry: retry,                      // 自愈：重新等 SDK + 重新探测（排行榜打开/刷新时调用）
    isAuthed: function () { return _authState === 'ok'; },
    nickname: nickname,
    avatar: avatar,
    userKey: userKey,
    profile: profile,
    onProfileChange: onProfileChange,
    refreshProfile: refreshProfile,
    _notifyProfile: notifyProfile,
    containerState: function () { return _containerState; },
    /* 容器安全区（CSS px）。Web 端 / 旧客户端恒为全 0，按普通浏览器布局即可。 */
    safeArea: safeArea,
    /* 测试与自愈入口：把一次容器状态塞进来重算安全区（探针用） */
    applyContainerState: function (state) { applySafeArea(state); return safeArea(); },

    /* 生命周期 */
    init: init,
    onGameStart: onGameStart,
    gateStart: gateStart,             // 桌面端开局闸门：授权链走完再进战斗
    report: report,
    reportMp: reportMp,                // 联机结算：只上报累计击落(Board 2)+时长(Board 3)，不报得分/波次
    requestLandscape: requestLandscape,
    requestPortrait: requestPortrait, // 回大厅切回竖屏（自动横屏开启时不切）
    setAutoLandscape: setAutoLandscape,
    orientation: orientation,         // 容器确认的方向（null = 未知，本地检测兜底）
    cloudSaveAutoLandscape: cloudSaveAutoLandscape,
    cloudLoadAutoLandscape: cloudLoadAutoLandscape,
    requestAuth: requestAuth,          // 暂停面板补授权入口（用户手势）
    reuseAuth: reuseAuth,              // 榜单页静默探测：平台已有授权则复用，绝不弹窗
    checkInputSafety: checkInputSafety, // 玩家输入文本安全检测（2026-12-16 接入）

    /* 榜单面板 */
    loadRank: loadRank,
    loadMine: loadMine,
    loadMineAll: loadMineAll,
    prefetchRanks: prefetchRanks,        // 第 131 轮：页面加载时预取全部榜位 × 周期
    invalidateRankCache: invalidateRankCache, // 测试 / 手动清理用（结算成功会自动调）
    periods: PERIODS.slice(),
    myRankLine: myRankLine,
    boards: {
      score: BOARD_SCORE, kills: BOARD_KILLS,
      time: BOARD_TIME, wave: BOARD_WAVE
    },
    cache: function () { return _cache; },

    /* 内部（供触控层读取容器状态） */
    _containerState: null
  };

})(window.AC = window.AC || {});
