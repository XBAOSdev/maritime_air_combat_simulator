/* ============================================================================
 * 05c-map-assets.js —— 通用 Blender 地图资产加载器（第 168 轮）
 * 旧地图不调用；只有 MapRegistry 中带 assets 且 preload(id) 的地图才加载。
 * 模式一：JS 打包（bundle 三个 .js，动态 script 标签加载，file:// 本地直接可用，无 fetch/CORS 问题）。
 * 模式二：JSON/GLB fetch（HTTP 部署或本地服务器；二进制可读取时使用）。
 * 高度图：16bit 小端 uint16 数据，行 0=zMin（北），列 0=xMin（西）；海面/小于1m 返回 0。
 * ========================================================================== */
(function (AC) {
  'use strict';
  var cache = {};

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      if (document.querySelector('script[data-map-asset="' + src + '"]')) { resolve(); return; }
      var s = document.createElement('script'); s.src = src; s.setAttribute('data-map-asset', src);
      s.onload = function () { resolve(); }; s.onerror = function () { reject(new Error('loadScript failed: ' + src)); };
      document.head.appendChild(s);
    });
  }

  function loadImage(url) {
    return new Promise(function (resolve, reject) {
      var im = new Image(); im.onload = function () { resolve(im); }; im.onerror = function () { reject(new Error('heightmap image failed: ' + url)); };
      im.crossOrigin = 'anonymous'; im.src = url;
    });
  }

  function base64Bytes(b64) {
    var bin = atob(b64), bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  function makeSampler(data, w, h, hm, denom) {
    var x0 = hm.xMin, x1 = hm.xMax, z0 = hm.zMin, z1 = hm.zMax, maxH = hm.heightMaxMeters || hm.maxHeight || 2048, minH = hm.minHeight || 0;
    return function (x, z) {
      var u = (x - x0) / (x1 - x0), v = (z - z0) / (z1 - z0);
      if (!isFinite(u) || !isFinite(v) || u < 0 || u > 1 || v < 0 || v > 1) return 0;
      var fx = u * (w - 1), fz = v * (h - 1), ix = Math.floor(fx), iz = Math.floor(fz), tx = fx - ix, tz = fz - iz;
      function at(ax, az) { ax = Math.max(0, Math.min(w - 1, ax)); az = Math.max(0, Math.min(h - 1, az)); return data[az * w + ax] / denom; }
      var a = at(ix, iz) * (1 - tx) + at(ix + 1, iz) * tx, b = at(ix, iz + 1) * (1 - tx) + at(ix + 1, iz + 1) * tx;
      var val = minH + (a * (1 - tz) + b * tz) * (maxH - minH);
      return val > 1.0 ? val : 0;
    };
  }

  function heightMeta(manifest) {
    var hm = manifest.heightmap || {}, dm = manifest.terrain && manifest.terrain.domain || manifest.heightmapBounds || {};
    return {
      xMin: Number(dm.xMin), xMax: Number(dm.xMax), zMin: Number(dm.zMin), zMax: Number(dm.zMax),
      width: Number(hm.width) || 0, height: Number(hm.height) || 0,
      encodedMax: Number(hm.encodedMax) || 65535,
      heightMaxMeters: Number(hm.heightMaxMeters) || 2048, minHeight: 0
    };
  }

  function samplerFromJsonObj(jo, manifest) {
    if (!jo || jo.format !== 'uint16le-base64' || !jo.data) return null;
    var hm = heightMeta(manifest), bytes = base64Bytes(jo.data);
    if (bytes.byteOffset & 1) { var cp = new Uint8Array(bytes.length); cp.set(bytes); bytes = cp; }
    var data = new Uint16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
    var w = Number(jo.width) || hm.width, h = Number(jo.height) || hm.height;
    if (!w || !h || data.length !== w * h) return null;
    return makeSampler(data, w, h, hm, 65535);
  }

  async function loadHeightSampler(def, manifest, bundleHeight) {
    if (bundleHeight) return samplerFromJsonObj(bundleHeight, manifest);
    var hm = heightMeta(manifest);
    if (!isFinite(hm.xMin) || !isFinite(hm.zMin)) return null;
    var url = (def.assets && def.assets.heightmap) || '';
    if (!url) return null;
    if (/\.json(?:$|\?)/i.test(url)) {
      var jr = await fetch(url, { cache: 'force-cache' }); if (!jr.ok) throw new Error('heightmap json failed');
      return samplerFromJsonObj(await jr.json(), manifest);
    }
    if (/\.bin(?:$|\?)/i.test(url)) {
      var resp = await fetch(url, { cache: 'force-cache' }); if (!resp.ok) throw new Error('heightmap bin failed');
      var data = new Uint16Array(await resp.arrayBuffer());
      var w = Number(manifest.heightmap.width) || hm.width, h = Number(manifest.heightmap.height) || hm.height;
      if (!w || !h || data.length !== w * h) throw new Error('heightmap bin dimension mismatch');
      return makeSampler(data, w, h, hm, 65535);
    }
    var im = await loadImage(url), cv = document.createElement('canvas'); cv.width = im.naturalWidth || im.width; cv.height = im.naturalHeight || im.height;
    var g = cv.getContext('2d', { willReadFrequently: true }); if (!g) return null; g.drawImage(im, 0, 0);
    var px = g.getImageData(0, 0, cv.width, cv.height).data, data8 = new Uint8Array(cv.width * cv.height);
    for (var i = 0; i < data8.length; i++) data8[i] = px[i * 4];
    if (!hm.heightMaxMeters) hm.heightMaxMeters = 255;
    return makeSampler(data8, cv.width, cv.height, hm, 255);
  }

  function preload(id) {
    var reg = AC.MapRegistry, def = reg && reg.get(id);
    if (cache[id] && cache[id].promise) return cache[id].promise;
    if (!def || !def.enabled || !def.assets || !def.assets.manifest) return Promise.resolve(null);
    var entry = cache[id] = cache[id] || {};
    entry.promise = (async function () {
      var manifest = null, bundleModel = null, bundleHeight = null, bundle = def.assets.bundle || null;
      if (bundle) {
        await Promise.all([loadScript(bundle.manifest), loadScript(bundle.model), loadScript(bundle.heightmap)]);
        var mb = AC.MapBundles && AC.MapBundles[id];
        if (!mb || !mb.manifest) throw new Error('map bundle missing: ' + id);
        manifest = mb.manifest; bundleModel = mb.model || null; bundleHeight = mb.heightmap || null;
      } else {
        var resp = await fetch(def.assets.manifest, { cache: 'force-cache' });
        if (!resp.ok) throw new Error('manifest load failed: ' + resp.status);
        manifest = await resp.json();
      }
      if (!THREE.GLTFLoader) await loadScript(def.assets.loaderScript || 'lib/GLTFLoader.js');
      if (!THREE.GLTFLoader) throw new Error('GLTFLoader unavailable');
      var loader = new THREE.GLTFLoader();
      var candidates = [];
      if (bundleModel && bundleModel.glbBase64) candidates.push({ kind: 'packedObj', data: bundleModel, lod: true });
      else if (def.assets.packedModel) candidates.push({ kind: 'packed', url: def.assets.packedModel, lod: true });
      if (def.assets.model) candidates.push({ kind: 'glb', url: manifest.modelUrl || def.assets.model, lod: false });
      if (def.assets.lodModel) candidates.push({ kind: 'glb', url: def.assets.lodModel, lod: true });
      var gltf = null, modelUrl = '', usedLod = false, lastErr = null;
      for (var ci = 0; ci < candidates.length && !gltf; ci++) {
        var cand = candidates[ci];
        try {
          if (cand.kind === 'packedObj' || cand.kind === 'packed') {
            var pj = cand.data;
            if (!pj) { var pr = await fetch(cand.url, { cache: 'force-cache' }); if (!pr.ok) throw new Error('packed map failed: ' + pr.status); pj = await pr.json(); }
            if (pj.format !== 'glb-base64' || !pj.glbBase64) throw new Error('packed map format invalid');
            var bytes = base64Bytes(pj.glbBase64);
            gltf = await new Promise(function (resolve, reject) { loader.parse(bytes.buffer, '', resolve, reject); });
          } else {
            var candUrl = cand.url; if (candUrl.indexOf('/') < 0) candUrl = def.assets.model.replace(/[^/]+$/, candUrl);
            gltf = await loader.loadAsync(candUrl);
          }
          modelUrl = cand.url || ('bundle:' + id); usedLod = !!cand.lod; lastErr = null;
        } catch (ce) { lastErr = ce; gltf = null; }
      }
      if (!gltf) throw lastErr || new Error('map model load failed');
      var sample = null;
      try { sample = await loadHeightSampler(def, manifest, bundleHeight); } catch (e) { sample = null; }
      entry.ready = true; entry.gltf = gltf; entry.manifest = manifest; entry.sampleHeight = sample; entry.modelUrl = modelUrl; entry.usedLod = !!usedLod;
      return entry;
    })();
    return entry.promise;
  }

  AC.MapAssets = {
    preload: preload,
    ready: function (id) { return cache[id] && cache[id].ready ? cache[id] : null; },
    clear: function (id) { if (id) delete cache[id]; else cache = {}; }
  };
})(window.AC = window.AC || {});
