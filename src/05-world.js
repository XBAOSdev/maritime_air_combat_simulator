/* ============================================================================
 * 05-world.js —— 世界构建：天空穹顶 / 海面 / 岛屿 / 云层 / 光照
 *
 * 全部程序化生成。设计目标：
 *   1) 提供足够的视觉参照物，让玩家在 3D 空间里能感知速度与姿态变化；
 *   2) 地平线处颜色与雾色严格一致，避免出现"接缝"；
 *   3) 控制绘制批次，云用 Sprite 批量但数量受限。
 * ========================================================================== */
(function (AC) {
  'use strict';

  const U = AC.U;
  const CFG = AC.CFG;
  const TAU = Math.PI * 2;

  /* 统一色彩策略：关闭色彩管理，走"所见即所得"的伽马空间渲染。
     这样程序化生成的 canvas 贴图颜色与最终画面一致，跨 three 版本稳定。 */
  function setupColorPipeline(renderer) {
    if (THREE.ColorManagement) THREE.ColorManagement.enabled = false;
    if ('outputColorSpace' in renderer && THREE.LinearSRGBColorSpace) {
      renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    } else if ('outputEncoding' in renderer && THREE.LinearEncoding !== undefined) {
      renderer.outputEncoding = THREE.LinearEncoding;
    }
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.setClearColor(0x8fb8d8, 1);
  }

  /* ------------------------------------------------------------- 天空穹顶 */
  const SKY_VERT = [
    'varying vec3 vWorldPosition;',
    'void main() {',
    '  vec4 wp = modelMatrix * vec4(position, 1.0);',
    /* 【第 118 轮】方向自带于球面顶点坐标（本地 position，球心=原点）——
       旧版用 wp − cameraPosition：它要求"穹顶这一帧已经被挪到相机位置"。
       World.update 每帧会挪，但只要有谁移动了相机却没走 update
       （截图脚本、吊舱相机…），穹顶就偏离相机 → 天空出现一块**黑楔形**
       （h<0 被 mix 成 uBottom 的黑）。改用本地方向后，穹顶在哪儿都一样。 */
    '  vWorldPosition = position;',
    '  gl_Position = projectionMatrix * viewMatrix * wp;',
    '}'
  ].join('\n');

  const SKY_FRAG = [
    'uniform vec3 uTop;',
    'uniform vec3 uHorizon;',
    'uniform vec3 uBottom;',
    'uniform vec3 uSunDir;',
    'uniform vec3 uSunColor;',
    'uniform float uHaze;',
    'varying vec3 vWorldPosition;',
    'void main() {',
    '  vec3 dir = normalize(vWorldPosition);',
    '  float h = dir.y;',
    '  float up = pow(clamp(h, 0.0, 1.0), 0.62);',
    '  vec3 col = mix(uHorizon, uTop, up);',
    '  col = mix(col, uBottom, clamp(-h * 2.8, 0.0, 1.0));',
    '  float sd = max(dot(dir, uSunDir), 0.0);',
    // 太阳：宽晕 → 窄晕 → 极小的高亮圆盘。旧版本三项分别乘 0.24/0.65/7.0，
    // 结果是半个天空被冲成白色；现在整体收窄、降幅，太阳变成一个"亮但有边界"的点。
    '  col += uSunColor * pow(sd, 6.0) * 0.13;',
    '  col += uSunColor * pow(sd, 200.0) * 0.42;',
    '  col += uSunColor * smoothstep(0.99940, 0.99982, sd) * 3.2;',
    '  float band = exp(-abs(h) * 11.0);',
    '  col = mix(col, uHorizon * 1.06, band * uHaze);',
    '  gl_FragColor = vec4(col, 1.0);',
    '}'
  ].join('\n');

  /* -------------------------------------------------- 海面（精致材质） */
  /* 【为什么自写着色器】
     旧版是一张 256² 贴图 + MeshPhongMaterial：波光是"贴图上的亮部"，
     相机一动就露馅，太阳高光是一片铺开的死白（shininess 收窄只是缓解）。
     精致材质改成程序化着色：
       · 法线来自 03-textures.js 的 seaNormal()（与颜色同一高度场，对得上）；
       · 两层不同尺度、不同流向的采样叠加 → 交叉波纹，不是一张死图；
       · 菲涅尔：视线越掠，反射天空（复用天空穹顶的色）越强 → 远处水面自然发亮；
       · 太阳高光两级：窄的高指数（细腻闪光点）+ 宽的低指数（整体波光）；
       · 波峰白沫 + 手写雾（与 scene.fog 完全同步）。
     代价：仍是 1 个 plane、1 个 draw call、3 次贴图采样 —— 不增加任何渲染 pass。
     流畅材质走原来的 MeshPhongMaterial，一行不改。 */
  const SEA_VERT = [
    'varying vec2 vUv;',
    'varying vec3 vWorld;',
    'void main() {',
    '  vUv = uv;',
    '  vec4 wp = modelMatrix * vec4(position, 1.0);',
    '  vWorld = wp.xyz;',
    '  gl_Position = projectionMatrix * viewMatrix * wp;',
    '}'
  ].join('\n');

  const SEA_FRAG = [
    'uniform sampler2D uMap;',
    'uniform sampler2D uNormal;',
    'uniform vec2  uRepeat;',
    'uniform vec2  uOffset;',
    'uniform float uTime;',
    'uniform float uScaleS;',
    'uniform vec2  uFlowS;',
    'uniform vec2  uFlowC;',
    'uniform vec3  uSunDir;',
    'uniform vec3  uSunColor;',
    'uniform vec3  uSkyTop;',
    'uniform vec3  uSkyHorizon;',
    'uniform vec3  uDeep;',
    'uniform vec3  uShallow;',
    /* 白沫阈值/强度做成 uniform：精致档 (0.84, 0.40)，
       极致档放宽到 (0.78, 0.46) —— 浪头的实体感更强。 */
    'uniform vec2  uFoam;',
    /* D 层（微涟漪，仅极致档）：uAmpD = 0 时下面整个分支被跳过。
       GLSL 的 uniform 条件分支在所有片元上走同一条路径，不会发散。 */
    'uniform float uScaleD;',
    'uniform vec2  uFlowD;',
    'uniform float uAmpD;',
    'uniform vec3  uFogColor;',
    'uniform float uFogNear;',
    'uniform float uFogFar;',
    'varying vec2 vUv;',
    'varying vec3 vWorld;',
    'void main() {',
    /* 两层尺度 —— 关键在"大尺度那层"：
       0.1×repeat = 3.7km 一格、一个纹素 14.5m。它在 2~20km 处依然有
       好几个纹素落进一个像素，**不会被 mipmap 抹成平面**，所以远处海面
       始终保留 20°~30° 的坡度 —— 这正是太阳反光带能出现的前提。
       （旧版只用 370m 一层：远距直接 mipmap 成平面法线，
       于是"海面既没有反光、也没有起伏"，看起来像一块蓝色的板子。） */
    '  vec2 base = vUv * uRepeat + uOffset;',
    '  vec2 uvS = base * uScaleS + uTime * uFlowS;',
    /* C 层额外旋转 31°：两层纹理的格子既不平行、也不成整数倍关系。
       单一尺度铺满整个海面时，俯视会读出规整的方格（fbm 里那种对角网格
       尤其明显）；错开角度之后只剩不规则的波光。
       （刻意不在着色器里对坐标取 fract —— 那会在接缝处让导数爆掉、
       被选到最低 mip，沿接缝出现一条亮/暗线；采样坐标的量级靠 highp 兜住。） */
    '  vec2 bC = mat2(0.857, 0.515, -0.515, 0.857) * base;',
    '  vec2 uvC = bC + uTime * uFlowC;',
    /* D 层（仅极致档）：再高 uScaleD 倍频率的微涟漪。
       近处（机头正下方几十米）单靠 C 层偏"平滑的大波"，
       这一层补的就是风吹水面的细密碎波；只进法线、不进颜色，
       所以海面不会因此"花"掉。 */
    '  vec2 uvD = base * uScaleD + uTime * uFlowD;',
    /* 颜色也取两层并各半：单一尺度的平铺在高空俯视下会读出规整的方格，
       两个不成整数倍关系的尺度叠在一起，方格感就被打散了。 */
    '  vec3 cS = texture2D(uMap, uvS).rgb;',
    '  vec3 cC = texture2D(uMap, uvC).rgb;',
    '  vec3 nS = texture2D(uNormal, uvS).xyz * 2.0 - 1.0;',
    '  vec3 nC = texture2D(uNormal, uvC).xyz * 2.0 - 1.0;',
    // 叠加后重建 z：1.6 让坡度收敛在"有波光但不翻面"的区间
    '  vec2 accN = nS.xy + nC.xy * 0.9;',
    '  if (uAmpD > 0.0) {',
    '    vec3 nD = texture2D(uNormal, uvD).xyz * 2.0 - 1.0;',
    '    accN += nD.xy * uAmpD;',
    '  }',
    '  vec3 nT = normalize(vec3(accN, 1.6));',
    // 切线空间 → 世界：T = +X，B = -Z，N = +Y（平面绕 X 轴转 -90°）
    '  vec3 N = normalize(vec3(nT.x, nT.z, -nT.y));',
    '  vec3 V = normalize(cameraPosition - vWorld);',
    '  float lum = dot(mix(cS, cC, 0.5), vec3(0.299, 0.587, 0.114));',
    '  vec3 baseCol = mix(uDeep, uShallow, smoothstep(0.28, 0.74, lum));',
    // 波峰白沫：只在最亮的那一小撮彩带上出现
    '  float foam = smoothstep(uFoam.x, 1.0, lum) * uFoam.y;',
    '  float ndv = max(dot(N, V), 0.0);',
    '  float fres = 0.045 + 0.955 * pow(1.0 - ndv, 5.0);',
    '  vec3 R = reflect(-V, N);',
    '  vec3 skyCol = mix(uSkyHorizon, uSkyTop, smoothstep(0.0, 0.5, R.y));',
    '  vec3 col = mix(baseCol, skyCol, clamp(fres, 0.0, 1.0));',
    /* 太阳高光三级：620 次方是"碎闪光点"，42 次方是"波光带"，
       12 次方是一层很薄的宽泛光泽 —— 最后这一级保证在
       "太阳高度 22° + 掠射俯视"这种几何下也一定有可见的反光，
       而不是像旧版那样算出来严格为 0、海面看起来完全不反光。 */
    '  vec3 H = normalize(uSunDir + V);',
    '  float nh = max(dot(N, H), 0.0);',
    '  col += uSunColor * (pow(nh, 620.0) * 1.35 + pow(nh, 42.0) * 0.22 + pow(nh, 12.0) * 0.055);',
    '  col += vec3(0.90, 0.95, 1.0) * foam;',
    // 手写雾：与 scene.fog 同参数，海面与岛屿/天空的雾色严格一致
    '  float fd = length(cameraPosition - vWorld);',
    '  col = mix(col, uFogColor, smoothstep(uFogNear, uFogFar, fd));',
    '  gl_FragColor = vec4(col, 1.0);',
    '}'
  ].join('\n');

  /* ================================================================ 岛屿·极致
   * 【为什么自写着色器】
   *   旧版整座岛一个 MeshPhongMaterial：高光是一次 pow 到全岛均摊的常数。
   *   结果就是——草坡、岩壁、雪顶的"反射"完全一样，山看起来像一只
   *   上了清漆的金属锥桶（"油"的来源），而不是土/石/雪。
   *   写实的一点关键恰恰是：**不同表面不同的反射**。
   *     · 草与林：几乎全哑光（gloss ≈ 0.01，高光看不见）；
   *     · 风化岩：一点点漫反射光泽（0.10）；
   *     · 裸岩：更弱（0.075，粗糙面）；
   *     · 雪：最亮最"粉"（0.26）；
   *     · **被浪打湿的岩**：最强最锐（wetShininess 82）—— 水膜是镜面。
   *   这些都做成**逐顶点属性 aGloss**，在片元里按点乘算高光，所以
   *   "同一座山上不同纹理不同反射"是逐像素成立的，不是分区贴图。
   *
   * 【潮线：让山"从海里长出来"而不是"插在海上"】
   *   aWet  —— 潮线以上 wetBand 米内：颜色往海色靠 + 压暗（湿身）+ 提锐高光；
   *   aFoam —— 泡沫带：用方位角噪声把上沿打碎（整齐的一条白圈像贴图贴上去的）；
   *   再配合 _buildIslands 里的**浅海裙**（半透明青色环，向外 alpha 归零），
   *   水线附近就成了"岩石 → 湿岩 → 泡沫 → 浅水 → 深海"的连续过渡。
   *
   * 光照全在**世界空间**算（法线经 modelMatrix 变换），太阳方向是常量、
   * 视线用 uEye，因此不需要每帧重算任何矩阵。雾是手写的，参数与
   * scene.fog 同步（穿云时会一起收拢）。 */
  const ISLAND_VERT = [
    'attribute float aGloss;',
    'attribute float aWet;',
    'attribute float aFoam;',
    'varying vec3 vCol;',
    'varying vec3 vN;',
    'varying vec3 vW;',
    'varying float vGloss;',
    'varying float vWet;',
    'varying float vFoam;',
    'void main() {',
    '  vCol = color;',
    '  vN = normalize(mat3(modelMatrix) * normal);',
    '  vec4 wp = modelMatrix * vec4(position, 1.0);',
    '  vW = wp.xyz;',
    '  vGloss = aGloss; vWet = aWet; vFoam = aFoam;',
    '  gl_Position = projectionMatrix * viewMatrix * wp;',
    '}'
  ].join('\n');

  const ISLAND_FRAG = [
    'uniform vec3 uSunDir;',
    'uniform vec3 uSunColor;',
    'uniform vec3 uSky;',
    'uniform vec3 uGround;',
    'uniform vec3 uFogColor;',
    'uniform vec3 uSeaDeep;',
    'uniform vec3 uFoamColor;',
    'uniform float uFogNear;',
    'uniform float uFogFar;',
    'uniform float uShininess;',
    'uniform float uWetShininess;',
    'uniform float uWetDarken;',
    'uniform float uFoamGain;',
    'uniform vec3 uEye;',
    'varying vec3 vCol;',
    'varying vec3 vN;',
    'varying vec3 vW;',
    'varying float vGloss;',
    'varying float vWet;',
    'varying float vFoam;',
    'void main() {',
    '  vec3 N = normalize(vN);',
    '  vec3 V = normalize(uEye - vW);',
    // 半球环境光：朝上是天光（冷），朝下是地面反弹（暖暗）。
    // 系数 0.62 —— 岩石的漫反射本来就不该亮，剩下的交给太阳。
    // （第一版取的是**天顶**色 0.086/0.325/0.652，整座山泛着一层暗蓝，
    //   比精致档的 HemisphereLight 暗了一大截 —— 天光要用接近地平线的那档。）
    '  vec3 amb = mix(uGround, uSky, 0.5 + 0.5 * N.y) * 0.62;',
    '  float ndl = max(dot(N, uSunDir), 0.0);',
    // 潮线：往海色靠一点（岩石泡在水里会"吃"进水的颜色），再整体压暗
    '  vec3 base = vCol;',
    '  base = mix(base, uSeaDeep * 1.7, vWet * 0.34);',
    '  base *= mix(1.0, 1.0 - uWetDarken, vWet);',
    '  vec3 col = base * (amb + uSunColor * ndl * 0.92);',
    // 高光：逐顶点权重。湿区的高光更锐（水膜），这是"潮线"最直观的线索
    '  vec3 H = normalize(uSunDir + V);',
    '  float sp = pow(max(dot(N, H), 0.0), mix(uShininess, uWetShininess, vWet));',
    '  col += uSunColor * sp * vGloss;',
    '  col = mix(col, uFoamColor, clamp(vFoam * uFoamGain, 0.0, 1.0));',
    '  float d = length(uEye - vW);',
    '  col = mix(col, uFogColor, smoothstep(uFogNear, uFogFar, d));',
    '  gl_FragColor = vec4(col, 1.0);',
    '}'
  ].join('\n');

  /* ============================================================ 立体云·极致
   * 真 3D 低模云块：顶点色承载"上白下灰 + 瓣间缝隙压暗"（体积感），
   * 轮廓处按菲涅尔变薄（边缘是软的，不是硬切的多面体）。
   * 用 DoubleSide —— 飞机穿进去时看到的是云的**内壁**，
   * 配合雾气与 HUD 白幕，读起来就是"在云里"，而不是"云消失了"。 */
  const CLOUD_VERT = [
    'varying vec3 vCol;',
    'varying vec3 vN;',
    'varying vec3 vW;',
    'void main() {',
    '  vCol = color;',
    '  vN = normalize(mat3(modelMatrix) * normal);',
    '  vec4 wp = modelMatrix * vec4(position, 1.0);',
    '  vW = wp.xyz;',
    '  gl_Position = projectionMatrix * viewMatrix * wp;',
    '}'
  ].join('\n');

  const CLOUD_FRAG = [
    'uniform vec3 uSunDir;',
    'uniform vec3 uSunColor;',
    'uniform vec3 uSky;',
    'uniform vec3 uGround;',
    'uniform vec3 uFogColor;',
    'uniform float uFogNear;',
    'uniform float uFogFar;',
    'uniform float uEdgeAlpha;',
    'uniform float uOpacity;',
    'uniform vec3 uEye;',
    'varying vec3 vCol;',
    'varying vec3 vN;',
    'varying vec3 vW;',
    'void main() {',
    '  vec3 N = normalize(vN);',
    '  vec3 V = normalize(uEye - vW);',
    // 云是"多次散射"的：环境光占大头（上白下灰已经烘在 vCol 里），
    // 太阳只做点缀 —— 太阳仰角只有 22°，若让太阳主导，云的背光面
    // 会被压成一块灰石头，反而不像云。
    '  vec3 amb = mix(uGround, uSky, 0.5 + 0.5 * N.y);',
    '  float ndl = max(dot(N, uSunDir), 0.0);',
    '  vec3 col = vCol * amb + uSunColor * (ndl * 0.30 + 0.04);',
    // 朝向太阳的"银边"：云边缘的透光感
    '  col += uSunColor * pow(ndl, 8.0) * 0.12;',
    '  float d = length(uEye - vW);',
    '  col = mix(col, uFogColor, smoothstep(uFogNear, uFogFar, d));',
    // 轮廓软化：越掠射（法线与视线越垂直）越薄。
    // 指数 0.30（原先 0.60）—— 曲线更陡，只有真正掠射的那一圈才变透明。
    // 0.60 时 ndv=0.4 就已经掉到 0.58 的不透明度，球团之间的凹处大面积
    // 半透明 → 背面的内壁透上来，把团块的明暗全部洗平（实测云变成一颗
    // 均匀的白蛋）。棉絮要"边缘毛、中间实"。
    '  float ndv = abs(dot(N, V));',
    '  float a = mix(uEdgeAlpha, 1.0, pow(clamp(ndv, 0.0, 1.0), 0.30)) * uOpacity;',
    '  gl_FragColor = vec4(col, a);',
    '}'
  ].join('\n');

  /* ==================================================== 积云·粒子（极致）
   * 一朵云 = 几十片**三维散布**的小绒球，而不是几张同位置的大卡片。
   *
   * 【为什么必须换掉"5 张大贴片"】
   *   公告板（不管朝向怎么算）在相机转动时都要跟着转。一朵云只由 5 张
   *   卡片组成、而每张卡片还比云本身更大时，那点转动就是整朵云的图案在
   *   原地打转 —— 读起来是"云粘在镜头上"，而不是"云停在那里"。
   *   换成几十片小绒球之后，轮廓改由**粒子的三维位置**决定：
   *     · 相机怎么转，投出来的形状都跟着**世界**一起转；
   *     · 单片小、贴图接近各向同性（TX.cloudPuff），它自己那点转看不见；
   *     · 飞机从粒子**中间**穿过去，前后都有东西 → 真实视差与纵深。
   *
   * 【性能】
   *   实例缓冲是**静态**的（云不动），每帧 CPU 零开销；公告板扩张放在顶点
   *   着色器里，全场 1 个绘制批次。近处按视距钳制世界尺寸（uMaxAng）：
   *   既不让一片绒球糊满整个风挡，也顺手给最坏情况的 overdraw 封了顶
   *   （穿云时身边那几十片的覆盖面积）。
   *   雾在顶点着色器算（片元只做一次 mix）—— 与 07-effects 的粒子同源做法；
   *   顺带避开"cameraPosition 在片元前缀里到底有没有声明"这个不确定点。 */
  const CLOUD_PART_VERT = [
    'attribute vec3 iPos;',    // 实例：世界位置
    'attribute vec3 iCol;',    // 实例：烘死的光照色
    'attribute vec2 iPar;',    // 实例：x = 世界半尺寸，y = 基础不透明度
    'uniform float uMaxAng;',
    'uniform float uInside;',
    'uniform float uFogNear;',
    'uniform float uFogFar;',
    'varying vec2 vUv;',
    'varying vec3 vCol;',
    'varying float vA;',
    'varying float vFog;',
    'void main() {',
    '  vUv = uv;',
    '  vCol = iCol;',
    '  vec4 wp = modelMatrix * vec4(iPos, 1.0);',
    '  float dist = max(length((viewMatrix * wp).xyz), 1e-3);',
    '  float size = min(iPar.x, dist * uMaxAng);',
    // 被钳得越狠（= 离得越近）越淡：贴脸的那几片化开，才看得见云的"里面"
    '  vA = iPar.y * (0.30 + 0.70 * size / max(iPar.x, 1e-4)) * (1.0 - uInside);',
    '  vFog = smoothstep(uFogNear, uFogFar, dist);',
    // 相机的世界右/上向量：法线指向相机，所以永不会被"压扁成薄饼"；
    // 而"上"取屏幕的上（不是世界的上）—— 用世界 up 在正上方/正下方看时
    // 会退化成零向量。粒子贴图接近各向同性，这一点点差别看不出来。
    '  vec3 rightV = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);',
    '  vec3 upV = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);',
    '  wp.xyz += rightV * position.x * size + upV * position.y * size;',
    '  gl_Position = projectionMatrix * viewMatrix * wp;',
    '}'
  ].join('\n');

  const CLOUD_PART_FRAG = [
    'uniform sampler2D uMap;',
    'uniform vec3 uFogColor;',
    'uniform float uHaze;',
    /* 【本轮】夜景压暗系数：iCol 里的光照是**建场时烘死**的白天值，
       夜里只能整体乘一个系数（0.34 左右），否则同一批云会比天空亮得多。 */
    'uniform float uTint;',
    'varying vec2 vUv;',
    'varying vec3 vCol;',
    'varying float vA;',
    'varying float vFog;',
    'void main() {',
    '  float a = texture2D(uMap, vUv).a * vA;',
    '  if (a < 0.004) discard;',
    '  vec3 col = mix(vCol * uTint, uFogColor, vFog);',
    // 远处随雾化开：alpha 也收一档，否则远云会变成一块"雾色的实心斑"
    '  gl_FragColor = vec4(col, a * (1.0 - uHaze * vFog));',
    '}'
  ].join('\n');

  /* ============================================================== 浅海裙
   * 岛基外侧一圈半透明的青色环（略高于海面）：内缘被岩石挡住，外缘
   * alpha 归零 —— 于是岛屿周围自然出现"礁盘/浅滩"，山看起来是从水里
   * 长出来的。静态环 + 一层随时间流动的亮度调制（像碎浪），
   * 全场合并成 1 个绘制批次。 */
  const SKIRT_VERT = [
    'attribute float aAlpha;',
    'varying float vA;',
    'varying vec3 vW;',
    'void main() {',
    '  vA = aAlpha;',
    '  vec4 wp = modelMatrix * vec4(position, 1.0);',
    '  vW = wp.xyz;',
    '  gl_Position = projectionMatrix * viewMatrix * wp;',
    '}'
  ].join('\n');

  const SKIRT_FRAG = [
    'uniform vec3 uShallow;',
    'uniform vec3 uDeep;',
    'uniform vec3 uFogColor;',
    'uniform float uFogNear;',
    'uniform float uFogFar;',
    'uniform float uAlpha;',
    'uniform float uTime;',
    'uniform vec3 uEye;',
    'varying float vA;',
    'varying vec3 vW;',
    'void main() {',
    '  vec3 col = mix(uDeep, uShallow, vA);',
    // 碎浪：两组不同尺度/相位的正弦交叉 —— 便宜，但足以让这层水
    // 不是一块死贴纸（真正让玩家信"那是水"的是海面本身在动）。
    '  float w = sin(vW.x * 0.022 + uTime * 0.85) * sin(vW.z * 0.026 - uTime * 0.62);',
    '  float a = vA * uAlpha * (0.80 + 0.20 * w);',
    '  float d = length(uEye - vW);',
    '  col = mix(col, uFogColor, smoothstep(uFogNear, uFogFar, d));',
    '  gl_FragColor = vec4(col, clamp(a, 0.0, 1.0));',
    '}'
  ].join('\n');

  /* --------------------------------------------------------------- 岛屿 */
  /* 单一几何体：水下 → 水线峭壁 → 坡 → 峰，一次成形。
   *
   * 【闪动的两个根因，都在这里解决】
   *
   * 根因一 —— 与海面近似共面的面片。
   *   旧版每座岛外挂一圈扁圆柱浅滩，顶面是半径 1.4R 的水平大圆盘、只比海面
   *   高 2 米。海面是一张 74km 的水平大平面，near=0.4 / far=30000 的透视深度
   *   精度在 3km 外已退化到米级 —— 浅滩顶面与海面深度值几乎相等，逐帧交替
   *   胜出 → 中远距整片"沙滩"疯狂闪动。
   *   → 现在：① 不再有任何贴图（改顶点色 + flatShading），远距不会贴图闪烁；
   *          ② 水线处做一圈**垂直峭壁**，与水平海面相交是一条干净的线，
   *             完全退出深度竞争（见下方 cliffTopY 的说明）。
   *
   * 根因二 —— 薄饼形岛屿。
   *   尺寸律允许出现"半径 1600m / 高 120m"的极端扁岛，其坡面本来就接近水平，
   *   水线附近必然形成一圈近乎水平的宽裙边 —— 又回到根因一。
   *   → 现在：在 _buildIslands 里给高度加上与半径挂钩的下限（见那里注释）。
   *
   * 颜色用顶点色分带（滩/草/深草/岩/雪），配合 flatShading 得到低多边形风格。
   *
   * 【材质三档】
   *   smooth（原实现，一行不改）：radial 16 / hSeg 24，硬色带，flatShading。
   *   fine（默认）：radial 32 / hSeg 44，加一层高频细节噪声，
   *                色带线性过渡，按坡度做顶点遮蔽，改平滑着色。
   *   ultra（极致，需手动开启）：radial 56 / hSeg 88，在 fine 的基础上
   *                再引入三个"写实"特征（见 ISLAND_Q.ultra 的注释）。
   *   三档共用同一套地形函数与同一个 seed，岛的**分布**（岛位/半径/海拔）
   *   也走固定种子的确定性随机 → 三档拿到的永远是同一片群岛。
   *   高配档是"把同一座岛刻得更细"。
   *   唯一的例外是极致档的脊线噪声：它在山脊处把半径再推进/收回一点点
   *   （实测全部 26 座岛的撞地半径偏差：平均 1.2%、最大 2.6%），
   *   于是山顶从圆包变成嶙峋的脊线 —— 这是刻意的，"写实"要的就是这个。
   *   geo.userData.maxR 跟着几何一起算，所以撞地判定不会与画面对不上。
   *   （切材质时地形轮廓只能在这一档内微调，不能让玩家觉得"换画质岛都换了"。） */
  const ISLAND_Q = {
    smooth: { radial: 16, hSeg: 24, detail2: 0, ramp: false, ao: false },
    fine:   { radial: 32, hSeg: 44, detail2: 1, ramp: true,  ao: true  },

    /* ---- 极致档：三个写实特征 ----
     *  ① ridge —— 脊线噪声。把值噪声做 1−|2n−1| 折回得到"尖脊 + V 形沟谷"，
     *     再按高度加权（越高越强）→ 山顶是嶙峋的脊线，不是圆的馒头包。
     *     这是"山"与"丘陵"最直观的区别，也是写实感的主要来源。
     *  ② strata —— 岩层横纹。在裸岩带上叠细密水平条纹（±4% 亮度），
     *     模拟层理。幅度刻意压得很小：大了会变成"斑马纹"而不是岩石。
     *  ③ slopeColor —— 坡度着色。陡坡露裸岩/岩灰、缓坡长植被，
     *     再用**绝对海拔**（不是归一化高度）决定雪线 —— 这样矮岛不会
     *     莫名其妙顶上积雪，只有真正的高山才有雪冠。
     *  另：detail2 提到 1.7（比精致档更高频的轮廓细节），
     *      ao 权重也提高，沟壑的纵深感更强。 */
    /* 【第 117 轮·写实加强】
       只动**轮廓**：脊线噪声 0.185→0.26、峰顶锯齿 0.10→0.16、细节倍频 1.7→2.0、
       网格 56×88 → 64×100。
       ⚠ 颜色/雪线参数（rockSlope / snowMinTop 等）**试过加强又回退了**：
       rockSlope 0.62→0.76 会把整座岛刷成深灰岩（植被全没了、雪也看不出），
       实际截图对比后恢复原值 —— 山形可以更嶙峋，但配色别动。 */
    ultra: {
      radial: 64, hSeg: 100,
      detail2: 2.0, ramp: true, ao: true,
      ridge: 0.26,         // 脊线噪声对半径的权重（相对 nz 口径）
      slope2d: true,       // 坡度把方位角梯度也算进去（否则脊线读不出来）
      strata: 0.045,       // 岩层横纹亮度幅度（±）
      strataFreq: 34,      // 岩层条纹密度（沿归一化高度的周期数）
      rockSlope: 0.62,     // 坡度→裸岩的混合权重上限
      aoGain: 0.40,        // 坡度遮蔽强度（精致档 0.30）
      snowMinTop: 330,     // 峰顶高于此高度才开始出现雪冠（米）
      snowFullTop: 620,    // 到此高度雪冠满强度
      snowLo: 0.68,        // 雪线在归一化高度上的起点
      snowHi: 0.88,
      peakJag: 0.16        // 峰顶天际线的锯齿幅度（× topY）
    }
  };

  /* ---- 把 CFG.world.islandUltra 的写实参数挂到 ultra 档上 ----
     参数本身仍然只有 CFG 一个出处（改数值只改 CFG），这里只是"接线"。
     挂在这里而不是写死在 ISLAND_Q 里，是为了让 CFG 保持单一数据源，
     同时 makeIslandGeometry 内部读 q.xxx 的形式与其它档位完全一致。 */
  (function bindUltraIsland() {
    const u = CFG.world.islandUltra;
    const q = ISLAND_Q.ultra;
    q.rockDetail = u.rockDetail;
    q.cliffTop = u.cliffTop;      // 水线崖壁的目标高度（见 01-config.js）
    q.wetBand = u.wetBand;
    q.foamBand = u.foamBand;
    q.wetGloss = u.wetGloss;
    q.glossRock = u.gloss.rock;
    q.glossBare = u.gloss.bare;
    q.glossSnow = u.gloss.snow;
    /* 高光权重走"和色带同一套断点"的插值 —— 于是"哪里是草、哪里是岩"
       与颜色分带严格同源，不会出现"绿色的地方反光像岩石"这种错配。
       **断点值必须与 makeIslandGeometry 里的 stopsU 完全一致**，
       改一处就要改两处（不一致的表现是"草地的反光像岩石"）。 */
    q.glossStops = [
      [0.015, u.gloss.sand], [0.075, u.gloss.grass], [0.42, u.gloss.forest],
      [0.68, u.gloss.rock], [0.90, u.gloss.bare]
    ];
  })();

  /* ---- 角度方向的值噪声（严格 2π 周期）----
     岛屿是从一个圆柱面径向位移出来的，方位角在 a = ±π 处有一条接缝。
     若噪声不是 2π 周期的，接缝两侧的半径就对不上 → 岛上会裂开一道口子。
     做法：把方位角映射到 [0, k)（k 取**整数**），格点索引对 k 取模环绕，
     于是 a = −π 与 a = +π 落在同一个格点上，值自然连续。 */
  function angNoiseP(a, k, seed) {
    const f = (a / TAU + 0.5) * k;
    const i = Math.floor(f), t = f - i;
    const s = t * t * (3 - 2 * t);
    const idx = function (m) { return ((m % k) + k) % k; };
    const n0 = hash01(idx(i), seed), n1 = hash01(idx(i + 1), seed);
    return n0 + (n1 - n0) * s;
  }

  /* 脊线噪声：1 − |2n − 1| 折回 —— 把平滑的值噪声变成"尖脊 + V 形谷"。
     三个倍频叠加后归一，得到 0~1 的脊线场（均值约 0.5）。
     这是「山」与「丘陵」最直观的区别：radial 剖面从圆弧变成折线。 */
  function ridgeField(a, seed) {
    let r = 0, amp = 0.5, k = 3, norm = 0;
    for (let o = 0; o < 3; o++) {
      r += (1 - Math.abs(angNoiseP(a, k, seed + o * 13.7) * 2 - 1)) * amp;
      norm += amp; k *= 2; amp *= 0.5;
    }
    return r / norm;
  }

  /* ---- 确定性随机源（LCG）----
     岛屿的**分布**（方位角、距离、半径、高度、朝向）如果直接用 Math.random，
     那么"切一次材质 = 重新掷一次骰子"：同一片海会换一批岛，玩家甚至可能
     刚好被塞进山体里。改用固定种子的 LCG 之后，任何档位、任何次重建，
     岛位与尺寸都逐位一致 —— 切材质只换"怎么刻"，不换"哪座岛"。
     （makeIslandGeometry 内部的 seed 本来就是确定的，缺的就是这一环。） */
  function makeDetRand(seed) {
    let s = seed >>> 0;
    return function (a, b) {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return a + (s / 4294967296) * (b - a);
    };
  }

  function makeIslandGeometry(radius, height, seed, q) {
    q = q || ISLAND_Q.smooth;
    /* hSeg 取 24：环距足够细，水线附近才有多余的环去支撑"垂直峭壁"，
       否则峭壁会高得离谱（峭壁高度 ≈ 12m + 一个环距）。 */
    const radial = q.radial, hSeg = q.hSeg;
    /* 封底放到水下 6m：
       · 足够低 → 与海面不共面（同面才会交替胜出闪烁）；
       · 又足够浅 → 环能落在水线附近，色带才有分辨率。
       早期用 -48m，结果第一个环就在水下，整座岛的"滩"全被埋在海底。 */
    const bottomY = -6;
    const topY = Math.max(40, height);
    const totalH = topY - bottomY;
    const yOffset = bottomY + totalH / 2;   // 几何体以原点居中，实例化时整体上移
    const step = totalH / hSeg;             // 相邻环的世界高度差

    /* ---- 水线峭壁：从水底一直到"水面之上约 9m 再往上一环"，半径不随高度变化 ----
       这一整段的顶点取同一个高度参数 mT，于是同一方位角上的所有环半径完全相同
       → 一圈真正的垂直岩壁。垂直面与水平海面相交是一条线段，不参与深度竞争；
       而缓坡与海面是"面面对抗"，会在远距离整片闪。 */
    /* 崖壁顶。默认沿用旧公式（"水面以上约 9m 那一环再往上两环"）——
       流畅/精致两档的外观因此一个像素都不变。
       极致档给了 q.cliffTop（CFG.world.islandUltra.cliffTop）时改成
       "离目标高度最近的那个环"：环距 7.2m 下得到 8.3m，崖壁矮到能被
       沙滩整段盖住，山与海之间才有连续的缓坡可读。 */
    const cliffTopY = q.cliffTop
      ? bottomY + Math.max(1, Math.round((q.cliffTop - bottomY) / step)) * step
      : bottomY + (Math.floor((9 - bottomY) / step) + 2) * step;
    const tCliff = (cliffTopY - bottomY) / totalH;

    const geo = new THREE.CylinderGeometry(0.06, 1, totalH, radial, hSeg, false);
    const pos = geo.attributes.position;
    const colors = new Float32Array(pos.count * 3);
    /* 极致档的三个逐顶点着色属性（见 ISLAND_FRAG）：
       高光权重 / 湿身 / 泡沫。只有极致档会 setAttribute，
       其余两档连属性都不挂 —— 保持它们的几何逐字节不变。 */
    const glossA = new Float32Array(pos.count);
    const wetA = new Float32Array(pos.count);
    const foamA = new Float32Array(pos.count);

    const cSand = [0.86, 0.79, 0.60];
    const cGrass = [0.34, 0.50, 0.26];
    const cGrassDark = [0.22, 0.36, 0.20];
    const cRock = [0.52, 0.53, 0.50];
    const cSnow = [0.88, 0.90, 0.92];
    const cTop = topY > 420 ? cSnow : cRock;

    /* ---- 极致档专用配色 ----
       写实和卡通最大的差别在**饱和度**：精致档那套绿（0.34,0.50,0.26）
       是给低多边形风格用的，放在写实山上会像塑料草皮。
       这里整体压低饱和、拉开明度差（林更深、岩更灰、雪略偏冷），
       并把"林"和"草"分成两段 —— 真实山体是山脚大片深色林、山腰才转草。 */
    const cSandU = [0.80, 0.735, 0.575];
    const cGrassU = [0.345, 0.455, 0.255];
    const cForestU = [0.185, 0.305, 0.165];
    const cRockU = [0.465, 0.455, 0.428];
    const cRockBareU = [0.360, 0.312, 0.272];
    const cSnowU = [0.900, 0.918, 0.945];

    /* 半径包线：同一方位角 a、高度参数 t 上的目标半径。
       抽成闭包是为了让"坡度遮蔽"能再取一个相邻高度的采样点。 */
    function radiusAt(t, a) {
      /* 峭壁区内把高度参数冻结在 tCliff：半径因此不随高度变化 → 严格垂直。
         （若沿用 t，轮廓噪声里的 t 项会让壁面上下收放，退回到缓坡。） */
      const mT = Math.max(t, tCliff);

      // 轮廓噪声：只随方位角与 mT 变化 → 峭壁是一圈不规则的垂直岩面
      let nz =
        Math.sin(a * 3 + seed) * 0.17 +
        Math.sin(a * 5 - seed * 1.7) * 0.11 +
        Math.sin(a * 2 + mT * 3.1 + seed * 0.6) * 0.08;
      /* 精致档的"第二倍频"：更高角频、更高垂频的细节。
         只在精致档生效 —— 流畅档的 profile 与旧版逐位一致。 */
      if (q.detail2) {
        nz += (Math.sin(a * 9.0 + seed * 2.7) * 0.062 +
               Math.sin(a * 14.0 - mT * 5.0 + seed * 4.1) * 0.034) * q.detail2;
      }
      /* 极致档脊线：按高度加权（越高越嶙峋）。
         mT ≈ 0（水线）时权重 0.5，往山顶接近 1.4 —— 山脚平缓、
         脊线锋利，这正好也是真实山体的形态。 */
      if (q.ridge) {
        nz += (ridgeField(a, seed * 3.1 + 11) - 0.52) * q.ridge * (0.5 + mT * 0.9);
      }

      // 收窄包线：峭壁区为 1（垂直），其上从 R 收到 0.06R
      const tt = t <= tCliff ? 0 : (t - tCliff) / (1 - tCliff);
      const body = 1 - 0.94 * Math.pow(tt, 1.18);
      return radius * body * (1 + nz * (0.28 + mT * 0.95));
    }

    /* 岛屿剖面的**高度查询**：岛心为原点的水平偏移 (dx,dz) → 表面世界高度。
       种树必须落在山体表面上，所以这里复用**同一份** radiusAt 反解，
       而不是另写一套近似高度函数（近似一偏，树就浮在空中或者陷进山里）。
       因为 radiusAt 关于 t 严格递减（body 的衰减远大于 nz 的抬升），
       二分 20 次足够收敛到环距以下。 */
    function heightAtLocal(dx, dz) {
      const r = Math.sqrt(dx * dx + dz * dz);
      const a = Math.atan2(dz, dx);
      if (r >= radiusAt(0, a)) return null;         // 落在底座之外（海里）
      /* 11 轮二分：2^11 = 2048 段，半径 1800m 的岛对应高度分辨率 0.3m ——
         种树绰绰有余。**不要再往上加**：种树是逐候选点调用，
         轮数直接乘进"切档卡多久"（实测 20 轮 → 1.6 秒，11 轮 → 0.6 秒）。 */
      let lo = 0, hi = 1;
      for (let i = 0; i < 11; i++) {
        const mid = (lo + hi) * 0.5;
        if (radiusAt(mid, a) > r) lo = mid; else hi = mid;
      }
      return bottomY + ((lo + hi) * 0.5) * totalH;
    }

    /* 分段线性取样：在断点之间线性过渡（精致档与极致档共用）。 */
    function rampAt(stps, x, out) {
      if (x <= stps[0][0]) {
        const c = stps[0][1]; out[0] = c[0]; out[1] = c[1]; out[2] = c[2]; return out;
      }
      for (let s = 0; s < stps.length - 1; s++) {
        const a0 = stps[s], a1 = stps[s + 1];
        if (x <= a1[0]) {
          const k = (x - a0[0]) / (a1[0] - a0[0]);
          out[0] = a0[1][0] + (a1[1][0] - a0[1][0]) * k;
          out[1] = a0[1][1] + (a1[1][1] - a0[1][1]) * k;
          out[2] = a0[1][2] + (a1[1][2] - a0[1][2]) * k;
          return out;
        }
      }
      const c = stps[stps.length - 1][1];
      out[0] = c[0]; out[1] = c[1]; out[2] = c[2];
      return out;
    }

    /* 标量版色带取样：给"高光权重"这类**单值**逐顶点属性用。
       （rampAt 是 RGB 三通道版，不能拿来做标量。） */
    function rampScalarAt(stps, x) {
      if (x <= stps[0][0]) return stps[0][1];
      for (let s = 0; s < stps.length - 1; s++) {
        const a0 = stps[s], a1 = stps[s + 1];
        if (x <= a1[0]) return a0[1] + (a1[1] - a0[1]) * ((x - a0[0]) / (a1[0] - a0[0]));
      }
      return stps[stps.length - 1][1];
    }

    /* 色带取样。ramp=false 走旧版的硬切换（逐位一致），
       ramp=true 在同样的四个断点上做线性过渡 → 远景不再是"画上去的色带"。 */
    const stops = [
      [0.02, cSand], [0.30, cGrass], [0.62, cGrassDark], [0.90, cTop]
    ];
    /* 极致档的色带：山脚沙 → 草 → 林 → 岩 → 裸岩，五段。
       写实的山是"山脚大片林、山腰岩、山顶雪"，而不是等分三段。
       第一段（沙）刻意压到 0.075：沙滩只该是水线附近**窄窄的一条**，
       给到 0.18 会变成占掉 100 米高程的一大圈土黄，整座岛看着像"土丘"。 */
    const stopsU = [
      [0.015, cSandU], [0.075, cGrassU], [0.42, cForestU],
      [0.68, cRockU], [0.90, cRockBareU]
    ];
    function bandAt(ct, out) {
      if (!q.ramp) {
        const c = ct < 0.035 ? cSand : (ct < 0.42 ? cGrass : (ct < 0.76 ? cGrassDark : cTop));
        out[0] = c[0]; out[1] = c[1]; out[2] = c[2];
        return out;
      }
      return rampAt(stops, ct, out);
    }

    let maxR = 0;            // 位移之后的**实际**最大半径 → 撞地判定用它
    let maxBaseR = 0;        // 位移之前的**设计**半径 → 用它检查"三档还是同一座岛"
    const v = new THREE.Vector3();
    const band = [0, 0, 0];
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i);
      const t = U.clamp01((v.y + totalH / 2) / totalH);      // 0 水底 → 1 山顶
      const a = Math.atan2(v.z, v.x);
      const targetR = radiusAt(t, a);
      if (targetR > maxBaseR) maxBaseR = targetR;

      /* 柱面顶点在**单位半径**圆柱上：该高度的原始半径为 rSide（米），
         所以缩放系数 = 目标半径 / rSide。
         （注意不能再除以 radius —— 单位圆柱上 Top/Bottom 半径就是 0.06/1 米，
           多除一次会让整座岛缩到不足 1 米，肉眼完全看不到。） */
      const r0 = Math.hypot(v.x, v.z);
      if (r0 > 1e-4) {
        const rSide = U.lerp(1, 0.06, t);
        const k = targetR / rSide;
        v.x *= k;
        v.z *= k;
      }
      /* 峰顶起伏（避免平台过于规整）。
         极致档改用脊线场驱动 → 山顶天际线是锯齿状的，不是一条平滑的弧。
         只动 y、不动半径，所以撞地判定（maxR）与几何不会脱节。 */
      if (t > 0.86) {
        if (q.ridge) {
          v.y += topY * q.peakJag * (ridgeField(a, seed * 5.7 + 2.3) - 0.5);
        } else {
          v.y += topY * 0.035 * Math.sin(a * 4 + seed);
        }
      }

      /* ---- 极致档：岩面细节位移 ----
         沿**水平法向**推拉，做出"石头不是一个光滑回转体"的碎块感。
         只在**峭壁顶以上**生效：水线附近必须保住那圈垂直岩壁 ——
         一旦在 y≈0 处造出新的近水平面，就会重新引入"与海面近似共面
         → 中远距整片闪动"那个老 bug（e2e 有两条断言专门盯着它）。
         幅度最高约 ±3% 半径，不足以让撞地判定偏离画面。 */
      if (q.rockDetail && t > tCliff + 0.02) {
        const k = U.smoothstep(tCliff + 0.02, tCliff + 0.34, t);
        const n = (angNoiseP(a, 17, seed * 2.1 + 5) - 0.5) +
                  (angNoiseP(a, 29, seed * 3.7 + 9) - 0.5) * 0.55 +
                  (angNoiseP(a, 47, seed * 5.3 + 13) - 0.5) * 0.28;
        const amt = n * q.rockDetail * radius * k *
                    (0.32 + Math.max(t, tCliff) * 0.95);
        v.x += Math.cos(a) * amt;
        v.z += Math.sin(a) * amt;
        v.y += n * q.rockDetail * totalH * 0.14 * k;
      }
      pos.setXYZ(i, v.x, v.y, v.z);

      /* 撞地判定用的实际半径：必须在**位移之后**取，否则判定会比画面小一圈 */
      const realR = Math.hypot(v.x, v.z);
      if (realR > maxR) maxR = realR;

      /* ---- 顶点色分带 ----
         分带参数 ct 把峭壁压进最前面的 5%：水线附近是窄窄的一条沙/浪线，
         其上立刻转草 —— 这样无论岛高岛矮，都一定拿得到"滩→草→深草→岩/雪"，
         而不会因为峭壁占掉大半高度就整座岛只剩一种颜色。 */
      const ct = t <= tCliff
        ? (t / tCliff) * 0.05
        : 0.05 + ((t - tCliff) / (1 - tCliff)) * 0.95;

      /* 坡度（从水平面算起的倾角，0 平 → 90° 垂直）。
         精致档只看**垂直方向**（相邻高度上的半径变化）。
         极致档必须把**方位角方向**也一起算进来 —— 脊线造成的起伏正是
         方位角梯度，只算垂直方向的话脊线在着色上完全读不出来，
         山看起来就是一片平滑的绿。 */
      let tilt = 0;
      if (q.ao) {
        const r2 = radiusAt(Math.min(1, t + 0.03), a);
        const dr = Math.abs(targetR - r2);
        tilt = Math.atan2(0.03 * totalH, Math.max(dr, 0.5));
        if (q.slope2d) {
          const ra = radiusAt(t, a + 0.03);
          const dar = Math.abs(targetR - ra);
          const arc = Math.max(Math.abs(targetR) * 0.03, 0.5);   // 该点的水平弧长
          const sv = (0.03 * totalH) / Math.max(dr, 0.5);        // 垂直方向：升/水平
          const sa = dar / arc;                                  // 方位角方向：升/水平
          tilt = Math.atan(Math.sqrt(sv * sv + sa * sa));
        }
      }
      const steep = tilt / (Math.PI * 0.5);        // 0 平 → 1 垂直
      /* kSnow / kRock / kBare 在色带分支里赋值，**在分支外声明** ——
         逐顶点的高光权重要用同一套系数（同一断点插值），
         否则会出现"颜色是草、反光却是岩石"的错配。 */
      let kSnow = 0, kRock = 0, kBare = 0;

      if (q.rockSlope) {
        /* ---- 极致档写实着色 ----
           ① 五段式基础色带（沙/草/林/岩/裸岩）线性过渡；
           ② 坡度→岩石走**两段**：中等坡度先转"风化灰岩"，很陡才转"裸岩棕"。
              一段式会得到"要么绿要么棕"的生硬两分；两段式才有岩壁的层次。
           ③ 雪冠按**绝对海拔**判定（不是归一化高度）：矮岛雪量为 0，
              只有真正的高山才有雪线，否则两百米的小岛顶上也会积雪；
           ④ 裸岩区叠一层很轻的岩层横纹（层理）。 */
        rampAt(stopsU, ct, band);

        const kSteep = U.clamp01((steep - 0.10) / 0.42);      // 实际陡度（0~1）
        kRock = kSteep * q.rockSlope;
        band[0] = U.lerp(band[0], cRockU[0], kRock);
        band[1] = U.lerp(band[1], cRockU[1], kRock);
        band[2] = U.lerp(band[2], cRockU[2], kRock);

        kBare = U.clamp01((kSteep - 0.60) / 0.40) * 0.55;
        band[0] = U.lerp(band[0], cRockBareU[0], kBare);
        band[1] = U.lerp(band[1], cRockBareU[1], kBare);
        band[2] = U.lerp(band[2], cRockBareU[2], kBare);

        const snowAlt = U.clamp01(
          (topY - q.snowMinTop) / (q.snowFullTop - q.snowMinTop));
        if (snowAlt > 0) {
          /* 垂直岩壁上挂不住雪（真实雪山也是裸壁），所以陡坡把雪量压掉四成。
             指数 0.85 是让雪线附近快速转白 —— 线性过渡会把整条雪线拉成
             一片中间灰，看起来像"石头"而不是"雪"。 */
          kSnow = Math.pow(U.smoothstep(q.snowLo, q.snowHi, ct), 0.85) *
                  snowAlt * (1 - 0.40 * steep);
          band[0] = U.lerp(band[0], cSnowU[0], kSnow);
          band[1] = U.lerp(band[1], cSnowU[1], kSnow);
          band[2] = U.lerp(band[2], cSnowU[2], kSnow);
        }
      } else {
        bandAt(ct, band);
      }

      let j = 0.90 + hash01(i, seed) * 0.20;

      /* 坡度遮蔽：面越陡越暗。峭壁（半径不变，tilt→90°）吃到最深的一档，
         缓坡与山脊保持明亮，整座岛因此有了"沟壑/脊线"的体积感，
         而不是均匀上色的剪影。
         极致档：① 权重 0.30 → 0.46；② 加 pow 0.7 把中低坡度的差异拉开 ——
         线性映射下"陡坡比缓坡暗 11% vs 17%"根本读不出来，会被逐顶点的
         随机抖动盖掉，最后整座山还是一团平滑的绿。 */
      if (q.ao) {
        j *= 1 - (q.aoGain || 0.30) * (q.slope2d ? Math.pow(steep, 0.7) : steep);
      }

      /* 岩层横纹（极致档）：只乘在"已经很陡、且没被雪盖住"的岩面上 ——
         乘到草地和沙滩上会变成莫名其妙的斑马纹。 */
      if (q.strata) {
        const rockFace = U.clamp01(steep * 1.8) * (1 - kSnow);
        if (rockFace > 0.01) {
          const st = (Math.sin(t * q.strataFreq) +
                      Math.sin(t * q.strataFreq * 2.37 + 1.7) * 0.6) * q.strata;
          j *= 1 + st * rockFace;
        }
      }

      colors[i * 3] = band[0] * j;
      colors[i * 3 + 1] = band[1] * j;
      colors[i * 3 + 2] = band[2] * j;

      /* ---- 极致档：逐顶点的高光权重 / 湿身 / 泡沫（见 ISLAND_FRAG）---- */
      if (q.glossStops) {
        let gl = rampScalarAt(q.glossStops, ct);
        gl = U.lerp(gl, q.glossRock, kRock);
        gl = U.lerp(gl, q.glossBare, kBare);
        if (kSnow > 0) gl = U.lerp(gl, q.glossSnow, kSnow);

        /* 湿身按**最终世界高度**算（峰值起伏、岩面位移都已完成）——
           否则山脚的潮线会跟着轮廓噪声上下漂，看起来像在呼吸。 */
        const wy = v.y + yOffset;
        const wet = 1 - U.smoothstep(0, q.wetBand, Math.max(wy, 0));
        /* 泡沫带上沿用方位角噪声打碎：一条整齐的白圈像贴图，
           碎的一条才像浪打在石头上。下界取到水下 1.2m，免得浪脚出现硬边。 */
        const fn = angNoiseP(a, 23, seed * 4.3 + 17) * 0.66 +
                   angNoiseP(a, 41, seed * 6.1 + 3) * 0.34;
        const foamTop = q.foamBand * (0.42 + fn * 1.30);
        const foam = U.clamp01(1 - wy / Math.max(foamTop, 0.3)) * (wy > -1.2 ? 1 : 0);

        glossA[i] = gl + wet * q.wetGloss;
        wetA[i] = wet;
        foamA[i] = foam;
      }
    }

    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    if (q.glossStops) {
      geo.setAttribute('aGloss', new THREE.BufferAttribute(glossA, 1));
      geo.setAttribute('aWet', new THREE.BufferAttribute(wetA, 1));
      geo.setAttribute('aFoam', new THREE.BufferAttribute(foamA, 1));
    }
    geo.computeVertexNormals();
    geo.userData.yOffset = yOffset;
    geo.userData.maxR = maxR;          // 实际最大半径 → 撞地判定用它
    geo.userData.baseRadius = maxBaseR; // 设计半径 → "三档还是同一座岛" 用它
    geo.userData.tCliff = tCliff;
    geo.userData.profile = {
      topY: topY, bottomY: bottomY, totalH: totalH, yOffset: yOffset,
      radiusAt: radiusAt, heightAtLocal: heightAtLocal
    };
    return geo;
  }

  /* 顶点级伪随机：确定性、无状态，避免依赖遍历顺序 */
  function hash01(i, seed) {
    const x = Math.sin(i * 12.9898 + seed * 78.233) * 43758.5453;
    return x - Math.floor(x);
  }

  /* ------------------------------------------------------- 岛屿几何合并 */
  /* 26 座岛 = 26 个 mesh = 26 个 draw call，而且每座岛的三角面数还不小。
     它们是**完全静态**的，所以最合适的做法是烘焙成一个合并几何体：
     26 个绘制批次直接压成 1 个。
     合并时把每座岛的 rotation.y 与位置烘进顶点，法线同步旋转；
     索引一起带上（带偏移量），因此不损失任何三角形。 */
  function mergeIslandParts(parts) {
    let vCount = 0, iCount = 0;
    for (let i = 0; i < parts.length; i++) {
      const g = parts[i].geo;
      vCount += g.attributes.position.count;
      iCount += g.index ? g.index.count : g.attributes.position.count;
    }
    const pos = new Float32Array(vCount * 3);
    const nrm = new Float32Array(vCount * 3);
    const col = new Float32Array(vCount * 3);
    const idx = vCount > 65535 ? new Uint32Array(iCount) : new Uint16Array(iCount);

    /* 逐属性通用搬运：源几何多带的属性（极致档的 aGloss / aWet / aFoam）
       自动跟上 —— 以后再加逐顶点属性不用回来改这个函数。
       position / normal / color 有各自的特殊处理（要旋转、要按部件偏移），
       所以先排除掉。 */
    const extra = [];
    Object.keys(parts[0].geo.attributes).forEach(function (name) {
      if (name === 'position' || name === 'normal' || name === 'color') return;
      extra.push({ name: name, arr: new Float32Array(vCount) });
    });

    let vOff = 0, iOff = 0;
    const v = new THREE.Vector3();
    for (let p = 0; p < parts.length; p++) {
      const part = parts[p];
      const g = part.geo;
      const P = g.attributes.position;
      const N = g.attributes.normal;
      const C = g.attributes.color;
      const cos = Math.cos(part.rotY), sin = Math.sin(part.rotY);

      for (let i = 0; i < P.count; i++) {
        /* 先绕 Y 旋转，再平移。用最朴素的手写旋转，避免依赖 Matrix4
           （合并阶段在加载时跑一次，但这样更容易看懂）。 */
        const x = P.getX(i), y = P.getY(i), z = P.getZ(i);
        const rx = x * cos + z * sin;
        const rz = -x * sin + z * cos;
        const o = (vOff + i) * 3;
        pos[o] = rx + part.x;
        pos[o + 1] = y + part.y;
        pos[o + 2] = rz + part.z;

        v.set(N.getX(i), N.getY(i), N.getZ(i));
        const nx = v.x * cos + v.z * sin;
        const nz = -v.x * sin + v.z * cos;
        nrm[o] = nx; nrm[o + 1] = v.y; nrm[o + 2] = nz;

        col[o] = C.getX(i); col[o + 1] = C.getY(i); col[o + 2] = C.getZ(i);
      }

      if (g.index) {
        for (let i = 0; i < g.index.count; i++) idx[iOff + i] = g.index.getX(i) + vOff;
        iOff += g.index.count;
      } else {
        for (let i = 0; i < P.count; i++) idx[iOff + i] = i + vOff;
        iOff += P.count;
      }
      vOff += P.count;
    }

    /* 额外属性按部件顺序拼接（都是标量，与旋转无关，原样搬） */
    for (let e = 0; e < extra.length; e++) {
      const out = extra[e].arr;
      let off = 0;
      for (let p = 0; p < parts.length; p++) {
        const src = parts[p].geo.attributes[extra[e].name];
        const n = parts[p].geo.attributes.position.count;
        for (let i = 0; i < n; i++) out[off + i] = src.getX(i);
        off += n;
      }
    }

    const merged = new THREE.BufferGeometry();
    merged.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    merged.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    merged.setAttribute('color', new THREE.BufferAttribute(col, 3));
    for (let e = 0; e < extra.length; e++) {
      merged.setAttribute(extra[e].name, new THREE.BufferAttribute(extra[e].arr, 1));
    }
    merged.setIndex(new THREE.BufferAttribute(idx, 1));
    merged.computeBoundingSphere();
    return merged;
  }

  /* ==================================================== 树（极致档，低模）
   * 一根树干 + 三层锥形树冠，带顶点色（树干褐、树冠两档绿）。
   * 【为什么树干埋进地里 9 米】
   *   山体是三角面拼出来的，解析表面与网格之间最多差半个环距（几米）。
   *   与其去猜"每棵树该往下沉多少"，不如把树干直接往下延伸 ——
   *   埋掉的那截永远看不见，而树冠一定在地面之上。这是最省心的做法，
   *   比任何"采样精度补偿"都可靠。 */
  function mergeColored(list) {
    let n = 0, ic = 0;
    for (let i = 0; i < list.length; i++) {
      const g = list[i].geo;
      n += g.attributes.position.count;
      ic += g.index ? g.index.count : g.attributes.position.count;
    }
    const pos = new Float32Array(n * 3);
    const nrm = new Float32Array(n * 3);
    const col = new Float32Array(n * 3);
    const idx = vCountIndex(n, ic) ;
    let vo = 0, io = 0;
    for (let i = 0; i < list.length; i++) {
      const it = list[i], g = it.geo;
      const P = g.attributes.position, N = g.attributes.normal;
      const oy = it.y || 0, c = it.color;
      for (let k = 0; k < P.count; k++) {
        const o = (vo + k) * 3;
        pos[o] = P.getX(k); pos[o + 1] = P.getY(k) + oy; pos[o + 2] = P.getZ(k);
        nrm[o] = N.getX(k); nrm[o + 1] = N.getY(k); nrm[o + 2] = N.getZ(k);
        col[o] = c[0]; col[o + 1] = c[1]; col[o + 2] = c[2];
      }
      if (g.index) {
        for (let k = 0; k < g.index.count; k++) idx[io + k] = g.index.getX(k) + vo;
        io += g.index.count;
      } else {
        for (let k = 0; k < P.count; k++) idx[io + k] = k + vo;
        io += P.count;
      }
      vo += P.count;
    }
    const m = new THREE.BufferGeometry();
    m.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    m.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    m.setAttribute('color', new THREE.BufferAttribute(col, 3));
    m.setIndex(new THREE.BufferAttribute(idx, 1));
    m.computeBoundingSphere();
    return m;
  }

  /* 索引位宽按顶点数自动选（树/裙都可能超过 65535） */
  function vCountIndex(n, ic) {
    return n > 65535 ? new Uint32Array(ic) : new Uint16Array(ic);
  }

  let _treeGeo = null;
  function treeGeometry() {
    if (_treeGeo) return _treeGeo;
    const T = CFG.world.tree;
    /* 树干：12.4m 高，中心放在 (3.4 − 12.4/2) → 顶到 +3.4m、底到 −9m。
       树干与三层锥形树冠全部 openEnded：树干上下两个盖看不见（顶被树冠
       挡住、底埋在地下），锥的底盖朝下同样看不见 —— 而它们占了足足一半
       面数。省掉后一棵树 5×2 + 3×6 = 28 面，四万棵也就 112 万面。 */
    const trunk = new THREE.CylinderGeometry(0.34, 0.58, 12.4, 5, 1, true);
    trunk.translate(0, 3.4 - 12.4 / 2, 0);
    const c1 = new THREE.ConeGeometry(2.55, 4.6, 6, 1, true); c1.translate(0, 4.5, 0);
    const c2 = new THREE.ConeGeometry(1.95, 3.9, 6, 1, true); c2.translate(0, 7.3, 0);
    const c3 = new THREE.ConeGeometry(1.30, 3.2, 6, 1, true); c3.translate(0, 9.7, 0);
    _treeGeo = mergeColored([
      { geo: trunk, color: T.trunk },
      { geo: c1, color: T.canopyLow },
      { geo: c2, color: T.canopyHigh },
      { geo: c3, color: T.canopyHigh }
    ]);
    return _treeGeo;
  }

  /* ============================================ 立体云块（极致档，真 3D）
   * 【为什么不是贴片】
   *   贴片再写实也是"一张画"：飞近了没有厚度、没有自遮挡、侧面看是一条线。
   *   极致档改成真体积 —— 每朵云 = 6~9 个"瓣"，每瓣是一个被三维正弦
   *   扰动的球，整体按积云的形态排布（宽底座 + 若干穹顶 + 侧鼓包），
   *   最后统一归一化到"水平半径 = 1、高度 = squash"，于是实例的
   *   scale 就等于云的**半径（米）**，摆位直观。
   *
   * 【顶点色的三件事】上白下灰（受光顶/背光底）、瓣间缝隙压暗（体积感
   *   的来源，也是"平底穹顶"那张贴片做不到的事）、轻微抖动避免死板。
   *
   * 【法线为什么用解析式而不是 computeVertexNormals】
   *   为了平滑。低模球做逐面法线会是一片多面体（硬边），而云必须软。
   *   径向外法线 + 归一化/压扁的逆变换 → 天然光滑，也省掉一次全网格遍历。 */
  const _lobeCache = Object.create(null);
  /* 瓣的模板几何。**用球而不是二十面体**：
     · 二十面体在 r149 是**非索引**的（80 面 = 240 个重复顶点），
       便宜的面数与顶点数之比很差；而且 detail=1 时轮廓是个 20 面体，
       远看是一块**平板晶片** —— 实测截图里那排"飞碟"就是这么来的。
     · UV 球 12 段 × 9 环 = 192 面、只有 117 个顶点（索引），
       轮廓是 12 边形，圆得多，顶点数还只有原来的 1/2。
     法线不用它自带的（会在 UV 接缝处露馅），统一用解析法线重写。 */
  function lobeTemplate(seg, ring) {
    const k = seg + 'x' + ring;
    if (_lobeCache[k]) return _lobeCache[k];
    const g = new THREE.SphereGeometry(1, seg, ring);
    _lobeCache[k] = g;
    return g;
  }

  function makeCloudLumpGeometry(seed, cfg) {
    const rand = makeDetRand(seed);
    const tpl = lobeTemplate(cfg.lobeSegments || 12, cfg.lobeRings || 9);
    const P = tpl.attributes.position;
    const vc = P.count;

    /* ---- 球团的排布：一堆大小混搭的小球挤成一朵棉絮 ----
       球心在**球壳**上随机分布（分布半径乘 rand^0.42 → 偏外）：外层因此
       比中心密一点 —— 中心那几颗反正会被外面的挡住，把顶点预算花在
       外轮廓上更划算。半径按 rand^0.75 取（偏区间下半段）：小球团多、
       大球团少，一朵云才有几个撑体积的"主团"和一堆填缝的小团。 */
    const lobes = [];
    const n = Math.max(4, Math.round(rand(cfg.lobesMin, cfg.lobesMax)));
    const rMin = cfg.lobeRMin === undefined ? 0.20 : cfg.lobeRMin;
    const rMax = cfg.lobeRMax === undefined ? 0.48 : cfg.lobeRMax;
    const spread = cfg.spread === undefined ? 0.54 : cfg.spread;
    const flatY = cfg.flat === undefined ? 0.86 : cfg.flat;
    for (let i = 0; i < n; i++) {
      const dir = rand(0, TAU);
      const el = Math.acos(U.clamp(rand(-1, 1), -1, 1));
      const rr = spread * Math.pow(rand(0.05, 1), 0.42);
      /* 指数 1.25（>1）→ **偏向小球团**。用 <1 的指数会让绝大多数球团
         顶到 rMax，一朵云就成了几个同样大的球拼起来的"葡萄串"。 */
      const r = rMin + (rMax - rMin) * Math.pow(rand(0, 1), 1.25);
      lobes.push({
        x: Math.sin(el) * Math.cos(dir) * rr,
        y: Math.cos(el) * rr * flatY,
        z: Math.sin(el) * Math.sin(dir) * rr,
        r: r, sy: rand(0.84, 1.0),
        /* 每团一个独立的亮度偏移 —— 远看是"一团团棉絮"而不是一整块。
           这是"棉絮感"里最便宜也最有效的一招。 */
        shade: rand(-1, 1),
        /* 遮蔽判定的半径取到**球半径的 1.05 倍**：两个球团之间的凹陷
           恰好落在"到两个球心的距离都 ≈ 各自半径"的位置上，阈值若取在
           半径本身（0.86r）就永远擦不到，缝隙压暗会整体失效 ——
           这正是上一版云"看不出是一团团"的原因。 */
        rc: r * 1.05
      });
    }

    const nv = lobes.length * vc;
    const rawP = new Float32Array(nv * 3);
    const lobeOf = new Uint8Array(nv);
    let yMin = Infinity, yMax = -Infinity, hMax = 1e-6;
    /* ---- 第一遍：径向噪声扰动（每个瓣用不同相位，形状才不互相重复）----
       两个倍频：
         · 低频（约 1 个波/半径）→ 决定"这朵云是个什么形状"（长条/圆墩）；
         · 高频（约 1.5~2 个波/半径）→ 表面的**花椰菜小鼓包**。
       只有低频时，低模球会渲染成一颗光滑的鹅卵石（第一版实测就是
       "白沙发靠垫"）。频率也不能再往上抬 —— 12 段 × 9 环的球采不住，
       会退化成一片噪声乱纹。 */
    for (let L = 0; L < lobes.length; L++) {
      const lb = lobes[L];
      for (let i = 0; i < vc; i++) {
        const ux = P.getX(i), uy = P.getY(i), uz = P.getZ(i);
        const lo = Math.sin(ux * 3.1 + uy * 1.7 + L * 1.7 + seed * 0.37) * 0.34 +
                   Math.sin(uy * 4.3 - uz * 1.9 - L * 2.3 + seed * 1.31) * 0.24 +
                   Math.sin(uz * 3.7 + ux * 2.3 + L * 3.1 + seed * 0.71) * 0.18;
        const hi = Math.sin(ux * 9.4 - uy * 4.1 + L * 4.9 + seed * 2.17) * 0.11 +
                   Math.sin(uy * 8.6 + uz * 5.3 - L * 1.3 + seed * 3.53) * 0.09 +
                   Math.sin(uz * 10.1 - ux * 3.9 + L * 2.9 + seed * 2.81) * 0.07;
        const nz = 1 + cfg.noise * (lo + hi);
        const o = (L * vc + i) * 3;
        rawP[o] = lb.x + ux * lb.r * nz;
        rawP[o + 1] = lb.y + uy * lb.r * lb.sy * nz;
        rawP[o + 2] = lb.z + uz * lb.r * nz;
        lobeOf[L * vc + i] = L;
        if (rawP[o + 1] < yMin) yMin = rawP[o + 1];
        if (rawP[o + 1] > yMax) yMax = rawP[o + 1];
        const h = Math.hypot(rawP[o], rawP[o + 2]);
        if (h > hMax) hMax = h;
      }
    }

    /* ---- 归一化：水平半径 → 1，高度 → squash（积云是"宽扁"的）---- */
    const hRange = Math.max(yMax - yMin, 1e-4);
    const squash = cfg.squash || 0.6;
    const sxz = 1 / hMax;
    const sy = squash / hRange;
    const floorY = (cfg.baseFlatten === undefined ? 0.10 : cfg.baseFlatten) * squash;
    const cBase = cfg.baseColor, cTop = cfg.topColor;

    const pos = new Float32Array(nv * 3);
    /* 法线不在这里算 —— 最后统一交给 computeVertexNormals（见函数末尾的
       "法线为什么不能用解析式"那一大段）。 */
    const col = new Float32Array(nv * 3);

    for (let i = 0; i < nv; i++) {
      const o = i * 3;
      const rx = rawP[o], ry = rawP[o + 1], rz = rawP[o + 2];
      let px = rx * sxz, pz = rz * sxz;
      let py = (ry - yMin) * sy;
      /* 平底钳制：再补一点点噪声，免得底面是一块数学平面、
         掠射视角下露出"刀口"。 */
      const jit = hash01(i * 7 + 3, seed);
      if (py < floorY + 0.03 * squash * jit) py = floorY + 0.03 * squash * jit;
      pos[o] = px; pos[o + 1] = py; pos[o + 2] = pz;

      /* 顶点色：两层明暗 + 球团间缝隙遮蔽 + 每团独立的明暗 + 抖动 */
      const t = py / squash;
      const up = U.smoothstep(0.08, 0.92, t);          // 整朵云：下灰上白
      /* 每个球团**自己的上下**（团顶白、团底灰）。这一层是"棉絮"与
         "一颗光滑的鹅卵石"的分界：只有整朵云的大尺度明暗时，十六个球团
         会被光照揉成一个连续曲面，看不出是"一团团"。 */
      const lobeUp = 0.5 + 0.5 * P.getY(i % vc);
      const mixUp = U.clamp01(0.70 * up + 0.30 * lobeUp);
      /* 缝隙遮蔽取**连续权重**而不是"命中计数"：顶点越陷进邻近球团里，
         压得越暗。计数式只有 0/1/2 三档，团块之间会出现一圈硬边；
         连续式得到的是一条柔和的暗缝 —— 那正是棉絮团之间的接缝。 */
      let occ = 0;
      for (let L = 0; L < lobes.length; L++) {
        if (L === lobeOf[i]) continue;
        const q = lobes[L];
        const dx = px - q.x * sxz, dy = py - (q.y - yMin) * sy, dz = pz - q.z * sxz;
        const d2 = dx * dx + dy * dy + dz * dz;
        const rr = q.rc * sxz;
        if (d2 < rr * rr) occ += 1 - Math.sqrt(d2) / rr;
      }
      const crev = 1 - cfg.crevice * Math.min(occ, 2.0) * 0.55;
      /* 每团的独立亮度偏移 —— 十六个球团各亮各的，"一堆棉絮"就是这样读出来的 */
      const sh = 1 + lobes[lobeOf[i]].shade * (cfg.lobeShade || 0.08);
      const jf = (0.94 + 0.12 * jit) * crev * sh;
      col[o] = U.lerp(cBase[0], cTop[0], mixUp) * jf;
      col[o + 1] = U.lerp(cBase[1], cTop[1], mixUp) * jf;
      col[o + 2] = U.lerp(cBase[2], cTop[2], mixUp) * jf;
    }

    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    /* 【索引必须**每个球团各来一份**，并把模板索引整体偏移 L×vc】
       旧代码是 `setIndex(tpl.index.clone())` —— 模板索引只覆盖 0~vc-1，
       于是只有**第 0 个球团**进得了索引，其余几十个球团的顶点全是死顶点，
       一个三角形都不画（实测：4347 个顶点、240 个索引）。这就是
       "云永远是一颗光滑的球"的根因 —— 无论把球团调得多小多碎，
       真正被渲染的始终只有最初那一颗，明暗与缝隙自然也全都在它身上。
       代价：修复后一朵云约 1.2 万面（58 团 × 240），44 朵约 60 万面。 */
    const tplIdx = tpl.index;
    const ic = tplIdx.count * lobes.length;
    const idxArr = vCountIndex(nv, ic);
    let io = 0;
    for (let L = 0; L < lobes.length; L++) {
      const off = L * vc;
      for (let k = 0; k < tplIdx.count; k++) idxArr[io++] = tplIdx.getX(k) + off;
    }
    g.setIndex(new THREE.BufferAttribute(idxArr, 1));

    /* 【法线为什么不能用"瓣心→顶点"的解析式】
       第一版就是那么写的，结果：轮廓是鼓的，表面却是一颗光滑的鹅卵石 ——
       因为解析径向法线**看不见噪声位移造成的鼓包**，鼓包全部被平滑掉了。
       云要像云，靠的正是这些鼓包的明暗。所以老老实实从几何体算：
       球模板是索引几何，computeVertexNormals 做邻面平均 → 天然平滑。 */
    g.computeVertexNormals();

    /* ……但球模板的 UV 接缝（s=0 与 s=1 是两份顶点，位置重合）会被
       各自平均 → 一条经线上留下一道折痕。所以补一遍"同位顶点法线合并"：
       按量化坐标分组，组内求平均再归一化。位移是**位置的函数**，
       两份接缝顶点位移完全相同，所以量化到 1e-4 一定能配上。
       （只有模板那 117×8 个顶点，代价可以忽略。） */
    const nAttr = g.attributes.normal;
    const pAttr = g.attributes.position;
    const group = Object.create(null);
    const gid = new Int32Array(nAttr.count);
    const gsum = [];
    for (let i = 0; i < nAttr.count; i++) {
      const k = Math.round(pAttr.getX(i) * 1e4) + '_' +
                Math.round(pAttr.getY(i) * 1e4) + '_' +
                Math.round(pAttr.getZ(i) * 1e4);
      let id = group[k];
      if (id === undefined) {
        id = gsum.length;
        group[k] = id;
        gsum.push([0, 0, 0]);
      }
      const s = gsum[id];
      s[0] += nAttr.getX(i); s[1] += nAttr.getY(i); s[2] += nAttr.getZ(i);
      gid[i] = id;
    }
    for (let i = 0; i < nAttr.count; i++) {
      const s = gsum[gid[i]];
      const l = Math.hypot(s[0], s[1], s[2]) || 1;
      nAttr.setXYZ(i, s[0] / l, s[1] / l, s[2] / l);
    }
    nAttr.needsUpdate = true;

    g.computeBoundingSphere();
    return g;
  }

  /* 云块模板缓存：全场云团共用 6 份几何体（只有缩放与朝向不同）。
     和 _icoCache 同理 —— 缓存在模块级而不是实例上，来回切材质重建云层
     时不会一盘盘地漏几何（探针 ⑮ 专门查这个）。 */
  const _lumpCache = [];
  function cloudLumpTemplate(idx, cfg) {
    if (_lumpCache[idx]) return _lumpCache[idx];
    const g = makeCloudLumpGeometry(0x51ed2701 + idx * 7919, cfg);
    g.name = 'cloudLump' + idx;
    _lumpCache[idx] = g;
    return g;
  }

  /* ===================================== 沙滩 / 浅海裙的公共半径公式
   * 【为什么必须共用】沙滩外缘与浅海裙内缘是同一条岸线。两处各写一份
   * 半径公式，只要差一点点就会露出问题：内缘偏小 → 两圈之间夹一圈深海色
   * 的缝；内缘偏大 → 半透明的裙叠在沙上，出现一圈生硬的色边。
   * 所以"岸线在哪"只在这里定义一次。 */
  function beachWidthOf(geo, cfg) {
    const B = cfg.beach;
    const r = (geo && geo.userData.baseRadius) || 0;
    const k = U.clamp01((r - B.radMin) / Math.max(1, B.radMax - B.radMin));
    return B.widthMin + (B.widthMax - B.widthMin) * k;
  }

  /* 逐方位角的沙滩外缘半径。宽度上叠两个低频方位角噪声 ——
     等宽的圆环看起来像"套了个救生圈"，抖动之后就成了一段段自然的海湾。 */
  function beachOuterR(prof, width, ang, jitter) {
    return prof.radiusAt(0, ang) +
      width * (1 + (angNoiseP(ang, 11, 4.7) - 0.5) * jitter * 2 +
                   (angNoiseP(ang, 27, 9.3) - 0.5) * jitter * 0.8);
  }

  /* ========================================== 山脚沙滩（极致档，1 批次）
   * 从岩壁水线处向外铺开的一圈缓坡沙面。内缘按**逐方位角**取岛体自身
   * 半径 × innerSink（钻进岩体里），多出来的部分被岩壁按深度测试裁掉 ——
   * 于是岸线自然贴合不规则的岛形，不需要任何轮廓裁剪计算。
   * 高度从 topY 线性降到 outY（水面以下），坡度即 (topY−outY)/宽度 ≈ 1:12。
   * 顶点色按**世界高度**分三段：干沙 → 湿沙（浪打得到的那一条）→ 水下沙。 */
  function mergeBeachParts(parts, cfg) {
    const B = cfg.beach;
    const SEG = B.seg, RING = B.ring;
    const vPer = (SEG + 1) * (RING + 1);
    const iPer = SEG * RING * 6;
    const n = parts.length;
    const pos = new Float32Array(n * vPer * 3);
    const col = new Float32Array(n * vPer * 3);
    const idx = vCountIndex(n * vPer, n * iPer);
    const dry = B.dry, wet = B.wet, sub = B.sub;
    const R0 = new Float32Array(SEG + 1);
    const R1 = new Float32Array(SEG + 1);
    let vo = 0, io = 0;

    for (let p = 0; p < n; p++) {
      const it = parts[p];
      const geo = it.geo;
      const prof = geo && geo.userData.profile;
      if (!prof || !prof.radiusAt) continue;
      const width = beachWidthOf(geo, cfg);
      /* 半径表只依赖方位角 → 先算一圈存下来，径向各环复用。
         否则要算 (RING+1)×(SEG+1) 次二分反解，切档会明显变慢。 */
      for (let s = 0; s <= SEG; s++) {
        const ang = (s / SEG) * TAU;
        R0[s] = prof.radiusAt(0, ang) * B.innerSink;
        R1[s] = beachOuterR(prof, width, ang, B.edgeJitter);
      }
      const cos = Math.cos(it.rotY), sin = Math.sin(it.rotY);
      const base = vo;
      const yExp = B.curve || 0.8;
      for (let j = 0; j <= RING; j++) {
        const t = j / RING;
        /* 半径水平等分，**高度**走 t^curve（curve<1）—— 于是靠山那一段
           坡度陡、往外越来越平，形成"从山体边上顺滑地铺下来"的滩面。 */
        const yf = Math.pow(t, yExp);
        for (let s = 0; s <= SEG; s++) {
          const ang = (s / SEG) * TAU;
          const r0 = R0[s], r1 = R1[s];
          const r = r0 + (r1 - r0) * t;
          let y = B.topY + (B.outY - B.topY) * yf;
          /* 沙面起伏：两个低频正弦在 (r, ang) 上交叉 —— 一块绝对平整的
             斜面在阳光下会像塑料板，微微起伏才有沙的质感。 */
          y += (Math.sin(r * 0.019 + ang * 6.0) * 0.62 +
                Math.sin(r * 0.041 - ang * 13.0 + 1.7) * 0.38) * B.bump;
          const lx = Math.cos(ang) * r, lz = Math.sin(ang) * r;
          const o = vo * 3;
          pos[o] = it.x + lx * cos + lz * sin;
          pos[o + 1] = y;
          pos[o + 2] = it.z - lx * sin + lz * cos;

          const kWet = 1 - U.smoothstep(B.wetTop - B.wetFade, B.wetTop, y);
          const kSub = 1 - U.smoothstep(B.outY * 0.72, 0, y);
          let cr = dry[0] + (wet[0] - dry[0]) * kWet;
          let cg = dry[1] + (wet[1] - dry[1]) * kWet;
          let cb = dry[2] + (wet[2] - dry[2]) * kWet;
          cr += (sub[0] - cr) * kSub;
          cg += (sub[1] - cg) * kSub;
          cb += (sub[2] - cb) * kSub;
          /* 沙纹：沿径向的稀疏条纹（低频，避免顶点间隔下的走样） */
          const jj = 1 + (Math.sin(r * 0.033 + ang * 9.0) * 0.6 +
                          Math.sin(r * 0.014 - ang * 19.0 + 2.3) * 0.4) * B.grain;
          col[o] = cr * jj; col[o + 1] = cg * jj; col[o + 2] = cb * jj;
          vo++;
        }
      }
      for (let j = 0; j < RING; j++) {
        for (let s = 0; s < SEG; s++) {
          const a0 = base + j * (SEG + 1) + s;
          const b0 = a0 + 1;
          const c0 = a0 + (SEG + 1);
          const d0 = c0 + 1;
          idx[io++] = a0; idx[io++] = c0; idx[io++] = b0;
          idx[io++] = b0; idx[io++] = c0; idx[io++] = d0;
        }
      }
    }

    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.computeVertexNormals();
    g.computeBoundingSphere();
    return g;
  }

  /* ============================================== 浅海裙（极致档，1 批次）
   * 每个岛一圈半透明青色环，全部合并成一个绘制批次。
   * 内缘半径**故意钻到沙滩里面**（沙滩外缘 × skirtOverlap，且沙滩本身
   * 又钻进了岩体）：多出来的部分被岩石/沙面按深度挡掉，于是可见部分的
   * 形状自然就是"沙与水交界的那条线"，不需要任何裁剪计算。
   * aAlpha 从内缘 1 衰减到外缘 0，颜色由深海色渐变到浅海色。 */
  function mergeSkirtParts(parts, cfg) {
    /* SEG 与沙滩一致（96）—— 两条岸线用同一套方位角分段，插值误差最小。 */
    const SEG = 96, RING = 5;
    const vPer = (SEG + 1) * (RING + 1);
    const iPer = SEG * RING * 6;
    const n = parts.length;
    const pos = new Float32Array(n * vPer * 3);
    const alp = new Float32Array(n * vPer);
    const idx = vCountIndex(n * vPer, n * iPer);
    const RIN = new Float32Array(SEG + 1);
    const hasBeach = !!(cfg.beach && cfg.beach.skirtOverlap);
    let vo = 0, io = 0;
    for (let p = 0; p < n; p++) {
      const it = parts[p];
      /* 岛的最大半径记在几何体的 userData 上（位移之后实测的那个），
         部件对象本身没有 maxR —— 早先这里直接读 it.maxR，得到 undefined，
         于是整条裙的顶点全是 NaN（three 会刷 "computed radius is NaN"）。 */
      const maxR = it.geo ? it.geo.userData.maxR : it.maxR;
      const prof = it.geo && it.geo.userData.profile;
      const cos = Math.cos(it.rotY), sin = Math.sin(it.rotY);
      const base = p * vPer;
      /* 内缘逐方位角取"沙滩外缘 × skirtOverlap"（略钻进沙里，
         重叠部分被沙面按深度挡掉，两圈之间因此既不出缝也不出硬边）。
         几何异常、没有 profile 时退回原来的常数半径 ——
         宁可裙的位置差一点，也不要整条裙消失。 */
      if (prof && prof.radiusAt && hasBeach) {
        const width = beachWidthOf(it.geo, cfg);
        for (let s = 0; s <= SEG; s++) {
          const ang = (s / SEG) * TAU;
          RIN[s] = beachOuterR(prof, width, ang, cfg.beach.edgeJitter) *
                   cfg.beach.skirtOverlap;
        }
      } else {
        RIN.fill(maxR * 0.90);
      }
      for (let j = 0; j <= RING; j++) {
        const t = j / RING;
        /* 半径向外非线性展开（近岸密、远处疏）—— alpha 的变化主要
           集中在靠岸那一小段，这样取样最划算。 */
        const k = Math.pow(t, 0.72);
        const a = Math.pow(U.clamp01(1 - k), 1.5);
        for (let s = 0; s <= SEG; s++) {
          const ang = (s / SEG) * TAU;
          const r = RIN[s] + cfg.skirtWidth * k;
          const lx = Math.cos(ang) * r, lz = Math.sin(ang) * r;
          const o = vo * 3;
          pos[o] = it.x + lx * cos + lz * sin;
          pos[o + 1] = cfg.skirtY;
          pos[o + 2] = it.z - lx * sin + lz * cos;
          alp[vo] = a;
          vo++;
        }
      }
      for (let j = 0; j < RING; j++) {
        for (let s = 0; s < SEG; s++) {
          const a0 = base + j * (SEG + 1) + s;
          const b0 = a0 + 1;
          const c0 = a0 + (SEG + 1);
          const d0 = c0 + 1;
          idx[io++] = a0; idx[io++] = c0; idx[io++] = b0;
          idx[io++] = b0; idx[io++] = c0; idx[io++] = d0;
        }
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('aAlpha', new THREE.BufferAttribute(alp, 1));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.computeBoundingSphere();
    return g;
  }

  const World = {

    scene: null,
    sunDir: new THREE.Vector3(0.532, 0.375, -0.759).normalize(),
    groundHeightAt: function () { return 0; },   // 由岛屿列表覆盖

    islands: [],
    _sky: null,
    _sea: null,
    renderer: null,
    _sunLight: null,
    _hemi: null,
    _islandGroup: null,

    /* ---- 材质档位（settings.material，由 12-game 转发过来）----
       'ultra'  极致：精致档 + 微涟漪海面 + 自写着色器山体（逐顶点反射/潮线
                      湿身/泡沫带/浅海裙）+ 山上的低模树 + **真 3D 低模云块**。
                      （**默认**，本轮起新玩家/脏存档默认进极致档）
       'fine'   精致：程序化海面 + 加密岛屿（老玩家存档保留的选项）
       'smooth' 流畅：原来的 Phong 海面 + 原来的低多边形岛屿（一行未改）
       切换 = 重建海面材质、岛屿几何与云层，旧资源当场释放。 */
    quality: 'ultra',

    /* 归一化材质档位：白名单以外的值一律落到 'ultra'（默认档）。
       设置项是从 localStorage 读出来的，旧版本可能存着已删除的档名，
       所以每个入口都必须过一遍这个函数。 */
    _normQuality(mode) {
      return (mode === 'smooth' || mode === 'fine') ? mode : 'ultra';
    },

    /* ---- 云（静态云团，见 _buildClouds / update）---- */
    _cloudPuffs: [],         // 全部云物件（精致/流畅=贴片：逐帧视向对齐；
                             // 极致=粒子云 → 这里为空，见 _cloudParts）
    /* 【33 轮三版】极致档专属：粒子云的 1 个批次（静态实例缓冲，不逐帧改） */
    _cloudParts: null,
    _cloudPartsMat: null,
    _cloudPartGeo: null,
    _cloudPartCount: 0,
    /* 【33 轮】极致档专属：海面云影（1 个 InstancedMesh）+ 高空云层（面片数组） */
    _cloudShadows: null,
    _cloudDecks: null,
    _clouds3D: false,        // true = 极致档的真 3D 云块（不公告板、不推开）
    _cloudMats3: null,       // 极致档云材质（每层一个，uEye/uFog 每帧喂）
    cloudVolumes: [],        // 云团包围数据 {x,y,z,r[,hy]}，穿云判定用
    cloudFactor: 0,          // 0 晴空 → 1 云中深处（11-hud.js 白幕用）
    _islandUltraMat: null,   // 极致档岛屿着色器材质（uEye 每帧喂）

    /* -------------------------------------------------------------- init */
    init(scene, renderer) {
      this.scene = scene;
      this.renderer = renderer;
      setupColorPipeline(renderer);

      /* 材质档位要在**建海面之前**定下来，否则会先用精致建一遍再重建。
         12-game 启动时已把本机存档里的选择写进 CFG.world.materialQuality。 */
      this.quality = this._normQuality(CFG.world.materialQuality);
      /* 【本轮】极致档专属光影的开关。只在 ultra 为真 —— 其它档位一个
         draw call 都不多花（用户明确要求"新光影只在极致生效"）。 */
      this.shadowsOn = this.quality === 'ultra';

      const fogColor = new THREE.Color(0xa9c6dd);
      scene.fog = new THREE.Fog(fogColor.getHex(), CFG.world.fogNear, CFG.world.fogFar);
      this._fogColor = fogColor;

      this._buildSky(scene);
      this._buildSea(scene);
      this._buildIslands(scene);
      this._buildClouds(scene);
      this._buildLights(scene);

      /* 存档/大厅选定的模式在这里落一次（此时灯与海面材质都已就绪） */
      this.applyMode(CFG.mode.current || 'day');

      return this;
    },

    /* ------------------------------------------------- 切换材质档位（流畅/精致/极致）
       海面材质、岛屿几何与云层都重建。天空与光照与材质无关，保持不动。
       云从本轮起也进了材质体系（极致档换写实积云），所以也要跟着重来。
       旧资源当场释放（材质、几何、纹理克隆），避免来回切换积累显存。 */
    setMaterialQuality(mode) {
      const m = this._normQuality(mode);
      const force = !!this._forceRebuild;      // 战区切换要强制重建（见 setTheater）
      this._forceRebuild = false;
      if (!force && this.quality === m && this._sea && this._islandGroup && this._cloudGroup) return m;
      this.quality = m;
      if (!this.scene) return m;

      if (this._sea) {
        this.scene.remove(this._sea);
        if (this._seaGeo) this._seaGeo.dispose();
        if (this._seaMat) {
          const u = this._seaMat.uniforms || {};
          if (u.uMap && u.uMap.value && u.uMap.value !== this._seaTex) u.uMap.value.dispose();
          if (u.uNormal && u.uNormal.value) u.uNormal.value.dispose();
          this._seaMat.dispose();
        }
        if (this._seaTex) this._seaTex.dispose();
        this._sea = this._seaMat = this._seaGeo = this._seaTex = null;
      }
      if (this._islandGroup) {
        this.scene.remove(this._islandGroup);
        this._islandGroup.traverse(function (o) {
          if (o.geometry) o.geometry.dispose();
          if (o.material) o.material.dispose();
        });
        this._islandGroup = null;
      }
      this.islands = [];

      /* 云全部挂在 _cloudGroup 下。**只释放材质，不释放几何** ——
         精致档的 puffGeo 是全场共用的一张 1×1 平面；极致档的云块几何是
         模块级 _lumpCache 里的 6 份共用模板。释放了都会让新云没有几何可用。 */
      if (this._cloudGroup) {
        this.scene.remove(this._cloudGroup);
        this._cloudGroup.traverse(function (o) { if (o.material) o.material.dispose(); });
        this._cloudGroup = null;
      }
      this._cloudPuffs = [];
      this._cloudMats3 = null;
      this._clouds3D = false;
      this.cloudVolumes = [];
      this.cloudFactor = 0;
      this._islandUltraMat = null;
      /* 粒子云的实例缓冲几何是**每次建场新建**的（不像 puffGeo 是共用模板），
         材质会被上面那句 traverse 释放，几何必须显式 dispose() ——
         否则来回切档会一档攒一份实例缓冲。 */
      if (this._cloudPartGeo) this._cloudPartGeo.dispose();
      this._cloudPartGeo = null;
      this._cloudParts = null;
      this._cloudPartsMat = null;
      this._cloudPartCount = 0;
      /* 云影是 InstancedMesh：实例矩阵是一块**独立的** GPU 缓冲，不跟着几何走，
         必须显式 dispose() 才会释放（否则来回切档会慢慢攒）。
         云层面片用的是共用的 1×1 平面几何 + 克隆贴图 —— 克隆贴图不属于任何
         几何，材质 dispose 也不会带走它，所以这里单独释放。 */
      if (this._cloudShadows && this._cloudShadows.dispose) this._cloudShadows.dispose();
      this._cloudShadows = null;
      if (this._cloudDecks) {
        for (let i = 0; i < this._cloudDecks.length; i++) {
          const t = this._cloudDecks[i].tex;
          if (t) t.dispose();
        }
      }
      this._cloudDecks = null;

      this._buildSea(this.scene);
      this._buildIslands(this.scene);
      this._buildClouds(this.scene);
      /* 旧档位的云材质已被 dispose，列表里全是失效引用；清空后由
         applyMode 重扫新材质（顺带把极致档光影与昼夜模式重新落一次）。 */
      if (this._cloudDim) this._cloudDim.length = 0;
      /* ⚠ 海面基准是**按档位不同**的（精致档用自然色板、极致档用写死的一组），
         所以换完海面必须重新取一次基准，否则还原日间色会串到上一档的色板。 */
      const sc2 = this._seaMat && this._seaMat.uniforms;
      if (this._lightBase && sc2 && sc2.uDeep && sc2.uShallow) {
        this._lightBase.seaDeep = sc2.uDeep.value.clone();
        this._lightBase.seaShallow = sc2.uShallow.value.clone();
      }
      this._syncUltraLights();
      return m;
    },

    /* 战区切换：'islands'（对空，默认）| 'sea'（对海，纯海面）
       只改「岛屿数量」再强制重建地形 —— 海面、云、光照、日夜全部照旧。
       为什么不做成第二份世界：对海只需要"没有岛"，多一套场景反而要同步两份。
       ⚠ 必须走 _forceRebuild：setMaterialQuality 的早退条件（材质档没变）
         会把这次重建吞掉，表现就是"进了海战地图还有岛"。 */
    setTheater(t) {
      const want = (t === 'sea') ? 'sea' : (t === 'coast' ? 'coast' : (t === 'bay' ? 'bay' : (t === 'coast_hd' ? 'coast_hd' : 'islands')));
      if (this._islandCountBase === undefined) {
        this._islandCountBase = CFG.world.islandCount || 26;
        this._arenaBase = {
          ai: CFG.world.aiArenaRadius,
          soft: CFG.world.softBoundary,
          push: CFG.world.boundaryPush
        };
      }
      if (this.theater === want) return want;
      this.theater = want;
      /* 第三版海岸线纵深约 136km：只给 coast_hd 放远雾，避免从 B 方海面望北时
         只见远裁后的对岸海色；离开该图恢复默认雾距。 */
      CFG.world.fogFar = (want === 'coast_hd') ? 100000 : 27000;
      CFG.world.islandCount = (want === 'sea' || want === 'coast' || want === 'bay' || want === 'coast_hd') ? 0 : this._islandCountBase;
      /* 【第 47 轮】对海的战场尺度必须跟着舰队间距放大：
         两支舰队拉到 ±4800 之后，旧的 aiArenaRadius=5200 会把刚起飞的
         舰载机立刻夹回圆心附近（表现为"敌机一出甲板就拐弯往回飞"），
         softBoundary=8200 也会让玩家在敌舰队跟前就被"返航"提示刷屏。
         对空模式的三个值原样缓存/还原，互不影响。 */
      const B = this._arenaBase;
      if (want === 'sea') {
        /* 【第 49 轮】舰队间距 9.6 → 14 km，中间多了一大片空战区，
           AI 的活动圈必须跟着放大，否则推进到中线的飞机会被"夹"回圆心，
           根本飞不到交战区。 */
        CFG.world.aiArenaRadius = 17000;
        CFG.world.softBoundary = 16000;
        CFG.world.boundaryPush = 15500;
      } else {
        var _mapDef = AC.MapRegistry && AC.MapRegistry.get(want), _mw = _mapDef && _mapDef.world;
        CFG.world.aiArenaRadius = (_mw && _mw.aiArenaRadius) || B.ai;
        CFG.world.softBoundary = (_mw && _mw.softBoundary) || B.soft;
        CFG.world.boundaryPush = (_mw && _mw.boundaryPush != null) ? _mw.boundaryPush : ((_mw && _mw.softBoundary) ? (B.push + (_mw.softBoundary - B.soft)) : B.push);
      }
      this.islands = [];
      if (this.scene) {
        this._forceRebuild = true;
        this.setMaterialQuality(this.quality);
      }
      return want;
    },

    /* 设备各向异性过滤上限。海面/陆地都是超大平面 + 高 repeat，
       掠射角下各向异性不足会产生明显的摩尔纹，所以统一开到上限。 */
    _maxAniso() {
      try {
        const c = this.renderer && this.renderer.capabilities;
        if (c && typeof c.getMaxAnisotropy === 'function') {
          return Math.max(1, c.getMaxAnisotropy());
        }
      } catch (e) { /* 老设备/软件光栅化，保守回退 */ }
      return 4;
    },

    _buildSky(scene) {
      /* 天空的三档颜色同时被海面着色器复用（菲涅尔反射的就是这片天），
         所以统一收在这里，海面只读这两个字段 —— 改天空色不用改两处。 */
      this._skyTop = new THREE.Vector3(0.086, 0.325, 0.652);
      this._skyHorizon = new THREE.Vector3(0.741, 0.831, 0.898);

      const geo = new THREE.SphereGeometry(1, 40, 24);
      const mat = new THREE.ShaderMaterial({
        uniforms: {
          uTop: { value: this._skyTop },
          uHorizon: { value: this._skyHorizon },
          uBottom: { value: new THREE.Vector3(0.243, 0.361, 0.463) },
          uSunDir: { value: this.sunDir.clone() },
          uSunColor: { value: new THREE.Vector3(1.0, 0.949, 0.815) },
          uHaze: { value: 0.42 }
        },
        vertexShader: SKY_VERT,
        fragmentShader: SKY_FRAG,
        side: THREE.BackSide,
        depthWrite: false,
        depthTest: false,
        fog: false
      });
      const sky = new THREE.Mesh(geo, mat);
      sky.scale.setScalar(24000);      // 必须小于 camera.far(30000)，否则会被远裁面切掉
      sky.renderOrder = -1000;
      sky.frustumCulled = false;
      scene.add(sky);
      this._sky = sky;
    },

    _buildSea(scene) {
      // 配合"非周期值噪声"贴图：平铺次数不再受摩尔纹约束（值噪声缩小时
      // 只会均匀糊掉），所以取一个能兼顾近距离细节与远距离稳定的中间值。
      // 200 次平铺 ≈ 370m/格。
      const size = CFG.world.seaPlaneSize;
      const rep = CFG.world.seaRepeat;
      /* 只有「流畅」走贴图版 Phong 海面；精致与极致共用同一套程序化着色器，
         差别只在 uniform（极致的 D 层 ampD > 0）。 */
      const procedural = this.quality !== 'smooth';
      /* 精致材质的贴图重复与偏移完全由着色器接管（uRepeat/uOffset），
         所以克隆时把 repeat 归 1，避免两处各说各话。 */
      const tex = AC.TX.cloneRepeat(AC.TX.sea(), procedural ? 1 : rep, procedural ? 1 : rep);
      tex.offset.set(0, 0);
      tex.anisotropy = Math.max(tex.anisotropy || 1, this._maxAniso());
      tex.needsUpdate = true;
      /* 一格贴图覆盖多少米。海面要跟随玩家平移（做无限地平线），
         但贴图必须**锁在世界坐标**里，否则水面图案会像贴在镜头上一样
         跟着玩家走 —— 岛屿在动、海面不动，画面就会"割裂"。
         做法：纹理采样坐标 = uv * repeat + offset。把 uv 里含的平移项
         用 offset 反向补掉，采样坐标就只与**世界位置**有关了。
         锁在世界坐标后，海面和岛屿一样产生相对运动。 */
      const tile = size / rep;

      const mat = procedural
        ? this._makeSeaProcedural(tex, rep, tile, this.quality === 'ultra')
        : this._makeSeaSmooth(tex);

      const geo = new THREE.PlaneGeometry(size, size, 1, 1);
      const sea = new THREE.Mesh(geo, mat);
      sea.rotation.x = -Math.PI / 2;
      sea.position.y = CFG.world.seaLevel;
      sea.frustumCulled = false;
      sea.receiveShadow = false;
      scene.add(sea);
      this._sea = sea;
      this._seaMat = mat;
      this._seaGeo = geo;
      this._seaTex = tex;
      this._seaTile = tile;
    },

    /* ---- 流畅材质：原实现，一行不改 ---- */
    _makeSeaSmooth(tex) {
      return new THREE.MeshPhongMaterial({
        map: tex,
        color: 0xd6e8f5,
        /* 高光刻意收窄：旧版本 shininess=34 配 74km 大平面，太阳直射区
           会糊成一大片死白，把海面纹理和岛屿全冲掉。
           shininess 调高 = 高光变"小亮点"，能量集中而不是铺开。 */
        specular: 0x40566b,
        shininess: 120,
        reflectivity: 0.4
      });
    },

    /* ---- 程序化海面（精致 / 极致共用，差别只在 D 层的 uAmpD）----
       精致：两层尺度 + 白沫 (0.84, 0.40)。
       极致：再加 D 层微涟漪（ampD > 0），并放宽白沫到 (0.78, 0.46)。
       优化点：极致**不新建一张贴图**也不新建 pass，只是多一次法线采样。 */
    _makeSeaProcedural(tex, rep, tile, ultra) {
      const nrm = AC.TX.cloneRepeat(AC.TX.seaNormal(), 1, 1);
      nrm.anisotropy = Math.max(nrm.anisotropy || 1, this._maxAniso());
      nrm.needsUpdate = true;
      const n = AC.CFG.world.seaFine;
      const u = ultra ? (AC.CFG.world.seaUltra || {}) : {};
      return new THREE.ShaderMaterial({
        uniforms: {
          uMap: { value: tex },
          uNormal: { value: nrm },
          uRepeat: { value: new THREE.Vector2(rep, rep) },
          uOffset: { value: new THREE.Vector2(0, 0) },
          uTime: { value: 0 },
          uScaleS: { value: n.scaleS },
          uFlowS: { value: new THREE.Vector2(n.flowS[0] / tile, n.flowS[1] / tile) },
          uFlowC: { value: new THREE.Vector2(n.flowC[0] / tile, n.flowC[1] / tile) },
          /* D 层：ampD = 0 时着色器里整段被跳过（精致档零额外开销）。
             uScaleD 必须 > 0 —— 即使 ampD=0 也要给一个合法值，
             否则 uvD 会是 0 向量（虽然不采样，但别留这种坑）。 */
          uScaleD: { value: u.scaleD || 13.0 },
          uFlowD: { value: new THREE.Vector2(
            (u.flowD ? u.flowD[0] : 3.4) / tile,
            (u.flowD ? u.flowD[1] : 1.5) / tile) },
          uAmpD: { value: u.ampD || 0 },
          uFoam: { value: new THREE.Vector2(
            u.foamLo !== undefined ? u.foamLo : 0.84,
            u.foamGain !== undefined ? u.foamGain : 0.40) },
          uSunDir: { value: this.sunDir.clone() },
          uSunColor: { value: new THREE.Vector3(1.0, 0.949, 0.815) },
          uSkyTop: { value: this._skyTop || new THREE.Vector3(0.086, 0.325, 0.652) },
          uSkyHorizon: { value: this._skyHorizon || new THREE.Vector3(0.741, 0.831, 0.898) },
          uDeep: { value: new THREE.Vector3(n.deep[0], n.deep[1], n.deep[2]) },
          uShallow: { value: new THREE.Vector3(n.shallow[0], n.shallow[1], n.shallow[2]) },
          uFogColor: { value: new THREE.Color(0xa9c6dd) },
          uFogNear: { value: CFG.world.fogNear },
          uFogFar: { value: CFG.world.fogFar }
        },
        vertexShader: SEA_VERT,
        fragmentShader: SEA_FRAG,
        fog: false
      });
    },

    /* ---- 极致档岛屿材质（见 ISLAND_VERT / ISLAND_FRAG）----
       uEye 每帧在 update() 里写入，不依赖 three 的内置 cameraPosition
       （"它被注入到哪个着色器阶段"是版本细节，自己传最稳）。
       天空色复用天空穹顶的那两个常量 —— 岛屿的环境光与天空同源，
       远看才不会有"山比天更蓝/更黄"的割裂。 */
    _makeIslandUltraMaterial() {
      const I = CFG.world.islandUltra;
      const sea = CFG.world.seaFine;
      return new THREE.ShaderMaterial({
        uniforms: {
          uSunDir: { value: this.sunDir.clone() },
          uSunColor: { value: new THREE.Vector3(1.0, 0.949, 0.815) },
          /* 天光用**地平线**那档色，不用天顶色：天顶色是给天空渐变用的
             深蓝，拿它当环境光会把整座山压暗并染上一层蓝（实测比精致档
             的 HemisphereLight 暗一大截，"极致档反而更灰"）。 */
          uSky: { value: (this._skyHorizon || new THREE.Vector3(0.741, 0.831, 0.898)).clone() },
          /* 地面反弹光：暖而暗（草/岩把阳光弹回背光面） */
          uGround: { value: new THREE.Vector3(0.145, 0.150, 0.115) },
          uFogColor: { value: new THREE.Color(0xa9c6dd) },
          uFogNear: { value: CFG.world.fogNear },
          uFogFar: { value: CFG.world.fogFar },
          uSeaDeep: { value: new THREE.Vector3(sea.deep[0], sea.deep[1], sea.deep[2]) },
          uFoamColor: { value: new THREE.Vector3(
            I.foamColor[0], I.foamColor[1], I.foamColor[2]) },
          uShininess: { value: I.shininess },
          uWetShininess: { value: I.wetShininess },
          uWetDarken: { value: I.wetDarken },
          uFoamGain: { value: I.foamGain },
          uEye: { value: new THREE.Vector3() }
        },
        vertexShader: ISLAND_VERT,
        fragmentShader: ISLAND_FRAG,
        /* 顶点色属性（`color`）在 three 的 ShaderMaterial 前缀里是
           **受 USE_COLOR 宏保护**的：不开这个开关，着色器里的 `color`
           就是未声明标识符，直接编译失败。自写着色器吃顶点色必须开。 */
        vertexColors: true,
        fog: false
      });
    },

    /* ---- 浅海裙材质（见 SKIRT_VERT / SKIRT_FRAG）---- */
    _makeSkirtMaterial() {
      const I = CFG.world.islandUltra;
      const sea = CFG.world.seaFine;
      return new THREE.ShaderMaterial({
        uniforms: {
          uShallow: { value: new THREE.Vector3(
            I.shallowColor[0], I.shallowColor[1], I.shallowColor[2]) },
          uDeep: { value: new THREE.Vector3(
            sea.deep[0] * 1.8, sea.deep[1] * 1.8, sea.deep[2] * 1.8) },
          uFogColor: { value: new THREE.Color(0xa9c6dd) },
          uFogNear: { value: CFG.world.fogNear },
          uFogFar: { value: CFG.world.fogFar },
          uAlpha: { value: I.skirtAlpha },
          uTime: { value: 0 },
          uEye: { value: new THREE.Vector3() }
        },
        vertexShader: SKIRT_VERT,
        fragmentShader: SKIRT_FRAG,
        /* 半透明 + depthTest：内缘那圈"钻在岩石里"的部分靠深度测试消掉，
           所以不需要任何裁剪几何。depthWrite 关掉，免得它反过来遮住云。 */
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        fog: false
      });
    },

    /* 沙滩材质：用内置 Phong 而不是岛屿那套自写 shader。
       沙是以**漫反射**为主的表面，不需要逐顶点的高光权重控制；而它必须和
       山体受同一套光（场景里的半球光 + 平行光 + 反向补光），用内置材质最
       省事、光照方向天然一致，也不会漏喂 uEye。specular 压得很低 ——
       沙子不反光，只留一点点让干沙有细微的颗粒亮闪。 */
    _makeBeachMaterial() {
      /* 【本轮·治闪】沙滩与山体是**同一套岸线公式**生成的两层几何 ——
         水线附近几乎完全共面，深度缓冲分不出谁在前，于是岸边那条带
         会随相机移动一闪一闪（用户报的"山与海交界处闪烁"）。
         解法是 polygonOffset：把沙滩在深度上整体**拉向相机** 2 个因子。
         它本来就该盖在山脚之上，这个偏移不改变任何可见的高度关系，
         只让深度比较有一个确定的赢家。 */
      return new THREE.MeshPhongMaterial({
        vertexColors: true,
        specular: 0x1b2026,
        shininess: 12,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -4
      });
    },

    /* 第 143 轮：联机海岸线陆地单独建模。只复用原版的海面、天空、光照与云；
       陆地用连续的高度场网格生成（不是把原版岛屿堆在一起），向空气墙外延伸 30km 以上，
       海岸带沙滩、内陆丘陵、公路、村落、基地与海上舰群均为本函数直接建模。 */
    _buildCoast(scene) {
      const group = new THREE.Group();
      const NX = 512, NT = 64, X0 = -36000, X1 = 36000, DEPTH = 34000, LAND_T0 = 0.004;
      const coastZ = function (x) { return -2300 + 520 * Math.sin(x / 4200) + 220 * Math.sin(x / 1250 + 1.1); };
      const landH = function (x, t) {
        if (t <= 0) return -28;
        const s = Math.pow(t, 0.58);
        const ridge = 0.58 + 0.20 * Math.sin(x / 2300 + t * 7.1) + 0.14 * Math.sin(x / 930 - t * 13.3) + 0.08 * Math.sin(x / 410 + t * 31);
        /* 第 156 轮：近海最低地势抬到 75m 以上。旧公式在正弦负半周可使首行高度落到 0m，
           那几段恰是用户截图中的小海湾闪动区，会与 y=0 海面严格共面。现全陆地高度恒高于海面，
           只有竖直岸壁与海面相交。 */
        let h = 75 + 600 * s * Math.max(0.2, ridge) + 42 * Math.sin(x / 1700 + t * 21);
        /* 第 146 轮：第一行海岸顶点压到海面以下 7m 并快速抬升，避免陆地平面与动态海面同高共面造成闪烁/深度竞争。 */
        /* 第 151 轮：第一行压到 -28m，且只在 t<0.004（约136m）内快速抬升到陆地高度，
           让陆海相交线极窄，避免大面积近共面三角与动态海面产生深度竞争闪烁。 */
        const edge = Math.min(1, t / 0.004);
        return -28 + (Math.max(75, h) + 28) * Math.pow(edge, 0.72);
      };
      const tAt = function (x, z) { return (coastZ(x) - z) / DEPTH; };
      const hAt = function (x, z) { const t = tAt(x, z); return (t <= 0 || t > 1) ? 0 : landH(x, t); };
      /* 第 151 轮：程序化地表贴图。草地/沙地/丘陵用同一张高频噪声亮度图与原顶点色相乘，
         从空中看不再是没有细节的纯色塑料面；农田用条纹作物贴图，墙面和远景楼房用窗格贴图。 */
      const mkTex = function (cw, ch, draw) { const cv = document.createElement('canvas'); cv.width = cw; cv.height = ch; const g = cv.getContext('2d'); draw(g, cw, ch); const t = new THREE.CanvasTexture(cv); t.wrapS = t.wrapT = THREE.RepeatWrapping; if (THREE.SRGBColorSpace) t.colorSpace = THREE.SRGBColorSpace; return t; };
      /* 第 153 轮：Splat Map 地表合成贴图。按纬度 t 与高度/坡度噪声混合湿沙、干沙、草地、泥土与高处岩石，
         直接作为陆地主材质颜色，不再依赖单色顶点色。 */
      const groundTex = mkTex(1024, 512, function (g, cw, ch) {
        const img = g.createImageData(cw, ch), data = img.data;
        for (let py = 0; py < ch; py++) {
          const t = 1 - (py + 0.5) / ch;   /* v=0 在海岸，canvas y 反向 */
          for (let px = 0; px < cw; px++) {
            const x = X0 + (px + 0.5) / cw * (X1 - X0);
            const y = landH(x, t);
            const n1 = 0.5 + 0.5 * Math.sin(x / 1750 + t * 23) * Math.sin(t * 63 + x / 2800);
            const n2 = 0.5 + 0.5 * Math.sin(x / 620 - t * 47) * Math.sin(t * 141 + x / 970);
            const n3 = 0.5 + 0.5 * Math.sin(x / 3300 + 1.7) * Math.sin(t * 19 + 2.3);
            let r, gg, b;
            if (t < 0.006) { const w0 = Math.max(0, t / 0.006); r = 0.52 + 0.20 * w0; gg = 0.48 + 0.16 * w0; b = 0.35 + 0.10 * w0; }
            else if (t < 0.022) { const w0 = (t - 0.006) / 0.016; r = 0.72 + 0.10 * n2 + 0.05 * w0; gg = 0.64 + 0.10 * n2 + 0.04 * w0; b = 0.45 + 0.08 * n2; }
            else {
              /* 草地底色随噪声在青绿、黄绿、深绿之间变化 */
              let gv = 0.58 + 0.22 * n1 + 0.12 * n2; let gvTone = 0.24 + 0.18 * n3;
              r = 0.16 + 0.10 * gv + 0.10 * (1 - gv); gg = 0.31 + 0.22 * gv; b = 0.12 + 0.08 * gvTone;
              /* 远处高地混入岩石色 */
              const rock = Math.max(0, Math.min(1, (y - 280) / 420)) * (0.35 + 0.25 * n2);
              r = r * (1 - rock) + (0.42 + 0.08 * n2) * rock; gg = gg * (1 - rock) + (0.43 + 0.07 * n2) * rock; b = b * (1 - rock) + (0.36 + 0.06 * n2) * rock;
              /* 近海草地混入少量沙/泥土斑块 */
              const dust = Math.max(0, 0.20 - t * 3.5) * (0.4 + 0.6 * n2);
              r = r * (1 - dust) + 0.56 * dust; gg = gg * (1 - dust) + 0.52 * dust; b = b * (1 - dust) + 0.32 * dust;
              const mixBeach = Math.max(0, 1 - (t - 0.022) / 0.012);
              r = r * (1 - mixBeach) + 0.74 * mixBeach; gg = gg * (1 - mixBeach) + 0.67 * mixBeach; b = b * (1 - mixBeach) + 0.48 * mixBeach;
            }
            const grain = 0.92 + 0.13 * ((px * 37 + py * 17) % 13) / 13;
            const k = (py * cw + px) * 4; data[k] = Math.min(255, r * 255 * grain); data[k + 1] = Math.min(255, gg * 255 * grain); data[k + 2] = Math.min(255, b * 255 * grain); data[k + 3] = 255;
          }
        }
        g.putImageData(img, 0, 0);
      });
      groundTex.wrapS = groundTex.wrapT = THREE.ClampToEdgeWrapping;
      const cropTex = mkTex(128, 128, function (g, cw, ch) {
        g.fillStyle = '#e1e2c7'; g.fillRect(0, 0, cw, ch);
        for (let x = -ch; x < cw + ch; x += 10) { g.fillStyle = ((x / 10) & 1) ? 'rgba(120,132,88,.42)' : 'rgba(245,240,190,.35)'; g.beginPath(); g.moveTo(x, 0); g.lineTo(x + 5, 0); g.lineTo(x + 5 + ch, ch); g.lineTo(x + ch, ch); g.closePath(); g.fill(); }
        g.strokeStyle = 'rgba(80,95,70,.26)'; g.lineWidth = 2; for (let y = 0; y < ch; y += 32) { g.beginPath(); g.moveTo(0, y); g.lineTo(cw, y); g.stroke(); }
      });
      const facadeTex = mkTex(128, 128, function (g, cw, ch) {
        g.fillStyle = '#e7dfcf'; g.fillRect(0, 0, cw, ch);
        for (let yy = 10; yy < ch; yy += 24) for (let xx = 10; xx < cw; xx += 22) { g.fillStyle = 'rgba(72,91,96,.68)'; g.fillRect(xx, yy, 11, 12); g.fillStyle = 'rgba(255,244,214,.25)'; g.fillRect(xx + 1, yy + 1, 4, 4); }
      });
      const towerTex = mkTex(64, 128, function (g, cw, ch) {
        g.fillStyle = '#8a9ba0'; g.fillRect(0, 0, cw, ch);
        for (let yy = 4; yy < ch; yy += 9) for (let xx = 4; xx < cw; xx += 8) { g.fillStyle = ((xx + yy) % 3 === 0) ? 'rgba(240,222,170,.55)' : 'rgba(46,66,77,.78)'; g.fillRect(xx, yy, 5, 6); }
        g.fillStyle = 'rgba(40,55,63,.45)'; g.fillRect(0, 0, cw, 5);
      });
      const pos = [], col = [], uv = [], idx = [];
      for (let j = 0; j <= NT; j++) {
        const t = LAND_T0 + (j / NT) * (1 - LAND_T0);
        for (let i = 0; i <= NX; i++) {
          const x = X0 + (X1 - X0) * i / NX;
          const z = coastZ(x) - t * DEPTH;
          const y = landH(x, t);
          pos.push(x, y, z);
          uv.push(i / NX, t);
          let r, g, b;
          if (t < 0.018) { r = 0.78; g = 0.69; b = 0.50; }
          else { const v = 0.5 + 0.5 * Math.sin(x / 1700 + t * 19); const hfac = Math.min(1, y / 520); r = 0.16 + 0.17 * v + 0.14 * hfac; g = 0.30 + 0.15 * v - 0.06 * hfac; b = 0.13 + 0.09 * v - 0.04 * hfac; }
          col.push(r, g, b);
        }
      }
      for (let j = 0; j < NT; j++) for (let i = 0; i < NX; i++) {
        const a = j * (NX + 1) + i, b = a + 1, c = a + NX + 1, d = c + 1;
        idx.push(a, c, b, b, c, d);
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
      geo.setIndex(idx); geo.computeVertexNormals();
      const maxAniso = (this.renderer && this.renderer.capabilities) ? this.renderer.capabilities.getMaxAnisotropy() : 1;
      groundTex.anisotropy = maxAniso; cropTex.anisotropy = maxAniso; facadeTex.anisotropy = maxAniso; towerTex.anisotropy = maxAniso;
      this._coastGroundTex = groundTex; this._coastCropTex = cropTex; this._coastFacadeTex = facadeTex; this._coastTowerTex = towerTex;
      const landMat = new THREE.MeshLambertMaterial({ map: groundTex, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
      const land = new THREE.Mesh(geo, landMat); land.frustumCulled = false; group.add(land);
      const addBox = function (gx, gz, w, h, d, color, ry) {
        const gy = hAt(gx, gz);
        const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshLambertMaterial({ color: color }));
        m.position.set(gx, gy + h / 2 + 2, gz); if (ry) m.rotation.y = ry; group.add(m); return m;
      };
      /* 第 154 轮：房屋改为 InstancedMesh 批处理。收集墙体/屋顶/烟囱/门廊/阳台实例，每栋保留独立颜色、尺寸与朝向。 */
      const hWalls = [], hRoofs = [], hChims = [], hPorches = [], hBals = [];
      const addHouse = function (gx, gz, bw, bh, bd, wallColor, roofColor, ry) {
        const gy = hAt(gx, gz) + 2, r0 = ry || 0;
        hWalls.push({ x: gx, y: gy + bh / 2, z: gz, sx: bw, sy: bh, sz: bd, ry: r0, c: wallColor });
        hRoofs.push({ x: gx, y: gy + bh + bh * 0.27, z: gz, s: Math.max(bw, bd) * 0.78, sy: bh * 0.55, ry: r0 + Math.PI / 4, c: roofColor });
        hChims.push({ x: gx + bw * 0.22, y: gy + bh + bh * 0.52, z: gz + bd * 0.12, sx: bw * 0.11, sy: bh * 0.42, sz: bd * 0.11, ry: r0, c: 0x8a5b47 });
        hPorches.push({ x: gx, y: gy + bh * 0.21, z: gz + bd * 0.57, sx: bw * 0.52, sy: bh * 0.42, sz: bd * 0.22, ry: r0, c: 0xb9ad96 });
        if (bh > 24) hBals.push({ x: gx, y: gy + bh * 0.62, z: gz + bd * 0.56, sx: bw * 0.72, sy: 2.2, sz: bd * 0.26, ry: r0, c: 0x6d5c4e });
      };
      const makeHouseInst = function (geo, mat, list, cone) {
        if (!list.length || !THREE.InstancedMesh) return;
        const inst = new THREE.InstancedMesh(geo, mat, list.length), d = new THREE.Object3D(), col = new THREE.Color();
        for (let i = 0; i < list.length; i++) {
          const it = list[i]; d.position.set(it.x, it.y, it.z); d.rotation.set(0, it.ry || 0, 0);
          if (cone) d.scale.set(it.s, it.sy, it.s); else d.scale.set(it.sx, it.sy, it.sz);
          d.updateMatrix(); inst.setMatrixAt(i, d.matrix); col.setHex(it.c || 0xffffff); inst.setColorAt(i, col);
        }
        inst.instanceMatrix.needsUpdate = true; if (inst.instanceColor) inst.instanceColor.needsUpdate = true; inst.frustumCulled = false; group.add(inst);
      };

      /* 基地：A 阵营出生点附近的跑道、机库与塔台 */
      addBox(-2300, -6000, 1500, 3, 80, 0x333938, 0.06);
      addBox(-2300, -6000, 1250, 1, 6, 0xb9b6a6, 0.06);
      for (let k = 0; k < 4; k++) addBox(-3000 + k * 220, -6350, 110, 32, 70, 0x77817b, 0.06);
      addBox(-1100, -6350, 42, 72, 42, 0x8b9088, 0);
      /* 沿海村落：小体量房舍分组分布，不追求近景精细度 */
      const vr = (function () { let s = 9173; return function () { s = (s * 16807) % 2147483647; return s / 2147483647; }; })();
      const wallCols = [0xd8d0bb, 0xc8c3b1, 0xe0d9c8, 0xb8c2b5], roofCols = [0x8b4a37, 0x9a5a40, 0x6d5344, 0x7d7a6c];
      for (let c = 0; c < 22; c++) {
        const bx = -14000 + c * 1300 + (vr() - 0.5) * 380;
        const t = 0.035 + vr() * 0.035;
        const bz = coastZ(bx) - t * DEPTH;
        const rc = roofCols[Math.floor(vr() * roofCols.length)], wc = wallCols[Math.floor(vr() * wallCols.length)];
        for (let k = 0; k < 11; k++) addHouse(bx + (vr() - 0.5) * 560, bz + (vr() - 0.5) * 340, 40 + vr() * 42, 18 + vr() * 16, 34 + vr() * 34, wc, rc, vr() * 6.28);
      }
      makeHouseInst(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshLambertMaterial({ color: 0xffffff, map: facadeTex }), hWalls, false);
      makeHouseInst(new THREE.ConeGeometry(1, 1, 4), new THREE.MeshLambertMaterial({ color: 0xffffff }), hRoofs, true);
      makeHouseInst(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshLambertMaterial({ color: 0xffffff }), hChims, false);
      makeHouseInst(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshLambertMaterial({ color: 0xffffff }), hPorches, false);
      makeHouseInst(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshLambertMaterial({ color: 0xffffff }), hBals, false);
      /* 沿海道路：沿原版海岸线曲线生成贴地公路带 */
      const road = function (tf, width, color) {
        const segs = 260, p = [], ix = [];
        for (let i = 0; i <= segs; i++) {
          const x = X0 + (X1 - X0) * i / segs, zc = coastZ(x) - tf * DEPTH, y = hAt(x, zc) + 3;
          p.push(x, y, zc - width / 2, x, y, zc + width / 2);
          if (i < segs) { const a = i * 2; ix.push(a, a + 2, a + 1, a + 1, a + 2, a + 3); }
        }
        const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(p, 3)); g.setIndex(ix); g.computeVertexNormals();
        const m = new THREE.Mesh(g, new THREE.MeshLambertMaterial({ color: color, side: THREE.DoubleSide })); m.frustumCulled = false; group.add(m);
      };
      road(0.045, 46, 0x4e5453); road(0.085, 26, 0x616563);
      /* 农田色块：让内陆不再是一片纯绿 */
      const fieldItems = [];
      for (let f = 0; f < 46; f++) {
        const fx = -16000 + f * 710 + (vr() - 0.5) * 300, ft = 0.11 + vr() * 0.10;
        const fz = coastZ(fx) - ft * DEPTH, fw = 320 + vr() * 260, fd = 220 + vr() * 200;
        const colors = [0x5b8a43, 0x7c9a4f, 0x8b8745, 0x44733f, 0x9a8a54];
        fieldItems.push({ x: fx, y: hAt(fx, fz) + 2.5, z: fz, sx: fw, sz: fd, rz: (vr() - 0.5) * 0.5, c: colors[Math.floor(vr() * colors.length)] });
      }
      if (THREE.InstancedMesh) {
        const fm = new THREE.MeshLambertMaterial({ color: 0xffffff, map: cropTex, side: THREE.DoubleSide });
        const fi = new THREE.InstancedMesh(new THREE.PlaneGeometry(1, 1), fm, fieldItems.length), fdum = new THREE.Object3D(), fcol = new THREE.Color();
        for (let i = 0; i < fieldItems.length; i++) { const it = fieldItems[i]; fdum.position.set(it.x, it.y, it.z); fdum.rotation.set(-Math.PI / 2, 0, it.rz); fdum.scale.set(it.sx, 1, it.sz); fdum.updateMatrix(); fi.setMatrixAt(i, fdum.matrix); fcol.setHex(it.c); fi.setColorAt(i, fcol); }
        fi.instanceMatrix.needsUpdate = true; if (fi.instanceColor) fi.instanceColor.needsUpdate = true; fi.frustumCulled = false; group.add(fi);
      }
      /* 树林：InstancedMesh 低模针叶树，只在内陆丘陵带 */
      if (THREE.InstancedMesh) {
        const count = 1500, treeGeo = new THREE.ConeGeometry(1, 1, 5), treeMat = new THREE.MeshLambertMaterial({ color: 0x284a2d });
        const inst = new THREE.InstancedMesh(treeGeo, treeMat, count), dummy = new THREE.Object3D(); let placed = 0;
        for (let n = 0; n < 5000 && placed < count; n++) {
          const tx = -19000 + vr() * 38000, tt = 0.085 + vr() * 0.36, tz = coastZ(tx) - tt * DEPTH;
          if (Math.abs(tx + 2300) < 950 && Math.abs(tz + 6000) < 260) continue;
          if (vr() < 0.25) continue;
          const th = 28 + vr() * 28, tw = 8 + vr() * 9, gy = hAt(tx, tz);
          dummy.position.set(tx, gy + th / 2, tz); dummy.scale.set(tw, th, tw); dummy.rotation.y = vr() * 6.28; dummy.updateMatrix(); inst.setMatrixAt(placed++, dummy.matrix);
        }
        inst.count = placed; inst.instanceMatrix.needsUpdate = true; inst.frustumCulled = false; group.add(inst);
      }

      /* 第 152 轮：B 方海上舰群直接复用原版航母舰群的 Ship 建模（航母、巡洋舰、驱逐舰、护卫舰），
         只把近防炮总数压到 2 座；它们仅作场景展示，不参与战斗判定。原版 Ship 不可用时回退到简单占位。 */
      const buildFallbackShips = function () {
        const shipMatA = new THREE.MeshLambertMaterial({ color: 0x495a66 }), shipMatB = new THREE.MeshLambertMaterial({ color: 0x7d8588 });
        const ship = function (sx, sz, len, wid, carrier) {
          const hull = new THREE.Mesh(new THREE.BoxGeometry(wid, 18, len), shipMatA); hull.position.set(sx, 7, sz); group.add(hull);
          const deck = new THREE.Mesh(new THREE.BoxGeometry(wid * 1.12, 3, len * 1.02), shipMatB); deck.position.set(sx, 17, sz); group.add(deck);
          if (carrier) { const isl = new THREE.Mesh(new THREE.BoxGeometry(22, 22, 60), shipMatA); isl.position.set(sx + wid * 0.3, 28, sz - len * 0.12); group.add(isl); }
          else { const br = new THREE.Mesh(new THREE.BoxGeometry(wid * 0.5, 18, len * 0.25), shipMatA); br.position.set(sx, 25, sz + len * 0.05); group.add(br); }
        };
        ship(2200, 5000, 480, 78, true); ship(1050, 5250, 250, 40, false); ship(3350, 5200, 260, 42, false); ship(1500, 4480, 240, 38, false); ship(2950, 4550, 250, 40, false); ship(2250, 5750, 220, 36, false);
      };
      if (AC.Ship && AC.CFG && AC.CFG.sea && AC.CFG.sea.shipTypes) {
        try {
          const fleet = [['cv', 2200, 5000, 1], ['cg', 1020, 5280, 1], ['ddg', 3430, 5220, 0], ['ddg', 1420, 4460, 0], ['ff', 2980, 4540, 0], ['ff', 2250, 5760, 0]];
          for (let fi = 0; fi < fleet.length; fi++) {
            const it = fleet[fi], T = AC.CFG.sea.shipTypes[it[0]]; if (!T) continue;
            const oldCiws = T.ciws; T.ciws = it[3];
            let s = null; try { s = new AC.Ship(it[0], { x: it[1], z: it[2] }, 'ally', 0); } finally { T.ciws = oldCiws; }
            if (s && s.group) { s.heading = 0; s.group.rotation.y = 0; s.group.position.set(it[1], 0, it[2]); group.add(s.group); }
          }
        } catch (eShip) { buildFallbackShips(); }
      } else { buildFallbackShips(); }
      /* 第 155 轮：彻底去除水平陆面与海面的共面区域。陆地高度场从 LAND_T0=0.004 处起始（高度已高于海面数十米），
         原来水下缓坡改为一段竖直沙质岸壁，岸壁从 +顶部到底部 -40m，与平面海面只形成一条竖直线相交，不再有大面积浅角深度竞争。 */
      (function () {
        const segs = 512, bp = [], bi = [];
        for (let i = 0; i <= segs; i++) {
          const x = X0 + (X1 - X0) * i / segs, z = coastZ(x) - LAND_T0 * DEPTH, top = hAt(x, z) + 1;
          bp.push(x, top, z, x, -40, z - 18);
          if (i < segs) { const a = i * 2; bi.push(a, a + 2, a + 1, a + 1, a + 2, a + 3); }
        }
        const bg = new THREE.BufferGeometry(); bg.setAttribute('position', new THREE.Float32BufferAttribute(bp, 3)); bg.setIndex(bi); bg.computeVertexNormals();
        const bm = new THREE.MeshLambertMaterial({ color: 0xc9b894, side: THREE.DoubleSide }); bm.polygonOffset = true; bm.polygonOffsetFactor = 1; bm.polygonOffsetUnits = 1;
        const bank = new THREE.Mesh(bg, bm); bank.frustumCulled = false; group.add(bank);
      })();
      /* 第 153 轮：沿海地标。灯塔、栈桥码头、小镇广场、风力发电机与可见的近防炮塔模型。 */
      const landmarkGroup = new THREE.Group();
      const addMesh = function (geo, mat, x, y, z, ry) { const m = new THREE.Mesh(geo, mat); m.position.set(x, y, z); if (ry) m.rotation.y = ry; landmarkGroup.add(m); return m; };
      /* 灯塔：白色塔身 + 红色环带 + 发光灯室 */
      (function () { const lx = -8600, lz = coastZ(lx) - 0.027 * DEPTH, ly = hAt(lx, lz); addMesh(new THREE.CylinderGeometry(16, 27, 105, 14), new THREE.MeshLambertMaterial({ color: 0xf0ece0 }), lx, ly + 52, lz); addMesh(new THREE.CylinderGeometry(18, 19, 24, 14), new THREE.MeshLambertMaterial({ color: 0xb54a3b }), lx, ly + 80, lz); addMesh(new THREE.CylinderGeometry(23, 23, 5, 14), new THREE.MeshLambertMaterial({ color: 0x434e52 }), lx, ly + 107, lz); addMesh(new THREE.CylinderGeometry(14, 14, 18, 12), new THREE.MeshBasicMaterial({ color: 0xffe8a6 }), lx, ly + 119, lz); addMesh(new THREE.ConeGeometry(23, 22, 12), new THREE.MeshLambertMaterial({ color: 0x9d4738 }), lx, ly + 139, lz); })();
      /* 两座栈桥码头：甲板 + 桥墩，伸入近海 */
      for (const px of [-4700, 6100]) {
        const pz = coastZ(px) + 115, deckY = 6.5;
        const deck = addMesh(new THREE.BoxGeometry(980, 5, 70), new THREE.MeshLambertMaterial({ color: 0x776957 }), px, deckY, pz, 0.02);
        for (let k = 0; k < 8; k++) addMesh(new THREE.BoxGeometry(12, 22, 12), new THREE.MeshLambertMaterial({ color: 0x54483e }), px - 420 + k * 120, 2, pz - 26);
        addMesh(new THREE.BoxGeometry(180, 8, 110), new THREE.MeshLambertMaterial({ color: 0x8a7a65 }), px + 350, deckY + 8, pz + 35);
        void deck;
      }
      /* 小镇广场与纪念碑 */
      (function () { const sx = 1450, sz = coastZ(sx) - 0.062 * DEPTH, sy = hAt(sx, sz); const plaza = addMesh(new THREE.CircleGeometry(190, 32), new THREE.MeshLambertMaterial({ color: 0xa7a391 }), sx, sy + 3.4, sz); plaza.rotation.x = -Math.PI / 2; addMesh(new THREE.CylinderGeometry(14, 22, 58, 10), new THREE.MeshLambertMaterial({ color: 0xd0ccb8 }), sx, sy + 32, sz); addMesh(new THREE.BoxGeometry(24, 8, 24), new THREE.MeshLambertMaterial({ color: 0x5d5a50 }), sx, sy + 65, sz); })();
      /* 风力发电机 4 座 */
      for (let wt = 0; wt < 4; wt++) {
        const wx = -5200 + wt * 3900, wz = coastZ(wx) - (0.16 + wt * 0.018) * DEPTH, wy = hAt(wx, wz);
        const tg = new THREE.Group(); tg.position.set(wx, wy, wz);
        const tm = new THREE.MeshLambertMaterial({ color: 0xe3e1d7 });
        const towerBody = new THREE.Mesh(new THREE.CylinderGeometry(8, 18, 150, 10), tm); towerBody.position.y = 75; tg.add(towerBody);
        const na = new THREE.Mesh(new THREE.BoxGeometry(28, 16, 42), tm); na.position.set(0, 151, 4); tg.add(na);
        for (let bi = 0; bi < 3; bi++) { const bl = new THREE.Mesh(new THREE.BoxGeometry(7, 150, 4), tm); bl.position.set(Math.sin(bi * 2.094) * 38, 151 + Math.cos(bi * 2.094) * 38, 24); bl.rotation.z = -bi * 2.094; tg.add(bl); }
        tg.rotation.y = (wt % 2) ? 0.4 : -0.2; landmarkGroup.add(tg);
      }
      /* 可见近防炮塔：A 基地两座，B 舰队两座（与 Battle.CIWS 同坐标，模型仅装饰） */
      const ciwsMat = new THREE.MeshLambertMaterial({ color: 0x78877f }), gunMat = new THREE.MeshLambertMaterial({ color: 0x3c4644 });
      for (const cw of [[-3000, -6300, hAt(-3000, -6300) + 16], [-1600, -6300, hAt(-1600, -6300) + 16], [2200, 5000, 44], [1020, 5280, 37]]) {
        addMesh(new THREE.CylinderGeometry(22, 28, 12, 10), ciwsMat, cw[0], cw[2], cw[1]);
        addMesh(new THREE.BoxGeometry(24, 18, 26), ciwsMat, cw[0], cw[2] + 15, cw[1]);
        const barrel = addMesh(new THREE.BoxGeometry(7, 7, 64), gunMat, cw[0], cw[2] + 20, cw[1] - 28);
        barrel.rotation.x = -0.28;
      }
      group.add(landmarkGroup);
      /* 第 153 轮：贴地浪花带。沿原版海岸曲线生成两层透明白色水体过渡带，位于海面之上 1.8m / 1.2m，深度写入关闭。 */
      const addFoam = function (offset, width, opacity) {
        const segs = 220, fp = [], fi = [];
        for (let i = 0; i <= segs; i++) { const x = X0 + (X1 - X0) * i / segs, z = coastZ(x) + offset + Math.sin(i * 0.35) * 16; fp.push(x, 1.8, z - width / 2, x, 1.2, z + width / 2); if (i < segs) { const a = i * 2; fi.push(a, a + 2, a + 1, a + 1, a + 2, a + 3); } }
        const fg = new THREE.BufferGeometry(); fg.setAttribute('position', new THREE.Float32BufferAttribute(fp, 3)); fg.setIndex(fi); fg.computeVertexNormals();
        const fm = new THREE.MeshBasicMaterial({ color: 0xeaf7f2, transparent: true, opacity: opacity, depthWrite: false, side: THREE.DoubleSide }); fm.polygonOffset = true; fm.polygonOffsetFactor = -1; fm.polygonOffsetUnits = -1;
        const mesh = new THREE.Mesh(fg, fm); mesh.renderOrder = 2; mesh.frustumCulled = false; group.add(mesh);
      };
      /* 第 155 轮：移除会在海面留下明显线条的平铺浪花面片，改用竖直岸壁与海平面自然相交。 */
      /* 第 151 轮：空气墙外陆地远处的高楼群（只放在陆地一侧，海上不放）。
         低模方盒加窗格贴图与少量屋顶冠部，足够在远景中建立城市天际线氛围。 */
      const towerMats = [0x81949b, 0x9aa9ac, 0xa7a39a, 0x6f8793].map(function (c) { return new THREE.MeshLambertMaterial({ color: c, map: towerTex, emissive: 0x28220f }); });
      const towerBuckets = [[], [], [], []];
      const addTower = function (tx, tz, hw, hh, hd, matIdx) {
        const gy = hAt(tx, tz), ry = (vr() - 0.5) * 0.5;
        towerBuckets[matIdx % 4].push({ x: tx, y: gy + hh / 2 + 2, z: tz, sx: hw, sy: hh, sz: hd, ry: ry });
        if (hh > 140) towerBuckets[(matIdx + 1) % 4].push({ x: tx, y: gy + hh + hh * 0.05 + 2, z: tz, sx: hw * 0.55, sy: hh * 0.10, sz: hd * 0.55, ry: ry });
      };
      const clusters = [[-7600, 0.255], [-2600, 0.275], [2800, 0.26], [8200, 0.245], [12800, 0.28]];
      for (let cc = 0; cc < clusters.length; cc++) {
        const cx0 = clusters[cc][0], ct0 = clusters[cc][1];
        for (let k = 0; k < 13; k++) {
          const tx = cx0 + (vr() - 0.5) * 1700, tt = ct0 + (vr() - 0.5) * 0.035, tz = coastZ(tx) - tt * DEPTH;
          if (Math.hypot(tx, tz) < 9600) continue;   /* 确保在空气墙之外，不影响战区 */
          addTower(tx, tz, 46 + vr() * 42, 95 + vr() * 165, 46 + vr() * 42, Math.floor(vr() * 4));
        }
      }
      for (let mb = 0; mb < 4; mb++) { const list = towerBuckets[mb]; if (!list.length || !THREE.InstancedMesh) continue; const ti = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), towerMats[mb], list.length), td = new THREE.Object3D(); for (let k = 0; k < list.length; k++) { const it = list[k]; td.position.set(it.x, it.y, it.z); td.rotation.set(0, it.ry || 0, 0); td.scale.set(it.sx, it.sy, it.sz); td.updateMatrix(); ti.setMatrixAt(k, td.matrix); } ti.instanceMatrix.needsUpdate = true; ti.frustumCulled = false; group.add(ti); }
      group.frustumCulled = false; scene.add(group); this._islandGroup = group; this._coastGroup = group; this.islands = [];
      this.groundHeightAt = function (x, z) { const thisWorld = AC && AC.World; return (thisWorld && (thisWorld.theater === 'coast' || thisWorld.theater === 'bay' || thisWorld.theater === 'coast_hd')) ? hAt(x, z) : 0; };
      return;
    },

    /* 第 166 轮：Blender 海湾地图分支。模型尚未预加载或未启用时回退原海岸线，绝不抛错阻塞旧游戏。 */
    _buildBay(scene) {
      var cache = AC.MapAssets && AC.MapAssets.ready('bay');
      if (!cache || !cache.gltf || !cache.gltf.scene) { this._buildCoast(scene); return; }
      var group = new THREE.Group(), model = cache.gltf.scene.clone(true);
      group.add(model); group.frustumCulled = false; scene.add(group);
      this._islandGroup = group; this._coastGroup = group; this._bayGroup = group; this.islands = [];
      var sample = cache.sampleHeight;
      this.groundHeightAt = function (x, z) { return sample ? sample(x, z) : 0; };
    },

    /* 第 202 轮：海岸线 Blender 重建版。与海湾一样只克隆预加载 GLB，地形碰撞/贴地继续读 16bit 高度场。 */
    _buildCoastHd(scene) {
      var cache = AC.MapAssets && AC.MapAssets.ready('coast_hd');
      if (!cache || !cache.gltf || !cache.gltf.scene) { this._buildCoast(scene); return; }
      var group = new THREE.Group(), model = cache.gltf.scene.clone(true);
      group.add(model); group.frustumCulled = false; scene.add(group);
      this._islandGroup = group; this._coastGroup = group; this._coastHdGroup = group; this.islands = [];
      var sample = cache.sampleHeight;
      this.groundHeightAt = function (x, z) { return sample ? sample(x, z) : 0; };
      this._addCoastHdFleet(group);
    },

    /* 第 203 轮：新海岸线沿用旧海岸线的 B 方航母舰群，直接复用原版 AC.Ship 舰船模型，仅作静态场景展示，不参与战斗判定。 */
    _addCoastHdFleet(group) {
      var fleetGroup = new THREE.Group(); fleetGroup.name = 'CoastHdFleet';
      var buildFallbackShips = function () {
        var shipMatA = new THREE.MeshLambertMaterial({ color: 0x495a66 }), shipMatB = new THREE.MeshLambertMaterial({ color: 0x7d8588 });
        var ship = function (sx, sz, len, wid, carrier) {
          var hull = new THREE.Mesh(new THREE.BoxGeometry(wid, 18, len), shipMatA); hull.position.set(sx, 7, sz); fleetGroup.add(hull);
          var deck = new THREE.Mesh(new THREE.BoxGeometry(wid * 1.12, 3, len * 1.02), shipMatB); deck.position.set(sx, 17, sz); fleetGroup.add(deck);
          if (carrier) { var isl = new THREE.Mesh(new THREE.BoxGeometry(22, 22, 60), shipMatA); isl.position.set(sx + wid * 0.3, 28, sz - len * 0.12); fleetGroup.add(isl); }
          else { var br = new THREE.Mesh(new THREE.BoxGeometry(wid * 0.5, 18, len * 0.25), shipMatA); br.position.set(sx, 25, sz + len * 0.05); fleetGroup.add(br); }
        };
        ship(2200, 5000, 480, 78, true); ship(1050, 5250, 250, 40, false); ship(3350, 5200, 260, 42, false); ship(1500, 4480, 240, 38, false); ship(2950, 4550, 250, 40, false); ship(2250, 5750, 220, 36, false);
      };
      if (AC.Ship && AC.CFG && AC.CFG.sea && AC.CFG.sea.shipTypes) {
        try {
          var fleet = [['cv', 2200, 5000, 1], ['cg', 1020, 5280, 1], ['ddg', 3430, 5220, 0], ['ddg', 1420, 4460, 0], ['ff', 2980, 4540, 0], ['ff', 2250, 5760, 0]];
          for (var fi = 0; fi < fleet.length; fi++) {
            var it = fleet[fi], T = AC.CFG.sea.shipTypes[it[0]]; if (!T) continue;
            var oldCiws = T.ciws; T.ciws = it[3];
            var sh = null; try { sh = new AC.Ship(it[0], { x: it[1], z: it[2] }, 'ally', 0); } finally { T.ciws = oldCiws; }
            if (sh && sh.group) { sh.heading = 0; sh.group.rotation.y = 0; sh.group.position.set(it[1], 0, it[2]); fleetGroup.add(sh.group); }
          }
        } catch (eShip) { if (!fleetGroup.children.length) buildFallbackShips(); }
      } else { buildFallbackShips(); }
      group.add(fleetGroup); this._coastFleetGroup = fleetGroup;
    },

    _buildIslands(scene) {
      if (this.theater === 'coast_hd') { this._buildCoastHd(scene); return; }
      if (this.theater === 'bay') { this._buildBay(scene); return; }
      if (this.theater === 'coast') { this._buildCoast(scene); return; }
      const group = new THREE.Group();
      const tier = this.quality;
      const smooth = tier === 'smooth';
      const ultra = tier === 'ultra';

      /* 顶点色 + flatShading 的低多边形材质：不依赖贴图，因此远距离
         不会出现贴图缩小后的闪烁；颜色分带完全来自几何体自身。
         精致档改平滑着色并略提高光（岩面有一点湿润的反射感）；
         极致档换**自写着色器**：逐顶点高光权重（草/林哑光、岩微反光、
         雪最亮、湿岩最亮最锐）+ 潮线湿身 + 泡沫带。
         旧版这里是一个 MeshPhongMaterial（全岛均摊的高光）——
         那正是"山看起来油油的、像金属锥桶"的根因，已弃用。 */
      const matIsland = ultra
        ? this._makeIslandUltraMaterial()
        : new THREE.MeshPhongMaterial(smooth
          ? { vertexColors: true, specular: 0x141a16, shininess: 8, flatShading: true }
          : { vertexColors: true, specular: 0x2b332f, shininess: 17, flatShading: false });
      /* 自写着色器要每帧喂 uEye（菲涅尔/雾距全靠它），
         而工质在切换材质时会被重建 —— 所以引用必须挂在实例上。 */
      this._islandUltraMat = ultra ? matIsland : null;

      const R = CFG.world.mapRadius;
      const coast = this.theater === 'coast';
      /* 第 142 轮：联机海岸线 theater。海面、天空、光照、云仍由上面的原版 _buildSea/
         _buildSky/_buildLights 构建；陆地在原版 _buildIslands 流程里用同一套 makeIslandGeometry
         与原版材质/沙滩/浅海裙/树生成，不新建第二套水体或渲染管线。 */
      const COAST_PARTS = [
        [-5000, -3200, 1250, 280], [-3600, -3300, 1350, 340], [-2100, -3350, 1400, 370],
        [-600, -3380, 1350, 310], [900, -3360, 1400, 380], [2400, -3300, 1350, 330],
        [3900, -3180, 1300, 300], [5200, -3050, 1100, 250],
        [-4300, -4500, 1550, 460], [-2700, -4600, 1650, 500], [-900, -4650, 1650, 480],
        [900, -4620, 1650, 520], [2700, -4550, 1600, 460], [4300, -4400, 1400, 380],
        [-3100, -5800, 1850, 580], [-1100, -5950, 1950, 620], [1100, -5900, 1950, 620],
        [3200, -5700, 1750, 540]
      ];
      const count = coast ? COAST_PARTS.length : CFG.world.islandCount;
      const parts = [];
      const q = ISLAND_Q[tier] || ISLAND_Q.fine;
      /* 固定种子：三档、任意次重建拿到的都是**同一片群岛**
         （否则切材质会把玩家瞬移到山体里，撞地判定也对不上）。 */
      const irand = makeDetRand(0x5eed1a37);
      for (let i = 0; i < count; i++) {
        let x, z, radius, height, seed, rotY;
        if (coast) {
          const cs = COAST_PARTS[i];
          x = cs[0]; z = cs[1]; radius = cs[2]; height = cs[3]; seed = 11 + i * 1.77; rotY = (i * 1.31) % TAU;
        } else {
          const ang = (i / count) * TAU + irand(-0.14, 0.14);
          const dist = irand(0.20, 1.0) * R;
          x = Math.cos(ang) * dist;
          z = Math.sin(ang) * dist;
          if (Math.sqrt(x * x + z * z) < 900) continue;     // 出生点净空
          radius = irand(320, 1250) * (dist > 5000 ? 1.35 : 1.0);
          height = irand(95, 620) * (radius > 800 ? 1.25 : 0.85);
          height = Math.max(height, radius * 0.22);
          seed = i * 1.77 + 0.3; rotY = irand(0, TAU);
        }
        const geo = makeIslandGeometry(radius, height, seed, q);
        parts.push({ geo: geo, x: x, y: geo.userData.yOffset, z: z, rotY: rotY });
        this.islands.push({ x: x, z: z, radius: geo.userData.maxR, height: height });
      }

      /* 合并成单一绘制批次。合并失败（极端几何/内存）时退回逐岛 mesh，
         功能不受影响 —— 只是多几十个 draw call。 */
      let merged = null;
      try {
        merged = mergeIslandParts(parts);
      } catch (e) {
        merged = null;
      }

      if (merged) {
        group.add(new THREE.Mesh(merged, matIsland));
        this._islandMerged = true;
      } else {
        for (let i = 0; i < parts.length; i++) {
          const p = parts[i];
          const m = new THREE.Mesh(p.geo, matIsland);
          m.position.set(p.x, p.y, p.z);
          m.rotation.y = p.rotY;
          group.add(m);
        }
        this._islandMerged = false;
      }
      // 合并后是一个覆盖全地图的大几何体，视锥剔除没有意义（永远相交），
      // 关掉它可以省掉一次包围球测试。
      group.frustumCulled = false;
      if (group.children[0]) group.children[0].frustumCulled = false;
      scene.add(group);
      this._islandGroup = group;

      /* ---- 极致档附加：山上的树 + 岛基外侧的浅海裙 ----
         两者都挂进同一个 islandGroup，于是"切材质重建"那套清理逻辑
         （traverse dispose）自动把它们一起收掉，不需要额外分支。
         其余两档连几何都不建，保持原来的开销与外观。 */
      this._treeCount = 0;
      this._skirtMat = null;
      this._beachMat = null;
      if (ultra) {
        this._buildTrees(group, parts);
        /* 沙滩：不透明，正常进不透明队列 —— 海面会自然遮住它水下的那半截，
           不需要任何 alpha。它比浅海裙先建，两者共用同一套岸线半径公式。 */
        const beach = new THREE.Mesh(
          mergeBeachParts(parts, CFG.world.islandUltra), this._makeBeachMaterial());
        beach.name = 'shoreBeach';
        beach.frustumCulled = false;
        group.add(beach);
        this._beachMat = beach.material;
        const skirt = new THREE.Mesh(
          mergeSkirtParts(parts, CFG.world.islandUltra), this._makeSkirtMaterial());
        skirt.name = 'shoreSkirt';
        skirt.frustumCulled = false;
        /* 透明物体按 renderOrder 排序：裙（4）在不透明地形/沙滩之后、云（10+）之前 */
        skirt.renderOrder = 4;
        group.add(skirt);
        this._skirtMat = skirt.material;
      }

      // 提供一个粗糙但足够用的地形高度查询（用于撞地判定）
      const list = this.islands;
      this.groundHeightAt = function (x, z) {
        let best = 0;
        for (let i = 0; i < list.length; i++) {
          const is = list[i];
          const dx = x - is.x, dz = z - is.z;
          const d2 = dx * dx + dz * dz;
          const r = is.radius;
          if (d2 >= r * r) continue;
          const t = 1 - Math.sqrt(d2) / r;            // 0 边缘 → 1 顶
          const h = is.height * Math.pow(t, 1.35);
          if (h > best) best = h;
        }
        return best;
      };
    },

    /* ---------------------------------------------------------- 山上的树
       低模树，按「海拔带 + 坡度」分布（参数见 CFG.world.tree）：
         · 只在林线以下 —— 林线取"绝对海拔 360m"与"岛顶高的 66%"中更小的
           一个，于是矮岛整座满树、高山只有下半截有林（真实林线就是这样）；
         · 密度随海拔递减（山脚密、接近林线稀）；
         · 太陡的岩壁不长树（相邻 6m 的高差反推坡度，超过 42° 就跳过）；
         · 沙滩（海拔 < 5m）不长树。
       每座岛一个 InstancedMesh：26 个批次、可逐岛视锥剔除，
       而树几何全场共用一份（显存几乎不涨）。材质是 Lambert ——
       无高光，和"山不要油"是同一个方向。
       超出 CFG.world.tree.maxInstances 时做**全局均匀抽稀**：
       不能让排在前面的岛把额度吃光、其余岛变秃子，那比整体稀一点难看得多。 */
    _buildTrees(group, parts) {
      const T = CFG.world.tree;
      const geo = treeGeometry();
      const mat = new THREE.MeshLambertMaterial({ vertexColors: true });
      const mtx = new THREE.Matrix4();
      const quat = new THREE.Quaternion();
      const pv = new THREE.Vector3();
      const sv = new THREE.Vector3();
      const UP = new THREE.Vector3(0, 1, 0);

      const per = [];
      let total = 0;
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        const prof = part.geo.userData.profile;
        if (!prof) continue;
        const maxR = part.geo.userData.maxR;
        const line = Math.min(T.lineAbs, prof.topY * T.lineFrac);
        if (line <= T.minAlt + 4) continue;              // 太矮的岛不种
        const rand = makeDetRand((0x7ee00000 ^ (i * 2654435761)) >>> 0);
        let cand = Math.floor(Math.PI * maxR * maxR * T.density);
        if (cand > 4200) cand = 4200;                    // 单岛候选上限（防拖慢加载）
        const list = [];
        for (let c = 0; c < cand; c++) {
          const ang = rand(0, TAU);
          /* sqrt → 在圆面上**面积均匀**；不这么做树会全挤在岛心 */
          const rr = maxR * 0.97 * Math.sqrt(rand(0, 1));
          const dx = Math.cos(ang) * rr, dz = Math.sin(ang) * rr;
          const y = prof.heightAtLocal(dx, dz);
          if (y === null || y < T.minAlt || y > line) continue;
          const f = 1 - U.smoothstep(line * (1 - T.fadeLow), line, y);
          if (rand(0, 1) > f * 0.94 + 0.06) continue;
          /* 坡度：**只取一条对角线的两个方向**（原先取 4 个方向）。
             每多一个方向 = 多跑一次"二分反解地表高度"，而这是种树流程里
             唯一的重活（实测 4 方向 × 20 轮二分 = 切档卡 1.6 秒）。
             少两个方向，漏掉的只是"恰好沿着另一条对角线走向的窄脊"，
             从空中根本看不出来。两点的水平距离 = √(12²+12²) ≈ 17m。 */
          const h1 = prof.heightAtLocal(dx + 6, dz + 6);
          const h2 = prof.heightAtLocal(dx - 6, dz - 6);
          if (h1 === null || h2 === null) continue;
          if (Math.abs(h1 - h2) / 16.97 > T.maxSlope) continue;
          /* 尺寸/朝向在这里就抽好带上 —— 不在建实例时再抽一次。
             否则要重放同一个随机序列（接受/拒绝的次数不同会错位），
             既啰嗦又容易在改动后失配。 */
          list.push({
            dx: dx, dz: dz, y: y,
            s: rand(T.scaleMin, T.scaleMax),
            rot: rand(0, TAU),
            sy: rand(0.86, 1.26)
          });
        }
        if (list.length) { per.push({ part: part, list: list }); total += list.length; }
      }

      if (total > T.maxInstances) {
        const keep = T.maxInstances / total;
        const pick = makeDetRand(0x51ee7000);
        for (let i = 0; i < per.length; i++) {
          const l = per[i].list, out = [];
          for (let k = 0; k < l.length; k++) if (pick(0, 1) < keep) out.push(l[k]);
          per[i].list = out;
        }
      }

      let made = 0;
      for (let i = 0; i < per.length; i++) {
        const part = per[i].part, list = per[i].list;
        if (!list.length) continue;
        const mesh = new THREE.InstancedMesh(geo, mat, list.length);
        mesh.name = 'trees' + i;
        const cos = Math.cos(part.rotY), sin = Math.sin(part.rotY);
        for (let k = 0; k < list.length; k++) {
          const it = list[k];
          /* 与 mergeIslandParts 同一套旋转/平移，树才落在地形上而不是旁边。
             【高度不要再加 part.y】heightAtLocal 返回的是 bottomY + t·totalH，
             这已经等于"几何顶点 y 加上底座偏移 yOffset 之后"的最终高度
             （顶点本地 y = (t−0.5)·totalH，yOffset = bottomY + totalH/2，
             两者相加正好是 bottomY + t·totalH）。之前这里又加了一次 part.y
             （= yOffset ≈ 494m），于是整片树林浮在半空 494 米处。 */
          pv.set(part.x + it.dx * cos + it.dz * sin,
                 it.y,
                 part.z - it.dx * sin + it.dz * cos);
          quat.setFromAxisAngle(UP, it.rot);
          sv.set(it.s, it.s * it.sy, it.s);
          mtx.compose(pv, quat, sv);
          mesh.setMatrixAt(k, mtx);
        }
        mesh.instanceMatrix.needsUpdate = true;
        group.add(mesh);
        made += list.length;
      }
      this._treeCount = made;
    },

    _buildClouds(scene) {
      /* 【三档的云，两种做法】
         精致/流畅：世界里的静态云团，每团 = 一簇**平面贴片**（圆柱式公告板：
            只绕世界 Y 轴朝向相机）。改掉旧 Sprite 是因为 Sprite 永远与**屏幕**
            对齐，相机一滚转云就跟着转，看起来像粘在风挡上。贴片离相机太近
            会被沿"玩家→贴片"方向推开（净空），避免一张贴脸的白面片糊满风挡。
         极致：【27 轮起已停用】原先另做一套"真 3D 低模云块"（见
            makeCloudLumpGeometry），实测观感不如贴片云 —— 朵数少、轮廓硬、
            远看像一堆石头。按要求退回与精致档同款，于是**三档共用同一条
            构建路径、同一个 seed**，云的分布逐位一致（切材质不瞬移）。
            那套实现与其参数都保留着，随时可以由 `CFG.world.cloudUltra.enabled`
            重新启用（见 _buildClouds3D）。
         云团中心都记进 cloudVolumes，update() 用它做"是否在云中"判定
         （收拢 scene.fog + 上报 cloudFactor，11-hud.js 据此叠白幕）。 */
      const cu = CFG.world.cloudUltra;
      const ultra = this.quality === 'ultra' && !!(cu && cu.enabled);
      const group = new THREE.Group();
      this.cloudVolumes = [];
      if (ultra) {
        this._buildClouds3D(group);
        this.cloudFactor = 0;       // 0 晴空 → 1 深处云中（HUD 白幕用）
        scene.add(group);
        this._cloudGroup = group;
        return;
      }
      this._clouds3D = false;
      this._cloudMats3 = null;
      /* 粒子云的引用先清空（真释放见 setMaterialQuality 的拆卸段）：
         不这么做的话，构建中途失败会留下一个指向已拆 _cloudGroup 的悬空引用，
         update() 会继续往它上面喂 uniform。 */
      this._cloudParts = null;
      this._cloudPartsMat = null;
      this._cloudPartGeo = null;
      this._cloudPartCount = 0;
      /* 【云的做法，三档】
         精致/流畅：软边雾斑贴图（30 个 'lighter' 亮斑叠出来的，中心一样白、
             没有方向性光照）+ 每朵云 5 张平面贴片。
         极致 a（默认）：**粒子云** —— 每朵云几十片三维散布的小绒球，
             贴图是接近各向同性的 TX.cloudPuff，光照烘死在实例颜色里。
             见 _buildCloudParticles 与 CLOUD_PART_VERT。
             为什么换掉贴片：贴片是"每朵云 5 张、比云本身还大的卡片"，
             公告板一转向整朵云的图案就在原地打转（"云粘在镜头上"）；
             而且飞机穿进去只有几层薄面、没有纵深。
         极致 b（particles.enabled=false 时的退路）：写实积云贴图
             （fbm 密度场 + 平底/穹顶包线 + 顶亮底暗烘光，普通 alpha 混合 →
             多片叠加互相遮挡，出体积感）+ 5 张贴片。保留这条是为了随时能
             把粒子云拨掉做 A/B。
         **三档的云团分布、朵数、同一个 seed 完全一致** —— 来回切档时云不会
         瞬移（"是否在云中"的判定范围也不会跳）。 */
      const partsOn = this.quality === 'ultra' &&
        !!(cu && cu.particles && cu.particles.enabled);
      const ultraTex = !partsOn && this.quality === 'ultra' && !!(cu && cu.realTex);
      const tex = partsOn ? null : (ultraTex ? AC.TX.cloudReal() : AC.TX.cloud());
      /* puffGeo 是全场共用的一张 1×1 平面 —— 挂在实例上而不是每次新建，
         否则来回切材质会一盘盘地漏几何。 */
      if (!this._puffGeo) this._puffGeo = new THREE.PlaneGeometry(1, 1);
      const puffGeo = this._puffGeo;

      /* 两层可穿越的低云 + 一层高空背景云（高空层玩家一般到不了，
         纯粹给地平线上方添层次）。
         浓度本轮整体降一档（0.55/0.45/0.38 → 0.46/0.40/0.34）：
         多张软边贴片叠在一起就是"越穿越白"的根源，单层降一点，
         叠加后的峰值就能从接近纯白退回到"能看清东西的灰白"。 */
      const layerDefs = [
        { count: 22, radiusMin: 400, radiusMax: 8000, yMin: 320, yMax: 980,
          scaleMin: 480, scaleMax: 900, puffs: 5, opacity: 0.46 },
        { count: 10, radiusMin: 1500, radiusMax: 10000, yMin: 1400, yMax: 2200,
          scaleMin: 1000, scaleMax: 2000, puffs: 5, opacity: 0.40 },
        { count: 12, radiusMin: 3000, radiusMax: 14000, yMin: 2600, yMax: 3400,
          scaleMin: 2200, scaleMax: 4200, puffs: 4, opacity: 0.34 }
      ];
      const tintTop = (ultraTex && cu.puffTintTop !== undefined) ? cu.puffTintTop : 0xffffff;
      const tintBase = (ultraTex && cu.puffTintBase !== undefined) ? cu.puffTintBase : 0xe6eef8;

      const puffs = [];
      /* 云也走确定性随机：否则切材质时整片天空的云会当场瞬移，很出戏，
         而且"是否在云中"的判定范围也会跟着变。 */
      const crand = makeDetRand(0xc10d5eed);
      /* 【33 轮二版】贴片的**自转 / 宽高比**另开一条随机流：主流（crand）
         的调用顺序一个都不能动 —— 云的分布由它决定；新流只管"每片自己
         长什么样"，于是整片天空的云位与上一版逐位一致。 */
      const crand2 = makeDetRand(0x5e77a3c1);
      for (let L = 0; L < layerDefs.length; L++) {
        const d = layerDefs[L];
        /* 每层自配 2 个色度材质：透明贴片的 opacity 挂在材质上，
           全局共享材质会让各层的浓度互相覆盖。
           mats[0] = 受光片，mats[1] = 背光片。
           粒子云全场共用 1 个着色器材质，这里就别白造 6 个了。 */
        const mats = partsOn ? null : [tintTop, tintBase].map(function (c) {
          return new THREE.MeshBasicMaterial({
            map: tex, transparent: true, depthWrite: false, fog: true,
            side: THREE.DoubleSide, color: c, opacity: d.opacity
          });
        });
        for (let i = 0; i < d.count; i++) {
          const ang = crand(0, TAU);
          const dist = crand(d.radiusMin, d.radiusMax);
          const cx = Math.cos(ang) * dist;
          const cz = Math.sin(ang) * dist;
          const cy = crand(d.yMin, d.yMax);
          const s = crand(d.scaleMin, d.scaleMax);
          const vr = s * 0.55;      // 云团有效半径（穿云判定用）

          for (let p = 0; p < d.puffs; p++) {
            /* **随机数的调用顺序不许动**（ps → 竖直缩放 → ox → oy → oz）：
               云团的分布由固定种子生成，换了顺序三档的云会整体错位。 */
            const ps = s * crand(0.55, 0.95);
            /* 竖直压扁 0.42~0.62 → 0.52~0.80（33 轮二版）：原来压得太扁，
               几片并排时"平底"会连成互相平行的水平长边 —— 那是最容易被
               读成"一叠纸片"的一种形状。 */
            const sy = crand(0.52, 0.80);
            const ox = crand(-vr, vr) * 0.68;
            const oy = crand(-vr, vr) * 0.30;
            const oz = crand(-vr, vr) * 0.68;
            /* 【33 轮】明暗不再"按下标交替"（`(i+p)%2` = 随机的假明暗），
               改成按**这一片在云里的高低**取：上半受光片、下半背光片。
               贴上写实贴图之后，这一条决定了云是"立体的"还是"一张贴纸"。 */
            /* 【33 轮二版·去"纸片感"】贴片过去一律正立、长边水平 —— 几张并排
               时"平底"会连成一条条互相平行的直线，眼睛立刻读成一叠卡片。
               给每片 ±0.5 rad 的自转角（不是满量程随机：积云的平底仍然大致
               朝下），再让宽高比逐片不同，轮廓就互相咬合而不成排。
               自转角存在 userData.roll 里，由 update() 在做**视向对齐**时
               绕贴片法线叠上去（所以这里不再直接写 rotation.z —— 每帧的
               quaternion 由 update 统一算，两处都写会互相打架）。 */
            const roll = crand2(-0.50, 0.50);
            const ar = crand2(0.86, 1.16);
            /* 【33 轮三版】粒子云档位下**照样把这些随机调用走完**，只是不建
               网格 —— 它们（尤其 crand 的那 5 个）决定后面云团的位置，
               少走一次整片天空的云就整体错位、切档时瞬移。 */
            if (partsOn) continue;
            const m = new THREE.Mesh(puffGeo, mats[oy >= 0 ? 0 : 1]);
            m.scale.set(ps * ar, ps * sy, 1);
            m.position.set(cx + ox, cy + oy, cz + oz);
            m.userData.cy = cy;
            m.userData.roll = roll;
            m.renderOrder = 10 + L;
            group.add(m);
            puffs.push(m);
          }
          this.cloudVolumes.push({ x: cx, y: cy, z: cz, r: vr });
        }
      }
      this._cloudPuffs = puffs;
      /* 【33 轮三版】极致档：把刚记下的云团（cloudVolumes）铺成粒子云。
         粒子云不逐帧改任何东西（位置/颜色/浓度全烘在实例缓冲里），
         所以这里建完就完事，update() 里对它零开销。 */
      if (partsOn) this._buildCloudParticles(group);
      this.cloudFactor = 0;       // 0 晴空 → 1 深处云中（HUD 白幕用）
      scene.add(group);
      this._cloudGroup = group;

      /* 【33 轮】极致档专属的两项：海面云影 + 高空分层云层。
         精致/流畅显式置空 —— 切档时整个 _cloudGroup 一起拆掉，
         这里只保证引用不会指向已经被拆掉的物件。 */
      this._cloudShadows = null;
      this._cloudDecks = null;
      if (this.quality === 'ultra' && cu) {
        this._buildCloudShadows(group);
        this._buildCloudDecks(group);
      }
    },

    /* ---- 极致档：粒子云（见 CFG.world.cloudUltra.particles）----
       每朵云 = perCloud 片**三维散布**的小绒球。这是"云就停在那里不动、
       同时看得出来有体积"的实现方式。

       · 为什么不再逐帧做公告板转向 ——
         贴片时代每帧要把 208 张卡片的方向重算一遍。粒子不走那条路：
         位置是**静态**的，朝向交给顶点着色器用 viewMatrix 的右/上向量现算
         （GPU 每顶点几条指令，CPU 每帧零开销），全场还只有 1 个绘制批次。
       · 颜色/浓度全部烘死 ——
         云不动、太阳方向是常量，所以方向性光照、竖直包线、径向羽化、
         逐片浓度抖动全在建场时算一次写进实例缓冲。
       · 轮廓为什么不是"一团圆球" ——
         ① 位置是椭球内均匀采样（球面均匀方向 × cbrt 半径），不留空心壳 ——
            用 pow(u,0.5) 之类会把粒子全挤到壳上，穿进去能一眼看穿到对面；
         ② 竖直包线给"平底 + 穹顶"，这是积云最标志性的轮廓；
         ③ 径向羽化让最外圈淡到 0（硬边就是纸片的同义词）；
         ④ 逐片浓度抖动 → 内部有稀密，不是一个匀质体。 */
    _buildCloudParticles(group) {
      const cu = CFG.world.cloudUltra;
      const pc = (cu && cu.particles) || {};
      const vols = this.cloudVolumes || [];
      const nCloud = vols.length;
      if (!nCloud) return;

      const per = Math.max(4, Math.round(pc.perCloud === undefined ? 72 : pc.perCloud));
      const total = nCloud * per;
      const posA = new Float32Array(total * 3);
      const colA = new Float32Array(total * 3);
      const parA = new Float32Array(total * 2);

      const rk = pc.radiusK === undefined ? 1.30 : pc.radiusK;
      const flat = pc.flat === undefined ? 0.52 : pc.flat;
      const szMin = pc.sizeMin === undefined ? 0.26 : pc.sizeMin;
      const szMax = pc.sizeMax === undefined ? 0.40 : pc.sizeMax;
      const aBase = pc.alpha === undefined ? 0.40 : pc.alpha;
      const fadeIn = pc.fadeIn === undefined ? 0.62 : pc.fadeIn;
      const core = pc.coreTint || [0.63, 0.685, 0.79];
      const topT = pc.topTint || [1.0, 1.0, 0.995];
      const sun = this.sunDir;

      /* 另开一条确定性随机流：粒子的散布与长相不参与"云团分布"的随机流，
         换掉它不会让整片天空的云位移动（同 33 轮二版给贴片开 crand2 的理由）。 */
      const rnd = makeDetRand(0x7a15c0de);
      let k = 0;
      for (let i = 0; i < nCloud; i++) {
        const v = vols[i];
        const R = v.r * rk;          // 云团水平半宽
        const Ry = R * flat;         // 垂直半高
        for (let j = 0; j < per; j++) {
          /* 球面均匀方向：极角的**余弦**均匀采样即可，不必拒绝采样 */
          const u1 = rnd(-1, 1);
          const th = rnd(0, TAU);
          const rxy = Math.sqrt(Math.max(0, 1 - u1 * u1));
          const dx = rxy * Math.cos(th), dy = u1, dz = rxy * Math.sin(th);
          const rad = Math.cbrt(rnd(0, 1));   // 0 = 云心 → 1 = 云缘

          let a = aBase * U.smoothstep(0, 1, (1 - rad) / (1 - fadeIn));
          /* 竖直包线：平底（-0.90 以下归零）+ 穹顶（0.68 以上收） */
          a *= (dy < 0) ? U.smoothstep(0, 1, (dy + 0.90) / 0.20)
                        : U.smoothstep(0, 1, (1 - dy) / 0.32);
          a *= rnd(0.70, 1.0);        // 逐片浓度抖动

          /* 方向性光照（烘死）：顶受天光、底受地面反弹；朝太阳的一面亮、
             背面偏冷灰蓝。权重之和让 lit 落在 0.2~1.0 —— 不出纯黑也不出纯白。 */
          const ndl = dx * sun.x + dy * sun.y + dz * sun.z;   // -1 ~ 1
          const lit = U.clamp01(0.20 + 0.26 * (dy + 1) * 0.5 +
                                0.40 * (0.5 + 0.5 * ndl) + 0.14 * rad);
          const jit = rnd(0.94, 1.06);

          const i3 = k * 3;
          posA[i3] = v.x + dx * rad * R;
          posA[i3 + 1] = v.y + dy * rad * Ry;
          posA[i3 + 2] = v.z + dz * rad * R;
          colA[i3] = (core[0] + (topT[0] - core[0]) * lit) * jit;
          colA[i3 + 1] = (core[1] + (topT[1] - core[1]) * lit) * jit;
          colA[i3 + 2] = (core[2] + (topT[2] - core[2]) * lit) * jit;
          parA[k * 2] = R * rnd(szMin, szMax);    // 世界半尺寸
          parA[k * 2 + 1] = U.clamp01(a);
          k++;
        }
      }

      const geo = new THREE.InstancedBufferGeometry();
      /* 单位四边形（±1）+ uv。position / uv 是 three 的默认属性名，
         顶点着色器里直接用即可。 */
      geo.setAttribute('position', new THREE.Float32BufferAttribute(
        [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
      geo.setIndex([0, 1, 2, 0, 2, 3]);
      geo.setAttribute('iPos', new THREE.InstancedBufferAttribute(posA, 3));
      geo.setAttribute('iCol', new THREE.InstancedBufferAttribute(colA, 3));
      geo.setAttribute('iPar', new THREE.InstancedBufferAttribute(parA, 2));
      geo.instanceCount = total;
      /* 粒子铺满整个场地（±14km），包围球没有意义 —— 直接关掉视锥剔除
         （同云影 / 云层）。 */
      geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);

      const mat = new THREE.ShaderMaterial({
        uniforms: {
          /* 【第 120 轮·回退】第 119/120 轮的径向绒球贴图看起来像"一个个球拼起来"，
             没达到拟真门槛 —— 按用户要求回到原始 cloudPuff 贴图。 */
          uMap: { value: AC.TX.cloudPuff() },
          uMaxAng: { value: pc.maxAng === undefined ? 0.38 : pc.maxAng },
          uInside: { value: 0 },      // 每帧喂 cloudFactor × insideFade
          uHaze: { value: pc.hazeFade === undefined ? 0.50 : pc.hazeFade },
          uTint: { value: 1 },        // 夜景压暗（applyMode 里写）
          uFogColor: { value: this._fogColor || new THREE.Color(0xa9c6dd) },
          uFogNear: { value: CFG.world.fogNear },
          uFogFar: { value: CFG.world.fogFar }
        },
        vertexShader: CLOUD_PART_VERT,
        fragmentShader: CLOUD_PART_FRAG,
        transparent: true,
        /* depthWrite **关**：几千片软粒子互相压不住 —— 写深度会在粒子相交处
           切出硬边，把"棉絮"变成"碎瓷片"。云与云之间的前后关系交给
           renderOrder + 透明队列（云是稀疏的，屏幕上重叠的两朵很少）。 */
        depthWrite: false,
        depthTest: true,          // 地形照样挡住云
        side: THREE.DoubleSide,   // 扩张后的绕序由 right×up 的符号决定，双面免得整片消失
        fog: false                // 手写雾（uFogNear/uFogFar 每帧与 scene.fog 同步）
      });

      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = 'cloudParticles';
      mesh.frustumCulled = false;
      /* 10：与旧贴片云同一档 —— 云影(8) → 云层(9) → 积云(10)。
         顺序错了远云的暗斑会叠到近云上。 */
      mesh.renderOrder = 10;
      group.add(mesh);

      this._cloudParts = mesh;
      this._cloudPartsMat = mat;
      this._cloudPartGeo = geo;
      this._cloudPartCount = total;
    },

    /* ---- 极致档：海面上的云影（见 CFG.world.cloudUltra.shadow）----
       投影按**太阳方向**算：太阳仰角只有 22°，云高 h 的影子会落在
       h / sin(22°) ≈ 2.7h 的远处、方向与太阳相反（-sunXZ/sunY）。
       这既是物理正确的，也是"低日角"最好看的地方 —— 影子被拉得很长。
       全场 44 朵云 → **一个 InstancedMesh**（1 个批次），每朵一片柔边暗斑。 */
    _buildCloudShadows(group) {
      const sc = CFG.world.cloudUltra && CFG.world.cloudUltra.shadow;
      if (!sc || !sc.enabled) return;
      const vols = this.cloudVolumes || [];
      if (!vols.length) return;
      /* 和贴片云共用那张 1×1 平面；整个批次共用一个材质。 */
      if (!this._puffGeo) this._puffGeo = new THREE.PlaneGeometry(1, 1);
      const mat = new THREE.MeshBasicMaterial({
        map: AC.TX.cloudShadow(),
        color: sc.tint === undefined ? 0x2a3a4d : sc.tint,
        opacity: sc.opacity === undefined ? 0.30 : sc.opacity,
        transparent: true, depthWrite: false, fog: true,
        side: THREE.DoubleSide
      });
      const mesh = new THREE.InstancedMesh(this._puffGeo, mat, vols.length);
      mesh.name = 'cloudShadows';
      /* 44 片影子铺满整个场地（±14km），视锥剔除只会白算一次包围球 */
      mesh.frustumCulled = false;
      const m4 = new THREE.Matrix4();
      const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(-Math.PI / 2, 0, 0));
      const pos = new THREE.Vector3();
      const scl = new THREE.Vector3();
      const sun = this.sunDir;
      const k = (sc.offsetK === undefined ? 1 : sc.offsetK) / Math.max(sun.y, 0.08);
      const sy = sc.y === undefined ? 14 : sc.y;
      const sk = sc.sizeK === undefined ? 1.9 : sc.sizeK;
      for (let i = 0; i < vols.length; i++) {
        const c = vols[i];
        const r = c.r * sk;
        pos.set(c.x - sun.x * c.y * k, sy, c.z - sun.z * c.y * k);
        scl.set(r * 2, r * 2, 1);      // 平面被绕 X 转平了，宽高对应世界 XZ
        m4.compose(pos, q, scl);
        mesh.setMatrixAt(i, m4);
      }
      mesh.instanceMatrix.needsUpdate = true;
      /* renderOrder 8 < 云贴片(10+)：影子必须先画完 —— 否则一片远云的暗斑
         会叠在近云的上面（透明队列在 renderOrder 相同才按深度排）。 */
      mesh.renderOrder = 8;
      group.add(mesh);
      this._cloudShadows = mesh;
    },

    /* ---- 极致档：高空分层云层（见 CFG.world.cloudUltra.decks）----
       两张超大水平面片：跟随玩家平移 + UV 反向补偿（云层锁在世界坐标里，
       不会像贴在镜头上那样跟着飞机走）+ 缓慢漂移。
       穿过时按高度带淡出，并把权重并进 cloudFactor（复用既有的雾气收拢
       与 HUD 白幕 —— 不另开一套穿云逻辑）。
       几何用共用的 1×1 平面 + scale，**不新建几何**（切档不会积累显存）。 */
    _buildCloudDecks(group) {
      const defs = (CFG.world.cloudUltra && CFG.world.cloudUltra.decks) || [];
      if (!defs.length) return;
      if (!this._puffGeo) this._puffGeo = new THREE.PlaneGeometry(1, 1);
      const base = AC.TX.cloudDeck();
      const list = [];
      for (let i = 0; i < defs.length; i++) {
        const d = defs[i];
        const rep = Math.max(1, Math.round(d.size / d.tile));
        const tex = AC.TX.cloneRepeat(base, rep, rep);
        const mat = new THREE.MeshBasicMaterial({
          map: tex,
          color: d.tint === undefined ? 0xc9d8ea : d.tint,
          opacity: d.opacity === undefined ? 0.46 : d.opacity,
          transparent: true, depthWrite: false, fog: true,
          side: THREE.DoubleSide
        });
        const mesh = new THREE.Mesh(this._puffGeo, mat);
        mesh.scale.set(d.size, d.size, 1);
        mesh.rotation.x = -Math.PI / 2;
        mesh.position.y = d.y;
        mesh.frustumCulled = false;
        /* 9：在云影(8)之后、积云贴片(10+)之前 —— 积云"从云海里戳出来" */
        mesh.renderOrder = 9;
        mesh.name = 'cloudDeck' + i;
        group.add(mesh);
        list.push({
          def: d, mesh: mesh, tex: tex, tile: d.tile,
          baseOpacity: mat.opacity, t: 0
        });
      }
      this._cloudDecks = list;
    },

    /* ---- 极致档：真 3D 低模云块（几何见 makeCloudLumpGeometry）----
       【当前未启用】由 `CFG.world.cloudUltra.enabled` 控制，默认 false ——
       27 轮实测这套体积云观感不如贴片云，极致档已退回与精致档同款。
       保留整套实现与参数，便于日后直接开关对比。
       每朵云 = 1 个网格（6~9 个瓣合并成的几何体），几何体来自 6 份共用模板
       （只有缩放与朝向不同）。全场 44 朵 → 44 个绘制批次，比精致档的
       208 张贴片**更少**；而云的侧面、厚度、自遮挡全是真的。
       透明 + depthWrite:false，让 three 的透明队列按深度从远到近画
       （云与云之间的前后关系才对）；depthTest 保留，于是地形照样挡住云。 */
    _buildClouds3D(group) {
      const cu = CFG.world.cloudUltra;
      const nLump = Math.max(2, cu.lumpVariants || 6);
      const mats = [];
      const puffs = [];
      /* 确定性随机：三档之间来回切材质，云的分布必须逐位一致，
         否则"是否在云中"的判定范围会当场跳一格。 */
      const crand = makeDetRand(0xc10d5eed);

      for (let L = 0; L < cu.layers.length; L++) {
        const d = cu.layers[L];
        const mat = new THREE.ShaderMaterial({
          uniforms: {
            uSunDir: { value: this.sunDir.clone() },
            uSunColor: { value: new THREE.Vector3(1.0, 0.949, 0.815) },
            /* 天光 / 地面反弹：云是"多次散射"的，环境光必须给足，
               否则 22° 的低日角会把云的背光面压成一块灰石头。
               uGround 压到 0.5 附近：云的**平底**必须是清楚的冷灰蓝，
               这是"积云"最标志性的特征，太亮就变成一颗棉花糖了。 */
            /* 底面抬到 0.57：0.50 时棉絮团的暗缝会连成一片灰，
               远看像一堆石头；抬一档，"棉"才白得起来。 */
            uSky: { value: new THREE.Vector3(0.96, 0.98, 1.00) },
            uGround: { value: new THREE.Vector3(0.57, 0.61, 0.70) },
            uFogColor: { value: this._fogColor || new THREE.Color(0xa9c6dd) },
            uFogNear: { value: CFG.world.fogNear },
            uFogFar: { value: CFG.world.fogFar },
            uEdgeAlpha: { value: cu.edgeAlpha },
            uOpacity: { value: d.opacity },
            uEye: { value: new THREE.Vector3() }
          },
          vertexShader: CLOUD_VERT,
          fragmentShader: CLOUD_FRAG,
          vertexColors: true,       // `color` 属性受 USE_COLOR 宏保护（同岛屿材质）
          transparent: true,
          /* depthWrite **开**：云是"实"的 —— 近表面必须挡住远表面。
             关掉它的话，从下方看一朵云的**内壁**（受光的顶面）会透过底面
             叠上来，云的暗底会被"洗白"，一朵积云就成了一颗棉花糖。
             （第一版就是关的，实测暗部完全出不来。）
             云与云之间不会因此出问题：three 的透明队列按 z 从远到近画，
             更远的云总是先画完，近云写深度只影响"还没画的"=更近的云。 */
          depthWrite: true,
          depthTest: true,          // 地形照样挡住云
          side: THREE.DoubleSide,   // 穿进云里时看到的是内壁
          fog: false                // 手写雾（参数与 scene.fog 同步）
        });
        mats.push(mat);

        for (let i = 0; i < d.count; i++) {
          const ang = crand(0, TAU);
          const dist = crand(d.radiusMin, d.radiusMax);
          const cx = Math.cos(ang) * dist;
          const cz = Math.sin(ang) * dist;
          const cy = crand(d.yMin, d.yMax);   // 云**底**的高度（几何体 y=0 即云底）
          const s = crand(d.scaleMin, d.scaleMax);
          const m = new THREE.Mesh(cloudLumpTemplate((i * 5 + L * 3) % nLump, cu), mat);
          /* 几何体已归一化（水平半径 = 1），所以 scale 就等于云的半径（米）；
             竖直方向的压扁（squash）烘在几何体里 —— 不用非等比缩放，
             法线就只需要旋转变换，解析法线始终是正确的。 */
          m.scale.setScalar(s);
          m.rotation.y = crand(0, TAU);
          m.position.set(cx, cy, cz);
          /* 所有云共用一个 renderOrder：让 three 的透明队列按深度排队。
             若按层给不同的 renderOrder，低层的近云会先画，
             高层的远云反而叠在它上面 —— 云的上下层次就会翻过来。 */
          m.renderOrder = 10;
          group.add(m);
          puffs.push(m);

          /* 穿云判定用云体中段：几何体底在 0、高 squash，所以中心在 squash/2；
             垂直半高单独给（hy）—— 拿水平半径去折算垂直半高是错的。 */
          const half = s * cu.squash * 0.5;
          this.cloudVolumes.push({
            x: cx, y: cy + half, z: cz,
            r: s * 0.62,        // 有效水平半径：外缘太稀，不该算"已经在云里"
            hy: half * 0.92
          });
        }
      }
      this._cloudPuffs = puffs;
      this._cloudMats3 = mats;
      this._clouds3D = true;
    },

    _buildLights(scene) {
      /* 【本轮】极致档把对比拉一档：天光收一点、直射加一点 ——
         配合下面那盏座舱补光，舱内才有"一侧亮一侧暗"的层次。
         其它档位保持原来的 0.72 / 0.95，观感一分不变。 */
      const hemiI = this.shadowsOn ? 0.64 : 0.72;
      const sunI = this.shadowsOn ? 1.04 : 0.95;
      const hemi = new THREE.HemisphereLight(0xbcd6f0, 0x2c3a2a, hemiI);
      scene.add(hemi);
      this._hemi = hemi;

      const sun = new THREE.DirectionalLight(0xfff0d6, sunI);
      sun.position.copy(this.sunDir).multiplyScalar(4000);
      sun.target.position.set(0, 0, 0);
      scene.add(sun);
      scene.add(sun.target);
      this._sunLight = sun;

      // 补一盏从反方向来的弱光，避免背光面死黑（廉价"环境反弹"）
      const fill = new THREE.DirectionalLight(0x8fb6d8, 0.28);
      fill.position.copy(this.sunDir).multiplyScalar(-3000).add(new THREE.Vector3(0, 1800, 0));
      scene.add(fill);
      this._fillLight = fill;

      /* ---- 【本轮·极致档光影】座舱内的一盏弱补光 ----
         第一人称里真正缺的不是"影子"而是"舱内的明暗层次"：现在的内饰
         只吃半球光 + 距离 4000m 的方向光，等于一片平光，仪表台与侧壁
         之间没有过渡。这盏 6m 范围的点光挂在相机下方一点，
         强度随太阳是否直射、昼夜模式变化 —— 只给 ultra 用。
         ⚠ 刻意**不做**真实 shadowMap：座舱是全封闭几何，方向光投进来
         会被蒙皮整块挡住，开阴影的结果是舱内一片死黑。
         （灯的创建收在 _syncUltraLights 里 —— 换档时也要能加上/摘掉。） */

      /* 【本轮】日间基准快照 —— applyMode('night') 之后要能**逐位还原**。
         天空的 uTop/uHorizon 与海面的 uSkyTop/uSkyHorizon 是同一批
         Vector3 对象，所以这里存的是值不是引用。 */
      this._lightBase = {
        hemiI: hemi.intensity,
        hemiC: hemi.color.clone(),
        hemiG: hemi.groundColor.clone(),
        sunI: sun.intensity,
        sunC: sun.color.clone(),
        fillI: fill.intensity,
        skyTop: this._skyTop.clone(),
        skyHor: this._skyHorizon.clone(),
        fog: this._fogColor ? this._fogColor.clone() : new THREE.Color(0xa9c6dd),
        clear: 0x8fb8d8,
        exposure: 1.0,
        seaDeep: null,
        seaShallow: null
      };
      const sc = this._seaMat && this._seaMat.uniforms;
      if (sc && sc.uDeep && sc.uShallow) {
        this._lightBase.seaDeep = sc.uDeep.value.clone();
        this._lightBase.seaShallow = sc.uShallow.value.clone();
      }
      /* 强度基准 + 座舱补光的最终落地在这里（换档时复用同一段） */
      this._syncUltraLights();
    },

    /* 极致档光影的开关。**换档时也必须生效** —— 大厅里改材质档位不会重建
       灯光（见 setMaterialQuality 顶部注释），所以强度基准与座舱补光的
       有无要整体重算一遍，然后把当前昼夜模式重新落一次。 */
    _syncUltraLights() {
      const ultra = this.quality === 'ultra';
      this.shadowsOn = ultra;
      const B = this._lightBase;
      if (B) {
        B.hemiI = ultra ? 0.64 : 0.72;
        B.sunI = ultra ? 1.04 : 0.95;
      }
      if (ultra) {
        if (!this._cabinLight && this.scene) {
          const cabin = new THREE.PointLight(0xffe6c4, 0.36, 7.0, 2.0);
          cabin.position.set(0, 0, 0);
          this.scene.add(cabin);
          this._cabinLight = cabin;
        }
      } else if (this._cabinLight) {
        this.scene.remove(this._cabinLight);
        if (this._cabinLight.dispose) this._cabinLight.dispose();
        this._cabinLight = null;
      }
      this.applyMode(CFG.mode.current || 'day');
    },

    /* ------------------------------------------------ 作战模式：日间 / 夜间
       【本轮新增】只改"看得见的东西"：三盏灯、天空三色、雾、海面反照、
       渲染曝光。战斗数值一律不动 —— 夜间要的是氛围，不是另一套物理。
       调用点：12-game.startGame(mode) 与 World.init 末尾各一次。 */
    applyMode(mode) {
      const B = this._lightBase;
      if (!B) return false;                       // init 之前调用直接忽略
      const night = mode === 'night';
      const N = CFG.mode.night;
      const hemi = this._hemi, sun = this._sunLight, fill = this._fillLight;

      if (night) {
        if (hemi) {
          hemi.intensity = N.hemiIntensity;
          hemi.color.setHex(N.hemiSky);
          hemi.groundColor.setHex(N.hemiGround);
        }
        if (sun) { sun.intensity = N.sunIntensity; sun.color.setHex(N.sunColor); }
        if (fill) fill.intensity = N.fillIntensity;
        /* 座舱补光：夜里换成冷色、按 cockpitFill 压到日间的一档
           （仪表自发光的那点光感，太低仪表就读不清了） */
        if (this._cabinLight) {
          this._cabinLight.color.setHex(0x9fc0e8);
          this._cabinLight.intensity = 0.36 * (N.cockpitFill === undefined ? 0.8 : N.cockpitFill);
        }

        this._skyTop.set(N.skyTop[0], N.skyTop[1], N.skyTop[2]);
        this._skyHorizon.set(N.skyHorizon[0], N.skyHorizon[1], N.skyHorizon[2]);
        if (this._sky) {
          const u = this._sky.material.uniforms;
          u.uBottom.value.set(N.skyBottom[0], N.skyBottom[1], N.skyBottom[2]);
          u.uSunColor.value.set(N.sunColorVec[0], N.sunColorVec[1], N.sunColorVec[2]);
          u.uHaze.value = N.haze;
        }
        const sc = this._seaMat && this._seaMat.uniforms;
        if (sc) {
          const k = 1 - N.seaDim;
          if (sc.uDeep && B.seaDeep) sc.uDeep.value.copy(B.seaDeep).multiplyScalar(k);
          if (sc.uShallow && B.seaShallow) sc.uShallow.value.copy(B.seaShallow).multiplyScalar(k);
          if (sc.uFogColor) sc.uFogColor.value.setHex(N.fogColor);
          /* 月光在海面上的那条"光路"：颜色对，但强度要收一档 ——
             满强度的镜面高光在夜里像一盏探照灯，把整片海面点着。 */
          if (sc.uSunColor) {
            sc.uSunColor.value.set(N.sunColorVec[0], N.sunColorVec[1], N.sunColorVec[2])
              .multiplyScalar(0.6);
          }
        }
        if (this.scene && this.scene.fog) this.scene.fog.color.setHex(N.fogColor);
        if (this._fogColor) this._fogColor.setHex(N.fogColor);
        if (this.renderer) {
          this.renderer.setClearColor(N.clearColor, 1);
          this.renderer.toneMappingExposure = N.exposure;
        }
      } else {
        if (hemi) {
          hemi.intensity = B.hemiI;
          hemi.color.copy(B.hemiC);
          hemi.groundColor.copy(B.hemiG);
        }
        if (sun) { sun.intensity = B.sunI; sun.color.copy(B.sunC); }
        if (fill) fill.intensity = B.fillI;
        if (this._cabinLight) {
          this._cabinLight.color.setHex(0xffe6c4);
          this._cabinLight.intensity = 0.36;
        }

        this._skyTop.copy(B.skyTop);
        this._skyHorizon.copy(B.skyHor);
        if (this._sky) {
          const u = this._sky.material.uniforms;
          /* 日间的三档原值：uBottom 与 uHaze 没有单独快照，
             直接用建天空时的字面量（改天空就两处一起改）。 */
          u.uBottom.value.set(0.243, 0.361, 0.463);
          u.uSunColor.value.set(1.0, 0.949, 0.815);
          u.uHaze.value = 0.42;
        }
        const sc = this._seaMat && this._seaMat.uniforms;
        if (sc) {
          if (sc.uDeep && B.seaDeep) sc.uDeep.value.copy(B.seaDeep);
          if (sc.uShallow && B.seaShallow) sc.uShallow.value.copy(B.seaShallow);
          if (sc.uFogColor) sc.uFogColor.value.setHex(0xa9c6dd);
          if (sc.uSunColor) sc.uSunColor.value.set(1.0, 0.949, 0.815);
        }
        if (this.scene && this.scene.fog) this.scene.fog.color.copy(B.fog);
        if (this._fogColor) this._fogColor.copy(B.fog);
        if (this.renderer) {
          this.renderer.setClearColor(B.clear, 1);
          this.renderer.toneMappingExposure = B.exposure;
        }
      }
      /* ---- 云：唯一一批不吃光照的几何（MeshBasicMaterial，颜色即最终色）。
         夜里必须手动压暗，否则天上的积云会比白天还扎眼。
         灯具也是 Basic 材质，所以靠 userData.light 排除。
         极致档的粒子云是**自写着色器**（颜色烘在 iCol 里），走 uTint 这一路。 ---- */
      const pcMat = this._cloudPartsMat;
      if (pcMat && pcMat.uniforms && pcMat.uniforms.uTint) {
        pcMat.uniforms.uTint.value = night ? N.cloudTint : 1;
      }
      /* 航迹云同理（16-trails 自写着色器，不吃光照）：uColor 按同一档压暗。
         基准色在建航迹时写死为日间值，所以这里快照一次就永远对。 */
      const trMat = AC.Trails && AC.Trails._mesh && AC.Trails._mesh.material;
      if (trMat && trMat.uniforms && trMat.uniforms.uColor) {
        if (!this._trailBase) this._trailBase = trMat.uniforms.uColor.value.clone();
        trMat.uniforms.uColor.value.copy(this._trailBase)
          .multiplyScalar(night ? 0.42 : 1);
      }
      /* ---- 岛屿：极致档是**自写着色器**（环境光自己算，不吃半球光）。
         它的 uSky/uGround 白天刻意取地平线那档色，夜里不压就是"整座山泛白"；
         更隐蔽的是 uFogColor —— 它是**独立的 Color 对象**，不是 _fogColor 那一个，
         不跟着改的话远处的山会被一层白雾包住。两条一起改，才是
         "夜里山太亮、泛白"的完整答案。 ---- */
      const iu = this._islandUltraMat && this._islandUltraMat.uniforms;
      if (iu && iu.uSky) {
        const amb = (N.islandAmb === undefined) ? 0.20 : N.islandAmb;
        if (!night) {
          /* 日间基准只在白天取一次（顶点色是烘死的，要动的就这五个） */
          if (!this._islandBase) {
            this._islandBase = {
              sky: iu.uSky.value.clone(),
              ground: iu.uGround.value.clone(),
              sun: iu.uSunColor.value.clone(),
              foam: iu.uFoamColor.value.clone(),
              sea: iu.uSeaDeep.value.clone()
            };
          }
          const IB = this._islandBase;
          iu.uSky.value.copy(IB.sky);
          iu.uGround.value.copy(IB.ground);
          iu.uSunColor.value.copy(IB.sun);
          iu.uFoamColor.value.copy(IB.foam);
          iu.uSeaDeep.value.copy(IB.sea);
          if (iu.uFogColor) iu.uFogColor.value.setHex(0xa9c6dd);
        } else if (this._islandBase) {
          const IB = this._islandBase;
          iu.uSky.value.copy(IB.sky).multiplyScalar(amb);
          iu.uGround.value.copy(IB.ground).multiplyScalar(amb);
          /* 月光：颜色换冷蓝，强度按 sunIntensity 放大一点（否则整座山全黑） */
          iu.uSunColor.value.set(N.sunColorVec[0], N.sunColorVec[1], N.sunColorVec[2])
            .multiplyScalar(N.sunIntensity * 1.8);
          iu.uFoamColor.value.copy(IB.foam).multiplyScalar(0.16);
          iu.uSeaDeep.value.copy(IB.sea).multiplyScalar(1 - N.seaDim);
          if (iu.uFogColor) iu.uFogColor.value.setHex(N.fogColor);
        }
      }

      if (!this._cloudDim) this._cloudDim = [];
      if (night) {
        /* 每次进来都重扫一遍：换材质档位会整批换掉云的材质，
           只认列表长度就再也压不暗新云了。写值是"从基准色重乘"，
           所以重复调用是幂等的（不会越压越黑）。 */
        const k = N.cloudTint;
        this.scene.traverse((o) => {
          if (!o.isMesh || !o.material || o.userData.light) return;
          const m = o.material;
          if (!m.isMeshBasicMaterial) return;
          if (!m.userData.__baseColor) m.userData.__baseColor = m.color.clone();
          m.color.copy(m.userData.__baseColor).multiplyScalar(k);
          if (this._cloudDim.indexOf(m) < 0) this._cloudDim.push(m);
        });
      } else {
        for (let i = 0; i < this._cloudDim.length; i++) {
          const m = this._cloudDim[i];
          if (m.userData.__baseColor) m.color.copy(m.userData.__baseColor);
        }
        this._cloudDim.length = 0;
      }

      this._night = night;
      CFG.mode.current = night ? 'night' : 'day';
      return true;
    },

    /* ------------------------------------------------------------ update */
    update(dt, camera, playerPos) {
      // 天空穹顶跟随玩家，制造"无限地平线"
      if (this._sky) this._sky.position.copy(camera.position);
      if (this._sea) {
        this._sea.position.x = playerPos.x;
        this._sea.position.z = playerPos.z;
        /* 海面平移了，图案也必须反向补偿，才能"钉"在世界坐标上。
           推导：平面本地 u = 0.5 + (wx − sx)/size，着色器取样横坐标
           = u·repeat + offset.x；要让它与 sx 无关，只需 offset.x = sx/tile。
           纵轴同理、符号相反（平面绕 X 轴 -90° 后本地 +Y 映射到世界 −Z）。
           这样海面纹理会和岛屿一样相对运动，不再是"贴在镜头上"。 */
        const t = this._seaTex, tile = this._seaTile;
        if (t && tile) {
          t.offset.x = playerPos.x / tile;
          t.offset.y = -playerPos.z / tile;
          /* 精致材质自己采样（不走 three 的贴图矩阵），所以同一个偏移量
             也要喂给着色器；流速已按 tile 归一化，随世界尺度缩放。 */
          const su = this._seaMat && this._seaMat.uniforms;
          if (su && su.uOffset) {
            su.uOffset.value.set(t.offset.x, t.offset.y);
            su.uTime.value += dt;
          }
        }
      }
      if (this._sunLight) {
        this._sunLight.position.copy(this.sunDir).multiplyScalar(4000).add(playerPos);
        this._sunLight.target.position.copy(playerPos);
        this._sunLight.target.updateMatrixWorld();
      }
      /* 座舱补光跟着眼位走：相机下方 0.35m、略靠前，
         照亮仪表台与两侧壁，又不会在舱盖上烧出一块光斑。 */
      if (this._cabinLight) {
        this._cabinLight.position.set(
          camera.position.x, camera.position.y - 0.35, camera.position.z);
      }

      /* ---- 自写着色器（岛屿 / 浅海裙 / 立体云）都要知道眼睛位置 ----
         菲涅尔反射、轮廓软化、手写雾距全靠 uEye。统一在这里喂，
         省得每个材质各写一遍 —— 漏喂的后果不是报错，而是
         "所有距离都以世界原点计算"，高光与雾会静悄悄地错。 */
      const camPos = camera.position;
      if (this._islandUltraMat) {
        const iu = this._islandUltraMat.uniforms;
        if (iu.uEye) iu.uEye.value.copy(camPos);
      }
      if (this._skirtMat) {
        const ku = this._skirtMat.uniforms;
        if (ku.uEye) ku.uEye.value.copy(camPos);
        if (ku.uTime) ku.uTime.value += dt;
      }
      const cm3 = this._cloudMats3;
      if (cm3) {
        for (let i = 0; i < cm3.length; i++) {
          const u = cm3[i].uniforms;
          if (u.uEye) u.uEye.value.copy(camPos);
        }
      }

      /* ---- 云：静止不动（明确要求）----
         1) 公告板 + 净空：**仅精致/流畅档**的贴片需要 —— 逐帧视向对齐；
            离相机太近的沿视线推开（一张贴脸的白面片会瞬间糊满整个风挡）。
         2) 极致档的粒子云，**这一段一行都不做**：粒子的位置是静态的、
            朝向与近处尺寸钳制都在顶点着色器里现算 —— CPU 每帧零开销，
            这里只负责在下面喂它 3 个 uniform（雾距 / 雾色 / 进云压淡）。
         3) 穿云判定（各档共用）：玩家进入某云团内 → cloudFactor 平滑升到 1，
            同时把 scene.fog 收拢（远处先没入白雾），出云后缓缓放开。 */
      if (!this._clouds3D && !this._cloudParts) {
        const puffs = this._cloudPuffs || [];
        const clear = CFG.world.cloudClearance || 110;
        const clear2 = clear * clear;
        /* 【33 轮二版·"纸片感"的第二刀：把公告板从"只绕 Y"改成"含俯仰的
           视向对齐"】
           旧做法只绕世界 Y 转向（圆柱公告板）：贴片法线永远是水平的，投到
           屏幕上的面积系数恰好等于 cos(俯仰角)。与云同高时是 1（正常），
           **一旦从上方/下方看就趋近 0** —— 一朵云被压成薄饼。这不是边缘
           问题而是朝向问题，实测（tests/probe-cloud-edge.js 的诊断段）：
             相机 1500m：掠过一朵云的系数中位 0.80
             相机 2400m：0.75（22/44 朵已压到一半以下）
             相机 3500m：0.47（22/44 朵压到三成以下）
             相机 4600m：0.33
           而实用升限 5600m —— "从上面俯视低层积云"是常驻画面，于是它贡献
           了相当一部分"这就是一张纸"的观感。
           现在把贴片的 z 轴直接指向相机（不可能再被压扁），x 轴取
           worldUp × z、y 轴取 z × x：**"上"仍然是世界的上**，所以相机滚转
           时云照样不跟着转（当年弃用 Sprite 就是因为 Sprite 与屏幕对齐、
           一滚转整片云跟着打转）。每片自己的自转角 roll 再绕法线叠一层。 */
        const _z = this._bbZ || (this._bbZ = new THREE.Vector3());
        const _x = this._bbX || (this._bbX = new THREE.Vector3());
        const _y = this._bbY || (this._bbY = new THREE.Vector3());
        const _m4 = this._bbM || (this._bbM = new THREE.Matrix4());
        const _q = this._bbQ || (this._bbQ = new THREE.Quaternion());
        const _up = this._bbUp || (this._bbUp = new THREE.Vector3(0, 1, 0));
        for (let i = 0; i < puffs.length; i++) {
          const m = puffs[i];
          const dx = m.position.x - camPos.x;
          const dy = m.position.y - camPos.y;
          const dz = m.position.z - camPos.z;
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 < clear2 && d2 > 1e-4) {
            /* 沿"相机→贴片"方向推开 —— 方向不变，所以下面用它算朝向仍成立 */
            const d = Math.sqrt(d2);
            const k = clear / d;
            m.position.set(camPos.x + dx * k, camPos.y + dy * k, camPos.z + dz * k);
          }
          _z.set(-dx, -dy, -dz);
          if (_z.lengthSq() < 1e-6) _z.set(0, 0, 1);
          _z.normalize();
          _x.crossVectors(_up, _z);
          if (_x.lengthSq() < 1e-6) {
            /* 相机几乎正对着云的顶/底：worldUp × z 退化。改用相机的右向量
               作水平基准 —— 它是平滑变化的，云不会在这一瞬间"翻个面"。 */
            _x.setFromMatrixColumn(camera.matrixWorld, 0);
            _x.addScaledVector(_z, -_x.dot(_z));
            if (_x.lengthSq() < 1e-6) _x.set(1, 0, 0);
          }
          _x.normalize();
          _y.crossVectors(_z, _x);
          _m4.makeBasis(_x, _y, _z);
          m.quaternion.setFromRotationMatrix(_m4);
          const roll = m.userData.roll || 0;
          if (roll) {
            _q.setFromAxisAngle(_z, roll);      // 绕贴片自己的法线转（世界系）
            m.quaternion.premultiply(_q);
          }
        }
      }

      /* ---- 极致档的高空云层：跟随 + 锁世界 + 漂移 + 穿层淡出 ----
         锁世界的推导与海面同源（offset = 位置/tile，见 _buildSea 的注释）：
         平面本地 u = 0.5 + (wx − mx)/size，取样坐标 = u·repeat + offset，
         要让它与 mx 无关 → offset = mx/tile。再叠一项随时间线性增长的漂移
         （几 m/s，真实层积云本来就在慢慢移动）。 */
      const decks = this._cloudDecks;
      let deckIn = 0;
      if (decks && decks.length) {
        for (let i = 0; i < decks.length; i++) {
          const it = decks[i];
          const d = it.def;
          it.t += dt;
          it.mesh.position.x = playerPos.x;
          it.mesh.position.z = playerPos.z;
          it.tex.offset.x = playerPos.x / it.tile + (it.t * d.drift) / it.tile;
          it.tex.offset.y = -playerPos.z / it.tile - (it.t * d.drift * 0.55) / it.tile;
          /* 越接近云层高度越淡出（穿过的那一瞬几乎看不见），同时把权重并进
             cloudFactor —— 白幕与雾气收拢交给既有逻辑，不另开一套穿云。 */
          const dy = Math.abs(playerPos.y - d.y);
          const k = U.clamp01(1 - dy / (d.fade || 420));
          const w = k * (d.enter === undefined ? 0.8 : d.enter);
          if (w > deckIn) deckIn = w;
          it.mesh.material.opacity = it.baseOpacity * (1 - 0.88 * k);
        }
      }

      const pv = playerPos;
      let inside = 0;
      const vols = this.cloudVolumes || [];
      for (let i = 0; i < vols.length; i++) {
        const c = vols[i];
        const dx = pv.x - c.x, dz = pv.z - c.z, dy = pv.y - c.y;
        /* 垂直半高优先用 hy（立体云：云的厚度是 squash×半径，
           不是半径本身的 0.55）；贴片云没有 hy，退回原判据。 */
        if (dx * dx + dz * dz < c.r * c.r && Math.abs(dy) < (c.hy || c.r * 0.55)) {
          inside = 1;
          break;
        }
      }
      /* 云层的权重并进来，与"在云团里"共用同一条平滑与白幕通路 */
      if (deckIn > inside) inside = deckIn;
      /* 因子指数平滑：进出云都在半秒上下过渡，不会"啪"地一下变白 */
      this.cloudFactor = U.dampTau(this.cloudFactor || 0, inside, 0.55, dt);

      if (this.scene && this.scene.fog) {
        const fog = this.scene.fog;
        const f = this.cloudFactor;
        /* 收拢目标来自 CFG.world.cloudFogNear/Far：保留"进云变白"的压迫感，
           但不再浓到盲飞（旧版 40/900 连翼尖都看不见）。 */
        fog.near = U.lerp(CFG.world.fogNear, CFG.world.cloudFogNear || 260, f);
        fog.far = U.lerp(CFG.world.fogFar, CFG.world.cloudFogFar || 3400, f);
        /* 海面与立体云都是**手写雾**，必须跟着 scene.fog 一起收拢，
           否则穿云时岛屿已经退回雾里、海面/云还清清楚楚，画面会"撕开"。 */
        const su = this._seaMat && this._seaMat.uniforms;
        if (su && su.uFogNear) {
          su.uFogNear.value = fog.near;
          su.uFogFar.value = fog.far;
        }
        if (cm3) {
          for (let i = 0; i < cm3.length; i++) {
            const u = cm3[i].uniforms;
            if (u.uFogNear) u.uFogNear.value = fog.near;
            if (u.uFogFar) u.uFogFar.value = fog.far;
          }
        }
        /* 极致档的粒子云同属"手写雾"，一样要跟着收拢；再喂一个 uInside：
           进云之后把绒球整体压淡一档（白幕已经盖在前面），
           留住一点"里面还有东西"的结构，而不是纯白一片。 */
        const cp = this._cloudPartsMat;
        if (cp) {
          const pu = cp.uniforms;
          if (pu.uFogNear) pu.uFogNear.value = fog.near;
          if (pu.uFogFar) pu.uFogFar.value = fog.far;
          if (pu.uInside) {
            const pc = CFG.world.cloudUltra && CFG.world.cloudUltra.particles;
            const k = (pc && pc.insideFade !== undefined) ? pc.insideFade : 0.35;
            pu.uInside.value = f * k;
          }
        }
      }
    },

    dispose() { /* 单场景游戏，无需热释放 */ }
  };

  AC.World = World;

})(window.AC = window.AC || {});
