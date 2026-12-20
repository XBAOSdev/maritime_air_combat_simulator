/* ============================================================================
 * 27-bgm.js —— 大厅、部署/加载、结算与单人暂停的背景音乐。
 * 曲目：08 深海潜行（drafts/music-lab extra-tracks，合成引擎沿用 MusicLab）。
 * 只在非战斗界面播放；单人暂停恢复，联机局内菜单不恢复。淡入 4 秒，淡出 5 秒；
 * 淡出途中重新进入需要 BGM 的界面会在当前音量处取消淡出并继续淡入，不中断播放。
 * ========================================================================== */
(function (AC) {
  'use strict';
  AC = AC || {};
  var M = window.MusicLab;
  var TRACK_ID = 'undertow';
  var FADE_IN = 4.0, FADE_OUT = 5.0;
  var _vol = 0.6;                 // 0..1，设置里的背景音乐音量
  var _want = false;
  var _started = false;
  var _unlocked = false;
  var _unlocking = null;
  var _endTimer = 0;
  var _lastAppliedVol = -1;
  var _backgrounded = false;

  function trackIndex() {
    if (!M || !M.tracks) return -1;
    for (var i = 0; i < M.tracks.length; i++) if (M.tracks[i].id === TRACK_ID) return i;
    return -1;
  }
  function effectiveVol() {
    if (AC.Audio && AC.Audio.muted) return 0;
    return Math.max(0, Math.min(1, _vol));
  }
  /* 是否需要大厅/部署类音乐。注意：联机 playing 时打开联机菜单不暂停，所以不在这里恢复。 */
  function shouldPlay() {
    var G = AC.Game;
    if (!G) return true;
    var s = G.state;
    if (s === 'menu' || s === 'select' || s === 'paused' || s === 'dead' || s === 'mp_result' || s === 'loading') return true;
    var B = AC.MP && AC.MP.Battle && AC.MP.Battle.state && AC.MP.Battle.state();
    if (B && B.active) {
      if (B.phase === 'loading' || B.phase === 'deploy' || B.phase === 'deploying' || B.phase === 'result') return true;
      return false;
    }
    return false;
  }
  function resumeAudio() {
    if (!M || !M._bgmUnlock) return Promise.resolve(false);
    if (_unlocked && M._bgmIsRunning && M._bgmIsRunning()) return Promise.resolve(true);
    if (_unlocking) return _unlocking;
    _unlocking = Promise.resolve().then(function () { return M._bgmUnlock(); }).then(function () {
      _unlocked = true; _unlocking = null;
      if (_want) apply(true);
      return true;
    }, function () { _unlocking = null; return false; });
    return _unlocking;
  }
  function startPlayback() {
    if (_started || !M) return;
    var idx = trackIndex();
    if (idx < 0 || !M._bgmSetLevel) return;
    _started = true;
    try {
      M._bgmSetLevel(0);
      var p = M.play(idx);
      Promise.resolve(p).then(function () {
        if (!_started) return;
        if (_want) M._bgmFade(effectiveVol(), FADE_IN);
        else M._bgmFade(0, FADE_OUT);
      }, function () { _started = false; });
    } catch (e) { _started = false; }
    if (_want) M._bgmFade(effectiveVol(), FADE_IN);
    _lastAppliedVol = effectiveVol();
  }
  function apply(active) {
    clearTimeout(_endTimer); _endTimer = 0;
    if (!M || !M._bgmFade) return;
    if (active) {
      if (!_unlocked) return;
      if (!_started) startPlayback();
      else { M._bgmFade(effectiveVol(), FADE_IN); _lastAppliedVol = effectiveVol(); }
    } else if (_started) {
      M._bgmFade(0, FADE_OUT);
      _endTimer = setTimeout(function () {
        _endTimer = 0;
        if (_want || !_started) return;
        if (M._bgmStop) M._bgmStop();
        _started = false;
      }, FADE_OUT * 1000 + 150);
    }
  }
  function stopForBackground() {
    clearTimeout(_endTimer); _endTimer = 0; _want = false;
    if (M && _started) {
      try { if (M._bgmSetLevel) M._bgmSetLevel(0); if (M._bgmStop) M._bgmStop(); } catch (e) {}
    }
    _started = false;
  }
  function tick() {
    if (!M) { M = window.MusicLab; if (!M) return; }
    /* 浏览器切屏、最小化或应用进后台：直接停掉 BGM（不留在后台播放）；回到前台再按当前界面决定是否重新淡入。
       曲目在 MusicLab 调度器中按 c.step 达到总步数后归零继续，天然无限循环。 */
    if (document.hidden || _backgrounded) { if (_want || _started) stopForBackground(); return; }
    var want = shouldPlay();
    if (want !== _want) { _want = want; apply(want); }
    else if (want && _started && _unlocked) {
      var v = effectiveVol();
      if (Math.abs(v - _lastAppliedVol) > 0.005) { _lastAppliedVol = v; M._bgmFade(v, 0.25); }
    }
  }

  var Bgm = {
    setVolume: function (v) {
      var n = Number(v);
      if (!isFinite(n)) return _vol;
      _vol = Math.max(0, Math.min(1, n));
      var eff = effectiveVol();
      if (_want && _started && M && M._bgmIsRunning && M._bgmIsRunning()) {
        M._bgmFade(eff, 0.25); _lastAppliedVol = eff;
      }
      return _vol;
    },
    volume: function () { return _vol; },
    _tick: tick,
    _apply: apply,
    state: function () {
      return { want: _want, started: _started, unlocked: _unlocked, backgrounded: _backgrounded || !!document.hidden, volume: _vol, effectiveVolume: effectiveVol(), playing: !!(M && M.state && M.state().playing), level: (M && M._bgmLevel) ? M._bgmLevel() : 0, track: (M && M.tracks && trackIndex() >= 0) ? M.tracks[trackIndex()].title : '' };
    }
  };
  AC.Bgm = Bgm;

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) { _backgrounded = true; stopForBackground(); }
    else { _backgrounded = false; tick(); }
  });
  window.addEventListener('blur', function () { _backgrounded = true; stopForBackground(); });
  window.addEventListener('focus', function () { _backgrounded = false; tick(); });
  ['pointerdown', 'touchstart', 'keydown'].forEach(function (ev) {
    document.addEventListener(ev, function () {
      if (_want && (!_unlocked || (_unlocked && M && M._bgmIsRunning && !M._bgmIsRunning())) && !_unlocking) resumeAudio();
    }, true);
  });
  tick();
  setInterval(tick, 180);
})(window.AC = window.AC || {});
