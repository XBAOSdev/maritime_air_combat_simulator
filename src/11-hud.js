/* ============================================================================
 * 11-hud.js —— 抬头显示器（Canvas2D 逐帧绘制）
 *
 * 信息分区（按"看一眼就能拿到什么"来分，而不是按实现方便）：
 *   顶部中央   航向带（罗盘）+ 波次与战绩
 *   左上       空速 / 气压高度 / 离地高度 / 升降速度 / G 载荷
 *   右上       机体完整度 / 加力能量 / 油门 / 姿态角（俯仰 滚转）
 *   中央       俯仰梯 + 地平线 + 滚转刻度 + 准星 + 速度矢量 + 目标框 + 锁定环
 *   左下       雷达（敌我不同标识）+ 操纵杆位置
 *   右下       机炮热量 / 导弹余量 / 干扰弹余量
 *   中上       按优先级显示的告警
 *
 * 【四周面板默认关闭（CFG.hud.panels = false）】
 *   上面这些"贴边的"分区都能整体关掉，只留中央的飞行参考 —— 信息改由座舱
 *   仪表盘承载，座舱因此不再被一圈读数框住。开关在「系统设置」里，玩家可
 *   自行打开。分界线是"信息在画面上的位置"而不是"信息重不重要"：地平线 /
 *   俯仰梯 / 滚转弧 / 准星 / 目标框 / 各类告警属中央，永远保留。
 *
 * 【本轮修正的重点】
 *   1) 左上角文字溢出：旧版底板高度是"拍脑袋写死的 196*S"，而内容行位置是
 *      另一组数字算出来的 —— 两者一旦对不上，文字就跑到框外面。现在所有行
 *      位置集中在 `layout.left` 里，**底板高度由最后一行的位置推导**，
 *      结构上不可能再溢出。
 *   2) 姿态显示：新增俯仰梯 / 地平线 / 滚转刻度 / 航向带。
 *   3) 敌我区分：敌机是四角框 + 实心三角，友机是青蓝圆圈；雷达上同构。
 *   4) 分数显示曾经是 `score + displayScore`（滚动值 + 目标值），
 *      收敛后会显示成实际得分的两倍 —— 现在只显示滚动值。
 *   5) 全部文案中文、字号字体统一走思源黑体回退栈、所有底板直角无圆角。
 * ========================================================================== */
