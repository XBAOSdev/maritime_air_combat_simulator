/* ============================================================================
 * 25-mp-tags.js —— 联机其他玩家头顶 2D 头像标签（第 146 轮）
 *
 * 设计：
 *   · 屏幕空间 HTML overlay，由原版 Game.camera 投影三维位置得到像素坐标；
 *   · 位于 #gl (z-index 1) 之上、#hud (z-index 2，座舱/HUD 2D 绘制层) 与 #ui(5) 之下，
 *     因此被座舱/HUD 遮挡，透过座舱玻璃可见，不会压住任何 HUD UI；
 *   · 头像随距离缩放，超出 4500m 隐藏；半透明；没有头像（拒绝授权/离线）用默认 SVG 占位。
 *   · 只读取 Battle.state().proxies[id].mesh.position 的插值后可视位置，不参与判定。
 * ========================================================================== */
(function (AC) {
  'use strict';
  var root = null, els = {};
  var _v = null;
  var _ray = null, _rayDir = null;

  function ensureRoot() {
    if (root && root.parentNode) return root;
    root = document.getElementById('mpTags');
    if (!root) {
      root = document.createElement('div'); root.id = 'mpTags'; root.setAttribute('aria-hidden', 'true');
      var gl = document.getElementById('gl');
      if (gl && gl.parentNode) gl.parentNode.insertBefore(root, gl.nextSibling); else document.body.appendChild(root);
    }
    return root;
  }

  function defaultAvatar(name) {
    var ch = Array.from(String(name || '飞'))[0] || '飞';
    if (ch === '<' || ch === '>' || ch === '&') ch = '飞';
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96">' +
      '<rect width="96" height="96" rx="48" fill="#1f423b"/>' +
      '<circle cx="48" cy="38" r="16" fill="#b7d8cd"/>' +
      '<path d="M18 84c3-21 16-30 30-30s27 9 30 30" fill="#b7d8cd"/>' +
      '<text x="76" y="24" font-size="15" text-anchor="middle" fill="#f2e3b5" font-family="Noto Sans SC, sans-serif">' + ch + '</text></svg>';
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }

  function safeAvatar(url) {
    url = String(url || '').trim();
    if (!url) return '';
    if (url.indexOf('//') === 0) url = 'https:' + url;
    if (/^https?:\/\//i.test(url) || /^data:image\//i.test(url)) return url;
    return '';
  }

  function clear() {
    if (root) root.innerHTML = '';
    els = {};
  }

  /* 第 148 轮：屏幕空间标签仍可能盖在本机座舱/后视机尾的 3D 模型上；用原版 Cockpit.group/tail 的不透明网格做遮挡测试。
     透明玻璃不参与遮挡（透过玻璃仍能看到标签）。只对 4500m 内目标执行，射线 far 设为目标距离。 */
  function blockedByOwnModel(target) {
    if (!THREE.Raycaster || !AC.Cockpit) return false;
    var targets = [];
    if (AC.Cockpit.group && AC.Cockpit.group.visible) targets.push(AC.Cockpit.group);
    if (AC.Cockpit.tail && AC.Cockpit.tail.visible) targets.push(AC.Cockpit.tail);
    if (!targets.length) return false;
    if (!_ray) { _ray = new THREE.Raycaster(); _rayDir = new THREE.Vector3(); }
    var cam = AC.Game.camera;
    _rayDir.copy(target).sub(cam.position);
    var dist = _rayDir.length(); if (dist < 2 || dist > 4500) return false;
    _rayDir.multiplyScalar(1 / dist);
    _ray.set(cam.position, _rayDir); _ray.far = dist - 1;
    var hits = _ray.intersectObjects(targets, true);
    for (var i = 0; i < hits.length; i++) {
      var o = hits[i].object; if (!o || !o.material) continue;
      var mats = Array.isArray(o.material) ? o.material : [o.material];
      for (var j = 0; j < mats.length; j++) {
        var m = mats[j]; if (!m) continue;
        if (m.transparent && (m.opacity === undefined || m.opacity < 0.65)) continue;
        if (m.visible === false) continue;
        return true;
      }
    }
    return false;
  }

  /* 第 200 轮：修远端头像闪烁。旧实现把被座舱遮挡/暂时出屏的目标直接 removeChild，
     下一帧可见又重新创建 img；被打断后每次重建都要重新解码头像，肉眼就是闪。
     现在复用 DOM，只用 display 隐藏；短暂遮挡/出屏给 160ms 宽限，只有真正离开房间才移除。 */
  function update(dt) {
    if (!AC.Game || !AC.Game.camera) { clear(); return; }
    var B = AC.MP.Battle;
    if (!B || !B.isActive || !B.isActive()) { ensureRoot().style.display = 'none'; clear(); return; }
    var bs = B.state && B.state(); var S = AC.MP.state && AC.MP.state();
    if (!bs || !S || !S.room || !S.room.players) { clear(); return; }
    var r = ensureRoot(); r.style.display = 'block';
    var cam = AC.Game.camera, w = window.innerWidth, h = window.innerHeight;
    if (!_v) _v = new THREE.Vector3();
    var nowP = (window.performance && performance.now()) || Date.now();
    var inRoom = {}, seen = {};
    for (var i = 0; i < S.room.players.length; i++) {
      var p = S.room.players[i]; if (!p || !p.id) continue;
      inRoom[p.id] = 1; if (p.id === S.selfId) continue;
      var a = bs.proxies[p.id];
      var el = els[p.id];
      var visible = !!(a && a.mesh && a.mesh.visible !== false && a.alive !== false);
      var x = 0, y = 0, size = 0, fade = 0, name = '', av = '';
      if (visible) {
        var pos = a.mesh.position;
        var dist = cam.position.distanceTo(pos);
        if (dist < 2 || dist > 4500) visible = false;
        if (visible && blockedByOwnModel(pos)) visible = false;
        if (visible) {
          _v.copy(pos); _v.y += 6; _v.project(cam);
          if (_v.z > 1 || _v.z < -1) visible = false;
          x = (_v.x * 0.5 + 0.5) * w; y = (1 - (_v.y * 0.5 + 0.5)) * h;
          if (x < -80 || x > w + 80 || y < -20 || y > h + 120) visible = false;
        }
        if (visible) {
          size = Math.max(22, Math.min(44, 22000 / Math.max(120, dist)));
          fade = Math.max(0.34, Math.min(0.80, 0.86 - dist / 7000));
          name = (bs.names && bs.names[p.id]) || p.name || '飞行员';
          av = safeAvatar((bs.avatars && bs.avatars[p.id]) || '') || defaultAvatar(name);
        }
      }
      if (!el) {
        if (!visible) continue;
        el = document.createElement('div'); el.className = 'mp-tag';
        var img = document.createElement('img'); img.alt = ''; img.draggable = false; el.appendChild(img);
        r.appendChild(el); els[p.id] = el; el._mpAvatar = ''; el._mpLastVis = 0;
      }
      if (!visible) {
        var recent = el._mpLastVis && (nowP - el._mpLastVis) < 160;
        if (recent) { seen[p.id] = 1; }
        else if (el.style.display !== 'none') { el.style.display = 'none'; el._mpLastVis = 0; }
        continue;
      }
      var img2 = el.firstChild;
      if (el._mpAvatar !== av) { img2.onerror = function () { this.onerror = null; var fallback = defaultAvatar(name); if (this.src !== fallback) this.src = fallback; }; img2.src = av; el._mpAvatar = av; }
      el.title = name;
      el.style.left = x.toFixed(1) + 'px';
      el.style.top = (y - size - 8).toFixed(1) + 'px';
      el.style.width = size.toFixed(1) + 'px';
      el.style.height = size.toFixed(1) + 'px';
      el.style.opacity = fade.toFixed(2);
      el.style.display = 'block';
      el._mpLastVis = nowP;
      seen[p.id] = 1;
    }
    for (var id in els) if (Object.prototype.hasOwnProperty.call(els, id) && !inRoom[id]) {
      var old = els[id]; if (old && old.parentNode) old.parentNode.removeChild(old); delete els[id];
    }
  }

  AC.MP = AC.MP || {};
  AC.MP.Tags = { update: update, clear: clear, defaultAvatar: defaultAvatar, safeAvatar: safeAvatar };
})(window.AC = window.AC || {});
