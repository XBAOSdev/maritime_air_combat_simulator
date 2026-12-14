/* ============================================================================
 * 16-trails.js —— 航迹云（凝结尾迹）
 *
 * 【是什么】
 *   游戏中所有飞机（玩家/友军/敌军）与导弹飞过都会留下一条长长的航迹云。
 *   每个航迹节是一段**等半径圆管**（CylinderGeometry，12 棱、带端盖），
 *   且节 = 相邻两个采样点的连线段（spawnSeg），首尾天然相接，
 *   连起来就是一条跟随真实航迹的连续云带，转弯也不脱节。
 *   ⚠ 端盖是**必需的**，理由见 init() 里的注释：壁面法线纯径向，
 *     正沿轴看（视线落在管内）时整根管全是背面，会被剔除到一像素不剩。
 *
 * 【为什么不用八面体 —— 这是"肉眼可见多边形"的根因】
 *   旧版用 OctahedronGeometry(1, 0) 沿长轴拉伸。八面体顶点是
 *   (0,0,±1) / (±1,0,0) / (0,±1,0)，按 (cross, cross, len) 缩放后
 *   沿轴半径 r(z) = cross × (1 − |z|/(len/2)) —— **两端归零**。
 *   一节 57m 长只有 8.4m 粗，锥度段就有 28.5m，而 segOverlap 只 2m，
 *   远补不上 ⇒ 每 55m 收缩成一个针尖，远看就是一串竹节。
 *   ⚠ 加大 overlap 治不了：菱形半径对 |z| 是线性的且端点为 0，
 *     就算重叠到 len = 2×step，接缝处两个菱形的贡献仍然都是 0。
 *     数学上无解，只能换"等半径中段"的截面。
 *   ⚠ 外层按 (cross, cross, len) 缩放 ⇒ 几何必须是局部半径 1、
 *     长 2（z ∈ [−1,1]）；且圆柱默认长轴是 Y，**必须 rotateX(π/2)**
 *     把长轴挪到 Z（spawn 里假设长轴在 +Z）。
 *
 * 【为什么自己写材质 —— 软的边缘】
 *   八面体/圆柱表面上的每个片元都落在几何边界上（截面半径恒为 1），
 *   所以"按到轴心的半径柔化 alpha"是无效的（所有片元的半径都是 1）。
 *   真正能用的是**视线穿过圆管的弦长**：侧面看时管中心最厚、贴轮廓处
 *   厚度 → 0，于是边缘自然柔化，棱线也不再可见。
 *     弦长 ∝ √(1 − b²)，b = 视线到轴心的垂距；代入 b = |p × d̂|
 *     （p 为单位截面坐标）得 √(1−b²) = |p·d̂|，而
 *     |p·d̂| = |dot(N, V)| / sin(轴与视线的夹角)。
 *   ⇒ side = |dot(N,V)| / dl，dl = 视线在截面内的分量长度。
 *   ⚠ 沿轴方向看时 dl → 0（视线没有截面分量），此时是"看进管子里"，
 *     弦长应该取满 —— 用 smoothstep 在 dl 小时回退到 1。
 *
 * 【性能设计 —— 为什么用 InstancedMesh】
 *   · 一个 InstancedMesh + 一个 ShaderMaterial = 整条航迹系统 1 次 draw call；
 *   · 节点来自固定容量对象池（CFG.trail.cap），运行期零 new、零 GC；
 *   · 静止节（未进入渐隐段）每帧只做一次比较，不重算矩阵；
 *   · 每帧只额外写 cap 个 float（aAge 归一化寿命），比重算矩阵便宜得多；
 *   · 不受光照（省光照计算），开雾让远处节自然融入天色。
 *
 * 【拟真：扩散与衰减】
 *   aAge（0→1 的归一化寿命）送进着色器做三件事：
 *     · 截面随寿命放大（1 + aAge × grow）—— 真尾迹被风撕开越来越宽；
 *     · 不透明度随寿命下降（→ ageOpacity）—— 越老旧越淡。
 *   这两项叠起来，"刚拉出来的一股细而亮的白线"与"远处一条散开的旧云带"
 *   就有了区别，是一眼看出"凝结尾迹"而不是"白棍"的关键。
 *
 * 【清除机制 —— 绝不瞬消】
 *   · 每节寿命 CFG.trail.life 秒，最后 fade 秒内按 smoothstep 平滑缩小到 0；
 *   · 池满时循环回收"最旧"的节 —— 回收发生在战况最激烈、节点最多的时候，
 *     且被回收的都是生成时间最早、往往已经飘在远方的节，
 *     视觉上表现为"航迹后段先散"，比全局缩短寿命更自然。
 *
 * 【低空不出 / 尾部留空】
 *   这两条是运行期规则，在 12-game.js 的 _updateTrails 里判（见那里的注释）：
 *   低于 CFG.trail.minAlt 不生成；采样点延迟 startDelay 秒才发布。
 * ========================================================================== */
