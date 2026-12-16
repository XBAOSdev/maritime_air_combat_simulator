/* ============================================================================
 * 19-display.js —— 手机端「进任务 → 横屏 + 全屏」「回大厅 → 解除全屏」
 *
 * 【第 126 轮】用户要的两件事：
 *   1) 在大厅点「开始任务」之后，手机端立刻进入 横屏 + 全屏（不再等进游戏才转）；
 *      横屏不成功的话，rotateOverlay 会在模式选择页上提示（15-touch.js 的 state
 *      条件已加 'select'）—— 提前到这里提示，进游戏后就不用再提示用户横屏。
 *   2) 从结算页 / 暂停页回大厅时，手机端必须退出全屏（旧版只切了竖屏：
 *      Toy 的 setContainerMode 一直带 immersive:true，从来没传过 false）。
 *
 * 【两条通道】
 *   · B 站 Toy 容器：AC.Toy.requestLandscape() 发 setContainerMode({orientation:
 *     'landscape', immersive:true})；回大厅由 AC.Toy.requestPortrait() 发
 *     {orientation:'portrait', immersive:false}（见 14-toy.js 的修改）。
 *   · 普通手机浏览器：Fullscreen API + screen.orientation.lock('landscape')。
 *     非手机端（PC / 桌面浏览器 / 桌面 Toy）一律不做任何事。
 *
 * 【仅限手机端】isMobile()：粗指针（pointer:coarse）/ 手机 UA / Toy 容器回报
 *   deviceType === 'phone'。测试可用 AC.Display._forceMobile = true/false 强制。
 * ========================================================================== */
(function (AC) {
  'use strict';

  function isMobile() {
    var D = AC.Display;
    if (D && D._forceMobile === true) return true;
    if (D && D._forceMobile === false) return false;
    try {
      if (AC.Toy && AC.Toy.containerState) {
        var st = AC.Toy.containerState();
        if (st && (st.deviceType === 'phone' || st.deviceType === 'tablet')) return true;
      }
    } catch (e) { /* Toy 未就绪 */ }
    try {
      if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) return true;
    } catch (e2) { /* 老内核没有 matchMedia */ }
    var ua = (navigator.userAgent || '');
    return /Android|iPhone|iPad|iPod|Mobile/i.test(ua);
  }

  function requestBrowserFullscreen() {
    var de = document.documentElement;
    if (!de) return false;
    try {
      if (document.fullscreenElement || document.webkitFullscreenElement) return true;
      var fn = de.requestFullscreen || de.webkitRequestFullscreen;
      if (!fn) return false;
      var p = fn.call(de, { navigationUI: 'hide' });
      if (p && p.catch) p.catch(function () { /* 没有手势 / 不支持：忽略，靠竖屏遮罩兜底 */ });
      return true;
    } catch (e) { return false; }
  }

  function lockLandscape() {
    try {
      var so = window.screen && window.screen.orientation;
      if (so && so.lock) {
        var p = so.lock('landscape');
        if (p && p.catch) p.catch(function () { /* 多数浏览器只在全屏下允许，自行旋转也能成功 */ });
      }
    } catch (e) { /* 忽略 */ }
  }

  /* 在大厅「开始任务」按钮的 click 同步调用栈里调用（Fullscreen API 需要手势）。
     非手机端直接返回 false —— PC 什么都不做。 */
  function enterTask() {
    if (!isMobile()) return false;
    /* B站 Toy 容器：横屏 + 沉浸（setContainerMode 的唯一入口在 14-toy.js） */
    try { if (AC.Toy && AC.Toy.requestLandscape) AC.Toy.requestLandscape(); } catch (e) {}
    /* 普通手机浏览器 */
    requestBrowserFullscreen();
    lockLandscape();
    return true;
  }

  /* 回大厅时调用：解除浏览器全屏 + 解除屏幕方向锁定。
     Toy 容器的 immersive:false 由 AC.Toy.requestPortrait() 发（同在 quitToMenu）。
     非手机端无操作。 */
  function exitFullscreen() {
    if (!isMobile()) return false;
    try {
      var so = window.screen && window.screen.orientation;
      if (so && so.unlock) so.unlock();
    } catch (e) { /* 忽略 */ }
    try {
      if (document.fullscreenElement && document.exitFullscreen) {
        var p = document.exitFullscreen();
        if (p && p.catch) p.catch(function () {});
      } else if (document.webkitFullscreenElement && document.webkitExitFullscreen) {
        document.webkitExitFullscreen();
      }
    } catch (e2) { /* 忽略 */ }
    return true;
  }

  AC.Display = {
    isMobile: isMobile,
    enterTask: enterTask,
    exitFullscreen: exitFullscreen,
    /* 测试钩子：null = 按真实环境判断；true/false = 强制手机端 / 非手机端 */
    _forceMobile: null,
    _inTask: false
  };

})(window.AC = window.AC || {});
