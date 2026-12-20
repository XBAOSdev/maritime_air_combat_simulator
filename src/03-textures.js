/* ============================================================================
 * 03-textures.js —— 程序化纹理工厂（100% 代码绘制，零外部图片）
 *
 * 所有贴图在加载阶段用 Canvas2D 现场生成，生成后缓存复用。
 * 纹理分两类：
 *   · repeat 类（sea / land / panel / hull）—— 需要无缝平铺
 *   · sprite 类（spark / smoke / cloud / flame / ring / gauge）—— 一次性贴图
 * ========================================================================== */
(function (AC) {
  'use strict';

  const U = AC.U;
  const TAU = Math.PI * 2;

  /* ---- 颜色空间策略 ----
   * 本项目走"所见即所得"(伽马空间直通)渲染：Canvas 上画出来的颜色，
   * 乘上光照系数后直接输出。因此纹理不做 sRGB 标记、renderer 保持 Linear 输出。
   * 好处：贴图调色所见即所得，且不受 three 版本颜色管理策略变化影响。 */
  function applySRGB(tex) {
    if ('colorSpace' in tex && THREE.NoColorSpace) tex.colorSpace = THREE.NoColorSpace;
    return tex;
  }

  function makeCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    return c;
  }

  const cache = Object.create(null);

  /* =================================================== 可平铺噪声 ==========
   * 关键点：陆地/海面都是超大平面 + 高 repeat。早期版本用"整数倍频正弦叠加"
   * 保证无缝，代价是图案**严格周期化** —— 中远距低于采样率后不会自然模糊，
   * 而是退化成规则网格（棋盘摩尔纹）。
   * 值噪声相反：它是**非周期**的，缩小时只会均匀糊掉，不会织出格子。
   * 这里的格点哈希对 period 取模，所以图块仍然严格无缝。 */
  function hashLattice(ix, iy, seed) {
    let h = (ix * 374761393 + iy * 668265263 + seed * 1442695041) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h = h ^ (h >>> 16);
    return (h >>> 0) / 4294967296;
  }

  /* u,v ∈ [0,1)；px,py = 该倍频的格点数（整数 → 跨图块无缝） */
  function tileNoise(u, v, px, py, seed) {
    const fx = u * px, fy = v * py;
    const ix = Math.floor(fx), iy = Math.floor(fy);
    const tx = fx - ix, ty = fy - iy;
    const sx = tx * tx * (3 - 2 * tx), sy = ty * ty * (3 - 2 * ty);
    const x0 = ((ix % px) + px) % px, x1 = (x0 + 1) % px;
    const y0 = ((iy % py) + py) % py, y1 = (y0 + 1) % py;
    const a = hashLattice(x0, y0, seed), b = hashLattice(x1, y0, seed);
    const c = hashLattice(x0, y1, seed), d = hashLattice(x1, y1, seed);
    const top = a + (b - a) * sx;
    const bot = c + (d - c) * sx;
    return top + (bot - top) * sy;
  }

  /* 分形叠加。aniso > 1 时纵向拉伸（做水波/木纹这类有方向性的纹理） */
  function fbm(u, v, octaves, basePeriod, seed, aniso) {
    let n = 0, amp = 0.5, per = basePeriod, norm = 0;
    for (let o = 0; o < octaves; o++) {
      const py = Math.max(2, Math.round(aniso ? per / aniso : per));
      n += tileNoise(u, v, per, py, seed + o * 37) * amp;
      norm += amp;
      per *= 2;
      amp *= 0.5;
    }
    return n / norm;
  }

  /* 平滑阶跃 smoothstep：0 与 1 两端的导数都是 0。
   * **云类贴图的所有"收边"都必须走它** —— 用线性或 pow 收边时，边界处
   * alpha 会留下一个几像素内完成的大台阶；贴到屏幕上就是一条锐利直边。 */
  function sstep(t) {
    t = U.clamp01(t);
    return t * t * (3 - 2 * t);
  }

  /* 通用生成器：同名同尺寸只生成一次 */
  function gen(key, w, h, drawer, opts) {
    if (cache[key]) return cache[key];
    const cv = makeCanvas(w, h);
    const g = cv.getContext('2d');
    g.clearRect(0, 0, w, h);
    drawer(g, w, h);

    const tex = new THREE.CanvasTexture(cv);
    tex.needsUpdate = true;
    tex.anisotropy = 4;
    opts = opts || {};
    if (opts.repeat) {
      tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    } else {
      tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
    }
    if (opts.mipmap !== false) {
      tex.generateMipmaps = true;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
    } else {
      tex.generateMipmaps = false;
      tex.minFilter = THREE.LinearFilter;
    }
    if (opts.srgb !== false) applySRGB(tex);
    tex.userData.canvas = cv;
    cache[key] = tex;
    return tex;
  }

  /* ======================================================== 海面（无缝） */
  /* 高度场：海面颜色贴图与法线贴图共用同一个函数 ——
     两者必须是同一片水面，否则法线的波峰会和颜色的亮部对不上，
     高光看起来像浮在图案外面。 */
  function seaHeight(u, v) {
    // 主体：非周期值噪声。aniso=2.6 → 横向拉长的波纹，像被风吹的水面
    let n = fbm(u, v, 4, 4, 101, 2.6);
    // 叠一层更粗的低频涌浪，让远处有大块明暗而不是均匀一片
    const swell = fbm(u, v, 2, 2, 733, 1.0);

    // 轻微对比增强，但幅度刻意压低：对比越高，缩小后越容易残留图案
    n = n * 0.78 + swell * 0.22;
    return n * n * 0.45 + n * 0.55;
  }

  function drawSea(g, w, h) {
    const img = g.createImageData(w, h);
    const d = img.data;
    for (let y = 0; y < h; y++) {
      const v = y / h;
      for (let x = 0; x < w; x++) {
        const u = x / w;
        const n = seaHeight(u, v);

        const i = (y * w + x) * 4;
        d[i]     = 14 + n * 22;
        d[i + 1] = 44 + n * 60;
        d[i + 2] = 76 + n * 82;
        d[i + 3] = 255;
      }
    }
    g.putImageData(img, 0, 0);
  }

  /* ---- 海面法线贴图（精致材质的"细腻反光"来源）----
     从同一张高度场取中心差分得到切线空间法线。
     RGB 编码 (n*0.5+0.5)，z 朝上；不做 sRGB 标记（法线不是颜色）。
     平坦区（大范围 swell 之外）nz 接近 1，只有真实的波纹斜率才偏折，
     所以太阳高光会碎成一片细密的闪光点，而不是一整块糊掉的亮斑。

     性能：高度场只算一遍（256²=65536 次 fbm），差分在数组上做，
     加载期约 30ms 量级，一次生成后进 cache 复用。 */
  function drawSeaNormal(g, w, h) {
    const H = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      const v = y / h;
      for (let x = 0; x < w; x++) H[y * w + x] = seaHeight(x / w, v);
    }
    const img = g.createImageData(w, h);
    const d = img.data;
    const S = 2.6;          // 陡度：把高度差放大成可读的倾斜
    for (let y = 0; y < h; y++) {
      const yp = (y + 1) % h, ym = (y - 1 + h) % h;
      for (let x = 0; x < w; x++) {
        const xp = (x + 1) % w, xm = (x - 1 + w) % w;
        let nx = (H[y * w + xm] - H[y * w + xp]) * S;
        let ny = (H[ym * w + x] - H[yp * w + x]) * S;
        let nz = 1;
        const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
        nx /= len; ny /= len; nz /= len;
        const i = (y * w + x) * 4;
        d[i]     = (nx * 0.5 + 0.5) * 255;
        d[i + 1] = (ny * 0.5 + 0.5) * 255;
        d[i + 2] = (nz * 0.5 + 0.5) * 255;
        d[i + 3] = 255;
      }
    }
    g.putImageData(img, 0, 0);
  }

  /* ====================================================== 陆地（无缝） */
  function drawLand(g, w, h) {
    const img = g.createImageData(w, h);
    const d = img.data;
    for (let y = 0; y < h; y++) {
      const v = (y / h) * TAU;
      const sv3 = Math.sin(v * 2), sv1 = Math.sin(v * 5);
      for (let x = 0; x < w; x++) {
        const u = (x / w) * TAU;
        let n = Math.sin(u * 5 + sv3 * 1.7) * 0.36;
        n += Math.sin(v * 7 + sv1 * 1.1) * 0.26;
        n += Math.sin((u * 2 + v * 3) * 3) * 0.18;
        n += Math.sin((u - v * 2) * 9) * 0.12;
        n = U.clamp01(n * 0.5 + 0.5);

        const i = (y * w + x) * 4;
        if (n < 0.42) {                    // 低地：沙
          const k = n / 0.42;
          d[i] = 96 + k * 44; d[i + 1] = 88 + k * 46; d[i + 2] = 62 + k * 34;
        } else if (n < 0.70) {             // 中部：草／灌木
          const k = (n - 0.42) / 0.28;
          d[i] = 42 + k * 34; d[i + 1] = 68 + k * 52; d[i + 2] = 34 + k * 26;
        } else {                           // 高处：岩／雪
          const k = (n - 0.70) / 0.30;
          d[i] = 108 + k * 118; d[i + 1] = 106 + k * 122; d[i + 2] = 96 + k * 140;
        }
        d[i + 3] = 255;
      }
    }
    g.putImageData(img, 0, 0);
  }

  /* ================================================================ 云 */
  function drawCloud(g, w, h) {
    const cx = w / 2, cy = h / 2;
    g.globalCompositeOperation = 'lighter';
    for (let i = 0; i < 30; i++) {
      const a = Math.random() * TAU;
      const rr = Math.pow(Math.random(), 0.65) * 0.40 * w;
      const px = cx + Math.cos(a) * rr;
      const py = cy + Math.sin(a) * rr * 0.55;
      const rad = w * (0.17 + Math.random() * 0.21);
      const grd = g.createRadialGradient(px, py, 0, px, py, rad);
      grd.addColorStop(0.00, 'rgba(255,255,255,0.40)');
      grd.addColorStop(0.45, 'rgba(244,248,255,0.20)');
      grd.addColorStop(1.00, 'rgba(228,238,250,0)');
      g.fillStyle = grd;
      g.beginPath(); g.arc(px, py, rad, 0, TAU); g.fill();
    }
    g.globalCompositeOperation = 'destination-in';
    const m = g.createRadialGradient(cx, cy, 0, cx, cy, w * 0.5);
    m.addColorStop(0.00, 'rgba(255,255,255,1)');
    m.addColorStop(0.55, 'rgba(255,255,255,0.82)');
    m.addColorStop(1.00, 'rgba(255,255,255,0)');
    g.fillStyle = m;
    g.fillRect(0, 0, w, h);
    g.globalCompositeOperation = 'source-over';
  }

  /* ---- 粒子云的"绒球"（「极致」材质专用）----
   * 【为什么不直接用上面那张】
   *   上面那张是给"一朵云 = 一张贴图"设计的：30 个随机亮斑 + 径向遮罩，
   *   得到一团**有明确轮廓**的软雾。拿它当粒子云里的单个粒子用，三件事同时坏：
   *     a) 它是 `Math.random()` 生成的 —— 粒子有几千片，相机一转就能看出
   *        每片长相都不同且每次刷新都变。这里必须走 fbm 的确定性噪声。
   *     b) 透明处 RGB 留 0（`lighter` + `destination-in` 的副产物）——
   *        小贴片会被采到低 mipmap，颜色被"平均到黑"，几千片叠起来就是
   *        一层灰雾。这里无论 alpha 多小都写白（同 drawCloudReal 的 (c) 条）。
   *     c) 轮廓太"成形"。**这一条是去"跟着摄像机转"的关键**：公告板在
   *        相机转动时必然会跟着转，贴图越各向同性，转起来越看不出来；
   *        有明确形状（尤其是有平底和穹顶）的贴图一转就露馅 ——
   *        那正是"云像粘在镜头上"的观感来源。所以这里只给半径 ±16% 的
   *        噪声起伏，中心浓、外圈一路化开到零。
   */
  function drawCloudPuff(g, w, h) {
    const img = g.createImageData(w, h);
    const d = img.data;
    for (let y = 0; y < h; y++) {
      const v = (y + 0.5) / h;
      for (let x = 0; x < w; x++) {
        const u = (x + 0.5) / w;
        const i = (y * w + x) * 4;
        const dx = (u - 0.5) * 2, dy = (v - 0.5) * 2;
        const rr = Math.sqrt(dx * dx + dy * dy);
        /* 半径被低频噪声啃过（0.86 ± 0.16）：不是正圆，但也远不是"有形状" */
        const wob = fbm(u * 2.2, v * 2.2, 2, 4, 733, 1.0);
        const lim = 0.86 + (wob - 0.5) * 0.32;
        let a = sstep((1 - rr / lim) / 0.62);      // 中心实、外圈羽化到 0
        /* 内部再撒一层细碎密度：不是一块匀质的圆斑 */
        const fine = fbm(u * 3.8, v * 3.8, 3, 7, 191, 1.0);
        a *= 0.60 + 0.40 * U.clamp01((fine - 0.26) * 2.0);
        d[i] = 255; d[i + 1] = 255; d[i + 2] = 255;   // 见 (b)
        d[i + 3] = U.clamp01(a) * 255;
      }
    }
    g.putImageData(img, 0, 0);
  }

  /* ---- 径向对称绒球（第 119 轮·极致粒子云专用）----
     旧的 cloudPuff 内部叠了 3.8 周期的**值噪声**（轴对齐网格）：
       · 它有方向性 → 公告板转起来，花纹在屏幕上打转（"云一直朝着玩家"）；
       · 放大到几百米 → 那层噪声就是一片可见的马赛克网格。
     这张只取决于半径 rr（没有任何角度方向特征）：转动时逐像素不变；
     内部也不放噪声纹理，明暗/稀密交给 3000+ 粒子的相互叠加与烘焙光照。
     外圈一路平滑羽化到 0 → 没有硬边。 */
  function drawCloudPuffRadial(g, w, h) {
    const img = g.createImageData(w, h);
    const d = img.data;
    for (let y = 0; y < h; y++) {
      const v = (y + 0.5) / h;
      for (let x = 0; x < w; x++) {
        const u = (x + 0.5) / w;
        const i = (y * w + x) * 4;
        const dx = (u - 0.5) * 2, dy = (v - 0.5) * 2;
        const rr = Math.sqrt(dx * dx + dy * dy);
        /* 【第 120 轮】边缘收紧：上一版整片都在羽化（1-rr/0.98 再平方）→
           看起来像蒙了一层毛玻璃。现在只有最外 30% 半径羽化，
           内部保持实：core = 1 (rr<0.66) → 0 (rr≥0.98)。 */
        let a = (0.98 - rr) / 0.32;
        a = a <= 0 ? 0 : (a >= 1 ? 1 : a * a * (3 - 2 * a));
        d[i] = 255; d[i + 1] = 255; d[i + 2] = 255;
        d[i + 3] = U.clamp01(a) * 255;
      }
    }
    g.putImageData(img, 0, 0);
  }

  /* ---- 写实积云（「极致」材质专用）----
   * 【为什么不能沿用上面那张】
   *   上面那张是 30 个 'lighter' 径向亮斑叠出来的 —— 每个亮斑中心一样白，
   *   叠加只会"越叠越白"，没有任何方向性光照信息。远看就是一团软边雾，
   *   放大后能看出是一个个圆斑，谈不上"云"。
   *
   * 【这张的做法】
   *   1) 密度场 = 值噪声 fbm（纵向压扁 → 云体横向发展，像被风剪切的积云），
   *      再乘一个"平底穹顶"的解析包线：底边平（积云的平底）、顶部收成穹顶、
   *      左右留收边 → 轮廓本身就"像云"。
   *   2) 光照：云顶受光、云底背光。亮度由 **密度 + 高度** 共同决定 ——
   *      只按高度做明暗会得到一条生硬的横带；把高度权重压低（0.34）、
   *      密度权重抬高（0.66）之后，明暗是沿着云体自己的鼓包走的，
   *      看起来是"每一团都被照亮"，而不是"整片云被切成上下两半"。
   *   3) 输出 RGBA，alpha 直接来自密度 → 外面用普通混合即可，
   *      不需要 'lighter'，所以多片叠加时会自然相互遮挡，有体积感。
   *
   * 【33 轮二版：为什么"看起来像纸片"，三条硬边逐个拆掉】
   *   a) alpha 曲线会"抬低值" —— 旧版 `pow(dens,0.72) * 1.30` 把 dens=0.05
   *      抬成 15%，而 dens≈0.05 恰好铺在云体轮廓上：于是轮廓处是
   *      "0 → 15%" 的一级台阶，放大看就是剪出来的纸边。现在整条曲线换成
   *      smoothstep：低密度真正趋近 0（形成一条宽羽化带），中高密度照旧实心。
   *      这也是"整张贴图里凡是噪声穿过阈值的地方都有硬边"的根因。
   *   b) 解析包线在边界上是"跳变"：旧的 `1 - ex² × 0.95` 到 ex→1 时从 0.05
   *      直接切到 0，`vProf` 的平底更是在 v=0.88 一刀归零 —— 那正是左右两条
   *      竖边和底边那条横边。现在包线全部走 smoothstep（羽化带宽了将近一倍），
   *      并且**再乘一层噪声**把边界啃出起伏：光滑的解析边界最像裁纸。
   *   c) 透明像素的 RGB 过去留成 0：半透明边缘与透明处做双线性、尤其是被
   *      多级渐远（mipmap）平均之后，颜色会被"平均到黑"→ 云的外圈浮出一道
   *      **灰黑描边**（远景尤其明显，因为 mip 级别更低、混合的像素更多）。
   *      现在无论 alpha 多小都把 RGB 写成云的颜色，混合完全交给 alpha。
   */
  function drawCloudReal(g, w, h) {
    const img = g.createImageData(w, h);
    const d = img.data;

    /* ---- 包线必须"把贴图用满" ----
       贴片是 1×1 的平面，被 scale 到 (ps, ps×0.5~0.8) 贴在屏幕上。
       如果云体只占贴图中间一条，实际的云就会跟着缩成一条细带
       （第一版就踩了这个坑：云体只占 v∈[0.22,0.70]，结果整片天空的云
       变得又小又薄，仅次于消失）。所以云体铺到 v∈[0.045,0.945]、横向铺满，
       但**两端都留羽化**，不再有"到位即归零"的一刀切。 */
    function vProf(v) {
      if (v <= 0.045 || v >= 0.945) return 0;
      if (v >= 0.60) {
        /* 平底：0.60 → 0.945 用 smoothstep 慢慢收（羽化带 0.345，
           是旧版 0.18 的近两倍）。真实积云的平底是"雾化的底"，不是刀切的
           一字边界；pow 0.60 把中段托住，底不至于淡到消失。 */
        return Math.pow(sstep(1 - (v - 0.60) / 0.345), 0.60);
      }
      /* 穹顶：0.045 → 0.60，两端都软（顶端不再是钝的平顶） */
      const t = (v - 0.045) / (0.60 - 0.045);
      return Math.pow(sstep(Math.sin(t * Math.PI * 0.5)), 0.75);
    }
    /* 水平包线：中心一段保持实心（云体核心），再往外才羽化到 0。
       旧的 `1 - ex² × 0.95` 在 ex=1 处仍留 0.05 → 台阶 → 左右各一条竖边。 */
    function uProf(u, v) {
      const halfW = 0.42 + 0.08 * U.clamp01((v - 0.26) / 0.50);
      const ex = Math.abs(u - 0.5) / halfW;
      return sstep((1 - ex) / 0.42);     // ex ≤ 0.58 → 1（核心），ex = 1 → 0
    }

    for (let y = 0; y < h; y++) {
      const v = y / h;
      const vp = vProf(v);
      for (let x = 0; x < w; x++) {
        const u = x / w;
        const i = (y * w + x) * 4;
        const env0 = vp * uProf(u, v);

        /* 密度场：fbm 纵向压扁（aniso 1.55）→ 横向拉长的云体；
           再叠一层更细的倍频做出鼓包与碎边。 */
        let n = fbm(u * 1.6, v * 1.6, 4, 4, 917, 1.55);
        n = n * 0.72 + fbm(u * 3.1, v * 3.1, 3, 8, 431, 1.35) * 0.28;

        /* 让**噪声去啃包线**：0.42~1.58 的倍率、均值 1.0 —— 云体大小基本
           不变，但轮廓随噪声起伏，不再是那条一眼能看出来的解析曲线。 */
        const env = U.clamp01(
          env0 * (0.42 + 1.16 * fbm(u * 2.3, v * 2.3, 2, 5, 1223, 1.0)));

        /* 阈值/增益都比旧版松（0.30/2.6 → 0.26/2.9）：
           "有云 / 没云"之间的过渡带更宽，羽化才有地方发生。 */
        const dens = U.clamp01((n - 0.26) * 2.9) * Math.pow(env, 0.72);

        /* ---- 光照：顶受光、底阴影 ----
           hUp 权重 0.34（给出整体上亮下暗的趋势），
           密度权重 0.66（让每一处鼓包的朝外部分更亮）。 */
        const hUp = U.clamp01(1 - (v - 0.10) / 0.70);
        const dl = U.clamp01(dens * 1.35);      // 曲线变了，密度的读法跟着补一点
        const lit = U.clamp01(0.34 * hUp + 0.66 * Math.pow(dl, 0.55));
        // 自阴影：密度越高、位置越靠下，云体内部越暗
        const sh = 1 - 0.38 * Math.pow(U.clamp01(1 - dl), 1.5) * (1 - hUp);

        /* 调色：背光处偏冷灰蓝（真实积云的阴影是被天空染蓝的，不是灰），
           受光处接近纯白。**无论 alpha 多小都写 RGB** —— 见上面 (c)。 */
        d[i]     = U.clamp01((168 + lit * 87) / 255 * sh) * 255;
        d[i + 1] = U.clamp01((182 + lit * 73) / 255 * sh) * 255;
        d[i + 2] = U.clamp01((205 + lit * 50) / 255 * sh) * 255;
        /* alpha：smoothstep —— 低密度真正趋近 0（这一步是"纸片边"能不能
           去掉的关键），高密度照样推到接近不透明：积云的核心是实的。 */
        d[i + 3] = sstep((dens - 0.015) / 0.86) * 255;
      }
    }
    g.putImageData(img, 0, 0);
  }

  /* ---- 云影（「极致」材质专用）----
   * 铺在海面上的一块柔边暗斑。
   * 只给 **alpha**（RGB 恒白）—— 颜色与浓度都交给材质的 color/opacity，
   * 于是"影子的颜色"和"影子的厚薄"是两个独立的旋钮，调参不用回来改贴图。
   * 轮廓不能是正圆：用低频 fbm 把半径扭一圈，云影才像被云的真实形状投出来的。 */
  function drawCloudShadow(g, w, h) {
    const img = g.createImageData(w, h);
    const d = img.data;
    for (let y = 0; y < h; y++) {
      const v = y / h;
      for (let x = 0; x < w; x++) {
        const u = x / w;
        const i = (y * w + x) * 4;
        const px = (u - 0.5) * 2, py = (v - 0.5) * 2;
        const r = Math.sqrt(px * px + py * py);
        /* 边缘半径 0.62 ~ 0.94 之间随方向起伏（不是圆） */
        const edge = 0.78 + (fbm(u, v, 2, 4, 613, 1.0) - 0.5) * 0.32;
        let a = U.clamp01(1 - r / edge);
        a = Math.pow(a, 1.30);                       // 中心实、外缘薄
        a *= 0.55 + fbm(u, v, 3, 6, 271, 1.0) * 0.75; // 影子里也有浓淡，不是一块匀色
        if (a <= 0.004) { d[i + 3] = 0; continue; }
        d[i] = 255; d[i + 1] = 255; d[i + 2] = 255;
        d[i + 3] = U.clamp01(a) * 255;
      }
    }
    g.putImageData(img, 0, 0);
  }

  /* ---- 云层（「极致」材质专用的高空云层密度图）----
   * 铺在超大的水平面片上，**必须可平铺**（fbm 的格点哈希对 period 取模，
   * 所以天然无缝）。粗的一层决定"云块"，细的一层把边缘撕碎 ——
   * 只有粗层时，从下往上看是一张豹纹纸。
   * 同样只给 alpha（RGB 恒白），颜色由材质 tint。 */
  function drawCloudDeck(g, w, h) {
    const img = g.createImageData(w, h);
    const d = img.data;
    for (let y = 0; y < h; y++) {
      const v = y / h;
      for (let x = 0; x < w; x++) {
        const u = x / w;
        const i = (y * w + x) * 4;
        /* aniso 1.35：横向拉长一点 —— 层积云是被风剪成一条条的 */
        const big = fbm(u, v, 3, 3, 4211, 1.35);
        const fine = fbm(u, v, 3, 9, 907, 1.0);
        /* 0.42 的偏置：让"空档"明显多于"云"，层积云本来就是破的。
           **增益 3.4 / pow 0.85 是量过之后决定不动的**（33 轮二版）：
           曾经试过把增益降到 2.2、alpha 换成 smoothstep，结果整层均 α 从
           0.355 掉到 0.206、实心面积从 24.2% 掉到 12.2% —— 那不是"边变软"，
           是整层变淡了（"羽化带变宽"是变淡的假象）。实测这张贴图本来就
           没有像素级硬边（相邻 0.15↔0 的刀切 0 处、最大台阶 0.055），
           所以"像纸片"的账不该记在它头上。 */
        const dens = U.clamp01((big - 0.42) * 3.4 + (fine - 0.5) * 0.9);
        const a = Math.pow(dens, 0.85);
        /* RGB 无论 alpha 多小都写（同 drawCloudReal 的 (c) 条：
           留 0 会在双线性/mipmap 混合时给云块描一道灰黑边；
           这张是超大面片，mip 级别更低，尤其值得写干净）。 */
        d[i] = 255; d[i + 1] = 255; d[i + 2] = 255;
        d[i + 3] = (a <= 0.004 ? 0 : a) * 255;
      }
    }
    g.putImageData(img, 0, 0);
  }

  /* ============================================================ 光点 */
  function drawSpark(g, w, h) {
    const c = w / 2;
    const grd = g.createRadialGradient(c, c, 0, c, c, c);
    grd.addColorStop(0.00, 'rgba(255,255,255,1)');
    grd.addColorStop(0.22, 'rgba(255,255,255,0.92)');
    grd.addColorStop(0.50, 'rgba(255,255,255,0.30)');
    grd.addColorStop(1.00, 'rgba(255,255,255,0)');
    g.fillStyle = grd;
    g.fillRect(0, 0, w, h);
  }

  /* ============================================================ 烟雾 */
  function drawSmoke(g, w, h) {
    const c = w / 2;
    for (let i = 0; i < 22; i++) {
      const a = Math.random() * TAU;
      const rr = Math.pow(Math.random(), 0.7) * 0.34 * w;
      const px = c + Math.cos(a) * rr, py = c + Math.sin(a) * rr;
      const rad = w * (0.16 + Math.random() * 0.20);
      const grd = g.createRadialGradient(px, py, 0, px, py, rad);
      grd.addColorStop(0, 'rgba(255,255,255,0.30)');
      grd.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = grd;
      g.beginPath(); g.arc(px, py, rad, 0, TAU); g.fill();
    }
    g.globalCompositeOperation = 'destination-in';
    const m = g.createRadialGradient(c, c, 0, c, c, w * 0.5);
    m.addColorStop(0.00, 'rgba(255,255,255,1)');
    m.addColorStop(0.62, 'rgba(255,255,255,0.55)');
    m.addColorStop(1.00, 'rgba(255,255,255,0)');
    g.fillStyle = m;
    g.fillRect(0, 0, w, h);
    g.globalCompositeOperation = 'source-over';
  }

  /* ============================================================ 尾焰 */
  function drawFlame(g, w, h) {
    // 从底部（喷口）向上的锥形火焰，白芯 → 橙 → 透明
    const grd = g.createLinearGradient(0, h, 0, 0);
    grd.addColorStop(0.00, 'rgba(255,255,255,0.00)');
    grd.addColorStop(0.16, 'rgba(255,236,190,0.95)');
    grd.addColorStop(0.42, 'rgba(255,178,72,0.72)');
    grd.addColorStop(0.72, 'rgba(255,104,32,0.34)');
    grd.addColorStop(1.00, 'rgba(120,40,10,0.00)');
    g.fillStyle = grd;
    g.beginPath();
    g.moveTo(w * 0.26, h);
    g.quadraticCurveTo(w * 0.50, h * 0.18, w * 0.50, 0);
    g.quadraticCurveTo(w * 0.50, h * 0.18, w * 0.74, h);
    g.closePath();
    g.fill();
  }

  /* ================================================ 座舱内饰（软包衬板） ===
   * 用在侧壁 / 顶棚 / 控制台 / 隔板等"从舱内看得到"的面上。
   * 关键词：低饱和军绿灰底 + 竖向软包棱线 + 铆钉 + 细腻颗粒。
   * 全部图案对图块边界对称（棱线落在 x=0 与 x=w 上、铆钉内缩），保证无缝。 */
  function drawCabin(g, w, h) {
    /* 【本轮重绘：去"木拼感"】
       旧版是"8 条竖向软包棱线 + 黄绿色调"，平铺 3×3 之后舱壁看起来像
       一排排木板条拼出来的。现改为**冷灰金属面板**：
         · 底色改为蓝灰（B 通道最高、G 次之、R 最低），是航电机柜的颜色语言；
         · 竖棱从 8 条锐利凸条降为 4 条很浅的凹陷缝，只做"面板分块"不做"板条"；
         · 加 2 条横向分缝，把每图块分成 2×2 四块蒙皮，缝边一亮一暗（铆接工艺）；
         · 细颗粒保留（避免塑料感），但幅度压低。 */
    const img = g.createImageData(w, h);
    const d = img.data;
    for (let y = 0; y < h; y++) {
      const v = y / h;
      for (let x = 0; x < w; x++) {
        const u = x / w;
        // 颗粒：低幅度可平铺噪声，避免平整到"塑料感"
        const grain = fbm(u, v, 3, 8, 557, 1.0) - 0.5;
        // 面板分块缝：4 条浅竖缝（凹陷，暗一半亮一半）+ 大尺度明暗
        const seamV = Math.pow(Math.abs(Math.cos(u * Math.PI * 4)), 24);
        const broad = fbm(u, v, 2, 2, 911, 1.0) - 0.5;

        const base = 36 + broad * 10 + grain * 10 - seamV * 7;
        const i = (y * w + x) * 4;
        d[i]     = base * 0.92;   // R 最低
        d[i + 1] = base * 0.99;   // G 居中
        d[i + 2] = base * 1.10;   // B 最高 → 冷灰
        d[i + 3] = 255;
      }
    }
    g.putImageData(img, 0, 0);

    // 横向分缝：把图块分成上下两块蒙皮（缝边一亮一暗，读作铆接搭边）
    g.strokeStyle = 'rgba(0,0,0,0.38)';
    g.lineWidth = 2;
    g.beginPath(); g.moveTo(0, h * 0.5); g.lineTo(w, h * 0.5); g.stroke();
    g.strokeStyle = 'rgba(255,255,255,0.06)';
    g.lineWidth = 1;
    g.beginPath(); g.moveTo(0, h * 0.5 + 2); g.lineTo(w, h * 0.5 + 2); g.stroke();

    // 铆钉两排（内缩，避免被图块边界裁切）
    g.fillStyle = 'rgba(0,0,0,0.36)';
    const cols = 16;
    for (let i = 0; i < cols; i++) {
      const px = (i + 0.5) * (w / cols);
      for (let r = 0; r < 2; r++) {
        const py = r === 0 ? h * 0.07 : h * 0.93;
        g.beginPath(); g.arc(px, py, 1.5, 0, TAU); g.fill();
        g.fillStyle = 'rgba(255,255,255,0.05)';
        g.beginPath(); g.arc(px, py - 1, 0.9, 0, TAU); g.fill();
        g.fillStyle = 'rgba(0,0,0,0.36)';
      }
    }

    // 几道磨损痕（留在图块内部，不碰边界）
    g.strokeStyle = 'rgba(255,255,255,0.035)';
    g.lineWidth = 1;
    for (let i = 0; i < 26; i++) {
      const x = 10 + Math.random() * (w - 20);
      const y = 10 + Math.random() * (h - 20);
      g.beginPath();
      g.moveTo(x, y);
      g.lineTo(x + U.rand(-26, 26), y + U.rand(-9, 9));
      g.stroke();
    }
  }

  /* ============================================================ 干扰弹 */
  /* 干扰弹必须是"画面里最亮的东西"：红外导引头是被强辐射源骗走的，
     所以视觉上也应该是一个过曝的亮点 + 放射状芒星，而不是一个橙子。 */
  function drawFlare(g, w, h) {
    const c = w / 2;
    const core = g.createRadialGradient(c, c, 0, c, c, c * 0.42);
    core.addColorStop(0.00, 'rgba(255,255,255,1)');
    core.addColorStop(0.30, 'rgba(255,250,232,0.95)');
    core.addColorStop(0.62, 'rgba(255,222,160,0.55)');
    core.addColorStop(1.00, 'rgba(255,190,110,0)');
    g.fillStyle = core;
    g.fillRect(0, 0, w, h);

    // 芒星：8 道渐细的光条
    g.globalCompositeOperation = 'lighter';
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * TAU;
      const len = c * (i % 2 === 0 ? 0.94 : 0.58);
      const grd = g.createLinearGradient(
        c, c, c + Math.cos(a) * len, c + Math.sin(a) * len
      );
      grd.addColorStop(0.00, 'rgba(255,255,246,0.95)');
      grd.addColorStop(0.45, 'rgba(255,232,180,0.38)');
      grd.addColorStop(1.00, 'rgba(255,200,120,0)');
      g.strokeStyle = grd;
      g.lineWidth = Math.max(1.2, w * 0.028);
      g.beginPath();
      g.moveTo(c, c);
      g.lineTo(c + Math.cos(a) * len, c + Math.sin(a) * len);
      g.stroke();
    }
    g.globalCompositeOperation = 'source-over';
  }

  /* ======================================================== 冲击波圆环 */
  function drawRing(g, w, h) {
    const c = w / 2;
    const grd = g.createRadialGradient(c, c, w * 0.20, c, c, w * 0.5);
    grd.addColorStop(0.00, 'rgba(255,255,255,0)');
    grd.addColorStop(0.62, 'rgba(255,238,206,0.20)');
    grd.addColorStop(0.86, 'rgba(255,236,196,0.85)');
    grd.addColorStop(0.95, 'rgba(255,206,140,0.42)');
    grd.addColorStop(1.00, 'rgba(255,190,120,0)');
    g.fillStyle = grd;
    g.beginPath(); g.arc(c, c, c, 0, TAU); g.fill();
  }

  /* ================================================ 机身蒙皮（金属板） */
  function drawHull(g, w, h) {
    g.fillStyle = '#4a5058';
    g.fillRect(0, 0, w, h);
    // 大块面板
    const cols = 4, rows = 4;
    const cw = w / cols, ch = h / rows;
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const k = 0.82 + Math.random() * 0.36;
        const r = Math.round(74 * k), gg = Math.round(80 * k), b = Math.round(88 * k);
        g.fillStyle = 'rgb(' + r + ',' + gg + ',' + b + ')';
        g.fillRect(x * cw + 1, y * ch + 1, cw - 2, ch - 2);
        // 面板内的高与阴影，制造立体感
        g.fillStyle = 'rgba(255,255,255,0.055)';
        g.fillRect(x * cw + 1, y * ch + 1, cw - 2, 1.5);
        g.fillStyle = 'rgba(0,0,0,0.22)';
        g.fillRect(x * cw + 1, y * ch + ch - 2.5, cw - 2, 1.5);
      }
    }
    // 铆钉
    g.fillStyle = 'rgba(0,0,0,0.28)';
    for (let y = 0; y <= rows; y++) {
      for (let x = 0; x < cols * 7; x++) {
        const px = (x / (cols * 7)) * w + 2;
        const py = y * ch;
        g.beginPath(); g.arc(px, py, 1.1, 0, TAU); g.fill();
      }
    }
    // 轻微划痕，避免过于平整
    g.strokeStyle = 'rgba(255,255,255,0.045)';
    g.lineWidth = 1;
    for (let i = 0; i < 40; i++) {
      const x = Math.random() * w, y = Math.random() * h;
      g.beginPath();
      g.moveTo(x, y);
      g.lineTo(x + U.rand(-38, 38), y + U.rand(-38, 38));
      g.stroke();
    }
  }

  /* ==================================================== 座舱仪表盘贴图 */
  function drawPanel(g, w, h) {
    // 底色比旧版提亮一档：贴图本身太黑时，整个仪表板在画面里就是一块黑洞，
    // 读不出任何仪表细节，"有内饰"和"没有内饰"看起来一样。
    const bg = g.createLinearGradient(0, 0, 0, h);
    bg.addColorStop(0, '#3b424a');
    bg.addColorStop(0.5, '#2c323a');
    bg.addColorStop(1, '#1d2229');
    g.fillStyle = bg;
    g.fillRect(0, 0, w, h);

    // 面板分格线
    g.strokeStyle = 'rgba(255,255,255,0.14)';
    g.lineWidth = 2;
    for (let i = 1; i < 6; i++) {
      g.beginPath();
      g.moveTo((w / 6) * i, 10);
      g.lineTo((w / 6) * i, h - 10);
      g.stroke();
    }

    // 中央多功能显示器（雷达屏）
    const cx = w * 0.5, cy = h * 0.55;
    const mw = w * 0.17, mh = h * 0.62;
    g.fillStyle = '#06180d';
    g.fillRect(cx - mw / 2, cy - mh / 2, mw, mh);
    g.strokeStyle = '#4a9c5f';
    g.lineWidth = 3;
    g.strokeRect(cx - mw / 2, cy - mh / 2, mw, mh);
    g.strokeStyle = 'rgba(120,255,170,0.75)';
    g.lineWidth = 1.5;
    for (let i = 1; i < 4; i++) {
      g.beginPath();
      g.arc(cx, cy, (mh / 2) * (i / 4), 0, TAU);
      g.stroke();
    }
    g.beginPath(); g.moveTo(cx, cy - mh / 2); g.lineTo(cx, cy + mh / 2); g.stroke();
    g.beginPath(); g.moveTo(cx - mw / 2, cy); g.lineTo(cx + mw / 2, cy); g.stroke();
    g.fillStyle = 'rgba(120,255,170,0.9)';
    g.font = 'bold ' + Math.round(h * 0.09) + 'px "Noto Sans SC", monospace';
    g.textAlign = 'center';
    g.fillText('RADAR', cx, cy - mh / 2 + h * 0.11);

    // 左右两侧的圆形仪表（空速 / 高度）
    function dial(dx, label, unit) {
      const r = h * 0.27;
      g.fillStyle = '#12161b';
      g.beginPath(); g.arc(dx, cy, r, 0, TAU); g.fill();
      g.strokeStyle = '#6d7883';
      g.lineWidth = 3;
      g.beginPath(); g.arc(dx, cy, r, 0, TAU); g.stroke();

      // 刻度
      for (let i = 0; i <= 20; i++) {
        const a = -Math.PI * 0.75 + (Math.PI * 1.5) * (i / 20);
        const inner = i % 5 === 0 ? r * 0.72 : r * 0.83;
        g.strokeStyle = i >= 15 ? '#e2563a' : '#c3ced9';
        g.lineWidth = i % 5 === 0 ? 3 : 1.5;
        g.beginPath();
        g.moveTo(dx + Math.cos(a) * inner, cy + Math.sin(a) * inner);
        g.lineTo(dx + Math.cos(a) * r * 0.94, cy + Math.sin(a) * r * 0.94);
        g.stroke();
      }
      // 指针
      g.strokeStyle = '#ffffff';
      g.lineWidth = 3;
      const na = -Math.PI * 0.75 + Math.PI * 1.5 * 0.34;
      g.beginPath();
      g.moveTo(dx, cy);
      g.lineTo(dx + Math.cos(na) * r * 0.72, cy + Math.sin(na) * r * 0.72);
      g.stroke();
      g.fillStyle = '#ffffff';
      g.beginPath(); g.arc(dx, cy, 3.4, 0, TAU); g.fill();

      g.fillStyle = '#dae3ec';
      g.font = 'bold ' + Math.round(h * 0.075) + 'px "Noto Sans SC", monospace';
      g.textAlign = 'center';
      g.fillText(label, dx, cy + r * 1.36);
      g.fillStyle = '#98a4b1';
      g.font = Math.round(h * 0.06) + 'px "Noto Sans SC", monospace';
      g.fillText(unit, dx, cy + r * 1.36 + h * 0.08);
    }
    dial(w * 0.17, 'SPEED', 'KM/H');
    dial(w * 0.83, 'ALT', 'M x100');

    // 顶部告警灯条
    const lamps = ['MASTER', 'GUN', 'MSL', 'FUEL', 'HYD'];
    for (let i = 0; i < lamps.length; i++) {
      const lx = w * 0.16 + (w * 0.68) * (i / (lamps.length - 1));
      const ly = h * 0.11;
      g.fillStyle = i === 0 ? '#8a2a1c' : '#3b434c';
      g.fillRect(lx - w * 0.032, ly - h * 0.05, w * 0.064, h * 0.10);
      g.strokeStyle = '#59636d';
      g.lineWidth = 1.5;
      g.strokeRect(lx - w * 0.032, ly - h * 0.05, w * 0.064, h * 0.10);
      g.fillStyle = i === 0 ? '#ff9b7c' : '#98a4b1';
      g.font = 'bold ' + Math.round(h * 0.055) + 'px "Noto Sans SC", monospace';
      g.textAlign = 'center';
      g.fillText(lamps[i], lx, ly + h * 0.022);
    }
  }

  /* 开关板（左右控制台 / 仪表板两侧的开关盒）
     旧版这几块小方盒直接复用了 drawPanel（整块仪表板贴图），
     于是 0.28×0.52 的小板上被压进了"S 形罗盘 + 雷达屏 + 告警灯"的缩略图，
     看起来像把一块仪表盘贴歪了 —— 与"这是开关板"的读法完全不符。
     真正的座舱开关板只有三样东西：成排的拨动开关、两三个旋钮、铭牌。
     贴图必须按"元素尺度"设计：小板子只放得下 3~4 行开关，
     画得越满，缩放后越糊成一团纹理噪声。 */
  function drawSwitchPanel(g, w, h) {
    const bg = g.createLinearGradient(0, 0, 0, h);
    bg.addColorStop(0, '#414951');
    bg.addColorStop(0.45, '#2a3037');
    bg.addColorStop(1, '#191e24');
    g.fillStyle = bg;
    g.fillRect(0, 0, w, h);

    // 边缘倒角（一条亮、一条暗，读出"有厚度的金属板"）
    g.strokeStyle = 'rgba(255,255,255,0.14)';
    g.lineWidth = 3;
    g.strokeRect(3, 3, w - 6, h - 6);
    g.strokeStyle = 'rgba(0,0,0,0.55)';
    g.lineWidth = 2;
    g.strokeRect(7, 7, w - 14, h - 14);

    // 面板分隔线：横向三条，把板子切成四段
    g.strokeStyle = 'rgba(255,255,255,0.09)';
    g.lineWidth = 2;
    for (let i = 1; i < 4; i++) {
      g.beginPath();
      g.moveTo(10, (h / 4) * i);
      g.lineTo(w - 10, (h / 4) * i);
      g.stroke();
    }

    // 每段：左侧两枚拨动开关 + 右侧一枚指示灯
    const rows = 4;
    for (let r = 0; r < rows; r++) {
      const cy = (r + 0.5) * (h / rows);
      for (let k = 0; k < 2; k++) {
        const cx = w * 0.26 + k * w * 0.24;
        // 开关基座
        g.fillStyle = '#11151a';
        g.fillRect(cx - w * 0.045, cy - h * 0.055, w * 0.09, h * 0.11);
        g.strokeStyle = '#5c666f';
        g.lineWidth = 2;
        g.strokeRect(cx - w * 0.045, cy - h * 0.055, w * 0.09, h * 0.11);
        // 拨杆（交替朝上/朝下，读起来像"有人在操作"）
        const up = ((r + k) % 2 === 0);
        g.strokeStyle = '#cfd8e2';
        g.lineWidth = 5;
        g.lineCap = 'round';
        g.beginPath();
        g.moveTo(cx, cy + (up ? h * 0.03 : -h * 0.03));
        g.lineTo(cx, cy + (up ? -h * 0.055 : h * 0.055));
        g.stroke();
        g.lineCap = 'butt';
      }
      // 指示灯
      const lx = w * 0.80;
      const lit = (r % 3 === 0);
      g.fillStyle = lit ? '#7ee08a' : '#2b323a';
      g.beginPath(); g.arc(lx, cy, w * 0.032, 0, TAU); g.fill();
      g.strokeStyle = '#4e5860';
      g.lineWidth = 2;
      g.beginPath(); g.arc(lx, cy, w * 0.032, 0, TAU); g.stroke();
      // 铭牌短线（不写可辨识的字：这种尺度上任何文字都会糊掉）
      g.fillStyle = 'rgba(200,212,222,0.30)';
      g.fillRect(w * 0.58, cy - h * 0.012, w * 0.14, h * 0.024);
    }

    // 四角螺钉
    g.fillStyle = 'rgba(0,0,0,0.5)';
    const sk = w * 0.028;
    const pts = [[sk, sk], [w - sk, sk], [sk, h - sk], [w - sk, h - sk]];
    for (let i = 0; i < pts.length; i++) {
      g.beginPath(); g.arc(pts[i][0], pts[i][1], w * 0.022, 0, TAU); g.fill();
    }
  }

  /* ================================================================ API */
  AC.TX = {

    sea()      { return gen('sea', 256, 256, drawSea, { repeat: true }); },
    seaNormal() { return gen('seaN', 256, 256, drawSeaNormal, { repeat: true, srgb: false }); },
    landTex()  { return gen('land', 256, 256, drawLand, { repeat: true }); },
    cloud()    { return gen('cloud', 256, 256, drawCloud, {}); },
    /* 写实积云贴图：33 轮起被**极致档的积云贴片**实际使用（见 05-world.js
       `_buildClouds` 的 ultraTex 分支）。精致/流畅仍是上面那张软边雾斑。
       不进 preload —— 谁调用谁生成。 */
    cloudReal() { return gen('cloudR', 256, 256, drawCloudReal, {}); },
    /* 粒子云的单片绒球（极致档）：接近各向同性的软边白斑。
       不进 preload —— 谁调用谁生成。 */
    cloudPuff() { return gen('cloudP', 256, 256, drawCloudPuff, {}); },
    cloudPuffRadial() { return gen('cloudPR', 128, 128, drawCloudPuffRadial, {}); },
    /* 云影：铺在海面的柔边暗斑（只给 alpha，颜色由材质给） */
    cloudShadow() { return gen('cloudSh', 256, 256, drawCloudShadow, {}); },
    /* 高空云层的密度图：必须 repeat（超大水平面片 + 高平铺） */
    cloudDeck() { return gen('cloudDeck', 512, 512, drawCloudDeck, { repeat: true }); },
    spark()    { return gen('spark', 64, 64, drawSpark, { srgb: false }); },
    smoke()    { return gen('smoke', 128, 128, drawSmoke, { srgb: false }); },
    flame()    { return gen('flame', 64, 128, drawFlame, {}); },
    ring()     { return gen('ring', 128, 128, drawRing, {}); },
    flare()    { return gen('flare', 128, 128, drawFlare, { srgb: false }); },
    hull()     { return gen('hull', 256, 256, drawHull, { repeat: true }); },
    cabin()    { return gen('cabin', 256, 256, drawCabin, { repeat: true }); },
    panel()    { return gen('panel', 1024, 256, drawPanel, {}); },
    swpanel()  { return gen('swpanel', 256, 256, drawSwitchPanel, {}); },

    /* 生成一个可独立设置 repeat 的副本（避免共享纹理被改坏） */
    cloneRepeat(src, rx, ry) {
      const t = src.clone();
      t.needsUpdate = true;
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.repeat.set(rx, ry);
      t.anisotropy = src.anisotropy;
      return t;
    },

    /* 预热：加载阶段一次性生成，避免游戏中卡顿 */
    preload() {
      this.sea(); this.landTex(); this.cloud(); this.spark();
      this.smoke(); this.flame(); this.ring(); this.hull(); this.cabin();
      this.panel(); this.flare(); this.swpanel();
    }
  };

})(window.AC = window.AC || {});