(function (AC) {
  'use strict';

  var CFG = AC.CFG;
  var THREE = window.THREE;

  /* 复用的临时对象（模块级，避免每帧/每节点 new） */
  var _v = null, _q = null, _Z = null;

  /* ======================================================== 航迹云着色器
     【为什么需要视图相关项】
       圆管表面上的每个片元都落在几何边界上，按"到轴心的半径"算柔化是无效的
       （所有片元的截面半径都是 1）。可用的量是**视线穿过管子的弦长**，
       它正比于 |dot(N, V)| / dl：
         · 侧面看：管心最厚（N ∥ V）、贴轮廓厚度 → 0 ⇒ 边缘自然柔化；
         · 沿轴看：dl → 0，此时是看进管内，弦长取满 ⇒ 回退到"整管厚度"。
       两项配合后，长边消失、端面消失、棱线消失，只剩一团边缘发虚的白雾。

     需要 three 注入的：normalMatrix / modelViewMatrix / projectionMatrix /
     instanceMatrix（InstancedMesh 自动带 USE_INSTANCING）。 */
  var TRAIL_VERT = [
    '#include <common>',
    '#include <fog_pars_vertex>',
    'attribute float aAge;',            // 归一化寿命 0→1（每帧由 CPU 写入）
    'attribute float aGrow;',           // 出生生长因子 0→1（同上）
    'uniform float uGrow;',
    'uniform float uOv;',               // 纵向淡出长度 = CFG.trail.segOverlap
    'varying vec3 vN;',                 // 视图空间法线
    'varying vec3 vV;',                 // 视图空间"指向相机"的方向
    'varying vec3 vAxis;',              // 视图空间的管轴方向
    'varying float vAge;',
    'varying float vGrow;',             // 出生生长因子，送片元做"从后往前长出来"
    'varying float vZ;',                // 局部轴向坐标 −1→1（端点）
    'varying float vEkS;',              // 每实例常量：len / (2·segOverlap)
    'void main() {',
    '  vAge = aAge;',
    '  vGrow = aGrow;',
    '  #include <beginnormal_vertex>',
    '  #include <defaultnormal_vertex>',
    '  vN = transformedNormal;',
    '  /* 纵向淡出因子：0 = 正在端面上，1 = 已深入 uOv 米。',
    '     len = 实例矩阵 Z 列的长度（外层按 (cross, cross, len) 缩放）；',
    '     局部 z∈[−1,1] ⇒ 到本端端面的实际距离 = (1−|z|)·len/2。',
    '     ⚠ 淡化长度**必须等于 segOverlap**：相邻两节在重叠区里',
    '       一节的"末端距离"与另一节的"首端距离"之和恰好是 segOverlap ⇒',
    '       两条 ramp 互补（和恒为 1）⇒ 重叠区不再叠出双倍 alpha。',
    '       这就是"每 55m 亮一下"的根因（1−(1−0.46)² = 0.71 vs 0.46）。',
    '     ⚠⚠ 这里只能送**线性的 z**，ramp 必须到片元里再算：',
    '       圆柱只有 1 个高度段 ⇒ 所有顶点都在 z=±1 上，在顶点里算 ramp',
    '       会得到"每个顶点都是 0、插值完全是 0"，整条航迹直接淡没。',
    '     端盖片元 |z|=1 ⇒ ramp=0，由片元里按法线认出来豁免。 */',
    '  float iLen = length(instanceMatrix[2].xyz);',
    '  vZ = position.z;',
    '  vEkS = iLen / (2.0 * max(uOv, 0.001));',
    '  #include <begin_vertex>',
    '  /* 寿命扩散：越旧越宽（真尾迹被风撕开）。在局部坐标里做，',
    '     后面 instanceMatrix 的 (cross, cross) 缩放会把它一起放大。 */',
    '  transformed.xy *= (1.0 + aAge * uGrow);',
    '  #include <project_vertex>',
    '  vV = -mvPosition.xyz;',
    '  /* 管轴 = 局部 +Z，取实例矩阵第三列（w=0 不带平移）再进视图空间 */',
    '  vAxis = normalize((modelViewMatrix * instanceMatrix',
    '                     * vec4(0.0, 0.0, 1.0, 0.0)).xyz);',
    '  #include <fog_vertex>',
    '}'
  ].join('\n');

  var TRAIL_FRAG = [
    '#include <common>',
    '#include <fog_pars_fragment>',
    'uniform vec3 uColor;',
    'uniform float uOpacity;',
    'uniform float uSoft;',
    'uniform float uAgeOp;',
    'uniform float uGw;',               // 生长前沿软边宽度（局部 z 单位）
    'uniform float uCapD0;',            // 端盖显形判据：垂距下界 m
    'uniform float uCapD1;',            // 端盖完全消失的垂距 m
    'varying vec3 vN;',
    'varying vec3 vV;',
    'varying vec3 vAxis;',
    'varying float vAge;',
    'varying float vGrow;',
    'varying float vZ;',
    'varying float vEkS;',
    'void main() {',
    '  vec3 N = normalize(vN);',
    '  vec3 V = normalize(vV);',
    '  /* 视线在截面内的分量长度：1 = 侧面看，0 = 正沿轴看 */',
    '  float av = dot(V, vAxis);',
    '  float dl = sqrt(max(0.0, 1.0 - av * av));',
    '  /* 弦长代理：|dot(N,V)| = dl × |p·d̂| */',
    '  float side = clamp(abs(dot(N, V)) / max(dl, 0.05), 0.0, 1.0);',
    '  /* 越接近正沿轴看，越应当按"整管厚度"算 */',
    '  float a = mix(side, 1.0, smoothstep(0.30, 0.08, dl));',
    '  a = pow(a, uSoft);',
    '  /* 纵向淡出：与邻节互补，重叠区只算一层（见顶点着色器注释）。',
    '     端盖只在**真的在往管子里看**时才显形：',
    '       相机到管轴线的垂距 = |vV × vAxis|（vV 是"片元→相机"，',
    '       vAxis 是单位管轴 ⇒ 叉积模长就是点到轴线的距离）。',
    '       这个量正好就是"视线落在管内"的判据：垂距 < 半径 ⇒ 整根管',
    '       全是背面、会被剔除掉，只有端盖能补上；垂距远大于半径 ⇒ 侧面看，',
    '       端盖此时是贴着管身的一片薄片、纯属多叠一层 alpha（实测把',
    '       沿带亮度的起伏从 7.7% 抬到 17.2%），必须压掉。 */',
    '  float cap = smoothstep(0.70, 0.95, abs(dot(N, vAxis)));',
    '  float impact = length(cross(vV, vAxis));',
    '  float bore = 1.0 - smoothstep(uCapD0, uCapD1, impact);',
    '  float ramp = smoothstep(0.0, 1.0, clamp((1.0 - abs(vZ)) * vEkS, 0.0, 1.0));',
    '  a *= mix(ramp, 1.0, cap * bore);',
    '  /* 出生生长（淡入）：新段从"上一段的末端"朝飞机方向长出来。',
    '     spawn 里 _v = p2 − p1 ⇒ 局部 z=−1 端是**较老**的采样点、',
    '     z=+1 端是**较新**的（靠近飞机）。要让云带连续，新段必须',
    '     从 z=−1 接上前一段 ⇒ 可见区 vZ < head，head 由 −1 走到 +1。',
    '     ⚠⚠ 方向写反（从 z=+1 长向 −1）会在**每两段之间撕出一条空缝**：',
    '        上一段已长满，新段却从远端开始出，中段没人补。',
    '     uGw 是前沿的软边宽度（局部 z），让云像"凝结出来"而不是',
    '     推着一条硬边往前顶。',
    '     ⚠⚠ head 的行程两端各多留一个 uGw（−1+uGw → +1+uGw）：',
    '        写成 head = −1+2g 时两个端点处的 smoothstep 恰好落在**中点**，',
    '        端点值恒为 0.5 ⇒ 端盖（侧视时投影为 0、只有**正沿轴看**才是',
    '        唯一可见面）会被砍掉一半，轴向补洞变淡。 */',
    '  float head = -1.0 + uGw + 2.0 * clamp(vGrow, 0.0, 1.0);',
    '  a *= 1.0 - smoothstep(head - uGw, head + uGw, vZ);',
    '  /* 拟真：越老旧越淡 */',
    '  a *= mix(1.0, uAgeOp, clamp(vAge, 0.0, 1.0));',
    '  gl_FragColor = vec4(uColor, uOpacity * a);',
    '  #include <tonemapping_fragment>',
    '  #include <encodings_fragment>',
    '  #include <fog_fragment>',
    '}'
  ].join('\n');

  var Trails = {
    ready: false,
    _off: false,              // 航迹云被设置关闭（不再生成/更新/显示）

    _mesh: null,
    _cap: 0,
    _head: 0,                 // 下一个写入的池槽位（环形）
    _dummy: null,
    _aAge: null,              // 每节归一化寿命的 InstancedBufferAttribute

    /* 池状态（TypedArray，容量 cap） */
    _age: null, _life: null,
    _grow: null, _growT: null,               // 出生生长因子 / 生长时长 s
    _px: null, _py: null, _pz: null,        // 节中点位置
    _qx: null, _qy: null, _qz: null, _qw: null, // 节朝向（+Z 对齐航向）
    _cross: null, _len: null,               // 截面尺寸 / 航向长度
    _ax: null, _ay: null, _az: null,        // 端点 A（近端）
    _bx: null, _by: null, _bz: null,        // 端点 B（远端）—— 近镜头渐隐按两端点算
    _own: null,                             // 归属标记：1 = 玩家自己（用更激进的近镜头渐隐）

    /* 相机位置缓存（update 每帧写入，spawn 出生预缩放时读取） */
    _camOK: false, _camX: 0, _camY: 0, _camZ: 0,

    /* -------------------------------------------------- 近镜头渐隐系数 */
    /* 「点到线段」完整最近距离（投影夹取）→ 渐隐系数：
       玩家自己的节用 playerNearFade（160m 内 0），其余用 nearFade（26m 内 0）。
       update 与 spawn 共用，保证任何时刻（含出生那一帧）近镜头的节都不全尺寸。 */
    _nearK(ax, ay, az, bx, by, bz, cross, own) {
      var C = CFG.trail;
      var nf = own && C.playerNearFade ? C.playerNearFade : C.nearFade;
      var nf0 = nf ? nf[0] : 0, nf1 = nf ? nf[1] : 0;
      if (!(nf1 > nf0)) return 1;
      var abx = bx - ax, aby = by - ay, abz = bz - az;
      var apx = this._camX - ax, apy = this._camY - ay, apz = this._camZ - az;
      var ab2 = abx * abx + aby * aby + abz * abz;
      var t = ab2 > 1e-6
        ? (apx * abx + apy * aby + apz * abz) / ab2   // 投影参数，夹取到 [0,1]
        : 0;
      if (t < 0) t = 0; else if (t > 1) t = 1;
      var qx = apx - t * abx, qy = apy - t * aby, qz = apz - t * abz;
      var dist = Math.sqrt(qx * qx + qy * qy + qz * qz);
      dist -= cross * 0.5;                    // 扣掉节自身半径
      if (dist <= nf0) return 0;
      if (dist >= nf1) return 1;
      var k = (dist - nf0) / (nf1 - nf0);
      return k * k * (3 - 2 * k);             // smoothstep
    },

    /* ------------------------------------------------------------ 初始化 */
    init(scene) {
      if (this.ready || !THREE || !scene) return;
      this._scene = scene;
      var C = CFG.trail;
      if (!C || !C.cap) return;
      this._applyQuality();                  // 解析档位 → 运行时字段（含 cap）

      var cap = this._cap = C.cap;

      /* 等半径截面圆管（12 棱、**带端盖**）。局部半径 1、长 2（z ∈ [−1,1]），
         因为外层是按 (cross, cross, len) 缩放的。

         ⚠ 端盖不是装饰，是**正沿轴看时的唯一可见面**（dbg-trail-occl.js 量出来的）：
         壁面法线是纯径向的。设眼位偏轴 up、管半径 r，则
             dot(N, V) = −(up·sinθ + r)
         只有 up·sinθ < −r 才成立才是正面。**当视线落在管内（up < r）时
         这个不等式无解 —— 整根管的壁面全是背面，被背面剔除掉，一个像素都不剩。**
         实测门槛与理论一致：偏轴 2.45°(=3.0m < r) 全灭、6.52°(=8.0m > r) 正常。
         加上端盖后，近端盖法线沿 −轴、正对眼位，恰好补上这个洞；
         而侧视时端盖与视线共面（投影面积恒为 0，光栅化不出三角形），
         所以**侧视观感与无端盖完全一致**，不会每 55m 叠一条亮边。
         棱数 8 → 12：正沿轴看时看到的是这个端盖多边形，8 棱太方。 */
      var geo = new THREE.CylinderGeometry(1, 1, 2, 12, 1, false);
      geo.rotateX(Math.PI / 2);          // ⚠ 圆柱默认长轴是 Y，必须挪到 Z

      /* 每节归一化寿命。走 InstancedBufferAttribute 而不是 CPU 重写矩阵：
         每帧只写 cap 个 float，比重算 cap 个矩阵便宜一个量级。 */
      var ages = new THREE.InstancedBufferAttribute(new Float32Array(cap), 1);
      ages.setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute('aAge', ages);
      this._aAge = ages;

      /* 出生生长因子。和 aAge 一样走 InstancedBufferAttribute：
         每帧只多写 cap 个 float，就能让"整段突现"变成"云从机身后方涌出"，
         这是"一顿一顿"的解法（段是等间隔整段生成的，不加这个就是
         每 planeInterval 秒啪地长出一整段 55m 的云）。 */
      var grows = new THREE.InstancedBufferAttribute(new Float32Array(cap), 1);
      grows.setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute('aGrow', grows);
      this._aGrow = grows;

      var mat = new THREE.ShaderMaterial({
        uniforms: THREE.UniformsUtils.merge([
          THREE.UniformsLib.fog,
          {
            uColor:   { value: new THREE.Color(C.color) },
            uOpacity: { value: C.opacity },
            uSoft:    { value: C.soft },
            uGrow:    { value: C.grow },
            uOv:      { value: C.segOverlap },
            uCapD0:   { value: (C.planeCross || 4.2) * 0.70 },
            uCapD1:   { value: (C.planeCross || 4.2) * 1.55 },
            uAgeOp:   { value: C.ageOpacity },
            uGw:      { value: C.growSoft != null ? C.growSoft : 0.16 }
          }
        ]),
        vertexShader: TRAIL_VERT,
        fragmentShader: TRAIL_FRAG,
        transparent: true,
        depthWrite: false,     // 半透明白雾：不写深度，避免与云/烟互相裁切
        fog: true              // 需要三维给 ShaderMaterial 灌 fogColor/fogNear/fogFar
      });
      var mesh = this._mesh = new THREE.InstancedMesh(geo, mat, cap);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.frustumCulled = false;   // 实例遍布全图，包围球剔除没有意义
      mesh.renderOrder = 1;

      this._dummy = new THREE.Object3D();
      this._age = new Float32Array(cap);
      this._life = new Float32Array(cap);
      this._grow = new Float32Array(cap);
      this._growT = new Float32Array(cap);
      this._px = new Float32Array(cap); this._py = new Float32Array(cap);
      this._pz = new Float32Array(cap);
      this._qx = new Float32Array(cap); this._qy = new Float32Array(cap);
      this._qz = new Float32Array(cap); this._qw = new Float32Array(cap);
      this._cross = new Float32Array(cap);
      this._len = new Float32Array(cap);
      this._ax = new Float32Array(cap); this._ay = new Float32Array(cap);
      this._az = new Float32Array(cap);
      this._bx = new Float32Array(cap); this._by = new Float32Array(cap);
      this._bz = new Float32Array(cap);
      this._own = new Uint8Array(cap);
      this._hidden = new Uint8Array(cap);      // 该槽位当前是否处于零缩放隐藏态

      /* 所有槽位出生即"死"：age=life 且矩阵缩放 0 */
      var d = this._dummy;
      d.position.set(0, -99999, 0);
      d.quaternion.identity();
      d.scale.set(0, 0, 0);
      d.updateMatrix();
      for (var i = 0; i < cap; i++) {
        this._age[i] = 1; this._life[i] = 1;
        this._grow[i] = 1; this._growT[i] = 1;
        grows.array[i] = 1;
        mesh.setMatrixAt(i, d.matrix);
      }
      mesh.instanceMatrix.needsUpdate = true;

      _v = new THREE.Vector3();
      _q = new THREE.Quaternion();
      _Z = new THREE.Vector3(0, 0, 1);

      scene.add(mesh);
      mesh.visible = !this._off;
      this.ready = true;
    },

    /* -------------------------------------------------------------- 生成 */
    /* px/py/pz   节中点世界坐标；
       dx/dy/dz   航向单位向量（决定节的拉伸方向）；
       cross      截面尺寸 m；len 航向长度 m；life 寿命 s（0 = 用 CFG 默认）；
       ax..bz     节两端点世界坐标（可选，近镜头渐隐按端点距离算；
                  省略时退化为按中点算）；
       own        归属：true = 玩家自己（近镜头用 playerNearFade 更激进隐藏）；
       spanT      出生生长时长 s（一般传该发射体的采样间隔——
                  这样生长前沿的空间速度恰好等于飞行速度，
                  "云从机身后面流出来"看上去完全连续）。省略用 CFG.trail.growTime。
       注意：出生矩阵就按当前相机距离预缩放 —— update 在生成之前跑，
       若不预缩放，近镜头的新节（如自己导弹发射瞬间的尾烟）会有
       一帧全尺寸闪现在座舱上。 */
    spawn(px, py, pz, dx, dy, dz, cross, len, life,
          ax, ay, az, bx, by, bz, own, spanT) {
      if (!this.ready || this._off) return;
      var C = CFG.trail;
      var i = this._head;
      this._head = (this._head + 1) % this._cap;   // 池满即回收最旧节点

      _v.set(dx, dy, dz);
      if (_v.lengthSq() < 1e-8) _v.set(0, 0, -1); else _v.normalize();
      _q.setFromUnitVectors(_Z, _v);               // 八面体长轴取 +Z

      this._px[i] = px; this._py[i] = py; this._pz[i] = pz;
      this._qx[i] = _q.x; this._qy[i] = _q.y; this._qz[i] = _q.z; this._qw[i] = _q.w;
      this._cross[i] = cross;
      this._len[i] = len;
      this._life[i] = life > 0 ? life : C.life;
      this._age[i] = 0;
      /* 生长时长：优先用调用方给的采样间隔；growTime<=0 是给取证脚本的
         开关 —— 表示"关掉生长"，新节出生即满（否则手工 spawnSeg 的
         定妆/量测脚本会整条航迹都不可见，因为它们不跑 update）。 */
      var sp = (spanT != null && spanT > 0) ? spanT : (C.growTime || 0);
      this._grow[i] = sp > 0 ? 0 : 1;
      this._growT[i] = sp > 0 ? sp : 1;
      if (ax === undefined) { ax = px; ay = py; az = pz; bx = px; by = py; bz = pz; }
      this._ax[i] = ax; this._ay[i] = ay; this._az[i] = az;
      this._bx[i] = bx; this._by[i] = by; this._bz[i] = bz;
      this._own[i] = own ? 1 : 0;

      /* 出生时的近镜头渐隐系数（相机位置由上一帧 update 记录）。
         槽位是复用的：出生矩阵带 k0 缩放写入，隐藏态标记同步归位。 */
      var k0 = this._camOK ? this._nearK(ax, ay, az, bx, by, bz, cross, !!own) : 1;
      this._hidden[i] = k0 <= 0 ? 1 : 0;

      var d = this._dummy;
      d.position.set(px, py, pz);
      d.quaternion.set(_q.x, _q.y, _q.z, _q.w);
      d.scale.set(cross * k0, cross * k0, Math.max(0.01, (len * k0)));
      d.updateMatrix();
      this._mesh.setMatrixAt(i, d.matrix);
      this._mesh.instanceMatrix.needsUpdate = true;
      if (this._aAge) { this._aAge.array[i] = 0; this._aAge.needsUpdate = true; }
      /* ⚠ 必须写 _grow[i] 而不是硬编码 0：关生长时 _grow[i] 是 1，
         写死 0 会让着色器读到 0 ⇒ 手工 spawnSeg 的取证脚本整条航迹不可见。 */
      if (this._aGrow) { this._aGrow.array[i] = this._grow[i]; this._aGrow.needsUpdate = true; }
    },

    /* ---------------------------------------------------- 生成（连续段） */
    /* px/py/pz1 → px/py/pz2 为相邻两个采样点，节就是这段连线本身：
       中点定位、沿连线方向拉伸、两端各伸出 segOverlap/2 保证接头重叠。
       转弯/变速时天然跟随实际航迹，节与节永远首尾相接不脱节。
       own: true = 玩家自己的航迹。
       spanT: 出生生长时长 s，见 spawn 的同名参数。
       返回 false 表示两点太近不值得画（调用方保留采样点即可）。 */
    spawnSeg(x1, y1, z1, x2, y2, z2, cross, life, own, spanT) {
      var dx = x2 - x1, dy = y2 - y1, dz = z2 - z1;
      var d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < 0.25) return false;                 // < 0.5m：原地，不画
      var C = CFG.trail;
      var d = Math.sqrt(d2);
      this.spawn((x1 + x2) * 0.5, (y1 + y2) * 0.5, (z1 + z2) * 0.5,
        dx / d, dy / d, dz / d,
        cross, d + C.segOverlap, life,
        x1, y1, z1, x2, y2, z2, own, spanT);
      return true;
    },

    /* 关闭航迹云：不再生成/更新，整池隐藏（换回其它档位即恢复） */
    isOff() { return !!this._off; },

    /* ------------------------------------------------------ 画质档位 */
    /* q: 'auto' | 'off' | 'basic' | 'fine' | 'ultra'。
       auto 全设备统一解析为 fine（精细）—— 细密航迹大部分设备扛得住，
       且任何档位都不默认 ultra。legacy 旧档名在下方统一迁移。
       采样间隔/寿命/截面每帧读 CFG，改完立即生效；
       池容量变化需要重建 InstancedMesh（换档瞬间旧航迹清空，一帧完成）。 */
    setQuality(q) {
      this._wantQuality = q || 'auto';
      /* 关闭档：整池隐藏、不再生成/更新；容量保持不变以免无谓重建 */
      if (this._wantQuality === 'off') {
        this._off = true;
        if (this._mesh) this._mesh.visible = false;
        return;
      }
      this._off = false;
      if (this._mesh) this._mesh.visible = true;
      if (!this.ready) return;               // 未初始化：init 时会再应用
      var oldCap = CFG.trail.cap;
      this._applyQuality();
      if (CFG.trail.cap !== oldCap) this._rebuild();
    },

    _applyQuality() {
      var C = CFG.trail;
      var q = this._wantQuality || C.defaultQuality || 'auto';
      if (q === 'auto') {
        /* 【第 118 轮】auto 也解析到极致（用户：默认就用极致） */
        q = 'ultra';
      }
      /* 旧三档（low/medium/high）→ 新基础档：老玩家的本地设置平滑迁移 */
      if (q === 'low' || q === 'medium' || q === 'high') q = 'basic';
      if (!C.presets || !C.presets[q]) q = 'basic';
      this._quality = q;
      var P = C.presets[q];
      var keys = ['planeInterval', 'missileInterval', 'planeCross',
                  'missileCross', 'segOverlap', 'life', 'fade', 'cap'];
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        if (P[k] != null) C[k] = P[k];
      }
      /* 纵向淡出长度必须跟着档位的 segOverlap 走；端盖显形阈值跟着截面走
         （init 之前这里没有材质，所以要先判存在；换档时材质已经在了）。 */
      if (this._mesh && this._mesh.material && this._mesh.material.uniforms) {
        var un = this._mesh.material.uniforms;
        un.uOv.value = C.segOverlap;
        un.uCapD0.value = (C.planeCross || 4.2) * 0.70;
        un.uCapD1.value = (C.planeCross || 4.2) * 1.55;
      }
    },

    _rebuild() {
      var scene = this._scene;
      if (this._mesh) {
        scene.remove(this._mesh);
        this._mesh.geometry.dispose();
        this._mesh.material.dispose();
        this._mesh = null;
      }
      this.ready = false;
      this._mesh = null; this._head = 0;
      this._age = this._life = null;
      this._grow = this._growT = null;
      this._px = this._py = this._pz = null;
      this._qx = this._qy = this._qz = this._qw = null;
      this._cross = this._len = null;
      this._ax = this._ay = this._az = null;
      this._bx = this._by = this._bz = null;
      this._own = this._hidden = null;
      this._aAge = null;
      this._aGrow = null;
      if (scene) this.init(scene);
    },

    /* -------------------------------------------------------------- 更新 */
    /* camera 可选：传入时对距镜头太近的节做渐隐（穿烟不挡视野）。
       玩家自己的节（_own=1）用 playerNearFade，其余用 nearFade。 */
    update(dt, camera) {
      if (!this.ready || this._off) return;
      var C = CFG.trail;
      var fadeStart = C.life - C.fade;
      var dirty = false;
      var d = this._dummy;
      var mesh = this._mesh;
      var ages = this._aAge;
      var grows = this._aGrow;
      var ageDirty = false;

      /* 记录相机位置：本帧渐隐 + 下一帧 spawn 出生预缩放共用 */
      var hasCam = !!(camera && camera.position &&
                      C.nearFade && C.nearFade[1] > C.nearFade[0]);
      if (hasCam) {
        this._camX = camera.position.x;
        this._camY = camera.position.y;
        this._camZ = camera.position.z;
        this._camOK = true;
      }

      for (var i = 0; i < this._cap; i++) {
        var a = this._age[i];
        if (a >= this._life[i]) continue;          // 死节：一次比较就过
        a = this._age[i] = a + dt;

        /* 归一化寿命 → 着色器（驱动"扩散变宽 + 变淡"）。
           只写 float，不碰矩阵 —— 这是本帧唯一的额外开销。 */
        if (ages) { ages.array[i] = a / this._life[i]; ageDirty = true; }

        /* 出生生长推进（0→1，用 growT 秒走完）。和 aAge 同一趟写，
           attribute 更新在循环末尾统一提交。 */
        var gr = this._grow[i];
        if (gr < 1) {
          gr += dt / (this._growT[i] || 0.25);
          if (gr > 1) gr = 1;
          this._grow[i] = gr;
          if (grows) grows.array[i] = gr;
          ageDirty = true;
        }

        /* 寿命渐隐系数 1 → 0 */
        var lifeK = 1;
        if (a >= fadeStart) {
          lifeK = 1 - (a - fadeStart) / C.fade;
          if (lifeK <= 0) {
            /* 寿终：缩放归零并标记死亡，之后不再进入本分支 */
            this._age[i] = this._life[i];
            lifeK = 0;
          } else {
            lifeK = lifeK * lifeK * (3 - 2 * lifeK);  // smoothstep 收尾
          }
        }

        /* 近镜头渐隐：按「点到线段」的真实距离算 —— 而不是两端点里更近的。
           穿模驾驶舱的真正场景是：一个 60m+ 的长段从镜头旁掠过/横穿，
           两端点都在渐隐区之外、只有中段贴脸 —— 只查端点会漏网。
           玩家自己的节用更激进的 playerNearFade，座舱内绝不出现自己的航迹。 */
        var nearK = 1;
        if (hasCam) {
          nearK = this._nearK(this._ax[i], this._ay[i], this._az[i],
                              this._bx[i], this._by[i], this._bz[i],
                              this._cross[i], this._own[i] === 1);
        }

        var k = lifeK * nearK;
        if (k >= 1) continue;                      // 远且未渐隐：矩阵不变（快路径）
        if (k <= 0 && this._age[i] < this._life[i]) {
          /* 完全隐藏但节还活着：保持零缩放矩阵即可，不重复写 */
          if (this._hidden[i] !== 1) {
            this._hidden[i] = 1;
            d.scale.set(0.0001, 0.0001, 0.0001);
            d.position.set(this._px[i], this._py[i], this._pz[i]);
            d.quaternion.set(this._qx[i], this._qy[i], this._qz[i], this._qw[i]);
            d.updateMatrix();
            mesh.setMatrixAt(i, d.matrix);
            dirty = true;
          }
          continue;
        }
        this._hidden[i] = 0;

        var s = this._cross[i] * k;
        d.position.set(this._px[i], this._py[i], this._pz[i]);
        d.quaternion.set(this._qx[i], this._qy[i], this._qz[i], this._qw[i]);
        d.scale.set(s, s, Math.max(0.01, this._len[i] * k));
        d.updateMatrix();
        mesh.setMatrixAt(i, d.matrix);
        dirty = true;
      }
      if (dirty) mesh.instanceMatrix.needsUpdate = true;
      if (ageDirty) {
        if (ages) ages.needsUpdate = true;
        if (grows) grows.needsUpdate = true;
      }
    },

    /* 清空（开局/回大厅时调用）：全部标记死亡 + 缩放归零 */
    clear() {
      if (!this.ready) return;
      var d = this._dummy;
      d.position.set(0, -99999, 0);
      d.quaternion.identity();
      d.scale.set(0, 0, 0);
      d.updateMatrix();
      for (var i = 0; i < this._cap; i++) {
        this._age[i] = 1; this._life[i] = 1;
        this._grow[i] = 1; this._growT[i] = 1;
        if (this._aAge) this._aAge.array[i] = 0;
        if (this._aGrow) this._aGrow.array[i] = 0;
        this._mesh.setMatrixAt(i, d.matrix);
      }
      this._mesh.instanceMatrix.needsUpdate = true;
      if (this._aAge) this._aAge.needsUpdate = true;
      if (this._aGrow) this._aGrow.needsUpdate = true;
    }
  };

  AC.Trails = Trails;

})(window.AC = window.AC || {});