(function (AC) {
  'use strict';

  const U = AC.U;
  const CFG = AC.CFG;

  /* 字体：思源黑体优先；只在字体栈里声明，不嵌入字体文件（保持零外部依赖） */
  const FF = '"Noto Sans SC", "Source Han Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif';

  /* ---- HUD 符号色 ----
     【本轮随"淡绿色镀膜玻璃"一起调整】3D 玻璃从淡蓝 0xaadcee 改成淡绿
     0xa9f2c4（见 06-cockpit.js 的 matHudGlass），镀膜会把舱外的景物和
     反射进来的符号一起往绿里带 —— 符号本身就得是那块玻璃的绿，而不是
     原来的薄荷绿。饱和度和亮度都往回收了一点：镀膜上再叠一层高亮绿，
     符号会糊成一团发光的糊状，反而不如稍暗的绿看得清。
     琥珀 / 红 / 青仍是**语义色**（告警 / 危险 / 友军），不参与这次统一。 */
  const C_GREEN = '#9cffc3';
  const C_GREEN_DIM = 'rgba(160, 250, 200, 0.82)';
  /* ---- 白天可读性（第 78 轮）----
     ⚠ 用户明确要求：**HUD 符号只用纯浅绿，不加黑边/描边**。
     所以白天可读性只靠一件事解决 —— 组合玻璃那层很淡的深色镀膜
     （见 _drawGlassFrame），符号本身保持纯色、无阴影。 */
  const C_AMBER = '#ffc247';
  const C_RED = '#ff5b46';
  const C_CYAN = '#7fe6ff';
  const C_ALLY = '#7fe6ff';

  const _v = new THREE.Vector3();
  const _v2 = new THREE.Vector3();
  const _qi = new THREE.Quaternion();

  const DEG = 180 / Math.PI;

  /* 四周数据面板的总开关。
     true（默认）= 画满左/右/上/下四组仪表底板与读数；
     false      = 只保留画面中央的飞行参考（地平线 / 俯仰梯 / 滚转弧 /
                  准星 / 速度矢量 / 目标框 / 锁定告警 / 文本告警），
                  其余读数交给座舱仪表盘。
     读 CFG 而不是缓存字段：设置面板与测试都直接改 CFG.hud.panels，
     单一数据源才不会出现"设置改了但画面没变"。 */
  function panelsShown() {
    return !(CFG.hud && CFG.hud.panels === false);
  }

  const HUD = {

    canvas: null,
    ctx: null,
    w: 0, h: 0, dpr: 1, S: 1,
    layout: null,
    _vignette: null,
    _hitMark: 0,
    _killMark: 0,
    _missileMark: 0,
    _flareMark: 0,
    _allyLossMark: 0,
    _lockAlarm: 0,
    /* 我方航母刚被打中的短时红闪（0~1，每秒衰减）。
       【第 48 轮】这一关的失败条件是"航母沉没"，但它原本没有任何
       画面提示 —— 玩家要等到结算窗口弹出来才知道自己输在哪。
       现在母舰每挨一发，全屏薄红一下，左上角血条同时掉一截。 */
    carrierHit: 0,
    flashWave: 0,
    /* ---- 夜间作战（本轮新增）----
       supplyGrace：12-game 夜间补给检定的剩余秒数（0 = 不显示）；
       flashLights：玩家刚切换航行灯时的短时显示（白天也提示一下）。 */
    supplyGrace: 0,
    flashLights: 0,
    panels: true,          // 四周数据面板是否显示（镜像 CFG.hud.panels，供读数）
    fps: true,             // 右下角实时帧率（镜像 CFG.hud.fps，供读数）
    _safeKey: '',          // 上一次应用的安全区（"t,r,b,l"，用来避免重复重排）

    init(canvas) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.panels = panelsShown();
      this.fps = !(CFG.hud && CFG.hud.fps === false);
      this.resize();
      return this;
    },

    /* 四周数据面板开关（系统设置里那个复选框调它） */
    setPanels(v) {
      const on = !!v;
      if (CFG.hud) CFG.hud.panels = on;
      this.panels = on;
      return on;
    },

    /* 右下角实时帧率开关（系统设置里那个复选框调它） */
    setFps(v) {
      const on = (v !== false);
      if (CFG.hud) CFG.hud.fps = on;
      this.fps = on;
      return on;
    },

    /* ---- 安全区变化（14-toy.js 的 applySafeArea 调）----
       只做一件事：重排。贴边面板的坐标全在 layout 里由 M/MT/MR/MB/ML 派生，
       所以重排一次就够。同一份值重复推送时早退 —— onContainerChange 在
       旋转 / 切沉浸 / 改尺寸时都会整包推一次。 */
    setSafeArea(sa) {
      const key = sa
        ? [sa.top | 0, sa.right | 0, sa.bottom | 0, sa.left | 0].join(',')
        : '0,0,0,0';
      if (key === this._safeKey) return false;
      this._safeKey = key;
      if (this.canvas) this.resize();
      return true;
    },

    resize() {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = this.canvas.clientWidth || window.innerWidth;
      const h = this.canvas.clientHeight || window.innerHeight;
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
      this.dpr = dpr;
      this.w = w;
      this.h = h;
      /* 基准尺度：1920×1080 下为 1，再乘上全局缩放系数。
         整套 HUD 的底板尺寸、字号、线宽都由 S 推导，所以这里是
         "把 HUD 整体调小"的唯一入口 —— 不需要逐个改十几处常量。 */
      this.S = (Math.min(w / 1920, h / 1080) || 1) * (CFG.hud ? CFG.hud.scale : 1);
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const S = this.S;
      /* ---- 安全区（Toy 容器 safeArea，CSS px）----
         只影响"贴边的四组面板"：底板、读数、雷达、武器读数、帧率全部由 M 派生，
         所以把 M 按四条边拆开就够了，绘制函数里的几何一行都不用改。
         ⚠ 不读 env()：B站 App 的 WebView 里 env(safe-area-inset-*) 经常是 0，
         而顶部胶囊 / 底部互动条是真压在页面上的 —— 唯一可信来源是容器状态。 */
      const sa = (AC.Toy && AC.Toy.safeArea) ? AC.Toy.safeArea() : null;
      const M = Math.round(24 * S);          // 屏幕安全边距（基准）
      const MT = M + (sa ? (sa.top || 0) : 0);
      const MR = M + (sa ? (sa.right || 0) : 0);
      const MB = M + (sa ? (sa.bottom || 0) : 0);
      const ML = M + (sa ? (sa.left || 0) : 0);
      const CW = Math.round(214 * S);        // 左右两列宽度
      const topBarH = Math.round(56 * S);
      const colPad = Math.round(12 * S);
      const colY = MT + topBarH + Math.round(16 * S);

      /* 左列各行相对 colY 的偏移。底板高度由最后一行推导 —— 这样"文字跑出
         框外"这类问题在结构上就不可能发生。 */
      const left = {
        speed: 0,
        speedLabel: Math.round(20 * S),
        speedBar: Math.round(32 * S),
        alt: Math.round(74 * S),
        altLabel: Math.round(94 * S),
        agl: Math.round(118 * S),
        vs: Math.round(142 * S),
        g: Math.round(166 * S)
      };
      left.height = left.g + Math.round(22 * S);

      const right = {
        bar0: 0,             // 三条能量带的起始文本行
        barStep: Math.round(34 * S),
        barH: Math.round(9 * S),
        att: 0               // 姿态角：由 bar0 + 3*step 推导
      };
      right.att = right.bar0 + right.barStep * 3 + Math.round(6 * S);
      right.height = right.att + Math.round(26 * S);

      const radarR = Math.round(66 * S);
      const radarCy = h - MB - radarR;

      this.layout = {
        S: S, M: M, MT: MT, MR: MR, MB: MB, ML: ML,
        CW: CW, topBarH: topBarH, colPad: colPad, colY: colY,
        left: left, right: right,
        radarR: radarR, radarCy: radarCy,
        radarCx: ML + radarR,
        stickR: Math.round(30 * S),
        shotW: Math.round(360 * S),
        shotH: Math.round(126 * S)
      };

      // 暗角：静态缓存成 canvas，省去每帧重算渐变
      const vc = document.createElement('canvas');
      vc.width = 256; vc.height = 256;
      const g = vc.getContext('2d');
      const grd = g.createRadialGradient(128, 128, 40, 128, 128, 150);
      grd.addColorStop(0, 'rgba(0,0,0,0)');
      grd.addColorStop(0.62, 'rgba(0,0,0,0.06)');
      grd.addColorStop(1, 'rgba(0,0,0,0.42)');
      g.fillStyle = grd;
      g.fillRect(0, 0, 256, 256);
      this._vignette = vc;
    },

    /* 直角底板（无圆角）。参数是"外框"，内容自己保证留白。 */
    _plate(ctx, x, y, w, h, accent) {
      ctx.save();
      ctx.fillStyle = 'rgba(3, 16, 11, 0.40)';
      ctx.fillRect(x, y, w, h);
      ctx.strokeStyle = accent || 'rgba(126, 226, 152, 0.20)';
      ctx.lineWidth = Math.max(1, 1 * this.S);
      ctx.strokeRect(Math.round(x) + 0.5, Math.round(y) + 0.5, Math.round(w), Math.round(h));
      ctx.restore();
    },

    markHit(isKill) {
      if (isKill) this._killMark = 0.55;
      else this._hitMark = 0.16;
    },
    markMissileDown() { this._missileMark = 0.7; },
    markFlare() { this._flareMark = 1.0; },
    markAllyLoss() { this._allyLossMark = 1.2; },

    /* =========================================================== render */
    /* 只清屏不画内容。大厅态用它擦掉上一局的仪表残留 ——
       飞行仪表的速度带就在屏幕最左边，正好和入场大厅的品牌框、
       兵力编成叠在一起，看起来像"UI 打架"。 */
    clear() {
      if (!this.ctx) return;
      this.ctx.clearRect(0, 0, this.w, this.h);
    },

    render(dt, game, camera, player) {
      const ctx = this.ctx;
      const w = this.w, h = this.h, S = this.S;
      const enemies = game.enemies || [];
      const allies = game.allies || [];

      ctx.clearRect(0, 0, w, h);
      ctx.textBaseline = 'alphabetic';

      if (this._hitMark > 0) this._hitMark -= dt;
      if (this._killMark > 0) this._killMark -= dt;
      if (this._missileMark > 0) this._missileMark -= dt;
      if (this._flareMark > 0) this._flareMark -= dt;
      if (this._allyLossMark > 0) this._allyLossMark -= dt;
      if (this.carrierHit > 0) this.carrierHit -= dt * 1.6;
      if (this.flashWave > 0) this.flashWave -= dt;
      if (this.flashLights > 0) this.flashLights -= dt;

      const alive = player.alive;

      /* ---- 四周数据面板（默认关闭）----
         关掉时只跳过"贴边的那几组面板"，画面中央的飞行参考一律保留：
         没有地平线与俯仰梯，玩家就无法判断姿态，那不是"更沉浸"而是不能飞。
         因此这里的分界是"信息位置"而不是"信息重要性"：
         贴边的收进座舱仪表盘（06-cockpit.js 的 drawInstruments 已补齐
         完好度 / 加力 / 波次与得分），中央的留在画面上。 */
      const showPanels = this.panels = panelsShown();

      /* ---- 后视视角（V 键 / 触屏「后视」按住）----
         后视时画面里是机尾模型（10-player.js 换装的 tail），HUD 是
         "座舱视线系统"的一部分 —— 前视的玻璃投影、目标框、四周面板
         在背向机头的视角里全是错位的噪音，整层隐藏。 */
      /* ---- 自由视角：偏出正前方就整层隐藏 ----
         HUD 符号是"配准在正前方无限远"的准直像，转过头去它还钉在屏幕上
         就是错位；低头看仪表盘时更糟 —— 一堆符号直接压在 MFD 上。
         阈值取 CFG.player.camera.look.hudHide（0.34 rad ≈ 19.5°）：
         小幅度转头仍然保留 HUD（还能顺手看一眼侧面），超过就整层让开。 */
      const lookCfg = (CFG.player && CFG.player.camera && CFG.player.camera.look) || {};
      const lookAway = (player.lookAway && player.lookAway()) || 0;
      /* ---- 第 104 轮：锚点重做之后，转头不再需要整层隐藏 ----
         HUD 符号的锚点从"屏幕正中央"改成"机体前方无限远"：投影在
         10-player.updateCamera 里挪到了 _applyLook **之后**，玻璃窗口与符号
         一起随头转动，转过头去它自己会离开画面。
         仍然要收起的是"屏幕层"那几组东西（四周数据面板 / 文本告警 /
         锁定告警 / 舰体血条）—— 它们钉在屏幕四角，是头盔式读数，
         转头时留在画面上只会压住舱内结构。阈值仍是 look.hudHide，
         但现在只**管面板**，不再管玻璃。 */
      const panelsHide = lookAway > (lookCfg.hudHide || 0.34);
      const rearView = !!(player.input && player.input.rearView);
      /* 对海：航母弹射的第三人称机位 —— 玻璃不在镜头前，HUD 一律不画。
         否则会看到"速度 0 / 雷达"这些符号浮在半空（探针截图里抓到过）。 */
      const cinematic = !!(AC.Sea && AC.Sea.camMode === 'carrier');

      /* 夜间 UI 画在最前面：它是"必须看见"的一层，后视视角也不隐藏 */
      this._drawNightUi(ctx, w, h, S, game, player);

      if (showPanels && !rearView && !panelsHide) {
        this._drawPlates(ctx, w, h, S);
        this._drawTopBar(ctx, w, S, game, player);
      }

      /* 这一帧玻璃是否在镜头前：投影为 null（转头超过约 ±70° / 后视）
         时整块不画 —— 这正是"符号死死钉在飞机前方"的反面表现。 */
      const glassOn = !!(AC.Cockpit && AC.Cockpit.hudGlassOn && AC.Cockpit.hudGlassOn());
      if (alive && !rearView && !cinematic && glassOn) {
        /* ---- HUD 玻璃裁剪 ----
           裁剪矩形不再用 CFG.hud.glass 的固定占比 —— 那只在默认视场下成立，
           滚轮变焦/加力变速一改 fov，固定矩形就跟玻璃对不上，HUD 会画出玻璃外。
           现在每帧把 3D 组合玻璃（06-cockpit.js 的 hudGlass）的四个角
           用当前相机反投影回屏幕（getHudGlassRect，内部已内缩 6%），
           显示区严格落在玻璃边框之内。玻璃投影失败（背向/极端视场）时
           退回固定占比兜底。告警与锁定告警不属于玻璃投影，照常画在玻璃之外。 */
        let GR = AC.Cockpit && AC.Cockpit.getHudGlassRect
          ? (AC.Cockpit.getHudGlassRect() || AC.Cockpit.getHudGlassRect(camera))
          : null;
        if (!GR || !(GR.x1 > GR.x0) || !(GR.y1 > GR.y0)) {
          const GL = CFG.hud && CFG.hud.glass
            ? CFG.hud.glass : { x0: 0, x1: 1, y0: 0, y1: 1 };
          GR = { x0: GL.x0, x1: GL.x1, y0: GL.y0, y1: GL.y1 };
        }
        const gx0 = w * GR.x0, gx1 = w * GR.x1;
        const gy0 = h * GR.y0, gy1 = h * GR.y1;
        /* 玻璃在屏幕上是**矩形 + 顶部两个平直切角**，与 3D 玻璃同形
           （GR.chX/chY 是切角的水平/垂直收进占比，由 06-cockpit.js 的
           getHudGlassRect 传下来）。裁剪路径与下面的淡底色**共用同一条
           路径** —— "内容边界"和"玻璃轮廓"永远是同一条线，不会出现
           内容从切角外漏出去。29 轮起不再描边（绿框已按需求去掉）。 */
        const chd = {
          dx: (gx1 - gx0) * (GR.chX || 0),
          dy: (gy1 - gy0) * (GR.chY || 0)
        };

        /* ---- 【本轮】裁剪要用"抖动之后"的玻璃，布局用"抖动之前"的 ----
           符号配准在无限远：飞机怎么抖，符号都不动（这是上一轮修好的）。
           但相机一抖，**玻璃本身**是真的在屏幕上移动的 —— 符号固定、窗口在动，
           超出玻璃的那一块就必须被裁掉，否则看到的就是"HUD 画到玻璃外面"。
           于是同一帧取两份投影：
             · GR     → 抖动前，决定符号画在哪（钉住）
             · GRLive → 抖动后，决定裁到哪（跟着玻璃走）
           没拿到实时矩形时退回 GR，至少不会让整层 HUD 消失。 */
        const LV = AC.Cockpit && AC.Cockpit.getHudGlassRectLive
          ? AC.Cockpit.getHudGlassRectLive() : null;
        let cx0 = gx0, cx1 = gx1, cy0 = gy0, cy1 = gy1, chdC = chd;
        if (LV && LV.x1 > LV.x0 && LV.y1 > LV.y0) {
          cx0 = w * LV.x0; cx1 = w * LV.x1;
          cy0 = h * LV.y0; cy1 = h * LV.y1;
          chdC = { dx: (cx1 - cx0) * (LV.chX || 0), dy: (cy1 - cy0) * (LV.chY || 0) };
        }

        ctx.save();
        this._glassPath(ctx, cx0, cy0, cx1, cy1, chdC);
        ctx.clip();
        this._drawAttitude(ctx, w, h, S, player, camera, GR);
        this._drawGlassTapes(ctx, w, h, S, player, GR);
        this._drawCrosshair(ctx, w, h, S, player, camera, GR);
        this._drawGunLock(ctx, w, h, S, player, camera, GR);
        this._drawTelegraphs(ctx, w, h, S, enemies, camera);
        this._drawTargets(ctx, w, h, S, player, enemies, allies, camera, GR);
        ctx.restore();

        // 玻璃镀膜的极淡底色（29 轮：只有填充，没有描边线）
        this._drawGlassFrame(ctx, cx0, cy0, cx1, cy1, chdC);
      }

      /* 锁定告警画在屏幕四角（舱盖四周），不受 HUD 玻璃裁剪 */
      if (alive && !rearView && !cinematic && !panelsHide) this._drawLockAlarm(ctx, w, h, S, enemies);
      /* 对海：准星压住敌舰时的舰体血条（屏幕上方居中） */
      if (alive && !rearView && !cinematic && !panelsHide) this._drawShipFocus(ctx, w, h, S, player, game);
      /* 对海：敌方**反舰导弹**（瞄准我方舰的）单独标出来 ——
         它们是玩家唯一能"救航母"的目标，不标出来玩家根本不知道该打谁。
         【第 51 轮】它和别的世界锚定标识一样，必须**裁进 HUD 玻璃**：
         旧版画在裁剪块外，导弹在屏幕边缘时红框会飞到玻璃外面去。 */
      if (alive && !rearView && !cinematic && !panelsHide) {
        this._drawMarkersInGlass(ctx, w, h, camera, function (self) {
          self._drawAntiShipMissiles(ctx, w, h, S, camera);
        });
      }
      /* 对海：我方航母的常驻血条（左上）—— 这是唯一的失败条件，
         不给读数的话玩家永远不知道自己正在输。 */
      if (!rearView && !cinematic && !panelsHide) this._drawCarrierGuard(ctx, w, h, S);

      if (showPanels && !rearView && !panelsHide) {
        this._drawSpeedTape(ctx, S, player);
        this._drawAltTape(ctx, S, player);
        this._drawStatusBars(ctx, w, S, player);
        this._drawRadar(ctx, h, S, player, enemies, allies, game);
        this._drawWeaponPanel(ctx, w, h, S, player);
        this._drawStick(ctx, h, S, player);
      }
      if (alive && !rearView && !cinematic && !panelsHide) this._drawWarnings(ctx, w, h, S, player, game);

      /* ---- 穿云白幕 ----
         玩家钻进云团时 World.cloudFactor（0~1）升起，这里叠一层白雾 ——
         "通过云时能见度下降，但依旧能看见东西"。雾本身由 World 调 scene.fog，
         这层白幕负责舱内视角的近距遮挡（雾对 1m 内的舱件几乎不起作用）。

         【本轮：从"满屏均匀白"改成"中心通透的径向渐变"】
         旧版是整屏 0.58 alpha 的纯白，叠上云贴片之后画面直接糊掉 ——
         玩家反馈"穿过云层时太白了"。现在：
           · 峰值降到 0.36，中心再压到 0.10 —— 眼睛盯着的那块永远看得清；
           · 边缘留得厚一点（0.36），"被云包住"的压迫感还在；
           · 色相从纯白改成偏冷的灰白（214,226,236），更像云里的散射光。 */
      const cloudF = AC.World && AC.World.cloudFactor ? AC.World.cloudFactor : 0;
      if (cloudF > 0.01) this._drawCloudVeil(ctx, w, h, cloudF);

      /* ---- G 载荷：黑视 / 红视（正 G 压黑、负 G 泛红）----
         压在暗角之前、云幕之后：它属于"生理视野"的一部分，
         要比 HUD 符号更贴近眼睛（实际操作上是画在符号之上的）。

         物理与阈值见 01-config.js 的 player.gLoad 注释。
         player._blackV / _redV 是 Player 每帧算好的 0~1 强度，
         HUD 只负责把它画出来 —— 计算与呈现分离，探针可以直接注入强度
         来验证渲染，不必去构造 8G 的飞行状态。 */
      if (alive && !rearView) this._drawGVision(ctx, w, h, player);

      // 暗角（最后叠一层）
      if (this._vignette) ctx.drawImage(this._vignette, 0, 0, w, h);

      /* ---- 右下角实时帧率（暗角之后画，避免被压暗）----
         画在所有东西之上、但字号只有 11px，不参与任何飞行读数。
         数据面板打开时上移到武器读数之上避让（武器面板占了同一个角）；
         触控模式下落在油门条/武器簇下方的空白带，不会压到按钮。 */
      if (this.fps !== false && game && game.fps) this._drawFps(ctx, w, h, S, game);

      // 未锁定鼠标时的引导（指针锁定必须由用户点击获得）
      // 触控模式没有鼠标/指针锁定的概念，这条提示不生效也不显示
      if (game.state === 'playing' && !player.pointerLocked && !rearView &&
          !(AC.Touch && AC.Touch.isActive())) {
        ctx.save();
        ctx.textAlign = 'center';
        ctx.globalAlpha = 0.55 + Math.abs(Math.sin(performance.now() * 0.003)) * 0.45;
        ctx.fillStyle = C_AMBER;
        ctx.font = '600 ' + Math.round(15 * S) + 'px ' + FF;
        ctx.fillText('点击画面以锁定鼠标   鼠标前推俯冲 后移拉升（按 I 反转）',
          w * 0.5, h * 0.80);
        ctx.restore();
      }

      // 受击红闪
      if (player.shake > 0.9) {
        ctx.fillStyle = 'rgba(255, 40, 20, ' + U.clamp01((player.shake - 0.9) * 0.10) + ')';
        ctx.fillRect(0, 0, w, h);
      }
      /* 航母挨打的薄红：整屏压一层，但比"自己被击中"轻得多 ——
         你能立刻感觉到"家里被打了"，又不至于以为是自己中弹。 */
      if (this.carrierHit > 0) {
        ctx.fillStyle = 'rgba(200, 40, 24, ' +
          (U.clamp01(this.carrierHit) * 0.16).toFixed(3) + ')';
        ctx.fillRect(0, 0, w, h);
      }
    },

    /* --------------------------------------------------- HUD 玻璃取景框 */
    /* 玻璃本体是 3D 模型（06-cockpit.js 的 hudUnit），这里只铺一层极淡的
       镀膜底色。【29 轮】绿色描边框已按需求去掉 —— 显示边界还在（裁剪
       路径不变），只是不再画线；泛绿由 3D 玻璃自身的镀膜承担。 */
    _glassPath(ctx, x0, y0, x1, y1, chd) {
      const dx = (chd && chd.dx) || 0;
      const dy = (chd && chd.dy) || 0;
      ctx.beginPath();
      ctx.moveTo(x0, y1);                     // 左下角（直角）
      ctx.lineTo(x1, y1);                     // 底边（直角）
      ctx.lineTo(x1, y0 + dy);                // 右侧
      ctx.lineTo(x1 - dx, y0);                // 右上切角
      ctx.lineTo(x0 + dx, y0);                // 顶边
      ctx.lineTo(x0, y0 + dy);                // 左上切角
      ctx.closePath();                        // 左侧
    },

    _drawGlassFrame(ctx, x0, y0, x1, y1, chd) {
      ctx.save();
      /* 镀膜：浅绿 3.2% → 深墨绿 6%。
         这不是"装饰"，是白天可读性的地基：符号是浅色的，只有把玻璃后面
         压暗一点，浅色字才有对比。真实平显的组合玻璃本来就有偏深的镀层。 */
      ctx.fillStyle = 'rgba(8, 34, 22, 0.062)';
      this._glassPath(ctx, x0, y0, x1, y1, chd);
      ctx.fill();
      ctx.restore();
    },

    /* --------------------------------------------------------- 底板 */
    _drawPlates(ctx, w, h, S) {
      const L = this.layout;
      const pad = L.colPad;

      // 顶部：航向带 + 战绩
      this._plate(ctx, w * 0.5 - L.shotW * 0.5 - pad, L.MT - pad * 0.5,
        L.shotW + pad * 2, L.topBarH + pad);

      // 左列：空速 / 高度 / 离地 / 升降 / G
      this._plate(ctx, L.ML - pad, L.colY - pad, L.CW + pad * 2, L.left.height + pad);

      // 右列：机体 / 加力 / 油门 / 姿态
      this._plate(ctx, w - L.MR - L.CW - pad, L.colY - pad,
        L.CW + pad * 2, L.right.height + pad);

      // 左下：雷达 + 操纵杆
      const rr = L.radarR, sr = L.stickR;
      const top = L.radarCy - rr - (sr * 2 + 34 * S) - 10 * S;
      this._plate(ctx, L.ML - pad, top,
        rr * 2 + pad * 2, (L.radarCy + rr + 12 * S) - top);

      // 右下：武器
      this._plate(ctx, w - L.MR - L.CW - pad, h - L.MB - 104 * S,
        L.CW + pad * 2, 104 * S + pad);
    },

    /* --------------------------------------------------- 姿态：俯仰梯 */
    /* 地平线与俯仰梯按真实投影换算（tan 而不是线性），所以梯线位置和舱外
       真的地平线是重合的 —— 这是判断"我有没有在掉高"最直接的工具。 */
    _drawAttitude(ctx, w, h, S, player, camera, GR) {
      /* 【第 106 轮·锚点】俯仰梯 / 地平线 / 滚转弧的**原点**必须是 HUD 玻璃中心，
         不是屏幕中心。旧版写死 w/2、h/2：玻璃随头转走之后，梯子还钉在屏幕正中，
         于是被裁到玻璃外面 —— 表现就是"转头时 HUD 中间那块跟着视线动、
         甚至整块消失"。GR 拿不到时才退回屏幕中心（菜单态兜底）。 */
      const cx = GR ? (GR.x0 + GR.x1) * 0.5 * w : w * 0.5;
      const cy = GR ? (GR.y0 + GR.y1) * 0.5 * h : h * 0.5;
      const f = player.forward, up = player.up, right = player.right;

      const pitch = Math.asin(U.clamp(f.y, -1, 1));
      const bank = Math.atan2(-right.y, up.y);

      const fov = U.rad(camera.fov || CFG.player.camera.fov);
      const pxPerTan = (h * 0.5) / Math.tan(fov * 0.5);

      // 只在风挡可视区里画（下方是仪表板，上方是顶棚）
      const clipX0 = GR ? w * GR.x0 : w * 0.5 - 380 * S;
      const clipX1 = GR ? w * GR.x1 : w * 0.5 + 380 * S;
      const clipY0 = GR ? h * GR.y0 : h * 0.17;
      const clipY1 = GR ? h * GR.y1 : h * 0.62;

      ctx.save();
      ctx.beginPath();
      ctx.rect(clipX0, clipY0, clipX1 - clipX0, clipY1 - clipY0);
      ctx.clip();

      ctx.translate(cx, cy);
      ctx.rotate(-bank);

      const halfW = Math.min(300 * S, (clipX1 - clipX0) * 0.44);

      /* ---- 俯仰梯：每 5° 一小段、10° 一整条带数字 ---- */
      ctx.lineWidth = 1.6 * S;
      ctx.font = '600 ' + Math.round(13 * S) + 'px ' + FF;
      ctx.textAlign = 'center';

      for (let deg = -90; deg <= 90; deg += 5) {
        if (deg === 0) continue;
        const rel = U.rad(deg) - pitch;
        const t = Math.tan(rel);
        if (Math.abs(t) > 6) continue;
        const y = -t * pxPerTan;
        if (y < clipY0 - cy - 20 || y > clipY1 - cy + 20) continue;

        const major = deg % 10 === 0;
        const wLen = major ? (deg > 0 ? 62 : 62) : 34;
        /* 【第 77 轮】统一成单色：真实平显的俯仰梯不用颜色区分正负，
           只靠**实线/虚线**（地平线以下虚线）—— 多色反而像游戏 UI。 */
        const color = C_GREEN;
        ctx.strokeStyle = color;
        ctx.globalAlpha = major ? 0.72 : 0.42;
        ctx.setLineDash(deg > 0 ? [] : [6 * S, 5 * S]);
        ctx.beginPath();
        ctx.moveTo(-halfW * (deg > 0 ? 0.62 : 1.0), y);
        ctx.lineTo(-wLen, y);
        ctx.moveTo(wLen, y);
        ctx.lineTo(halfW * (deg > 0 ? 0.62 : 1.0), y);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;

        if (major && Math.abs(y) < (clipY1 - clipY0) * 0.5) {
          ctx.fillStyle = color;
          ctx.globalAlpha = 0.95;
          ctx.fillText(String(Math.abs(deg)), -wLen - 16 * S, y + 5 * S);
          ctx.fillText(String(Math.abs(deg)), wLen + 16 * S, y + 5 * S);
          ctx.globalAlpha = 1;
        }
      }

      /* ---- 地平线：中间留出准星通道，两端带向下的短垂线 ---- */
      const hRel = -pitch;
      const yH = -Math.tan(hRel) * pxPerTan;
      if (yH > clipY0 - cy - 40 && yH < clipY1 - cy + 40) {
        ctx.save();
        ctx.strokeStyle = C_GREEN;
        ctx.shadowBlur = 0;
        ctx.lineWidth = 2.4 * S;
        const gap = 56 * S;
        ctx.beginPath();
        ctx.moveTo(-halfW, yH); ctx.lineTo(-gap, yH);
        ctx.moveTo(gap, yH); ctx.lineTo(halfW, yH);
        ctx.stroke();
        ctx.lineWidth = 2 * S;
        ctx.beginPath();
        ctx.moveTo(-halfW, yH); ctx.lineTo(-halfW, yH + 12 * S);
        ctx.moveTo(halfW, yH); ctx.lineTo(halfW, yH + 12 * S);
        ctx.stroke();
        ctx.restore();
      }
      ctx.restore();

      /* ---- 滚转刻度弧：固定在上方，指针随滚转角移动 ----
         半径随 HUD 玻璃收缩（玻璃矩形由 render 传入实时投影 GR）。 */
      const gy0 = h * (GR ? GR.y0 : (CFG.hud && CFG.hud.glass ? CFG.hud.glass.y0 : 0.31));
      const ARC_R = Math.min(h * 0.30, (cy - gy0) * 0.86);
      const bankDeg = bank * DEG;
      ctx.save();
      ctx.translate(cx, cy);
      ctx.strokeStyle = 'rgba(126, 226, 152, 0.55)';
      ctx.lineWidth = 1.4 * S;
      const marks = [0, 10, 20, 30, 45, 60];
      for (let i = 0; i < marks.length; i++) {
        for (const sgn of [-1, 1]) {
          const a = -Math.PI / 2 + sgn * U.rad(marks[i]);
          const long = (marks[i] === 0 || marks[i] === 30 || marks[i] === 60);
          const r0 = ARC_R, r1 = ARC_R - (long ? 14 * S : 9 * S);
          ctx.beginPath();
          ctx.moveTo(Math.cos(a) * r0, Math.sin(a) * r0);
          ctx.lineTo(Math.cos(a) * r1, Math.sin(a) * r1);
          ctx.stroke();
        }
      }
      // 指针（跟随实际滚转角）
      const pa = -Math.PI / 2 - bank;
      ctx.strokeStyle = Math.abs(bankDeg) > 60 ? C_RED : C_GREEN;
      ctx.lineWidth = 3 * S;
      ctx.beginPath();
      ctx.moveTo(Math.cos(pa) * (ARC_R + 2 * S), Math.sin(pa) * (ARC_R + 2 * S));
      ctx.lineTo(Math.cos(pa) * (ARC_R - 11 * S), Math.sin(pa) * (ARC_R - 11 * S));
      ctx.stroke();
      ctx.restore();

      /* ---- 姿态数字读数：固定在 HUD 玻璃**右上角**（29 轮）----
         【"投射在无限远"的图层语义】这两个字与准星同属玻璃投影层：
         位置锚在每帧反投影出来的玻璃矩形上 —— 机体/相机晃动时玻璃矩形
         跟着晃，文字跟着玻璃一起晃（这正是平视显示器的准直像：
         符号"钉在无穷远"，相对玻璃不动）；晃得足够狠、玻璃整体被推出
         显示区时，文字自然被裁剪边界裁掉。旧版让文字跟着地平线上下跑
         （clampedY），那是"画在风挡外的浮层"，图层语义是错的。 */
      ctx.save();
      ctx.textAlign = 'right';
      ctx.font = '600 ' + Math.round(13 * S) + 'px ' + FF;
      /* 用亮绿而不是 C_GREEN_DIM：玻璃后面常常是亮天空，暗一档的绿
         在白天几乎读不出来（这也是"数字被挡住"观感的一部分）。 */
      ctx.fillStyle = C_GREEN;
      const gx1 = w * (GR ? GR.x1 : (CFG.hud && CFG.hud.glass ? CFG.hud.glass.x1 : 0.60));
      const gyTop = h * (GR ? GR.y0 : (CFG.hud && CFG.hud.glass ? CFG.hud.glass.y0 : 0.31));
      const gyBot = h * (GR ? GR.y1 : (CFG.hud && CFG.hud.glass ? CFG.hud.glass.y1 : 0.605));
      /* 玻璃顶部是两个**平直切角**，右上角比包围盒窄 —— 文字贴着包围盒
         右上角摆就会被切掉"°"的最后一位（玩家报的"俯仰 -42.. 被挡住"）。
         这里把两行整体下移到切角以下（再留 10px 余量），右边缘内收 12px。 */
      const chY = (GR && GR.chY) || 0;
      const tyBase = gyTop + (gyBot - gyTop) * chY + 24 * S;
      const tx = gx1 - 12 * S;
      ctx.fillText('俯仰 ' + (pitch * DEG >= 0 ? '+' : '') + (pitch * DEG).toFixed(1) + '°',
        tx, tyBase);
      ctx.fillStyle = Math.abs(bankDeg) > 60 ? C_AMBER : C_GREEN;
      ctx.fillText('滚转 ' + (bankDeg >= 0 ? '+' : '') + bankDeg.toFixed(0) + '°',
        tx, tyBase + 18 * S);
      ctx.restore();

      /* ---- 侧滑球（P2）----
         一条短轨 + 一颗滚珠：滚珠偏右 = 速度矢量偏在机体右侧（该蹬右舵）。
         `slipBeta` 是这轮气动层新给的带符号侧滑角 —— 以前 slipAngle 只算
         不用，侧滑在 HUD 上完全不可见。±18° 映射到轨道两端。 */
      const slip = U.clamp((player.slipBeta || 0) / U.rad(18), -1, 1);
      const bx = cx;   // 侧滑球跟着玻璃中心走（原来钉在屏幕中心）
      const byBot = h * (GR ? GR.y1 : (CFG.hud && CFG.hud.glass ? CFG.hud.glass.y1 : 0.605)) - 30 * S;
      const bw = 60 * S;
      ctx.save();
      ctx.strokeStyle = 'rgba(146, 246, 194, 0.32)';
      ctx.lineWidth = 1.5 * S;
      ctx.beginPath();
      ctx.moveTo(bx - bw, byBot);
      ctx.lineTo(bx + bw, byBot);
      ctx.moveTo(bx, byBot - 5 * S);
      ctx.lineTo(bx, byBot + 5 * S);
      ctx.stroke();
      ctx.fillStyle = Math.abs(slip) > 0.6 ? C_AMBER : C_GREEN;
      ctx.beginPath();
      ctx.arc(bx + slip * bw, byBot, 4.5 * S, 0, Math.PI * 2);
      ctx.fill();

      /* ---- 迎角读数（P2）----
         新气动层第一次让"迎角"变成可玩的量（17° 就失速），但玩家看不到它。
         放在侧滑球正下方一行小字，接近临界时转琥珀色。 */
      const aoaDeg = Math.abs((player.aoa || 0) * DEG);
      ctx.font = Math.round(10.5 * S) + 'px ' + FF;
      ctx.textAlign = 'center';
      ctx.fillStyle = aoaDeg > 14 ? C_AMBER : 'rgba(156, 255, 195, 0.62)';
      ctx.fillText('迎角 ' + aoaDeg.toFixed(0) + '°', bx, byBot + 17 * S);
      ctx.restore();
    },

    /* ------------------------------------------- 玻璃内的空速 / 高度框
       【第 77 轮 · HUD 现实化】真实战机的平显上，空速与高度是**投在风挡上的
       方框数字**，不是侧边面板。我们的四周数据面板默认是关的，于是飞行时
       屏幕里根本没有这两个读数 —— 这是"不像真 HUD"最直接的一条。
       画法按真实平显的规矩：
         · 单一绿色、1.15px 细框，不做发光描边（发光是游戏 UI 的语法）
         · 数字居中在框内，框外侧配一条短刻度带（±3 格），游标指当前值
         · 低于失速速度 / 离地低于 150 米时，**只把数字转红**，框不变色
       位置：左速度、右高度，竖直居中偏下 —— 与真机同侧。 */
    _drawGlassTapes(ctx, w, h, S, player, GR) {
      const gx0 = w * GR.x0, gx1 = w * GR.x1;
      /* 竖直位置按**玻璃自身的中心**算，不跟屏幕中心 ——
         玻璃上下两端是切角，贴着屏幕中心会在矮屏上把框顶进切角里。 */
      const gcy = (h * GR.y0 + h * GR.y1) * 0.5;
      const pad = 15 * S;
      const thin = 1.15 * S;
      const boxH = 21 * S;

      const stallKmh = CFG.player.speed.stall * 3.6;
      const aglK = player.altitudeAGL === undefined ? player.getAltitude() : player.altitudeAGL;

      const unit = function (side, value, label, warn) {
        const txt = String(Math.max(0, Math.round(value)));
        ctx.font = '700 ' + Math.round(16 * S) + 'px ' + FF;
        const numW = ctx.measureText(txt).width;
        const boxW = numW + 22 * S;
        const bx = side < 0 ? gx0 + pad : gx1 - pad - boxW;
        const by = gcy + 40 * S;
        const cxT = by - boxH * 0.5;

        ctx.save();
        ctx.lineWidth = thin;
        ctx.strokeStyle = 'rgba(156, 255, 195, 0.72)';
        ctx.strokeRect(bx, by - boxH, boxW, boxH);

        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        /* 纯浅绿、不加描边（用户明确要求：HUD 不要黑边） */
        ctx.fillStyle = warn ? C_RED : C_GREEN;
        ctx.fillText(txt, bx + boxW * 0.5, cxT + 1 * S);
        ctx.textBaseline = 'alphabetic';

        ctx.font = Math.round(9 * S) + 'px ' + FF;
        ctx.fillStyle = C_GREEN_DIM;
        ctx.fillText(label, bx + boxW * 0.5, by - boxH - 5 * S);

        /* 短刻度带（框外侧）：一条竖线 + 7 根朝框的短刻度 + 中央游标 */
        const tx = side < 0 ? bx - 9 * S : bx + boxW + 9 * S;
        ctx.strokeStyle = 'rgba(156, 255, 195, 0.45)';
        ctx.beginPath();
        ctx.moveTo(tx, cxT - 3.2 * 11 * S);
        ctx.lineTo(tx, cxT + 3.2 * 11 * S);
        ctx.stroke();
        for (let k = -3; k <= 3; k++) {
          const yy = cxT + k * 11 * S;
          ctx.beginPath();
          ctx.moveTo(tx, yy);
          ctx.lineTo(tx - side * (k % 2 === 0 ? 6 : 3.5) * S, yy);
          ctx.stroke();
        }
        ctx.fillStyle = C_GREEN;
        ctx.beginPath();
        ctx.moveTo(tx, cxT);
        ctx.lineTo(tx - side * 7 * S, cxT - 4 * S);
        ctx.lineTo(tx - side * 7 * S, cxT + 4 * S);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      };

      unit(-1, player.getSpeedKmh(), '空速 千米/时', player.getSpeedKmh() < stallKmh * 1.12);
      unit(1, player.getAltitude(), '气压高度 米', aglK < 150);
    },

    /* --------------------------------------------------------- 准星 */
    _drawCrosshair(ctx, w, h, S, player, camera, GR) {
      /* 主准星 = 机头轴线 = 玻璃中心（第 106 轮；旧版是屏幕中心） */
      const cx = GR ? (GR.x0 + GR.x1) * 0.5 * w : w * 0.5;
      const cy = GR ? (GR.y0 + GR.y1) * 0.5 * h : h * 0.5;

      // 速度矢量标记：给出"实际飞向哪里"，是机头与速度矢量差的可视化
      _v.copy(player.velDir).multiplyScalar(1200).add(player.pos).project(camera);
      let fpmX = cx, fpmY = cy;
      if (_v.z < 1) {
        fpmX = (_v.x * 0.5 + 0.5) * w;
        fpmY = (-_v.y * 0.5 + 0.5) * h;
      }
      const fpmDist = Math.hypot(fpmX - cx, fpmY - cy);
      if (fpmDist > 3) {
        ctx.strokeStyle = 'rgba(141, 255, 159, 0.55)';
        ctx.lineWidth = 1.6 * S;
        ctx.beginPath();
        ctx.arc(fpmX, fpmY, 7 * S, 0, Math.PI * 2);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(fpmX - 16 * S, fpmY); ctx.lineTo(fpmX - 7 * S, fpmY);
        ctx.moveTo(fpmX + 7 * S, fpmY); ctx.lineTo(fpmX + 16 * S, fpmY);
        ctx.moveTo(fpmX, fpmY - 7 * S); ctx.lineTo(fpmX, fpmY - 14 * S);
        ctx.stroke();
      }

      // 主准星
      ctx.save();
      ctx.strokeStyle = C_GREEN;
      ctx.shadowBlur = 0;
      ctx.lineWidth = 2 * S;

      const g = 9 * S, len = 15 * S;
      ctx.beginPath();
      ctx.moveTo(cx - g - len, cy); ctx.lineTo(cx - g, cy);
      ctx.moveTo(cx + g, cy); ctx.lineTo(cx + g + len, cy);
      ctx.moveTo(cx, cy - g - len); ctx.lineTo(cx, cy - g);
      ctx.moveTo(cx, cy + g); ctx.lineTo(cx, cy + g + len);
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(cx, cy, 2.2 * S, 0, Math.PI * 2);
      ctx.fillStyle = C_GREEN;
      ctx.fill();

      // 命中标记
      if (this._hitMark > 0 || this._killMark > 0) {
        const isKill = this._killMark > 0;
        const t = isKill ? this._killMark / 0.55 : this._hitMark / 0.16;
        const r = (isKill ? 26 : 18) * S * (1.5 - t * 0.5);
        ctx.strokeStyle = isKill ? C_AMBER : '#ffffff';
        ctx.globalAlpha = U.clamp01(t);
        ctx.lineWidth = (isKill ? 3 : 2) * S;
        ctx.beginPath();
        ctx.moveTo(cx - r, cy - r); ctx.lineTo(cx - r * 0.45, cy - r * 0.45);
        ctx.moveTo(cx + r, cy - r); ctx.lineTo(cx + r * 0.45, cy - r * 0.45);
        ctx.moveTo(cx - r, cy + r); ctx.lineTo(cx - r * 0.45, cy + r * 0.45);
        ctx.moveTo(cx + r, cy + r); ctx.lineTo(cx + r * 0.45, cy + r * 0.45);
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
      ctx.restore();

      /* ---- 锁定指示（第 77 轮：多目标）----
         环 = **当前选中目标**的照射进度；锁满后成整环并转红。
         环右上角的「×N」= 一共锁住了几架（N>1 才画）——
         这是新机制的可见出口：不标出来，玩家根本不知道还能按 Z 换目标。 */
      const R = 44 * S;
      if (player.lockTarget && player.lockTarget.alive && player.lockProgress > 0) {
        const locked = player.locked;
        ctx.save();
        ctx.strokeStyle = locked ? C_RED : C_AMBER;
        ctx.lineWidth = 2.6 * S;
        ctx.shadowColor = locked ? 'rgba(255,80,60,0.9)' : 'rgba(255,190,70,0.8)';
        ctx.shadowBlur = 6;
        ctx.beginPath();
        if (locked) {
          ctx.arc(cx, cy, R, 0, Math.PI * 2);
        } else {
          ctx.arc(cx, cy, R, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * player.lockProgress);
        }
        ctx.stroke();
        ctx.restore();
      }
      if ((player.lockCount || 0) > 1) {
        ctx.save();
        ctx.font = '700 ' + Math.round(13 * S) + 'px ' + FF;
        ctx.textAlign = 'left';
        ctx.fillStyle = player.locked ? C_RED : C_AMBER;
        ctx.shadowColor = player.locked ? 'rgba(255,80,60,0.8)' : 'rgba(255,190,70,0.7)';
        ctx.shadowBlur = 4;
        ctx.fillText('×' + player.lockCount, cx + R * 0.72, cy - R * 0.62);
        ctx.restore();
      }
    },

    /* ------------------------------------------------- 机炮锁定圈 */
    /* 准星旁这个圆圈 = 机炮的"射击包线"。
       半径不是拍脑袋定的，而是由**相机当前视场角**反算：
           r = tan(cone) / tan(fov/2) × (h/2)
       于是"在圈内"与"被 updateGunLock 锁定"在几何上是同一件事 ——
       这是仪表，不是装饰。滚轮放大（fov 变小）时圈会同步变大，
       那正是"同一个角在屏幕上占了更多像素"的必然结果。
       平时：暗青色细虚线 + 四个朝外的刻度。
       圈内出现敌机：整圈转红加亮，并把"子弹实际会落到的点"标出来。
       全程没有文字 —— 玩家不需要读，只需要把目标套进圈里。 */
    /* 机炮锁定圈的**像素半径**：由相机当前视场角反算 ——
           r = tan(cone) / tan(fov/2) × (h/2)
       于是"敌机落在圈内"与"updateGunLock 判定为锁定"在几何上是同一件事，
       这个圈是仪表而不是装饰。滚轮放大（fov 变小）时圈会同步变大 ——
       那正是"同一个角在屏幕上占了更多像素"的必然结果。
       夹在 [26*S, h*0.34]：极端放大档位下不至于把整屏套住，
       下限保证小分辨率下仍然看得见。
       抽成独立方法是为了**可测**：探针能直接验证
           atan(r × 2·tan(fov/2) / h) === cone   （未被夹取时）
       一旦有人改了 cone 或公式而忘了同步另一边，测试立刻红。 */
    _gunLockRadius(camera, h, S) {
      const cone = U.rad(CFG.player.gun.lockCone);
      const halfFov = Math.max(U.rad(camera.fov) * 0.5, 1e-4);
      const raw = Math.tan(cone) / Math.tan(halfFov) * (h * 0.5);
      const lo = 26 * S, hi = h * 0.34;
      const r = U.clamp(raw, lo, hi);
      return { r: r, raw: raw, cone: cone, clamped: r !== raw, lo: lo, hi: hi };
    },

    _drawGunLock(ctx, w, h, S, player, camera, GR) {
      if (!player || !camera || !player.alive) return;
      /* 机炮锁定圈同样以玻璃中心为圆心（提前量点仍走世界投影，见下） */
      const cx = GR ? (GR.x0 + GR.x1) * 0.5 * w : w * 0.5;
      const cy = GR ? (GR.y0 + GR.y1) * 0.5 * h : h * 0.5;
      const r = this._gunLockRadius(camera, h, S).r;

      const locked = !!player.gunLocked;

      ctx.save();
      ctx.strokeStyle = locked ? C_RED : 'rgba(126, 226, 210, 0.40)';
      ctx.lineWidth = (locked ? 2.1 : 1.3) * S;
      if (locked) {
        ctx.shadowColor = 'rgba(255, 80, 60, 0.75)';
        ctx.shadowBlur = 7;
        ctx.globalAlpha = 0.86 + Math.abs(Math.sin(performance.now() * 0.012)) * 0.14;
      }

      /* 虚线圆：22 段，段占 58%。
         之所以不做成实线圆 —— 导弹锁定进度环就是实线圆弧，
         两者同心，靠"虚 / 实"一眼分开，不需要额外区分颜色。 */
      const seg = 22;
      for (let i = 0; i < seg; i++) {
        const a0 = (i / seg) * Math.PI * 2;
        ctx.beginPath();
        ctx.arc(cx, cy, r, a0, a0 + (Math.PI * 2 / seg) * 0.58);
        ctx.stroke();
      }

      // 四个朝外的刻度（给"这是一个可以被套进去的口子"以方向感）
      const t0 = r + 2 * S, t1 = r + 9 * S;
      ctx.beginPath();
      ctx.moveTo(cx, cy - t0); ctx.lineTo(cx, cy - t1);
      ctx.moveTo(cx, cy + t0); ctx.lineTo(cx, cy + t1);
      ctx.moveTo(cx - t0, cy); ctx.lineTo(cx - t1, cy);
      ctx.moveTo(cx + t0, cy); ctx.lineTo(cx + t1, cy);
      ctx.stroke();
      ctx.restore();

      /* ---- 提前量点：子弹实际会落到的地方 ----
         注意它不是"目标位置"：目标一直在动，枪口指向的是它未来所在的位置。
         把这个点画出来，玩家就能看懂"为什么没对准也打中了"（或反之）。 */
      const tgt = player.gunTarget;
      if (!locked || !tgt || !tgt.alive) return;

      const dx = tgt.x - player.pos.x, dy = tgt.y - player.pos.y, dz = tgt.z - player.pos.z;
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
      const A = player.gunAim;
      _v.set(player.pos.x + A.x * dist, player.pos.y + A.y * dist, player.pos.z + A.z * dist)
        .project(camera);
      if (_v.z > 1) return;
      const px = (_v.x * 0.5 + 0.5) * w;
      const py = (-_v.y * 0.5 + 0.5) * h;
      if (px < 0 || px > w || py < 0 || py > h) return;

      ctx.save();
      ctx.strokeStyle = C_RED;
      ctx.lineWidth = 1.6 * S;
      const m = 5 * S;
      ctx.beginPath();
      ctx.moveTo(px - m, py); ctx.lineTo(px - m * 0.35, py);
      ctx.moveTo(px + m * 0.35, py); ctx.lineTo(px + m, py);
      ctx.moveTo(px, py - m); ctx.lineTo(px, py - m * 0.35);
      ctx.moveTo(px, py + m * 0.35); ctx.lineTo(px, py + m);
      ctx.stroke();
      ctx.restore();
    },

    /* ---------------- 夜间作战 UI：补给倒计时 + 航行灯状态（本轮新增）----------------
       倒计时是这一轮唯一"不看到就会吃亏"的提示，所以做成全屏最醒目的一件：
       直径 108px 的进度环 + 一位小数，最后 3.5 秒由青转红。 */
    _drawNightUi(ctx, w, h, S, game, player) {
      const g = this.supplyGrace || 0;
      if (g > 0) {
        const total = (CFG.supply && CFG.supply.graceTime) || 10;
        const k = Math.max(0, Math.min(1, g / total));
        /* 放在画面上方 20%：这里既避开 HUD 玻璃（约 28%~55% 高）与中央
           准星，也不会被底部仪表台压住 —— 倒计时必须"一眼就看见"。 */
        const cx = w * 0.5, cy = h * 0.20, R = 54 * S;
        ctx.save();
        ctx.lineWidth = 5 * S;
        ctx.strokeStyle = 'rgba(255,255,255,0.12)';
        ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.stroke();
        ctx.strokeStyle = k > 0.35 ? 'rgba(120,225,255,0.92)' : 'rgba(255,96,72,0.95)';
        ctx.beginPath();
        ctx.arc(cx, cy, R, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * k);
        ctx.stroke();
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillStyle = 'rgba(240,248,255,0.97)';
        ctx.font = '600 ' + Math.round(42 * S) +
          'px "Source Han Sans SC","Noto Sans SC",sans-serif';
        ctx.fillText(g.toFixed(1), cx, cy + 1 * S);
        ctx.font = '500 ' + Math.round(15 * S) +
          'px "Source Han Sans SC","Noto Sans SC",sans-serif';
        ctx.fillStyle = k > 0.35 ? 'rgba(150,225,255,0.90)' : 'rgba(255,150,130,0.95)';
        ctx.fillText('打开航行灯 接收本轮补给', cx, cy + R + 22 * S);
        ctx.restore();
      }

      /* 灯状态：夜间常显（这是玩家唯一的"我在不在发光"提示），
         白天只在切换后的 flashLights 窗口里短暂出现。 */
      if (game.night || (this.flashLights || 0) > 0) {
        const on = player.lightsOn !== false;
        ctx.save();
        ctx.textAlign = 'right'; ctx.textBaseline = 'top';
        ctx.font = '500 ' + Math.round(14 * S) +
          'px "Source Han Sans SC","Noto Sans SC",sans-serif';
        ctx.fillStyle = on ? 'rgba(140,235,170,0.88)' : 'rgba(255,140,120,0.92)';
        ctx.fillText('航行灯 ' + (on ? '开' : '关'), w - 18 * S, 16 * S);
        ctx.restore();
      }
    },

    /* 敌机"开火前摇"提示 */
    _drawTelegraphs(ctx, w, h, S, enemies, camera) {
      for (let i = 0; i < enemies.length; i++) {
        const e = enemies[i];
        if (!e.alive) continue;
        // 导弹锁定中的敌机额外给一圈红框（这是"它要发射了"的预警）
        const firing = e.telegraph > 0;
        const locking = e.missileTelegraph > 0 && e.missileLock > 0.2;
        if (!firing && !locking) continue;

        _v.set(e.x, e.y, e.z).project(camera);
        if (_v.z > 1) continue;
        const sx = (_v.x * 0.5 + 0.5) * w;
        const sy = (-_v.y * 0.5 + 0.5) * h;
        if (sx < -60 || sx > w + 60 || sy < -60 || sy > h + 60) continue;

        ctx.save();
        ctx.globalAlpha = 0.30 + Math.abs(Math.sin(performance.now() * 0.02)) * 0.55;
        ctx.strokeStyle = locking && !firing ? C_RED : C_AMBER;
        ctx.lineWidth = 2 * S;
        const r = 20 * S;
        ctx.beginPath();
        ctx.moveTo(sx - r, sy - r * 0.4); ctx.lineTo(sx - r, sy - r); ctx.lineTo(sx - r * 0.4, sy - r);
        ctx.moveTo(sx + r * 0.4, sy - r); ctx.lineTo(sx + r, sy - r); ctx.lineTo(sx + r, sy - r * 0.4);
        ctx.moveTo(sx - r, sy + r * 0.4); ctx.lineTo(sx - r, sy + r); ctx.lineTo(sx - r * 0.4, sy + r);
        ctx.moveTo(sx + r * 0.4, sy + r); ctx.lineTo(sx + r, sy + r); ctx.lineTo(sx + r, sy + r * 0.4);
        ctx.stroke();
        ctx.restore();
      }
    },

    /* --------------------------------------------------- 被锁定告警 */
    /* ------------------------------------------- 对海：准星下的舰船读数 */
    /* 【第 47 轮】玩家准星压住一艘敌舰时，屏幕上方居中弹出一条舰体血条。
       为什么不做成"目标框"：舰长 100~320 m，远距离下目标框会把整片海
       框住，反而看不清还剩多少血；一条横向血条 + 舰名 + 距离，才是
       "这艘还差几发"的直接答案。
       判据：舰体中心与机头朝向的夹角 < 4.5°、距离 < 7.5 km。
       用**舰体中心**而不是舰桥，命中大舰时角度自然更宽容。 */
    /* 把一段"世界锚定标识"的绘制裁进 HUD 玻璃。
       第 51 轮统一口径：所有跟着 3D 目标跑的标记（导弹红框等）
       都走这里 —— 出了玻璃就不显示，而不是飘到座舱外面去。
       用**抖动后**的玻璃（GRLive）：标识跟着目标动，窗口也跟着相机抖，
       两者必须用同一份投影，否则边缘会互相打架。 */
    _drawMarkersInGlass(ctx, w, h, camera, fn) {
      let GR = AC.Cockpit && AC.Cockpit.getHudGlassRect
        ? (AC.Cockpit.getHudGlassRect() || AC.Cockpit.getHudGlassRect(camera))
        : null;
      if (!GR || !(GR.x1 > GR.x0) || !(GR.y1 > GR.y0)) {
        const GL = CFG.hud && CFG.hud.glass
          ? CFG.hud.glass : { x0: 0, x1: 1, y0: 0, y1: 1 };
        GR = { x0: GL.x0, x1: GL.x1, y0: GL.y0, y1: GL.y1 };
      }
      const LV = AC.Cockpit && AC.Cockpit.getHudGlassRectLive
        ? AC.Cockpit.getHudGlassRectLive() : null;
      const use = (LV && LV.x1 > LV.x0 && LV.y1 > LV.y0) ? LV : GR;
      const x0 = w * use.x0, x1 = w * use.x1;
      const y0 = h * use.y0, y1 = h * use.y1;
      const chd = {
        dx: (x1 - x0) * (use.chX || 0),
        dy: (y1 - y0) * (use.chY || 0)
      };
      ctx.save();
      this._glassPath(ctx, x0, y0, x1, y1, chd);
      ctx.clip();
      fn(this);
      ctx.restore();
    },

    _drawShipFocus(ctx, w, h, S, player, game) {
      if (!(AC.Sea && AC.Sea.active)) return;
      const list = AC.Sea.enemyShips;
      if (!list || !list.length) return;

      const f = player.forward;
      let best = null, bestDot = 0.9969;          // cos(4.5°)
      let near = null, nearD = 1e9, nearDx = 0, nearDz = 0;
      for (let i = 0; i < list.length; i++) {
        const s = list[i];
        if (!s.alive || s.sinking || s.sunk) continue;
        const dx = s.x - player.pos.x;
        const dy = (s.y + s.deckY * 0.6) - player.pos.y;
        const dz = s.z - player.pos.z;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
        const dot = (f.x * dx + f.y * dy + f.z * dz) / d;
        if (d < nearD) {
          nearD = d; near = s;
          nearDx = s.x - player.pos.x; nearDz = s.z - player.pos.z;
        }
        if (d > 7500) continue;
        if (dot > bestDot) { bestDot = dot; best = s; }
      }

      /* 【第 51 轮】用户："敌舰队的方位不用显示，玩家能够找到"。
         这里原来还有一条"敌舰队 13.5 km · 左后"的引导 —— 已删除。
         准星没压住舰时什么都不画（其余态势靠雷达与目标框）。 */
      if (!best) return;

      const dx = best.x - player.pos.x, dz = best.z - player.pos.z;
      const distKm = (Math.sqrt(dx * dx + dz * dz) / 1000).toFixed(1);
      const frac = U.clamp01(best.hp / best.maxHp);
      const critical = frac < 0.30;

      const cx = w * 0.5;
      const yName = h * 0.212;
      const barW = 300 * S, barH = 8 * S;
      const bx = cx - barW * 0.5, by = yName + 8 * S;

      ctx.save();
      /* 舰名 + 距离 */
      ctx.textAlign = 'center';
      ctx.font = '600 ' + Math.round(14 * S) + 'px ' + FF;
      ctx.fillStyle = C_AMBER;
      ctx.shadowColor = 'rgba(0,0,0,0.75)';
      ctx.shadowBlur = 5 * S;
      ctx.fillText(best.name, cx, yName);
      ctx.shadowBlur = 0;

      ctx.font = Math.round(11 * S) + 'px ' + FF;
      ctx.fillStyle = C_GREEN_DIM;
      ctx.textAlign = 'right';
      ctx.fillText(distKm + ' km', cx - barW * 0.5 - 8 * S, by + barH);
      ctx.textAlign = 'left';
      ctx.fillText(best.code || '', cx + barW * 0.5 + 8 * S, by + barH);

      /* 血条：底板 → 填充 → 刻度 */
      ctx.fillStyle = 'rgba(10, 16, 14, 0.72)';
      ctx.fillRect(bx - 1.5 * S, by - 1.5 * S, barW + 3 * S, barH + 3 * S);
      ctx.strokeStyle = 'rgba(255, 190, 70, 0.55)';
      ctx.lineWidth = 1.2 * S;
      ctx.strokeRect(bx - 1.5 * S, by - 1.5 * S, barW + 3 * S, barH + 3 * S);

      const warn = critical
        ? 0.55 + Math.abs(Math.sin(performance.now() * 0.008)) * 0.45 : 1;
      ctx.globalAlpha = warn;
      /* 颜色分级：满血绿、中度橙、濒危红。
         之前满血也是橙的（"受损"的颜色），等于一开始就在喊"快不行了"。 */
      ctx.fillStyle = critical ? C_RED
        : (frac < 0.6 ? 'rgba(255, 142, 74, 0.92)' : 'rgba(146, 246, 194, 0.88)');
      ctx.fillRect(bx, by, barW * frac, barH);
      ctx.globalAlpha = 1;

      /* 每 20% 一道刻度，读数不靠像素估算 */
      ctx.strokeStyle = 'rgba(12, 18, 16, 0.75)';
      ctx.lineWidth = 1.4 * S;
      for (let i = 1; i < 5; i++) {
        const px = bx + barW * (i / 5);
        ctx.beginPath();
        ctx.moveTo(px, by);
        ctx.lineTo(px, by + barH);
        ctx.stroke();
      }

      /* 剩余百分比（贴在血条右端上方） */
      ctx.font = Math.round(10 * S) + 'px ' + FF;
      ctx.textAlign = 'right';
      ctx.fillStyle = critical ? C_RED : C_GREEN_DIM;
      ctx.fillText(Math.round(frac * 100) + '%', bx + barW, by - 3 * S);
      ctx.restore();
    },

    /* ------------------------------------------ 对海：敌方反舰导弹标记 */
    /* 瞄准我方舰的敌方导弹 = "这枚是冲我方航母来的"。
       画成红色菱形 + "反舰"二字，和普通来袭导弹（红色实心三角）区分开 ——
       玩家要能一眼挑出"该打的那一枚"。 */
    _drawAntiShipMissiles(ctx, w, h, S, camera) {
      if (!(AC.Sea && AC.Sea.active)) return;
      const ms = AC.Projectiles ? AC.Projectiles.missiles : null;
      if (!ms) return;
      for (let i = 0; i < ms.length; i++) {
        const m = ms[i];
        if (!m.active || m.owner !== 'enemy') continue;
        if (!m.target || !m.target.isShip || !m.target.isAlly) continue;
        _v.set(m.x, m.y, m.z).project(camera);
        if (_v.z > 1 || _v.x < -1.05 || _v.x > 1.05 ||
            _v.y < -1.05 || _v.y > 1.05) continue;
        const sx = (_v.x * 0.5 + 0.5) * w;
        const sy = (-_v.y * 0.5 + 0.5) * h;
        const r = 10 * S;
        const pulse = 0.6 + Math.abs(Math.sin(performance.now() * 0.009)) * 0.4;
        ctx.save();
        ctx.globalAlpha = pulse;
        ctx.strokeStyle = C_RED;
        ctx.lineWidth = 2 * S;
        ctx.shadowColor = 'rgba(255,80,60,0.85)';
        ctx.shadowBlur = 6;
        ctx.beginPath();
        ctx.moveTo(sx, sy - r); ctx.lineTo(sx + r, sy);
        ctx.lineTo(sx, sy + r); ctx.lineTo(sx - r, sy);
        ctx.closePath();
        ctx.stroke();
        ctx.shadowBlur = 0;
        ctx.fillStyle = C_RED;
        ctx.font = '600 ' + Math.round(10 * S) + 'px ' + FF;
        ctx.textAlign = 'center';
        ctx.fillText('反舰', sx, sy + r + 12 * S);
        ctx.restore();
      }
    },

    /* ------------------------------------------ 对海：我方航母常驻血条 */
    /* 这一关的失败条件只有一个：我方航母被击沉。旧版它没有任何读数，
       玩家要等到结算窗口弹出来才知道"啊，我输了" —— 于是整局都像
       在看别人打架。左上角这条血条是**唯一的失败进度条**：
       它掉多少，玩家就该知道"我现在该回去拦一把了"。 */
    _drawCarrierGuard(ctx, w, h, S) {
      if (!(AC.Sea && AC.Sea.active)) return;
      const cv = AC.Sea.carrierOf('ally');
      if (!cv) return;
      /* 【第 53 轮】触控模式下这条血条原本压在左上角的「指挥」键上。
         现在改为**跟着指挥键走**：左缘对齐、整条落到它下方 ——
         两种触控布局（人体工学 / 经典）与矮屏收缩都能自动跟上，
         不需要在这里再写一份 magic number。键鼠模式仍用原来的左上角位置。 */
      let ax = w * 0.035, ay = h * 0.172;
      const ord = document.getElementById('tcOrder');
      if (ord && ord.getClientRects().length && !ord.classList.contains('hidden')) {
        const r = ord.getBoundingClientRect();
        ax = r.left;
        ay = r.bottom + 20 * S;      // 文字基线；血条本体在其下 4*S
      }
      const x0 = ax, y0 = ay;
      if (cv.sunk) {
        /* 航母沉了：血条没意义了，改成一句"无法返航"——
           这是玩家这一局的真实处境，必须一直挂在屏幕上。 */
        ctx.save();
        ctx.textAlign = 'left';
        ctx.font = '700 ' + Math.round(12 * S) + 'px ' + FF;
        ctx.fillStyle = C_RED;
        const pulse = 0.55 + Math.abs(Math.sin(performance.now() * 0.007)) * 0.45;
        ctx.globalAlpha = pulse;
        ctx.fillText('我方航母已沉没　战机无法返航', x0, y0);
        ctx.restore();
        return;
      }
      const frac = U.clamp01(cv.hp / cv.maxHp);
      const crit = frac < 0.5;
      const x = x0, y = y0;
      const bw = 190 * S, bh = 7 * S;

      ctx.save();
      ctx.textAlign = 'left';
      ctx.font = '600 ' + Math.round(12 * S) + 'px ' + FF;
      if (crit) {
        ctx.globalAlpha = 0.55 + Math.abs(Math.sin(performance.now() * 0.007)) * 0.45;
      }
      ctx.fillStyle = crit ? C_RED : C_GREEN_DIM;
      ctx.fillText('我方航母', x, y);
      ctx.globalAlpha = 1;

      ctx.fillStyle = 'rgba(8, 16, 14, 0.62)';
      ctx.fillRect(x, y + 4 * S, bw, bh);
      ctx.fillStyle = crit ? C_RED : 'rgba(146, 246, 194, 0.88)';
      ctx.fillRect(x, y + 4 * S, bw * frac, bh);
      ctx.strokeStyle = 'rgba(146, 246, 194, 0.30)';
      ctx.lineWidth = 1;
      ctx.strokeRect(x - 0.5, y + 4 * S - 0.5, bw + 1, bh + 1);

      ctx.textAlign = 'right';
      ctx.font = Math.round(10 * S) + 'px ' + FF;
      ctx.fillStyle = crit ? C_RED : C_GREEN_DIM;
      ctx.fillText(Math.round(frac * 100) + '%', x + bw, y);

      /* 【第 52 轮】血条下方那行目标指令已按用户要求删除：
         它长期占用左上角、又把"该做什么"说得太满，观感上像调试文字。
         目标感改由战区 HUD 的目标标记与结算评定承担。 */
      ctx.restore();
    },

    /* 敌机的导弹锁定进度（missileLock / lockTime）一旦抬头，就说明
       "已经有人把导引头对准你了"。这是**发射之前**那 0.7~1.15 秒的窗口 ——
       玩家唯一的反制机会（脱离锁定锥 / 转向迎头 / 提前准备干扰弹）就在这段里。
       旧版只有敌机身上那圈红框，玩家从自己视角根本不知道被谁咬了；
       这里补上"以我为中心"的全局告警：屏幕内缩的四角括号 + 中上文字。 */
    _drawLockAlarm(ctx, w, h, S, enemies) {
      let best = 0, count = 0;
      for (let i = 0; i < enemies.length; i++) {
        const e = enemies[i];
        if (!e.alive || !e.def || !e.def.missile) continue;
        if (e.missileTelegraph <= 0 && e.missileLock <= 0) continue;
        const need = e.def.missile.lockTime || 1;
        const p = U.clamp01(e.missileLock / need);
        if (p > 0.10) { count++; if (p > best) best = p; }
      }
      /* 第 199 轮：联机玩家之间的锁定也接入原版锁定告警，供 HUD 四角括号与 RWR 告警音使用。 */
      var _mpLockB = AC.Game && AC.Game._mpBattle;
      if (_mpLockB && _mpLockB.state) { var _mpLockS = _mpLockB.state(); if (_mpLockS && _mpLockS.locked && _mpLockS.alive !== false) { best = Math.max(best, 1); count = Math.max(count, 1); } }
      this._lockAlarm = best;

      if (best <= 0.10) return;

      const pulse = 0.45 + Math.abs(Math.sin(performance.now() * (0.006 + best * 0.014))) * 0.55;
      const strong = best >= 0.85;                 // 即将完成锁定 → 转红
      const col = strong ? C_RED : C_AMBER;

      ctx.save();
      ctx.globalAlpha = pulse * (0.35 + best * 0.65);
      ctx.strokeStyle = col;
      ctx.lineWidth = 2.2 * S;
      ctx.shadowColor = strong ? 'rgba(255,80,60,0.85)' : 'rgba(255,190,70,0.7)';
      ctx.shadowBlur = strong ? 10 : 6;

      // 屏幕四角括号（"被锁定"是全局威胁，所以画在画面边缘而不是目标身上）
      const inset = 34 * S, len = (26 + best * 26) * S;
      const x0 = inset, x1 = w - inset, y0 = inset + 34 * S, y1 = h - inset;
      const seg = [
        [x0, y0, 1, 1], [x1, y0, -1, 1], [x0, y1, 1, -1], [x1, y1, -1, -1]
      ];
      for (let i = 0; i < seg.length; i++) {
        const sx = seg[i][0], sy = seg[i][1], dx = seg[i][2], dy = seg[i][3];
        ctx.beginPath();
        ctx.moveTo(sx + dx * len, sy);
        ctx.lineTo(sx, sy);
        ctx.lineTo(sx, sy + dy * len);
        ctx.stroke();
      }

      // 文字（避开顶部航向带，也避让中上 30% 处的通用告警区）
      const ty = h * 0.155;
      ctx.globalAlpha = pulse;
      ctx.textAlign = 'center';
      ctx.font = '700 ' + Math.round(18 * S) + 'px ' + FF;
      ctx.fillStyle = col;
      ctx.fillText(strong ? '已被锁定' : '被锁定 ' + Math.round(best * 100) + '%',
        w * 0.5, ty);
      if (strong && count > 1) {
        ctx.font = '600 ' + Math.round(12 * S) + 'px ' + FF;
        ctx.fillText(count + ' 个威胁', w * 0.5, ty + 20 * S);
      }
      ctx.restore();
    },

    /* ------------------------------------------------------- 目标指示 */
    /* 敌机：四角框（被锁定时变红加粗）；友机：青蓝圆圈 + 型号。
       两者形状完全不同 —— 混战时不用去读颜色也能分清。 */
    _drawTargets(ctx, w, h, S, player, enemies, allies, camera, GR) {
      /* cx/cy 只用于"目标在玻璃外时指向哪边"的箭头方向 —— 也应以玻璃中心为原点 */
      const cx = GR ? (GR.x0 + GR.x1) * 0.5 * w : w * 0.5;
      const cy = GR ? (GR.y0 + GR.y1) * 0.5 * h : h * 0.5;

      for (let i = 0; i < enemies.length; i++) {
        const e = enemies[i];
        if (!e.alive) continue;

        const dx = e.x - player.pos.x, dy = e.y - player.pos.y, dz = e.z - player.pos.z;
        const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
        _v.set(e.x, e.y, e.z).project(camera);
        const onScreen = _v.z < 1 &&
          _v.x > -1.05 && _v.x < 1.05 && _v.y > -1.05 && _v.y < 1.05;
        const isLock = (e === player.lockTarget);
        /* 多目标锁定：这架的记录（进度独立），以及"已锁满但不是当前选中" */
        const lrec = player.lockReg ? player.lockReg.get(e) : null;
        const lockedOther = !!(lrec && lrec.locked && !isLock);
        const acquiring = !!(lrec && !lrec.locked && lrec.prog > 0.02);

        if (onScreen) {
          const sx = (_v.x * 0.5 + 0.5) * w;
          const sy = (-_v.y * 0.5 + 0.5) * h;
          const scale = U.clamp(900 / Math.max(dist, 60), 0.55, 2.2);
          const r = 16 * S * scale;

          ctx.save();
          ctx.strokeStyle = isLock ? C_RED : (lockedOther ? C_AMBER : C_GREEN_DIM);
          ctx.lineWidth = (isLock ? 2.4 : (lockedOther ? 2.0 : 1.6)) * S;
          if (isLock || lockedOther) {
            ctx.shadowColor = isLock ? 'rgba(255,80,60,0.8)' : 'rgba(255,190,70,0.7)';
            ctx.shadowBlur = 5;
          }
          const c = r * 0.42;
          ctx.beginPath();
          ctx.moveTo(sx - r, sy - r + c); ctx.lineTo(sx - r, sy - r); ctx.lineTo(sx - r + c, sy - r);
          ctx.moveTo(sx + r - c, sy - r); ctx.lineTo(sx + r, sy - r); ctx.lineTo(sx + r, sy - r + c);
          ctx.moveTo(sx - r, sy + r - c); ctx.lineTo(sx - r, sy + r); ctx.lineTo(sx - r + c, sy + r);
          ctx.moveTo(sx + r - c, sy + r); ctx.lineTo(sx + r, sy + r); ctx.lineTo(sx + r, sy + r - c);
          ctx.stroke();

          /* 这一架自己的照射进度（每架一圈，互相独立 —— 这就是"多目标同时倒计时"） */
          if (acquiring) {
            ctx.shadowBlur = 0;
            ctx.strokeStyle = C_AMBER;
            ctx.globalAlpha = 0.8;
            ctx.lineWidth = 2.2 * S;
            ctx.beginPath();
            ctx.arc(sx, sy, r * 1.24, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * lrec.prog);
            ctx.stroke();
            ctx.globalAlpha = 1;
          }
          /* 已锁满但不是当前选中：框顶一个小实心菱形 —— "这个也能打，按 Z 可切" */
          if (lockedOther) {
            ctx.shadowBlur = 0;
            ctx.fillStyle = C_AMBER;
            const d2 = 4.2 * S;
            const ty = sy - r - 5 * S;
            ctx.beginPath();
            ctx.moveTo(sx, ty - d2); ctx.lineTo(sx + d2, ty);
            ctx.lineTo(sx, ty + d2); ctx.lineTo(sx - d2, ty);
            ctx.closePath();
            ctx.fill();
          }

          if (dist < 4200) {
            ctx.shadowBlur = 0;
            ctx.fillStyle = isLock ? C_RED : C_GREEN_DIM;
            ctx.font = '600 ' + Math.round(12 * S) + 'px ' + FF;
            ctx.textAlign = 'center';
            ctx.fillText(Math.round(dist) + ' 米', sx, sy + r + 15 * S);
            if (dist < 1600) {
              /* 只标"敌"，不再显示机型代号（SC-1 / FG-7 …）。
                 混战时玩家需要的是"敌我还是友"，而不是"这是哪一型"——
                 代号反而增加了一次多余的辨识负担。 */
              ctx.fillStyle = 'rgba(255, 210, 200, 0.78)';
              ctx.font = '600 ' + Math.round(11 * S) + 'px ' + FF;
              ctx.fillText('敌', sx, sy - r - 6 * S);
            }
          }
          ctx.restore();
        } else {
          const ang = Math.atan2(_v.y, _v.x);
          const margin = 62 * S;
          const hw = (w * 0.5) - margin;
          const hh = (h * 0.5) - margin;
          const ca = Math.cos(ang), sa = Math.sin(ang);
          const t = Math.min(
            hw / Math.max(Math.abs(ca), 1e-4),
            hh / Math.max(Math.abs(sa), 1e-4)
          );
          const px = cx + ca * t;
          const py = cy + sa * t;

          ctx.save();
          ctx.translate(px, py);
          ctx.rotate(ang);
          ctx.globalAlpha = 0.72;
          ctx.fillStyle = isLock ? C_RED : 'rgba(126, 226, 152, 0.65)';
          ctx.beginPath();
          ctx.moveTo(9 * S, 0);
          ctx.lineTo(-6 * S, -7 * S);
          ctx.lineTo(-3 * S, 0);
          ctx.lineTo(-6 * S, 7 * S);
          ctx.closePath();
          ctx.fill();
          ctx.restore();
        }
      }

      /* ---- 友机：圆圈标记（不同形状就不需要辨认颜色） ---- */
      for (let i = 0; i < allies.length; i++) {
        const a = allies[i];
        if (!a.alive) continue;
        _v.set(a.x, a.y, a.z).project(camera);
        if (_v.z > 1) continue;
        if (_v.x < -1.05 || _v.x > 1.05 || _v.y < -1.05 || _v.y > 1.05) continue;

        const sx = (_v.x * 0.5 + 0.5) * w;
        const sy = (-_v.y * 0.5 + 0.5) * h;
        const dx = a.x - player.pos.x, dy = a.y - player.pos.y, dz = a.z - player.pos.z;
        const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
        const scale = U.clamp(900 / Math.max(dist, 60), 0.55, 2.0);
        const r = 13 * S * scale;

        ctx.save();
        ctx.globalAlpha = 0.85;
        ctx.strokeStyle = C_ALLY;
        ctx.lineWidth = 1.7 * S;
        ctx.beginPath();
        ctx.arc(sx, sy, r, 0, Math.PI * 2);
        ctx.stroke();
        // 圆圈下方一个"友"字，就是全部的友机标识（不再标机型代号）
        ctx.fillStyle = C_ALLY;
        ctx.font = '600 ' + Math.round(11 * S) + 'px ' + FF;
        ctx.textAlign = 'center';
        ctx.fillText('友', sx, sy + r + 12 * S);
        ctx.restore();
      }

      /* ---- 对海：锁定的是舰艇时给它一个独立标记 ----
         飞机的四角框是按机身尺寸缩放的，套到 100~320 m 的舰上会变成
         一个把整艘船框住的大方框，反而遮住舰体。舰艇用菱形 + 舰名，
         形状与飞机/友机都不同，一眼能分出"导弹锁的是哪条船"。 */
      const lt = player.lockTarget;
      if (AC.Sea && AC.Sea.active && lt && lt.isShip && lt.alive && !lt.sinking) {
        _v.set(lt.x, lt.y + lt.deckY * 0.6, lt.z).project(camera);
        if (_v.z < 1 && _v.x > -1.1 && _v.x < 1.1 && _v.y > -1.1 && _v.y < 1.1) {
          const sx = (_v.x * 0.5 + 0.5) * w;
          const sy = (-_v.y * 0.5 + 0.5) * h;
          const ddx = lt.x - player.pos.x, ddz = lt.z - player.pos.z;
          const dist = Math.sqrt(ddx * ddx + ddz * ddz);
          const r = 22 * S;
          ctx.save();
          ctx.strokeStyle = player.locked ? C_RED : C_AMBER;
          ctx.lineWidth = (player.locked ? 2.4 : 1.6) * S;
          if (player.locked) {
            ctx.shadowColor = 'rgba(255,80,60,0.8)';
            ctx.shadowBlur = 6;
          }
          ctx.beginPath();
          ctx.moveTo(sx, sy - r); ctx.lineTo(sx + r, sy);
          ctx.lineTo(sx, sy + r); ctx.lineTo(sx - r, sy);
          ctx.closePath();
          ctx.stroke();
          ctx.shadowBlur = 0;
          ctx.fillStyle = player.locked ? C_RED : C_AMBER;
          ctx.font = '600 ' + Math.round(11 * S) + 'px ' + FF;
          ctx.textAlign = 'center';
          ctx.fillText(lt.name + '  ' + (dist / 1000).toFixed(1) + ' km',
            sx, sy + r + 14 * S);
          ctx.restore();
        }
      }
    },

    /* --------------------------------------------------- 空速（左列） */
    _drawSpeedTape(ctx, S, player) {
      const L = this.layout, LR = L.left;
      const x = L.ML;
      const kmh = player.getSpeedKmh();

      ctx.save();
      ctx.textAlign = 'left';
      ctx.fillStyle = C_GREEN;
      ctx.shadowBlur = 0;
      ctx.font = '700 ' + Math.round(30 * S) + 'px ' + FF;
      ctx.fillText(String(Math.round(kmh)), x, L.colY + LR.speed + 30 * S);
      ctx.shadowBlur = 0;

      ctx.font = Math.round(12 * S) + 'px ' + FF;
      ctx.fillStyle = C_GREEN_DIM;
      ctx.fillText('空速 千米/小时', x, L.colY + LR.speed + LR.speedLabel + 12 * S);

      const stallKmh = CFG.player.speed.stall * 3.6;
      const maxKmh = CFG.player.maxSpeedBurner * 3.6;
      const ratio = U.clamp01((kmh - stallKmh) / (maxKmh - stallKmh));
      const bw = L.CW * 0.84, bh = 6 * S, by = L.colY + LR.speed + LR.speedBar;

      ctx.fillStyle = 'rgba(20, 60, 34, 0.55)';
      ctx.fillRect(x, by, bw, bh);
      const danger = kmh < stallKmh * 1.12;
      ctx.fillStyle = danger ? C_RED : C_GREEN;
      ctx.fillRect(x, by, bw * ratio, bh);
      ctx.fillStyle = C_RED;
      ctx.fillRect(x + bw * 0.04, by - 2 * S, 1.6 * S, bh + 4 * S);
      ctx.restore();
    },

    /* --------------------------------------------- 高度 / 升降（左列） */
    _drawAltTape(ctx, S, player) {
      const L = this.layout, LR = L.left;
      const x = L.ML;
      const alt = player.getAltitude();
      const agl = player.altitudeAGL === undefined ? alt : player.altitudeAGL;

      ctx.save();
      ctx.textAlign = 'left';

      ctx.font = '700 ' + Math.round(28 * S) + 'px ' + FF;
      ctx.fillStyle = C_GREEN;
      ctx.shadowBlur = 0;
      ctx.fillText(String(Math.round(alt)), x, L.colY + LR.alt + 26 * S);
      ctx.shadowBlur = 0;
      ctx.font = Math.round(12 * S) + 'px ' + FF;
      ctx.fillStyle = C_GREEN_DIM;
      ctx.fillText('气压高度 米', x, L.colY + LR.alt + LR.altLabel + 8 * S);

      // 离地高度：进入危险区变色 —— 这是防止撞地的关键读数
      let aglColor = C_GREEN_DIM;
      let aglAlpha = 1;
      if (agl < 320) {
        aglColor = agl < 150 ? C_RED : C_AMBER;
        aglAlpha = 0.6 + Math.abs(Math.sin(performance.now() * 0.006)) * 0.4;
      }
      ctx.globalAlpha = aglAlpha;
      ctx.fillStyle = aglColor;
      ctx.font = '600 ' + Math.round(16 * S) + 'px ' + FF;
      ctx.fillText('离地 ' + Math.round(agl) + ' 米', x, L.colY + LR.agl);
      ctx.globalAlpha = 1;

      // 升降速度
      /* 升降率 = +vy（爬升为正）。旧版写成 -vy，于是爬升时反而显示"▼ 下降" ——
         座舱仪表盘的升降读数（06-cockpit.js）用的是同一约定，两边必须一致。 */
      const vs = player.vy;
      ctx.fillStyle = C_GREEN_DIM;
      ctx.font = Math.round(13 * S) + 'px ' + FF;
      ctx.fillText((vs >= 0 ? '▲ 上升 ' : '▼ 下降 ') + Math.abs(Math.round(vs)) + ' 米/秒',
        x, L.colY + LR.vs);

      // G 载荷
      ctx.fillStyle = player.gLoad > 6 ? C_AMBER : C_GREEN_DIM;
      ctx.fillText('过载 ' + player.gLoad.toFixed(1) + ' G', x, L.colY + LR.g);
      ctx.restore();
    },

    /* ------------------------------------------- 右上：能量带 + 姿态 */
    _drawStatusBars(ctx, w, S, player) {
      const L = this.layout, RR = L.right;
      const right = w - L.MR;
      const barW = L.CW * 0.92, barH = RR.barH;
      let y = L.colY + RR.bar0 + 12 * S;

      const drawBar = (label, ratio, value, color, warn) => {
        ctx.font = Math.round(13 * S) + 'px ' + FF;
        ctx.textAlign = 'right';
        ctx.fillStyle = warn ? color : C_GREEN_DIM;
        if (warn) ctx.globalAlpha = 0.75 + Math.abs(Math.sin(performance.now() * 0.008)) * 0.25;
        ctx.fillText(label + ' ' + value, right, y);
        ctx.globalAlpha = 1;

        ctx.fillStyle = 'rgba(20, 60, 34, 0.55)';
        ctx.fillRect(right - barW, y + 6 * S, barW, barH);
        ctx.fillStyle = color;
        ctx.fillRect(right - barW, y + 6 * S, barW * U.clamp01(ratio), barH);
        ctx.fillStyle = 'rgba(0,0,0,0.45)';
        for (let i = 1; i < 10; i++) {
          ctx.fillRect(right - barW + (barW / 10) * i, y + 6 * S, 1.2 * S, barH);
        }
        y += RR.barStep;
      };

      const hpRatio = player.health / CFG.player.maxHealth;
      /* 与仪表灯 / 音频告警同一个阈值（CFG.audio.hullWarnFrac = 0.50） */
      const HULL_THR = (CFG.audio && CFG.audio.hullWarnFrac !== undefined)
        ? CFG.audio.hullWarnFrac : 0.50;
      const hpWarn = hpRatio < HULL_THR;
      drawBar('机体完整度', hpRatio, Math.round(player.health) + '%',
        hpWarn ? C_RED : (hpRatio < 0.6 ? C_AMBER : C_GREEN), hpWarn);

      const enRatio = player.energy / CFG.player.energy.max;
      drawBar('加力能量', enRatio, Math.round(player.energy) + '%',
        enRatio < 0.2 ? C_AMBER : C_CYAN, false);

      drawBar('油门', player.throttle, Math.round(player.throttle * 100) + '%',
        player.burnerActive ? C_AMBER : C_GREEN, false);

      /* ---- 姿态角数字（姿态显示的"精确版"，俯仰梯给的是"感觉"） ---- */
      const f = player.forward, up = player.up, rightV = player.right;
      const pitchDeg = Math.asin(U.clamp(f.y, -1, 1)) * DEG;
      const bankDeg = Math.atan2(-rightV.y, up.y) * DEG;
      ctx.textAlign = 'right';
      ctx.font = '600 ' + Math.round(14 * S) + 'px ' + FF;
      ctx.fillStyle = C_GREEN_DIM;
      ctx.fillText(
        '姿态 俯仰 ' + (pitchDeg >= 0 ? '+' : '') + pitchDeg.toFixed(1) +
        '°   滚转 ' + (bankDeg >= 0 ? '+' : '') + bankDeg.toFixed(0) + '°',
        right, L.colY + RR.att + 12 * S
      );
    },

    /* ----------------------------------------------------------- 雷达 */
    _drawRadar(ctx, h, S, player, enemies, allies, game) {
      const L = this.layout;
      const R = L.radarR;
      const cx = L.radarCx;
      const cy = L.radarCy;
      /* 量程跟随仪表雷达的档位（共用 AC.Radar 这个唯一真源）：
         HUD 雷达的基准量程是 3600m，按仪表雷达的比例缩放，
         这样"按 R 放大"在两个雷达上是同一件事，不会一个 4.2km 一个 1km。 */
      const _rScale = AC.Radar ? AC.Radar.range() / (AC.Radar.scales[0] || 4200) : 1;
      const range = 3600 * _rScale;

      /* ---- 【低帧率】雷达 3Hz ----
         雷达是全 HUD 里唯一"该慢"的仪表：真实雷达不会逐帧刷新。
         做法是**快照** —— 每 333ms 真画一次并存成位图，其余帧把位图
         原样贴回去。于是雷达点与机头方位每 0.33 秒动一次，
         而 HUD 其它部分（速度、准星、告警、锁定框）依旧每帧刷新。
         ⚠ getImageData / putImageData 用的是**设备像素**，不认 HUD 画布的
           dpr 变换，所以这里要自己乘 dpr；尺寸一变（窗口 resize）就重画。 */
      const _now = (typeof performance !== 'undefined') ? performance.now() : Date.now();
      const _d = this.dpr || 1;
      const _px = Math.floor((cx - R - 6) * _d);
      const _py = Math.floor((cy - R - 6) * _d);
      const _pw = Math.ceil((R + 6) * 2 * _d);
      const _due = (_now - (this._radarStamp || 0)) >= 333;
      if (!_due && this._radarSnap && this._radarSnap.width === _pw) {
        ctx.putImageData(this._radarSnap, _px, _py);
        return;
      }

      ctx.save();

      // 底盘
      ctx.beginPath();
      ctx.arc(cx, cy, R, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(4, 22, 12, 0.55)';
      ctx.fill();
      ctx.strokeStyle = C_GREEN_DIM;
      ctx.lineWidth = 1.5 * S;
      ctx.stroke();

      ctx.strokeStyle = 'rgba(126, 226, 152, 0.20)';
      ctx.lineWidth = 1 * S;
      for (let i = 1; i <= 2; i++) {
        ctx.beginPath();
        ctx.arc(cx, cy, R * (i / 3), 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.moveTo(cx - R, cy); ctx.lineTo(cx + R, cy);
      ctx.moveTo(cx, cy - R); ctx.lineTo(cx, cy + R);
      ctx.stroke();

      // 视野扇形（机头前方 ±60°）
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, R, -Math.PI / 2 - Math.PI / 3, -Math.PI / 2 + Math.PI / 3);
      ctx.closePath();
      ctx.fillStyle = 'rgba(126, 226, 152, 0.055)';
      ctx.fill();

      _qi.copy(player.quat).invert();

      /* 第 137 轮：空气墙 / 战区边界雷达标线（联机雷达同款，同步到单人模式）。
         世界系里空气墙是以原点为圆心、半径 CFG.world.softBoundary 的圆；
         雷达以自机为原点并随机头旋转，所以先把「指向世界原点」的方向转到雷达坐标，
         再把该圆画出来（裁剪在雷达圆盘内）。两套模式都用 softBoundary，
         对海模式 05-world 会临时改大该值，这里读运行时值所以自动跟随。 */
      const _wallR = (CFG.world && CFG.world.softBoundary) || 0;
      if (_wallR > 0 && player && player.pos) {
        _v.set(-player.pos.x, 0, -player.pos.z).applyQuaternion(_qi);
        const _wx = cx + (_v.x / range) * R, _wy = cy + (_v.z / range) * R, _wr = (_wallR / range) * R;
        if (isFinite(_wx) && isFinite(_wy) && isFinite(_wr)) {
          ctx.save();
          ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.clip();
          ctx.strokeStyle = 'rgba(255, 188, 95, 0.9)';
          ctx.lineWidth = 1.6 * S;
          ctx.setLineDash([5 * S, 4 * S]);
          ctx.beginPath(); ctx.arc(_wx, _wy, _wr, 0, Math.PI * 2); ctx.stroke();
          ctx.setLineDash([]);
          ctx.restore();
        }
      }

      /* 第 142 轮：海岸线联机两个阵营出生点各有半径 3600m 的补给圈（绿色虚线，半透明）。 */
      if (AC.MP && AC.MP.Battle && AC.MP.Battle.isActive && AC.MP.Battle.isActive() && player && player.pos) {
        const _mpBs = AC.MP.Battle.state();
        const _zones = (_mpBs.supplyZones || []).map(function (z) { return [z.x, z.z]; }), _sr = _mpBs.supplyRadius || 3600;
        ctx.save();
        ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.clip();
        ctx.strokeStyle = 'rgba(126, 226, 152, 0.72)';
        ctx.lineWidth = 1.3 * S;
        ctx.setLineDash([3 * S, 3 * S]);
        for (let _zi = 0; _zi < _zones.length; _zi++) {
          _v.set(_zones[_zi][0] - player.pos.x, 0, _zones[_zi][1] - player.pos.z).applyQuaternion(_qi);
          const _sx = cx + (_v.x / range) * R, _sy = cy + (_v.z / range) * R, _sw = (_sr / range) * R;
          if (!isFinite(_sx) || !isFinite(_sy) || !isFinite(_sw)) continue;
          ctx.beginPath(); ctx.arc(_sx, _sy, _sw, 0, Math.PI * 2); ctx.stroke();
        }
        ctx.setLineDash([]);
        ctx.restore();
      }

      let nearest = null, nearestD = Infinity;
      const plot = (list, isAlly) => {
        for (let i = 0; i < list.length; i++) {
          const e = list[i];
          if (!e.alive) continue;
          const dx = e.x - player.pos.x;
          const dy = e.y - player.pos.y;
          const dz = e.z - player.pos.z;
          const d3 = Math.sqrt(dx * dx + dy * dy + dz * dz);
          if (!isAlly && d3 < nearestD) { nearestD = d3; nearest = e; }
          if (d3 > range * 1.8) continue;

          _v.set(dx, 0, dz).applyQuaternion(_qi);
          const px = cx + (_v.x / range) * R;
          const py = cy + (_v.z / range) * R;
          const isLock = !isAlly && (e === player.lockTarget);
          const lr = (!isAlly && player.lockReg) ? player.lockReg.get(e) : null;

          if (isAlly) {
            /* 友机：空心圆 —— 和敌机的实心三角形成"形状级"的区分 */
            ctx.strokeStyle = C_ALLY;
            ctx.globalAlpha = d3 > range ? 0.4 : 0.95;
            ctx.lineWidth = 1.8 * S;
            ctx.beginPath();
            ctx.arc(px, py, 4.4 * S, 0, Math.PI * 2);
            ctx.stroke();
            ctx.globalAlpha = 1;
          } else {
            ctx.fillStyle = isLock ? C_RED : (dy > 220 ? C_CYAN : '#ff8a63');
            ctx.globalAlpha = d3 > range ? 0.4 : 0.95;
            ctx.save();
            ctx.translate(px, py);
            ctx.rotate(Math.atan2(_v.x, -_v.z));
            ctx.beginPath();
            ctx.moveTo(0, -5 * S);
            ctx.lineTo(4 * S, 4 * S);
            ctx.lineTo(-4 * S, 4 * S);
            ctx.closePath();
            ctx.fill();
            ctx.restore();
            ctx.globalAlpha = 1;

            ctx.fillStyle = isLock ? C_RED : 'rgba(200, 240, 220, 0.7)';
            ctx.font = Math.round(9 * S) + 'px ' + FF;
            ctx.textAlign = 'center';
            if (dy > 220) ctx.fillText('+', px, py - 6 * S);
            else if (dy < -220) ctx.fillText('-', px, py + 11 * S);

            /* 多目标锁定：已锁满的**其它**目标在雷达上套一圈，
               玩家扫一眼雷达就知道"手里还握着几个能打的" */
            if (lr && lr.locked && !isLock) {
              ctx.strokeStyle = C_AMBER;
              ctx.globalAlpha = 0.9;
              ctx.lineWidth = 1.5 * S;
              ctx.beginPath();
              ctx.arc(px, py, 7.6 * S, 0, Math.PI * 2);
              ctx.stroke();
              ctx.globalAlpha = 1;
            }
          }
        }
      };
      plot(enemies, false);
      plot(allies, true);

      /* ---- 对海：舰艇与后方补给点 ----
         舰艇画方框（与飞机的三角、友机的圆形成"形状级"区分），
         补给点画青色菱形，**超出量程时贴边**——它是"往回飞到哪里"的
         唯一航向参考，不能因为量大就消失。 */
      if (AC.Sea && AC.Sea.active) {
        const ships = AC.Sea.ships || [];
        for (let i = 0; i < ships.length; i++) {
          const sh = ships[i];
          if (!sh.alive || sh.sinking) continue;
          const dx = sh.x - player.pos.x, dz = sh.z - player.pos.z;
          _v.set(dx, 0, dz).applyQuaternion(_qi);
          const d2 = Math.sqrt(_v.x * _v.x + _v.z * _v.z);
          if (d2 > range * 1.8) continue;
          const px = cx + (_v.x / range) * R;
          const py = cy + (_v.z / range) * R;
          const isCv = sh.type === 'cv';
          ctx.strokeStyle = sh.isAlly
            ? (isCv ? C_CYAN : 'rgba(127, 230, 255, 0.85)')
            : (isCv ? C_AMBER : 'rgba(214, 226, 214, 0.92)');
          ctx.globalAlpha = d2 > range ? 0.42 : 0.95;
          ctx.lineWidth = 2 * S;
          const s2 = (isCv ? 7.5 : 6) * S;
          ctx.strokeRect(px - s2, py - s2, s2 * 2, s2 * 2);
          ctx.globalAlpha = 1;
        }
        const h = AC.Sea.home;
        if (h) {
          const dx = h.x - player.pos.x, dz = h.z - player.pos.z;
          _v.set(dx, 0, dz).applyQuaternion(_qi);
          const dd = Math.max(1, Math.sqrt(_v.x * _v.x + _v.z * _v.z));
          const k = Math.min(1, (range * 0.90) / dd);
          const px = cx + ((_v.x * k) / range) * R;
          const py = cy + ((_v.z * k) / range) * R;
          ctx.fillStyle = C_CYAN;
          ctx.save();
          ctx.translate(px, py);
          ctx.rotate(Math.PI / 4);
          const s3 = 4.6 * S;
          ctx.fillRect(-s3, -s3, s3 * 2, s3 * 2);
          ctx.restore();
          if (k < 1) {
            /* 贴边时补一个小箭头，说明它还在更远处 */
            ctx.strokeStyle = C_CYAN;
            ctx.lineWidth = 1.6 * S;
            ctx.beginPath();
            ctx.moveTo(px, py);
            ctx.lineTo(px + (_v.x / dd) * 7 * S, py + (_v.z / dd) * 7 * S);
            ctx.stroke();
          }
        }
      }

      // 玩家本体
      ctx.fillStyle = C_GREEN;
      ctx.beginPath();
      ctx.moveTo(cx, cy - 5 * S);
      ctx.lineTo(cx + 4 * S, cy + 4 * S);
      ctx.lineTo(cx, cy + 2 * S);
      ctx.lineTo(cx - 4 * S, cy + 4 * S);
      ctx.closePath();
      ctx.fill();

      // 量程与最近目标
      ctx.textAlign = 'left';
      ctx.font = Math.round(10 * S) + 'px ' + FF;
      ctx.fillStyle = C_GREEN_DIM;
      ctx.fillText('雷达 ' + (AC.Radar ? AC.Radar.text(range)
        : (range / 1000).toFixed(1) + ' 千米'), cx - R + 6 * S, cy + R - 8 * S);
      if (nearest && nearestD < range * 2) {
        ctx.textAlign = 'right';
        ctx.fillStyle = 'rgba(200,255,214,0.85)';
        ctx.fillText('最近 ' + Math.round(nearestD) + ' 米', cx + R - 6 * S, cy + R - 8 * S);
      }

      // 来袭导弹：从中心画指向线 + 红点
      if (game && game.incomingMissiles.length) {
        for (let i = 0; i < game.incomingMissiles.length; i++) {
          const m = game.incomingMissiles[i];
          _v.set(m.x - player.pos.x, 0, m.z - player.pos.z).applyQuaternion(_qi);
          const px = cx + (_v.x / range) * R;
          const py = cy + (_v.z / range) * R;
          ctx.strokeStyle = C_RED;
          ctx.lineWidth = 1.2 * S;
          ctx.globalAlpha = 0.5 + Math.abs(Math.sin(performance.now() * 0.012)) * 0.5;
          ctx.beginPath();
          ctx.moveTo(cx, cy);
          ctx.lineTo(px, py);
          ctx.stroke();
          ctx.globalAlpha = 1;
          ctx.fillStyle = C_RED;
          ctx.beginPath();
          ctx.arc(px, py, 3.2 * S, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      /* 第 141 轮：联机时在原版 HUD 雷达上叠加其他玩家，显示昵称短名与阵营色，不另画 HUD。 */
      if (AC.MP && AC.MP.Battle && AC.MP.Battle.isActive && AC.MP.Battle.isActive()) {
        var _bs = AC.MP.Battle.state();
        var _ms = AC.MP.state && AC.MP.state();
        var _rm = (typeof _bs.remotes !== 'undefined') ? _bs.remotes : {};
        if (_ms && _ms.room && _ms.room.players) {
          ctx.save();
          ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.clip();
          for (var _pi = 0; _pi < _ms.room.players.length; _pi++) {
            var _pp = _ms.room.players[_pi];
            if (!_pp || _pp.id === (_ms.selfId || '')) continue;
            var _re = _rm[_pp.id];
            if (!_re || !_re.alive) continue;
            var _dx = _re.x - player.pos.x, _dz = _re.z - player.pos.z;
            if (_dx * _dx + _dz * _dz > range * range * 4) continue;
            _v.set(_dx, 0, _dz).applyQuaternion(_qi);
            var _rx = cx + (_v.x / range) * R, _ry = cy + (_v.z / range) * R;
            var _col = _pp.faction === 'B' ? '#ff9a8a' : '#7fe6ff';
            ctx.save();
            ctx.beginPath(); ctx.arc(_rx, _ry, 2.6 * S, 0, Math.PI * 2);
            ctx.fillStyle = _col; ctx.fill();
            var _nm = Array.from(String(_pp.name || '玩家'));
            if (_nm.length > 5) _nm = _nm.slice(0, 5).join('') + '…';
            ctx.font = Math.round(8.5 * S) + 'px ' + FF; ctx.textAlign = 'left'; ctx.fillStyle = _col;
            ctx.fillText(_nm.join(''), _rx + 4 * S, _ry + 3 * S);
            ctx.restore();
          }
          ctx.restore();
        }
      }

      ctx.restore();

      /* 存快照：矩形就是上面闸门算出来的那一块（设备像素）。
         取不到就置空 —— 下一帧会被判定为"_due"，退回真画。 */
      try {
        this._radarSnap = ctx.getImageData(_px, _py, _pw, _pw);
        this._radarStamp = _now;
      } catch (e) {
        this._radarSnap = null;
      }
    },

    /* --------------------------------------------- 右下：武器与干扰弹 */
    _drawWeaponPanel(ctx, w, h, S, player) {
      const L = this.layout;
      const right = w - L.MR;
      const top = h - L.MB - 104 * S;

      ctx.save();
      ctx.textAlign = 'right';

      // —— 机炮热量
      const gun = CFG.player.gun;
      const heatRatio = player.heat / gun.maxHeat;
      const overheatReset = gun.overheatReset / gun.maxHeat;
      const overheat = player.overheated;
      const barW = L.CW * 0.92, barH = 8 * S;
      const heatColor = overheat ? C_RED : (heatRatio > 0.7 ? C_AMBER : C_GREEN);

      ctx.font = Math.round(13 * S) + 'px ' + FF;
      ctx.fillStyle = overheat ? C_RED : C_GREEN_DIM;
      if (overheat) ctx.globalAlpha = 0.6 + Math.abs(Math.sin(performance.now() * 0.014)) * 0.4;
      ctx.fillText('机炮 ' + (overheat ? '过热' : Math.round(heatRatio * 100) + '%'), right, top + 20 * S);
      ctx.globalAlpha = 1;

      ctx.fillStyle = 'rgba(20, 60, 34, 0.55)';
      ctx.fillRect(right - barW, top + 26 * S, barW, barH);
      ctx.fillStyle = heatColor;
      ctx.fillRect(right - barW, top + 26 * S, barW * U.clamp01(heatRatio), barH);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.45)';
      ctx.fillRect(right - barW + barW * overheatReset, top + 24 * S, 1.4 * S, barH + 4 * S);

      // —— 导弹：8 个弹位点
      const maxM = CFG.player.missile.count;
      ctx.font = Math.round(13 * S) + 'px ' + FF;
      ctx.fillStyle = C_GREEN_DIM;
      ctx.fillText('导弹 ' + player.missileCount + ' / ' + maxM, right, top + 56 * S);

      const pipR = 4.2 * S;
      for (let i = 0; i < maxM; i++) {
        const px = right - 4 * S - i * (pipR * 2.7);
        ctx.beginPath();
        ctx.arc(px, top + 70 * S, pipR, 0, Math.PI * 2);
        if (i < player.missileCount) {
          ctx.fillStyle = player.locked ? C_RED : C_GREEN;
          ctx.fill();
        } else {
          ctx.strokeStyle = 'rgba(126, 226, 152, 0.35)';
          ctx.lineWidth = 1.2 * S;
          ctx.stroke();
        }
      }

      /* 多目标锁定数（第 77 轮）：它比"还剩几发弹"更值得看 ——
         锁住几个就代表手里还握着几次必中机会。 */
      if ((player.lockCount || 0) > 1) {
        ctx.textAlign = 'right';
        ctx.font = '700 ' + Math.round(13 * S) + 'px ' + FF;
        ctx.fillStyle = player.locked ? C_RED : C_AMBER;
        ctx.fillText('锁定 ×' + player.lockCount, right, top + 90 * S);
        ctx.textAlign = 'left';
      }

      // —— 干扰弹：数量 + 释放在即的高亮
      const F = CFG.player.flare;
      const fr = player.flareCount / F.max;
      const flareHot = this._flareMark > 0;
      ctx.fillStyle = flareHot ? C_CYAN : (player.flareCount > 0 ? C_GREEN_DIM : C_RED);
      if (flareHot) ctx.globalAlpha = 0.6 + Math.abs(Math.sin(performance.now() * 0.02)) * 0.4;
      ctx.fillText('干扰弹 X  ' + player.flareCount + ' / ' + F.max, right, top + 98 * S);
      ctx.globalAlpha = 1;
      // 余量条
      ctx.fillStyle = 'rgba(20, 60, 34, 0.55)';
      ctx.fillRect(right - barW, top + 104 * S, barW, 5 * S);
      ctx.fillStyle = fr > 0.3 ? C_CYAN : C_AMBER;
      ctx.fillRect(right - barW, top + 104 * S, barW * U.clamp01(fr), 5 * S);

      // —— 视场（滚轮缩放）：只有放大时才显示，免得常态多一行噪声
      const Z = CFG.player.camera.zoom;
      const zi = player.zoomIndex || 0;
      if (zi > 0 && Z && Z.levels) {
        ctx.fillStyle = C_AMBER;
        ctx.font = '600 ' + Math.round(12 * S) + 'px ' + FF;
        ctx.fillText('视场 ' + Z.levels[zi].toFixed(2) + ' 倍  滚轮调档', right, top + 126 * S);
      }

      ctx.restore();
    },

    /* ------------------------------------------------ 穿云白幕 */
    /* 单独抽成方法：探针可以拿一块空 canvas 直接调它，量"中心 vs 边缘"的
       真实透明度 —— 从整屏截图里采样是不可靠的（中央还有 HUD 飞行参考
       那些亮线，会把读数带偏）。透明度常数只在这里出现一份。 */
    _drawCloudVeil(ctx, w, h, f) {
      const edge = 0.36 * f;
      const mid = 0.10 * f;
      const cx = w * 0.5, cy = h * 0.46;
      const g0 = Math.min(w, h) * 0.30;
      const g1 = Math.hypot(w, h) * 0.52;
      const grad = ctx.createRadialGradient(cx, cy, g0, cx, cy, g1);
      grad.addColorStop(0, 'rgba(214, 226, 236, ' + mid.toFixed(3) + ')');
      grad.addColorStop(0.62, 'rgba(214, 226, 236, ' + (edge * 0.72).toFixed(3) + ')');
      grad.addColorStop(1, 'rgba(214, 226, 236, ' + edge.toFixed(3) + ')');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);
    },

    /* ------------------------------------------------------ G 载荷视野
     *
     * 两套视觉，各自独立、可以同时存在（极端机动时先黑后红是真实现象，
     * 但这里两者互斥 —— 同一个瞬间 G 不可能又正又负）：
     *
     *   黑视（正 G，拉杆/盘旋）：四周向中心压黑，中心保留一块可见区
     *     —— 模拟血液被离心力压向下肢、视网膜供血不足的"隧道视野"。
     *     做法：径向渐变，画布中心**按强度反向收拢**。强度越高，
     *     透明区越小、边缘越黑，"视野像被从四周掐住"。
     *
     *   红视（负 G，推杆/倒飞）：四周泛红
     *     —— 模拟血液涌向头部、结膜充血。**中心也带一点红**，
     *     因为负 G 的redout是整个视野泛红而非只剩边缘（与黑视不同）。
     *
     * 【两条硬约束】
     *   ① 中心必须永远保持可读 —— blackMax 封在 0.62，HUD 符号与准星
     *      在任何过载下都读得清（"影响氛围但不影响体验"的落点）。
     *   ② 只动绘制、不动状态 —— 强度由 Player 算好传进来，
     *      这一层纯粹是"把数字画成画"。
     */
    _drawGVision(ctx, w, h, player) {
      const bv = player._blackV || 0;
      const rv = player._redV || 0;
      const dv = player._negDark || 0;
      if (bv < 0.004 && rv < 0.004 && dv < 0.002) return;

      const GC = CFG.player.gLoad;
      const cx = w * 0.5, cy = h * 0.46;

      ctx.save();

      /* ---- 黑视：隧道视野 ---- */
      if (bv > 0.004) {
        const k = U.clamp01(bv);
        const a = GC.blackMax * k;
        /* 透明区半径随强度收拢：满强度时只剩中心约 18% 的可见区。
           用对角线作基准，保证横竖屏观感一致。 */
        const R = Math.hypot(w, h) * 0.52;
        const inner = R * U.lerp(0.34, 0.16, k);
        const grd = ctx.createRadialGradient(cx, cy, inner, cx, cy, R);
        grd.addColorStop(0, 'rgba(0, 0, 0, 0)');
        grd.addColorStop(0.55, 'rgba(0, 0, 0, ' + (a * 0.42).toFixed(3) + ')');
        grd.addColorStop(1, 'rgba(0, 0, 0, ' + a.toFixed(3) + ')');
        ctx.fillStyle = grd;
        ctx.fillRect(0, 0, w, h);
      }

      /* ---- 红视：全视野泛红（四周更重）---- */
      if (rv > 0.004) {
        const k = U.clamp01(rv);
        const a = GC.redMax * k;
        const R = Math.hypot(w, h) * 0.52;
        const grd = ctx.createRadialGradient(cx, cy, 0, cx, cy, R);
        /* 中心也留一层薄红（区别于黑视的"中心全透"）——
           这正是负 G 与正 G 在视觉上最本质的差别。 */
        grd.addColorStop(0, 'rgba(168, 22, 26, ' + (a * 0.30).toFixed(3) + ')');
        grd.addColorStop(0.60, 'rgba(150, 18, 22, ' + (a * 0.62).toFixed(3) + ')');
        grd.addColorStop(1, 'rgba(126, 12, 16, ' + a.toFixed(3) + ')');
        ctx.fillStyle = grd;
        ctx.fillRect(0, 0, w, h);
      }

      /* ---- 负 G 持续惩罚：暗红 → 全黑 ----
         dv = 0 不画；0.5 时是半透的暗红；1 时 rgba(0,0,0,0.99) 整屏黑。
         底色跟着 dv 从暗红往纯黑压，这样"红 → 暗红 → 黑"是一条连续的色相变化，
         而不是"红盖一层、黑盖一层"两段跳。 */
      if (dv > 0.002) {
        /* 后段要**压到真黑**：dv=0.87 时 alpha 就到 1。
           线性 ×0.99 的话 dv 到 1 还剩 1% 透明，仪表会一直隐约可见 —— 
           "全黑"就不成立。底色用平方衰减，红调在中段就消失。 */
        const r = Math.round(130 * Math.pow(1 - dv, 1.7));
        const a = Math.min(1, dv * 1.15);
        ctx.fillStyle = 'rgba(' + r + ',0,0,' + a.toFixed(3) + ')';
        ctx.fillRect(0, 0, w, h);
      }

      ctx.restore();
    },

    /* ------------------------------------------------ 右下角实时帧率 */
    /* 每分钟都在变的读数不适合画进中央飞行参考，所以它只占右下角一小块：
       11px 字号、右对齐、带一层很薄的暗底衬（亮海面与白云上也要能读）。
       面板打开时武器读数占了同一个角，这里自动上移到它上方避让；
       触控模式下右下角的油门条/武器簇在 84px 以上，这一条正好落在
       下方的空白带里，不会压到任何按钮。 */
    _drawFps(ctx, w, h, S, game) {
      const L = this.layout;
      const MR = (L && L.MR) ? L.MR : 24 * S;
      const MB = (L && L.MB) ? L.MB : 24 * S;
      const x = w - Math.max(MR, 10);
      let y = h - Math.max(8, 7 * S);
      if (this.panels) y = h - MB - 104 * S - 10 * S;

      const fs = Math.max(10, Math.round(11 * S));
      const txt = Math.round(game.fps) + ' FPS';
      ctx.save();
      ctx.textAlign = 'right';
      ctx.font = fs + 'px ' + FF;
      const tw = ctx.measureText(txt).width;
      ctx.fillStyle = 'rgba(9, 13, 14, 0.36)';
      ctx.fillRect(x - tw - 5, y - fs - 1, tw + 10, fs + 6);
      ctx.fillStyle = C_GREEN_DIM;
      ctx.fillText(txt, x, y);
      ctx.restore();
    },

    /* ------------------------------------------------ 操纵杆位置指示 */
    /* 绘制方向永远跟随"实际杆量"（instruction 轴），因此与鼠标一致：
       杆式模式下鼠标后移 → 杆量 pitch>0 → 指示点向下（后拉）。 */
    _drawStick(ctx, h, S, player) {
      const L = this.layout;
      const R = L.stickR;
      const cx = L.radarCx;
      const cy = L.radarCy - L.radarR - R - 22 * S;

      ctx.save();
      ctx.textAlign = 'center';
      ctx.font = Math.round(11 * S) + 'px ' + FF;
      ctx.fillStyle = C_GREEN_DIM;
      ctx.fillText('操纵杆', cx, cy - R - 8 * S);

      ctx.beginPath();
      ctx.arc(cx, cy, R, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(4, 22, 12, 0.45)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(126, 226, 152, 0.32)';
      ctx.lineWidth = 1.2 * S;
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(cx - R, cy); ctx.lineTo(cx + R, cy);
      ctx.moveTo(cx, cy - R); ctx.lineTo(cx, cy + R);
      ctx.strokeStyle = 'rgba(126, 226, 152, 0.16)';
      ctx.stroke();

      /* 杆位点：pitch>0（拉升 / 杆式下鼠标后移）→ 指示点向下；
         roll>0（右滚 / 鼠标右移）→ 向右。 canvas 的 y 轴向下，所以这里
         是 "cy + pitch"，正好和"鼠标后移 = 点向后（下）"一致。 */
      const px = cx + player.input.roll * R * 0.82;
      const py = cy + player.input.pitch * R * 0.82;
      ctx.beginPath();
      ctx.arc(px, py, 5.5 * S, 0, Math.PI * 2);
      ctx.fillStyle = C_GREEN;
      ctx.shadowBlur = 0;
      ctx.shadowBlur = 6;
      ctx.fill();
      // 前后方向标记：让"前推/后拉"在静态时也读得出来
      ctx.shadowBlur = 0;
      ctx.fillStyle = 'rgba(126, 226, 152, 0.42)';
      ctx.font = Math.round(10 * S) + 'px ' + FF;
      ctx.fillText('前', cx, cy - R + 13 * S);
      ctx.fillText('后', cx, cy + R - 5 * S);
      ctx.restore();
    },

    /* ----------------------------------------------------------- 告警 */
    _drawWarnings(ctx, w, h, S, player, game) {
      const list = [];

      if (game.incomingMissiles.length > 0) {
        list.push({ p: 100, text: '导弹来袭', color: C_RED });
      }
      /* 说明：被锁定不再进这个列表 —— 它有自己的专属告警
         （_drawLockAlarm 的四角括号 + 屏幕上方文字），
         两边都写会让"被锁定"重复显示两次。 */
      /* 与音频共用一把"武装闩锁"（12-game._pullArmed，第 96 轮）：
         航母弹射起飞的爬升段两者一起豁免，音画不同步的割裂不会出现。 */
      if (game._pullArmed &&
          player.altitudeAGL !== undefined &&
          player.altitudeAGL < (CFG.hud.pullUpAgl || 220)) {
        list.push({ p: 90, text: '拉起', color: C_RED });
      }
      /* 失速**不再出文字告警**（按需求）：座舱仪表台上的「失速」灯、
         抖杆与失速蜂鸣仍然照旧 —— 只去掉画面中央那行"失速 推杆俯冲"。 */
      if (player.flareCount <= 0) {
        list.push({ p: 62, text: '干扰弹耗尽', color: C_AMBER });
      }
      if (player.overheated) {
        list.push({ p: 60, text: '机炮过热', color: C_AMBER });
      }
      if (player.missileCount <= 0) {
        list.push({ p: 55, text: '导弹耗尽', color: C_AMBER });
      }
      if (player.energy < 2) {
        list.push({ p: 50, text: '能量耗尽', color: C_AMBER });
      }
      if (player.pos.y > CFG.world.ceiling) {
        list.push({ p: 40, text: '已达升限', color: C_AMBER });
      }
      const r = Math.sqrt(player.pos.x * player.pos.x + player.pos.z * player.pos.z);
      if (r > CFG.world.softBoundary) {
        list.push({ p: 45, text: '立即返航', color: C_AMBER });
      }
      /* 【第 51 轮】对海模式不报"友机被击落"：那里有 30 架僚机在打，
         一句一报会直接把告警区刷成噪音（用户明确要求）。 */
      if (this._allyLossMark > 0 && game.theater !== 'sea') {
        list.push({ p: 70, text: '友机被击落', color: C_RED });
      }
      /* 波次横幅只属于对空模式：对海没有波次，否则开局就会挂一句"第 0 波已清空" */
      if (game.theater !== 'sea' && !(AC.Game && AC.Game._mpBattle) && game.state === 'playing' &&
          game.enemies.length === 0 && game.waveTimer > 1.2) {
        list.push({ p: 10, text: '第 ' + game.wave + ' 波已清空', color: C_GREEN });
      }

      if (!list.length) return;
      list.sort(function (a, b) { return b.p - a.p; });

      const blink = 0.55 + Math.abs(Math.sin(performance.now() * 0.007)) * 0.45;
      const n = Math.min(list.length, 3);

      ctx.save();
      ctx.textAlign = 'center';
      for (let i = 0; i < n; i++) {
        const item = list[i];
        const y = h * 0.30 + i * 32 * S;
        ctx.globalAlpha = item.p >= 80 ? blink : 0.85;
        ctx.fillStyle = item.color;
        ctx.font = '700 ' + Math.round(23 * S) + 'px ' + FF;
        ctx.shadowColor = item.color;
        ctx.shadowBlur = 8;
        ctx.fillText(item.text, w * 0.5, y);
      }
      ctx.restore();
    },

    /* --------------------------------------------- 顶部：航向带 + 战绩 */
    _drawTopBar(ctx, w, S, game, player) {
      const L = this.layout;
      const cx = w * 0.5;
      const yTop = L.MT - L.colPad * 0.5;
      const hBox = L.topBarH + L.colPad;
      const halfW = L.shotW * 0.5;

      ctx.save();

      /* ---- 航向带：以当前机头朝向为中心，每 10° 一格、每 30° 一个数字 ---- */
      const f = player.forward;
      let hdg = Math.atan2(f.x, -f.z) * DEG;
      if (hdg < 0) hdg += 360;

      const tapeY = yTop + 22 * S;
      const pxPerDeg = (halfW * 2 - 24 * S) / 60;      // 视野内显示 ±30°
      const clipX0 = cx - halfW + 8 * S, clipX1 = cx + halfW - 8 * S;

      ctx.save();
      ctx.beginPath();
      ctx.rect(clipX0, yTop, clipX1 - clipX0, hBox);
      ctx.clip();

      ctx.strokeStyle = 'rgba(126, 226, 152, 0.35)';
      ctx.fillStyle = C_GREEN_DIM;
      ctx.textAlign = 'center';
      ctx.lineWidth = 1.2 * S;
      ctx.font = Math.round(11 * S) + 'px ' + FF;

      const base = Math.round(hdg / 10) * 10;
      for (let d = base - 40; d <= base + 40; d += 10) {
        const a = ((d % 360) + 360) % 360;
        let diff = d - hdg;
        if (diff > 180) diff -= 360;
        if (diff < -180) diff += 360;
        const px = cx + diff * pxPerDeg;
        if (px < clipX0 - 20 || px > clipX1 + 20) continue;
        const major = (a % 30 === 0);
        ctx.beginPath();
        ctx.moveTo(px, tapeY);
        ctx.lineTo(px, tapeY - (major ? 9 * S : 5 * S));
        ctx.stroke();
        if (major) {
          const label = a === 0 ? '北' : (a === 90 ? '东' : (a === 180 ? '南' : (a === 270 ? '西' : String(a))));
          ctx.fillText(label, px, tapeY - 13 * S);
        }
      }
      ctx.restore();

      // 航向指针 + 数字
      ctx.fillStyle = C_GREEN;
      ctx.beginPath();
      ctx.moveTo(cx, tapeY + 3 * S);
      ctx.lineTo(cx - 6 * S, tapeY + 11 * S);
      ctx.lineTo(cx + 6 * S, tapeY + 11 * S);
      ctx.closePath();
      ctx.fill();

      ctx.textAlign = 'center';
      ctx.font = '700 ' + Math.round(15 * S) + 'px ' + FF;
      ctx.shadowColor = 'rgba(110,255,150,0.6)';
      ctx.shadowBlur = 5;
      ctx.fillText('航向 ' + U.pad(Math.round(hdg) % 360, 3) + '°', cx, yTop + hBox - 4 * S);
      ctx.shadowBlur = 0;

      /* ---- 战绩行 ---- */
      ctx.font = Math.round(12 * S) + 'px ' + FF;
      ctx.fillStyle = C_GREEN_DIM;
      const waveText = game.theater === 'sea'
        ? ('舰艇 ' + (AC.Sea ? AC.Sea.stats.enemySunk : 0) +
           '/' + (AC.Sea ? AC.Sea.stats.enemyTotal : 6))
        : (game.state === 'playing' && game.wave === 0
          ? '待命'
          : '第 ' + U.pad(Math.max(1, game.wave), 2) + ' 波');
      // 注意：这里只能显示 displayScore（向 score 收敛的滚动值）。
      // 旧版写成 score + displayScore —— 收敛后会显示成两倍得分。
      ctx.fillText(
        waveText +
        '   得分 ' + U.comma(game.displayScore) +
        '   击落 ' + game.kills +
        '   敌机 ' + game.waveRemaining + '/' + Math.max(game.waveTotal, game.waveRemaining) +
        '   友机 ' + (game.allies ? game.allies.length : 0),
        cx, yTop + hBox - 22 * S
      );
      ctx.restore();
    }
  };

  AC.HUD = HUD;

})(window.AC = window.AC || {});
