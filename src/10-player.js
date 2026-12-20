/* ============================================================================
 * 10-player.js —— 玩家：输入 / 简化飞行动力学 / 第一视角摄像机 / 武器
 *
 * 【飞行模型】街机化的"姿态驱动 + 速度惯性"，保留了真实空战的四个核心张力：
 *   1) 姿态即航向 —— 想转弯必须先滚转后拉杆，而不是直接横移；
 *   2) 速度矢量滞后于机头 —— 急转会侧滑，产生"甩出去"的重量感；
 *   3) 能量管理 —— 满杆转弯持续掉速，掉到失速区操纵效率骤降，
 *      加力虽能维持能量但消耗有限的能量条。于是"什么时候转弯"成为决策；
 *   4) 低速机动 —— 收油门掉到 140 m/s 附近时舵面增益最高、转弯诱导阻力
 *      因动压下降而变小，"收油门 → 拉杆掉头 → 再给油门"因此成立
 *      （低速掉头 180° ≈2.75s，高速要 3.42s，且掉速只有高速的 4 成）。
 *
 * 【失速】升力不足 = 飞机拉不住自己，重力占了上风。两个要点：
 *   · 低头力矩作用在**世界系**（机头朝世界下方转），不是机体轴 ——
 *     否则倒飞时方向会反，把机头推向世界上方（"倒飞拉杆改出拉不动"的根因）；
 *   · 操纵权限非对称：把机头往世界下方压（正飞推杆 / 倒飞拉杆）永远有效，
 *     而往世界上方拉（正飞拉杆 / 倒飞推杆）被压到 18%~10% —— 硬拉只会
 *     越拉越沉（失速拖越久压得越狠），唯一出路是俯冲换空速。
 *
 * 【摄像机】座舱内第一视角，带速度微振、G 力抖动与受击冲击；
 *   速度越快 FOV 越宽，强化高速冲刺的体感。
 * ========================================================================== */
(function (AC) {
  'use strict';

  /* 导弹"扣扳机 → 弹体出筒"的间隔（秒）。见 _tryLaunchMissile 的说明。 */
  const MSL_RAIL_DELAY = 0.36;

  const U = AC.U;
  const CFG = AC.CFG;
  const C = CFG.player.control;

  /* 归一化杆量的幂曲线映射，**端点固定**：
       curveMap(±1, p) 恒为 ±1，p=1 时恒等。
     这正是"降灵敏度但不砍机动"的关键 —— 抬指数只压中低行程，
     推到头仍然是满舵。触控摇杆与悬停回退两条**绝对位置**式操纵共用它。 */
  function curveMap(v, p) {
    const a = v < -1 ? -1 : (v > 1 ? 1 : v);
    if (!(p > 0) || p === 1) return a;
    const m = Math.abs(a);
    return (a < 0 ? -1 : 1) * Math.pow(m, p);
  }

  /* 预分配临时对象，杜绝每帧 new */
  const _v = new THREE.Vector3();
  const _v2 = new THREE.Vector3();
  const _q = new THREE.Quaternion();
  const _e = new THREE.Euler();
  const _eul = new THREE.Euler();   // C2 一键改出：姿态欧拉分解用
  const _v3 = new THREE.Vector3();  // 失速低头力矩：机头方向
  const _v4 = new THREE.Vector3();  // 失速低头力矩：世界下方
  const _v5 = new THREE.Vector3();  // 失速低头力矩：转轴（forward × down）
  const _q2 = new THREE.Quaternion();
  const REAR_Q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);
  /* 第 204 轮：后视不再单挂机尾替身。保留当前完整座舱模型，让镜头位于座椅上方一点，
     朝机尾看；既能看到座椅靠背/头枕，也能看到后机身与垂尾，避免大屏上只看到机尾横截面。 */
  const REAR_CAM_LOCAL = new THREE.Vector3(0, 1.72, -0.55);
  const REAR_PITCH = -0.18;
  /* 自由视角：头部转动用独立临时对象（_e / _q 在别处有重叠使用） */
  const _lookE = new THREE.Euler();
  const _lookQ = new THREE.Quaternion();

  function deadzone(v, dz) {
    const a = Math.abs(v);
    if (a <= dz) return 0;
    return Math.sign(v) * ((a - dz) / (1 - dz));
  }

  const Player = {

    /* ------------------------------------------------------------- 状态 */
    camera: null,
    scene: null,
    cockpit: null,

    pos: new THREE.Vector3(0, 1750, 0),
    /* 便捷只读别名：敌机 AI / 弹道制导按 player.x/y/z 读取位置。
       位置真源是 pos(Vector3)，这里做转发，避免调用方取到 undefined。 */
    get x() { return this.pos.x; },
    get y() { return this.pos.y; },
    get z() { return this.pos.z; },
    quat: new THREE.Quaternion(),
    velDir: new THREE.Vector3(0, 0, -1),
    forward: new THREE.Vector3(0, 0, -1),
    right: new THREE.Vector3(1, 0, 0),
    up: new THREE.Vector3(0, 1, 0),

    speed: 220,
    throttle: 0.68,
    sinkRate: 0,
    burnUp: new THREE.Vector3(0, 0, -1),   // 后向（尾焰方向）

    health: CFG.player.maxHealth,
    alive: true,
    deathTimer: 0,
    /* 【本轮·夜间作战】航行灯 / 防撞灯总开关。开局默认开（用户要求）。
       夜间关灯会被 09-enemy 的 _visAt 读到 —— 那是"被发现概率"的唯一判据。 */
    lightsOn: true,

    energy: CFG.player.energy.max,
    energyRegenDelay: 0,
    burnerLockout: 0,
    burnerActive: false,

    heat: 0,
    overheated: false,
    gunTimer: 0,

    missileCount: CFG.player.missile.count,
    missileCooldown: 0,
    _mslArm: null,          // 离架流程：{ t }，倒计时结束才生成弹体（见 _tryLaunchMissile）

    flareCount: CFG.player.flare.max,
    flareTimer: 0,          // 连发节奏累加器（累加式，避免被帧长量化）
    flareEmptyToast: 0,

    lockTarget: null,
    lockProgress: 0,
    locked: false,
    /* ---- 多目标锁定（第 77 轮）----
       lockReg: Map<敌机, {prog, locked, ang, dist}> —— **每架敌机自己一份进度**；
       lockList: 已锁满的目标（按离准星近排序），Z 键沿这张表循环；
       lockCount: 上面那张表的长度，HUD 用它显示 ×N。 */
    lockReg: null,
    lockList: null,
    lockCount: 0,
    _lockSwitch: false,

    /* ---- 机炮自动锁定（gun lock）----
       与导弹锁定是**两套完全独立的系统**：各自的锥角、各自的判定、各自的目标。
       导弹用 14° 锥（只看"能不能制导"），机炮用 5.5° 锥（HUD 上那个圆圈），
       所以两者完全可以锁在不同的敌机上。
       gunAim 是解算出的提前量方向 —— 开火时子弹沿它飞，但**扳机仍在玩家手里**。 */
    gunTarget: null,
    gunLocked: false,
    gunAim: new THREE.Vector3(0, 0, -1),
    gunLeadTime: 0,

    angularActivity: 0,
    slipAngle: 0,
    /* ---- 气动层状态（P0/P1）----
       aoa      迎角（弧度，正 = 速度在机头下方）
       slipBeta 带符号侧滑角（弧度，正 = 速度偏在机体右侧）
       aeroStall 迎角失速标志（HUD 失速灯 / 抖杆读它）
       nCmd     当前升力指令（G），调试与探针用 */
    aoa: 0,
    slipBeta: 0,
    aeroStall: false,
    nCmd: 1,
    shake: 0,
    /* 【第 50 轮】弹射高频抖振（0..1）。由 18-sea._playerLaunchStep 在
       弹射行程里写、离舰后用 0.22 s 时间常数衰减 —— 与 shake（低频受击
       冲击）是**两条独立通道**，互不覆盖。 */
    catShake: 0,
    gLoad: 1,

    /* ---- G 载荷（真实口径）----
       _gRead  平滑后的带符号 G 读数（仪表盘显示用）
       _blackV 黑视强度 0~1（正 G）
       _redV   红视强度 0~1（负 G） */
    _gRead: 1,
    _blackV: 0,
    _redV: 0,

    /* 呼吸回血：最后一次被打中之后的"不可回血"倒计时 */
    regenTimer: 0,

    /* 输入 */
    input: {
      pitch: 0, roll: 0, yaw: 0,
      throttleUp: false, throttleDown: false,
      throttleZero: false, throttleFull: false,
      burner: false, fire: false, missileFire: false,
      rearView: false, centerStick: false, flare: false
    },
    keys: Object.create(null),
    stickX: 0, stickY: 0,

    /* ---- 自由视角（转头）----
       lookOn   = 模式开关（F 键 / 触屏「自由视角」切换）
       lookYaw  = 头部偏航，+ 向左（绕 +Y 逆时针）
       lookPitch= 头部俯仰，+ 抬头
       两者都是**相对机体**的偏移，叠在机体姿态之上；
       退出模式后由 _applyLook 平滑归零，不会"甩头"。 */
    lookOn: false,
    lookYaw: 0,
    lookPitch: 0,
    autoLevelT: 0,          // C2 一键改出：剩余自动配平时间 s（>0 时接管俯仰/滚转）
    autoLevelCdT: 0,        // 一键改出冷却
    stallDepth: 0,          // 失速深度 0→1：失速拖越久越深（操纵更软、抖振更强）
    _stallT: 0,             // 失速抖振的相位累加器
    turnHold: 0,            // 连续满杆计时 0→1：短时掉头宽恕、持续盘旋惩罚满额
    pointerLocked: false,

    _fovBase: CFG.player.camera.fov,
    _fovCur: CFG.player.camera.fov,
    _camOffset: new THREE.Vector3(),
    _shakeT: 0,
    _catT: 0,            // 弹射抖振的独立相位（不受 shake 阻尼影响）

    /* 滚轮缩放：当前档位索引 + 累积滚轮量 */
    zoomIndex: 0,
    _wheelAccum: 0,
    /* 导弹锁定的候选表（对海模式 = 敌机 + 舰艇）。复用同一个数组，每帧重填 */
    _lockList: [],
    /* ---- 对海：航母弹射期间的两把锁 ----
       launchLock  为真时**不跑飞行积分**（位置由 18-sea 的弹射轨道驱动），
                   但相机/座舱照常更新。
       camOverride 是相机后置钩子：等弹射位、看的还是第三人称航母机位。 */
    launchLock: false,
    camOverride: null,

    /* ------------------------------------------------------------ init */
    init(scene, camera, cockpit) {
      this.scene = scene;
      this.camera = camera;
      this.cockpit = cockpit;

      this._camOffset.fromArray(CFG.player.camera.offset);
      this.forward.set(0, 0, -1).applyQuaternion(this.quat);
      this.right.set(1, 0, 0).applyQuaternion(this.quat);
      this.up.set(0, 1, 0).applyQuaternion(this.quat);
      this.velDir.copy(this.forward);
      this.burnUp.copy(this.forward).negate();

      this.reset();
      return this;
    },

    reset() {
      /* 第 99 轮：机炮是连续循环音，复位时必须显式停掉（否则重生后还在响） */
      if (AC.Audio && AC.Audio.gunStop) AC.Audio.gunStop(0.03);
      this.pos.set(U.rand(-260, 260), 1750, U.rand(-260, 260));
      // 初始机头朝向地图中心方向，略带上仰
      const ang = Math.atan2(-this.pos.x, -this.pos.z);
      _e.set(0.03, ang, 0);
      this.quat.setFromEuler(_e);

      this.forward.set(0, 0, -1).applyQuaternion(this.quat);
      this.right.set(1, 0, 0).applyQuaternion(this.quat);
      this.up.set(0, 1, 0).applyQuaternion(this.quat);
      this.velDir.copy(this.forward);

      this.speed = 230;
      this.throttle = 0.68;
      this.sinkRate = 0;
      this.stallDepth = 0;
      this._stallT = 0;
      this.turnHold = 0;
      this.health = CFG.player.maxHealth;
      this.alive = true;
      this.deathTimer = 0;
      this.energy = CFG.player.energy.max;
      this.energyRegenDelay = 0;
      this.burnerLockout = 0;
      this.burnerActive = false;
      this.heat = 0;
      this.overheated = false;
      this.gunTimer = 0;
      this.missileCount = CFG.player.missile.count;
      this.missileCooldown = 0;
      this._mslArm = null;
      this.flareCount = CFG.player.flare.max;
      this.flareTimer = 0;
      this.flareEmptyToast = 0;
      this.regenTimer = 0;
      this.zoomIndex = 0;              // 每局回到正常视场（避免上一局的放大带进来）
      this._wheelAccum = 0;
      this._fovCur = this._fovBase;
      this.lockTarget = null;
      this.lockProgress = 0;
      this.locked = false;
      this.lockReg = null;
      this.lockList = null;
      this.lockCount = 0;
      this._lockSwitch = false;
      this.gunTarget = null;
      this.gunLocked = false;
      this.gunAim.set(0, 0, -1);
      this.gunLeadTime = 0;
      this.angularActivity = 0;
      this.aoa = 0;
      this.slipBeta = 0;
      this.aeroStall = false;
      this.nCmd = 1;
      this.shake = 0;
      this.gLoad = 1;
      /* G 载荷三态复位：新一局从"平飞 1G、无黑红视"开始，
         否则上一局坠毁瞬间的高 G 会把开场画面压黑。 */
      this._gRead = 1;
      this._negT = 0;           // 负 G 持续计时（秒）
      this._negDark = 0;        // 负 G 暗化强度 0~1
      this._blackV = 0;
      this._redV = 0;
      this.stickX = 0; this.stickY = 0;
      /* 自由视角复位：重生/新局必须把视线摆正 —— 否则上一局转着头，
         新一局一睁眼就是侧后方，玩家会以为画面坏了。 */
      this.lookOn = false;
      this.lookYaw = 0;
      this.lookPitch = 0;
      this._lookLastX = null;
      for (const k in this.input) {
        this.input[k] = typeof this.input[k] === 'boolean' ? false : 0;
      }
      if (this.cockpit) {
        this.cockpit.group.visible = true;
        if (this.cockpit.tail) this.cockpit.tail.visible = false;
      }
    },

    /* ========================================================== 输入 */
    bindInput(canvas) {
      const self = this;
      this.canvas = canvas;

      /* ---- 指针锁定 ---- */
      // 注意：现代 Chrome 的 requestPointerLock() 返回 Promise，失败时是
      // 「Promise 拒绝」而不是同步抛错 —— 仅用 try/catch 包不住它，会变成
      // 未处理的运行期错误（file:// 或窗口未聚焦时必然触发）。
      // 这里统一吞掉：反正还有 hover 回退操纵，功能不受影响。
      this.requestLock = function () {
        if (!canvas.requestPointerLock) return;
        try {
          const pr = canvas.requestPointerLock();
          if (pr && typeof pr.catch === 'function') pr.catch(function () {});
        } catch (e) { /* 老实现同步抛错，一并忽略 */ }
      };

      canvas.addEventListener('mousedown', function (e) {
        if (AC.Touch && AC.Touch.isActive()) return;   // 触控模式：不请求指针锁定
        if (AC.MP && AC.MP.Battle && AC.MP.Battle.isInputBlocked && AC.MP.Battle.isInputBlocked()) return;
        if (e.button === 0 && !self.pointerLocked && AC.Game && AC.Game.state === 'playing') {
          self.requestLock();
        }
      });

      document.addEventListener('pointerlockchange', function () {
        self.pointerLocked = (document.pointerLockElement === canvas);
        if (AC.Game) AC.Game.onPointerLockChange(self.pointerLocked);
      });
      document.addEventListener('pointerlockerror', function () {
        self.pointerLocked = false;
      });

      /* ---- 鼠标：虚拟操纵杆 ----
         锁定成功 → 相对位移累积 + 自动回中（更接近真实驾驶杆的手感）
         锁定失败 → 回退为「画布内绝对位置」指针式操纵，保证鼠标始终可用 */
      document.addEventListener('mousemove', function (e) {
        if (AC.Touch && AC.Touch.isActive()) return;   // 触控模式：摇杆由 15-touch.js 接管
        if (AC.Game && AC.Game.state !== 'playing') return;
        if (AC.MP && AC.MP.Battle && AC.MP.Battle.isInputBlocked && AC.MP.Battle.isInputBlocked()) return;

        /* ---- 自由视角：鼠标改为转头 ----
           杆量必须同时归零 —— 否则"一边转头一边满舵盘旋"，
           飞行员以为自己在看仪表，飞机却在打转。
           未锁定指针时没有 movementX（那是锁定态专有的），
           用与上一次事件的差分代替；绝对位置在这里没有意义。 */
        if (self.lookOn) {
          self.stickX = 0; self.stickY = 0;
          const L = CFG.player.camera.look || {};
          let dx = 0, dy = 0;
          if (self.pointerLocked) {
            dx = e.movementX || 0; dy = e.movementY || 0;
          } else {
            if (self._lookLastX === undefined || self._lookLastX === null) {
              self._lookLastX = e.clientX; self._lookLastY = e.clientY;
              return;
            }
            dx = e.clientX - self._lookLastX;
            dy = e.clientY - self._lookLastY;
            self._lookLastX = e.clientX; self._lookLastY = e.clientY;
          }
          self.lookDelta(dx, dy, L.sensKbm);
          return;
        }
        self._lookLastX = null;

        if (self.pointerLocked) {
          const s = C.mouseSens;
          self.stickX = U.clamp(self.stickX + e.movementX * s, -1, 1);
          self.stickY = U.clamp(self.stickY + e.movementY * s, -1, 1);
          return;
        }

        const r = canvas.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) return;
        if (e.clientX < r.left || e.clientX > r.right ||
            e.clientY < r.top || e.clientY > r.bottom) {
          self.stickX = 0; self.stickY = 0;      // 指针离开画面即回中，避免"甩出去一直转"
          return;
        }
        /* ---- 悬停回退路径 ----
           指针锁定拿不到时走这里（file://、窗口未聚焦，或容器 iframe 没给
           allow="pointer-lock"），现实中相当常见。

           【修】这一段过去**完全不读 mouseSens** —— 设置里的灵敏度滑块在
           这条路径上是个死开关（探针实测 40%/100%/180% 杆量全等 0.1471）。
           现在把灵敏度折进**曲线指数**：
               p > 1 → 中心更钝（更不灵敏）    p < 1 → 中心更灵
           而 ±1（画面边缘）永远映射到满舵 —— 任何设置下机动能力都不缩水。
           这是"绝对位置"式操纵唯一能同时做到"降灵敏又不砍满舵"的办法
           （直接缩幅值的话，玩家推到屏幕边也只有半个舵）。

           放大视场的衰减不在这里做 —— 它统一放在 _readInput 的死区之后，
           三种操纵方式共用一条路径，见 Player.zoomSensGain()。 */
        const sensK = C.mouseSensBase > 0 ? (C.mouseSens / C.mouseSensBase) : 1;
        const p = (sensK > 1e-6 ? 1 / sensK : 1);
        const range = C.hoverSteerRange;
        self.stickX = curveMap((e.clientX - (r.left + r.width * 0.5)) / (r.width * range), p);
        self.stickY = curveMap((e.clientY - (r.top + r.height * 0.5)) / (r.height * range), p);
      });

      document.addEventListener('mousedown', function (e) {
        if (AC.Touch && AC.Touch.isActive()) return;   // 触控模式：开火由触控按钮接管
        if (AC.Game && AC.Game.state !== 'playing') return;
        if (AC.MP && AC.MP.Battle && AC.MP.Battle.isInputBlocked && AC.MP.Battle.isInputBlocked()) return;
        /* 第 177 轮：自由视角下左键用于点击座舱屏幕/按钮，不再开火；锁定时从准星中心拾取。 */
        if (self.lookOn) {
          if (e.button === 0 && AC.Cockpit) {
            var handled = false;
            if (self.pointerLocked && AC.Cockpit.clickScreenCenter) handled = AC.Cockpit.clickScreenCenter();
            else if (AC.Cockpit.clickAt) handled = AC.Cockpit.clickAt(e.clientX, e.clientY);
            if (handled) e.preventDefault();
          }
          return;
        }
        if (e.button === 0) self.input.fire = true;
        if (e.button === 2) self.input.missileFire = true;
        /* 【第 109 轮】中键：给当前锁定目标打"吊舱标记"（最高优先级）。
           对空白处按 / 再按一次同一个目标 = 取消标记。
           必须 preventDefault：否则浏览器会进入中键自动滚动。 */
        if (e.button === 1) {
          e.preventDefault();
          if (AC.Cockpit && AC.Cockpit.podMark) AC.Cockpit.podMark();
        }
      });
      document.addEventListener('mouseup', function (e) {
        if (AC.Touch && AC.Touch.isActive()) return;
        if (e.button === 0) self.input.fire = false;
      });
      document.addEventListener('contextmenu', function (e) { e.preventDefault(); });

      /* ---- 键盘 ----
         注意 KeyI 的语义：反转的是"鼠标纵向 → 俯仰"的映射，
         键盘方向键/上下仍然固定为上=拉升（符合键位直觉）。 */
      document.addEventListener('keydown', function (e) {
        const code = e.code;
        if (AC.MP && AC.MP.Battle && AC.MP.Battle.isInputBlocked && AC.MP.Battle.isInputBlocked()) return;
        self.keys[code] = true;

        if (code === 'ShiftLeft' || code === 'ShiftRight') self.input.burner = true;
        if (code === 'Space') { self.input.fire = true; e.preventDefault(); }
        /* C：开关航行灯。原来的"摇杆回中"保留 —— 它对触控没有副作用，
           键鼠下 stickX/stickY 本来恒为 0。e.repeat 要挡住，不然按住就变成
           每秒几十次的开关。 */
        if (code === 'KeyC') {
          self.stickX = 0; self.stickY = 0;
          if (!e.repeat) self.toggleLights();
        }
        if (code === 'KeyV') self.input.rearView = true;
        /* F：自由视角开关（键盘侧的触屏「自由视角」等价物）。
           e.repeat 必须挡：按住会以键盘重复率每秒开关十几次。 */
        if (code === 'KeyF' && !e.repeat) self.toggleFreeLook();
        /* ---- 指挥：主键盘区 1-4 ----
           1 集火 / 2 掩护 / 3 自由 / 4 撤离。
           ⚠ 用 Digit1~4（物理键位），不用 KeyCode 数字 —— 后者在小键盘
           和小语种键盘上不一定是同一个键。e.repeat 必须挡，否则按住会
           每秒重下一遍指令（每次都重置 TTL）。 */
        if (!e.repeat && code.indexOf('Digit') === 0 && AC.Game && AC.Game.setSquadOrder && !(AC.MP && AC.MP.Battle && AC.MP.Battle.isActive && AC.MP.Battle.isActive())) {   /* 第 141 轮：联机模式禁用僚机指令 1-4 */
          const n = code.slice(5);
          if (n === '1') AC.Game.setSquadOrder('focus');
          else if (n === '2') AC.Game.setSquadOrder('cover');
          else if (n === '3') AC.Game.setSquadOrder('free');
          else if (n === '4') AC.Game.setSquadOrder('break');
        }
        if (code === 'KeyM') AC.Audio.toggleMute();
        if (code === 'KeyI') self.toggleInvertY();
        /* 干扰弹：**按住持续释放**（10 发/秒），松开即停。
           真正的发射节奏在 updateWeapons 里按 dt 累加，
           这里只维护"扳机是否按下"这一个布尔量 ——
           若在 keydown 里直接放（会带 e.repeat），射速就变成"键盘重复率"，
           既和 60fps 无关，也和配置无关。 */
        if (code === 'KeyX') self.input.flare = true;
        /* Z：在已锁定的目标之间循环（触屏上对应"短按雷达按钮"） */
        if (!e.repeat && code === 'KeyZ') self.requestLockSwitch();

        /* R：雷达量程三档循环（1 点 = 4.2 km 最广 → 3 点 = 1.05 km 最放大）。
           ⚠ 只在"正在飞"时生效：12-game 的 onKeyDown 用 R 做"任务结束 /
           暂停后重开"，不加这个守卫就会按一次既切雷达又重开一局。 */
        if (!e.repeat && code === 'KeyR') {
          const gg = AC.Game;
          if ((!gg || gg.state === 'playing') && AC.Radar) AC.Radar.cycle();
        }

        // 全局按键交给 Game 处理（暂停 / 重开）
        if (AC.Game) AC.Game.onKeyDown(code, e);
      });

      document.addEventListener('keyup', function (e) {
        const code = e.code;
        self.keys[code] = false;
        if (code === 'ShiftLeft' || code === 'ShiftRight') self.input.burner = false;
        if (code === 'Space') self.input.fire = false;
        if (code === 'KeyV') self.input.rearView = false;
        if (code === 'KeyX') self.input.flare = false;
      });

      /* ---- 滚轮缩放 ----
         用"累积量过阈值才切档"而不是"一格一档"：
         触摸板 / 高精度滚轮的 deltaY 是连续的小值，按格处理会瞬间切到最大档。
         阈值同时充当"防误触"——瞄准时手抖滚一点点不会改变视场。 */
      canvas.addEventListener('wheel', function (e) {
        if (AC.Touch && AC.Touch.isActive()) return;   // 触控模式：不做视场缩放
        if (AC.Game && AC.Game.state !== 'playing') return;
        if (AC.MP && AC.MP.Battle && AC.MP.Battle.isInputBlocked && AC.MP.Battle.isInputBlocked()) return;
        e.preventDefault();
        self._wheelAccum -= e.deltaY;            // 上滚（deltaY<0）= 画面拉近
        const th = CFG.player.camera.zoom.stepThreshold;
        if (self._wheelAccum >= th) {
          self._wheelAccum = 0;
          self.stepZoom(1);
        } else if (self._wheelAccum <= -th) {
          self._wheelAccum = 0;
          self.stepZoom(-1);
        }
      }, { passive: false });

      // 失焦时清空输入，避免"按键卡住"导致飞机失控
      window.addEventListener('blur', function () {
        self.keys = Object.create(null);
        self.input.fire = false;
        self.input.burner = false;
        self.input.throttleUp = false;
        self.input.throttleDown = false;
        self.input.rearView = false;
        self.input.flare = false;
      });
    },

    /* ---- 放大视场时的灵敏度折扣 ----
       倍率 k 越高，同样的手部位移在屏幕上被放大得越多，越难压住准星。
       所以操纵权限按倍率的幂次衰减：zin = k^(−sensFalloff)，
       由 _readInput 在死区之后统一乘到杆量上 —— 键鼠（指针锁定 /
       悬停回退）与触控摇杆三种方式共用，不会各调各的。

       单独做成方法是为了让探针与设置面板都能读到同一个值。 */
    zoomSensGain() {
      const Z = CFG.player.camera.zoom;
      if (!Z || !Z.levels || !Z.sensFalloff) return 1;
      const k = Z.levels[this.zoomIndex] || 1;
      return k <= 1 ? 1 : Math.pow(k, -Z.sensFalloff);
    },

    /* ============================================== 自由视角（转头） */
    /* 开关。两种输入共用这里（F 键 / 触屏「自由视角」），状态只有这一份。 */
    toggleFreeLook() {
      this.lookOn = !this.lookOn;
      if (this.lookOn && this.input) this.input.fire = false;
      if (AC.Audio) AC.Audio.uiClick();
      /* 【第 109 轮】开关自由视角不再弹提示：F 键 / 触屏键本身就是明确的
         开关动作，再弹一条"自由视角 开/关"只是在屏幕上多盖一块东西。 */
      return this.lookOn;
    },

    /* 当前"偏出正前方"的角度（弧度，取偏航/俯仰的较大者）。
       HUD 用它判断该不该整层隐藏；探针也用它断言限位。 */
    lookAway() {
      const y = Math.abs(this.lookYaw || 0), p = Math.abs(this.lookPitch || 0);
      return y > p ? y : p;
    },

    /* 增量转动（鼠标 movementX/Y、手指滑动都走这里）。
       dx/dy 单位是像素，sens 由调用方按输入设备给。
       ⚠ 符号：yaw 绕 +Y 逆时针为正，所以"鼠标向右"要减 yaw；
          pitch 绕 +X 正角 = 抬头，所以"鼠标向下"要减 pitch。 */
    lookDelta(dx, dy, sens) {
      if (!this.lookOn) return;
      const L = CFG.player.camera.look || {};
      const k = sens || L.sensKbm || 0.0026;
      /* 放大时等比减小：1.72× 下同样的手部位移会被放大 1.72 倍 */
      const Z = CFG.player.camera.zoom;
      const zk = (Z && Z.levels && Z.levels[this.zoomIndex]) || 1;
      const s = k / (zk > 1 ? zk : 1);

      const yawMax = L.yawMax || 2.62;
      this.lookYaw = U.clamp(this.lookYaw - dx * s, -yawMax, yawMax);
      this.lookPitch = U.clamp(this.lookPitch - dy * s,
        L.pitchDown === undefined ? -1.15 : L.pitchDown,
        L.pitchUp === undefined ? 0.94 : L.pitchUp);
    },

    /* 每帧把头部偏移乘到相机上。
       没有偏移就完全不动（连一次乘法都不做）—— 正常飞行零成本。 */
    _applyLook(dt) {
      const L = CFG.player.camera.look || {};
      if (!this.lookOn) {
        /* 退出后平滑归零：硬切会让画面"啪"地跳回正前方 */
        const tau = L.tau || 0.12;
        if (Math.abs(this.lookYaw) > 1e-4 || Math.abs(this.lookPitch) > 1e-4) {
          const y = U.dampTau(this.lookYaw, 0, tau, dt);
          const p = U.dampTau(this.lookPitch, 0, tau, dt);
          this.lookYaw = isFinite(y) ? y : 0;
          this.lookPitch = isFinite(p) ? p : 0;
          if (Math.abs(this.lookYaw) < 1e-3) this.lookYaw = 0;
          if (Math.abs(this.lookPitch) < 1e-3) this.lookPitch = 0;
        } else {
          return;
        }
      }
      if (!this.lookYaw && !this.lookPitch) return;
      if (!this.camera) return;
      /* YXZ + 不带滚转：转头时地平线保持水平，读仪表不会被机体倾角带歪 */
      _lookE.set(this.lookPitch, this.lookYaw, 0, 'YXZ');
      _lookQ.setFromEuler(_lookE);
      this.camera.quaternion.multiply(_lookQ);
    },

    /* 滚轮缩放：切一档视场倍率。
       向外滚（zoom out）到 1 倍即到底，不会拉到比正常视场更广 ——
       "缩小视角"在座舱视角里没有意义，只有放大能帮上瞄准。 */
    stepZoom(dir) {
      const Z = CFG.player.camera.zoom;
      const next = U.clamp(this.zoomIndex + dir, 0, Z.levels.length - 1);
      if (next === this.zoomIndex) return false;
      this.zoomIndex = next;
      if (AC.Audio) AC.Audio.uiClick();
      /* 【第 109 轮】视场切换不再弹提示：放大倍率直接看得见（画面变窄），
         弹一条文字反而挡住视野中心。 */
      return true;
    },

    /* 操纵杆纵向方向切换（游戏内按 I）
       true  = 杆式：前推俯冲 / 后移拉升（默认）
       false = 直连式：前推拉升 / 后移俯冲 */
    toggleInvertY() {
      C.mouseInvertY = !C.mouseInvertY;
      if (AC.Audio) AC.Audio.uiClick();
      if (AC.Game && AC.Game.toast) {
        AC.Game.toast(
          C.mouseInvertY ? '操纵杆：杆式' : '操纵杆：直连式',
          C.mouseInvertY ? '鼠标前推俯冲 后移拉升' : '鼠标前推拉升 后移俯冲',
          1700, 'info'
        );
      }
      return C.mouseInvertY;
    },

    /* 直接设定俯仰方向（大厅设置面板用，不带点击音与提示） */
    setInvertY(v) {
      C.mouseInvertY = !!v;
      return C.mouseInvertY;
    },

    /* 释放一发干扰弹。数量有限（220 发），每波结束补满。
       向后下方弹射：诱饵要落在机尾后方，才可能骗走尾追的导弹。 */
    releaseFlare() {
      if (!this.alive) return false;
      if (!this._ejectFlare() && AC.Game && AC.Game.toast) {
        AC.Game.toast('干扰弹已耗尽', '', 900, 'warn');
      }
      return true;
    },

    /* 实际弹出一发（不做节流，节流在 updateFlares 里按射速做）
       【第 76 轮】`delay` = 这一发相对"现在"的播放延迟（秒）。
       同一帧内补发的第 2、3 发要靠它错开 —— 否则音效会在同一时刻起振，
       既听不出"连发"，也会被音频侧的判重丢掉。 */
    _ejectFlare(delay) {
      if (this.flareCount <= 0) return false;
      const F = CFG.player.flare;
      /* 【本轮·双发】一次投放 = 两枚：机尾**右下方 + 左下方**同时打出。
         现实里的诱饵弹是成对/成串撒出的，单发偏在一侧既不像，
         也容易被一枚导弹"一次骗走全部"。
         ⚠ 库存按 2 扣、**总数不变** ⇒ 可投放次数减半 —— 这是用户要的
           平衡调整，不要为了"看起来多"去改总数。剩余 1 发时只投一枚。 */
      const k = Math.min(2, this.flareCount);
      this.flareCount -= k;

      /* ---- 【第 106 轮·全机体坐标】发射点与弹射速度都必须走**机体三轴** ----
         旧版只取 right 的**水平分量**（rx/rz）做左右分离，并且“向下”用的是
         世界 −Y。于是机体一横滚 90°，右向量变成竖直、水平分量归零：
         两枚诱饵缩到同一点、下抛方向变成横向 —— 看起来就是“从水平后方
         冒出来”，而不是从机腹两侧弹出去。
         现在全部改用 forward / right / up 的完整三维分量：
           · 发射点：机尾喷口平面左右各 1.25 m、机腹下方 0.55 m；
           · 速度：载机速度 × 0.92 ＋ 机体系“向后 ejectBack + 侧向 13 +
             向下 ejectDown”的弹射分量。两者是**相加**的，所以横滚、倒飞时
             诱饵依然从机腹两侧出舱，而不是沿世界水平方向往后飘。 */
      const fX = this.forward.x, fY = this.forward.y, fZ = this.forward.z;
      const rX = this.right ? this.right.x : 1;
      const rY = this.right ? this.right.y : 0;
      const rZ = this.right ? this.right.z : 0;
      const uX = this.up ? this.up.x : 0;
      const uY = this.up ? this.up.y : 1;
      const uZ = this.up ? this.up.z : 0;
      const EA = F.ejectAccel || {};
      const INH = F.inherit == null ? 0.98 : F.inherit;
      const SIDE_INIT = F.ejectSideSpeed == null ? 24 : F.ejectSideSpeed;
      /* 第 190 轮：双弹从机腹下方同一个确定点投放，不再从左右翼根分别生成；
         初速左右分开由弹射加速度/速度完成，发射点始终在机腹下方，避免穿过机翼。 */
      const TAIL = 2.0;       // 机体中心向后 2m 的机腹位置
      const DROP = 1.8;       // 机腹下方 1.8m，保证出舱就在机腹之下
      for (let i = 0; i < k; i++) {
        /* i=0 → 右下（+右向量）；i=1 → 左下（−右向量） */
        const s = i === 0 ? 1 : -1;
        AC.Projectiles.releaseFlare({
          side: 'blue',
          x: this.pos.x - fX * TAIL - uX * DROP,
          y: this.pos.y - fY * TAIL - uY * DROP,
          z: this.pos.z - fZ * TAIL - uZ * DROP,
          /* 【第 93 轮】惯性继承 0.22 → **0.90**。
             旧版只继承 22% 的机体速度，干扰弹一出舱就"停在空中"，
             完全不跟随飞机 —— 违反惯性。真实投放的诱饵离开挂架后，
             初速几乎等于载机速度（只多一个向后的弹射分量），之后才被
             空气阻力拖慢。这里保留 10% 的损失来体现"出舱即开始减速"。 */
          vx: this.vx * INH - fX * F.ejectBack + rX * SIDE_INIT * s - uX * F.ejectDown +
            U.rand(-1, 1) * F.ejectSide,
          vy: this.vy * INH - fY * F.ejectBack + rY * SIDE_INIT * s - uY * F.ejectDown +
            U.rand(-0.4, 0.4) * F.ejectSide,
          vz: this.vz * INH - fZ * F.ejectBack + rZ * SIDE_INIT * s - uZ * F.ejectDown +
            U.rand(-1, 1) * F.ejectSide,
          /* 出舱后短时喷射：向后 + 外侧 + 向下，发射瞬间机体系固定方向 */
          ax: -fX * (EA.back || 0) + rX * (EA.side || 0) * s - uX * (EA.down || 0),
          ay: -fY * (EA.back || 0) + rY * (EA.side || 0) * s - uY * (EA.down || 0),
          az: -fZ * (EA.back || 0) + rZ * (EA.side || 0) * s - uZ * (EA.down || 0),
          scale: 7
        });
      }
      AC.Audio.flareRelease(0, delay);
      return true;
    },

    /* 同帧补发时每发之间的播放间隔（秒）。32 ms 约等于连发节奏里
       "两发之间还能听出是两次投放"的最短距离；比它更密就会糊成一记。 */
    FLARE_SFX_STAGGER: 0.032,

    /* ---- 干扰弹连发 ----
       按住 X 时以 CFG.player.flare.rate（10 发/秒）持续释放，松开即停。
       节奏用**累加式**计时器（与机炮同一个坑）：若写成 `timer = 1/rate`，
       dt 大于 1/rate 时每帧最多发一发，实际射速会被帧长钳到 1/帧。 */
    updateFlares(dt) {
      const F = CFG.player.flare;
      const interval = 1 / F.rate;

      if (this.flareEmptyToast > 0) this.flareEmptyToast -= dt;

      this.flareTimer -= dt;

      if (!this.input.flare) {
        /* 只有松手时才清欠账（同机炮：放到开火判定之外会在 dt>interval 时
           每帧抹平欠账，连发射速被钳成 1/帧）。 */
        if (this.flareTimer < -interval) this.flareTimer = 0;
        return;
      }
      if (this.flareCount <= 0) {
        if (this.flareEmptyToast <= 0 && AC.Game && AC.Game.toast) {
          AC.Game.toast('干扰弹已耗尽', '每波结束后补满', 1100, 'warn');
          this.flareEmptyToast = 2.4;
        }
        return;
      }
      /* while 而不是 if：与机炮同一个道理，欠账在同一帧内补完，
         射速严格等于 flare.rate，不被帧长量化。 */
      let guard = 0, seq = 0;
      while (this.flareTimer <= 0 && this.flareCount > 0 && guard++ < 6) {
        this.flareTimer += interval;
        /* seq 让同一帧内的多发错开播放（第一发延迟 0，符合"按键即出声"） */
        this._ejectFlare(seq * Player.FLARE_SFX_STAGGER);
        seq++;
      }
    },

    /* C2 一键改出：双击摇杆区触发（15-touch.js 调用）。
       在 autoLevelTime 内由一个简单的角度阻尼控制器接管俯仰/滚转，
       把机翼配平回水平、俯仰归中；方向舵不接管（改出不需要偏航）。
       冷却期间再次触发直接忽略。 */
    requestAutoLevel() {
      if (this.autoLevelCdT > 0) return false;
      this.autoLevelCdT = CFG.touch.autoLevelCd || 2;
      this.autoLevelT = CFG.touch.autoLevelTime || 1.1;
      return true;
    },

    /* 合成每帧操纵输入 */
    _readInput(dt) {
      const inp = this.input;
      const k = this.keys;

      // 键盘轴
      let kPitch = 0, kRoll = 0, kYaw = 0;
      if (k['ArrowUp']) kPitch += 1;
      if (k['ArrowDown']) kPitch -= 1;
      if (k['ArrowLeft']) kRoll -= 1;
      if (k['ArrowRight']) kRoll += 1;
      if (k['KeyA']) kYaw -= 1;
      if (k['KeyD']) kYaw += 1;
      if (k['KeyQ']) kRoll -= 1;
      if (k['KeyE']) kRoll += 1;

      // 鼠标虚拟杆：自动回中（仅指针锁定模式 —— 回退的"绝对位置"模式
      // 本身就是以画面中心为零位，再叠加衰减会削弱操纵权限）
      if (this.pointerLocked && C.stickReturnTau > 0) {
        const d = Math.exp(-dt / C.stickReturnTau);
        this.stickX *= d;
        this.stickY *= d;
        if (Math.abs(this.stickX) < 1e-4) this.stickX = 0;
        if (Math.abs(this.stickY) < 1e-4) this.stickY = 0;
      }
      if (this.input.centerStick) { this.stickX = 0; this.stickY = 0; }

      /* ---- 触控手感（A 包）----
         A2 双灵敏度：机炮锁定锥内有目标（gunTarget/gunLocked）时，
         触屏杆量自动切精细挡 —— 追踪目标时微调不过冲，脱离锥角即恢复。
         仅触屏生效，键鼠模式杆量系数恒为 1（鼠标灵敏度自己管）。 */
      const TC = AC.Touch;
      const touchOn = !!(TC && TC.isActive && TC.isActive());
      let fineK = 1;
      if (touchOn && (this.gunTarget || this.gunLocked)) {
        fineK = CFG.touch.fineSens || 1;
      }

      /* 鼠标纵向 → 俯仰。
         约定（与真实驾驶杆一致，默认启用）：
           鼠标前推（画面上移，movementY<0）→ 机头下压 = 俯冲
           鼠标后移（画面下拉，movementY>0）→ 机头抬起 = 拉升
         即 mPitch 取 +stickY。按 I 可在飞行中实时反转。 */
      const mPitch = C.mouseInvertY ? this.stickY : -this.stickY;
      const mRoll = this.stickX;

      /* 放大视场 → 整体收紧操纵权限（三种操纵方式共用这一处）。
         乘在 deadzone **之后**：既不动摇杆幅值、也不动曲线指数，所以
         既不会砍掉满舵（绝对位置式操纵的命门），也不会把 fineSens 0.42
         与死区 0.05 叠加出的无响应带拉长。
         键盘分量 kPitch/kRoll 不参与缩放 —— 它和视场无关。 */
      const zIn = this.zoomSensGain();
      inp.pitch = U.clamp(deadzone(mPitch * fineK, C.deadzone) * zIn + kPitch, -1, 1);
      inp.roll = U.clamp(deadzone(mRoll * fineK, C.deadzone) * zIn + kRoll, -1, 1);

      /* 方向舵：键盘 A/D 照旧；触屏下横向大杆量自动带舵（C1 并杆 ——
         yawBlendFrom 起线性带出到满舵），独立舵按钮退役。 */
      let touchYaw = 0;
      if (touchOn) {
        const ax = Math.abs(mRoll);
        const from = CFG.touch.yawBlendFrom || 1.01;
        if (ax > from) {
          touchYaw = Math.sign(mRoll) * (ax - from) / (1 - from);
        }
      }
      inp.yaw = U.clamp(kYaw * 0.85 + touchYaw, -1, 1);

      // 油门
      inp.throttleUp = !!k['KeyW'];
      inp.throttleDown = !!k['KeyS'];
      if (inp.throttleUp) this.throttle = U.clamp01(this.throttle + 0.80 * dt);
      if (inp.throttleDown) this.throttle = U.clamp01(this.throttle - 1.05 * dt);
      /* 「一键收油到慢车」：第 77 轮从 **Z 挪到 B**。
         ⚠ Z 现在是"切换锁定目标"，两者不能共用一个键 ——
         实测按 Z 换目标时油门会被一起收到 0（飞机当场掉速），这是个真 bug。
         选 B 的理由：它是现有键位表里唯一既没被占用、又和"减速"语义对得上的
         （B ≈ brake），Q/E 已经是滚转、A/D 是偏航，都比 B 更该留给操纵。 */
      if (k['KeyB']) this.throttle = U.dampTau(this.throttle, 0, 0.30, dt);
      /* 注意：旧版把 KeyX 绑成"油门推满"，本轮 X 改作干扰弹。
         油门推满本来就由 W 完全覆盖，去掉它不会损失功能。 */

      /* B 战斗油门（设置开关，默认关；仅触屏生效） */
      this._updateBattleThrottle(dt);
    },

    /* B 战斗油门：自动管理油门，让右手拇指只管打人。
       态势判定（全是廉价标量运算）：
         · 有来袭导弹被逼近 → 油门推满（逃逸）
         · 咬住目标（正前锥内、距离近、在接近）→ 收油防冲过
         · 目标在远离/距离远 → 油门推满（追击）
         · 无交战态势 → 巡航油门
       手动优先：玩家碰过油门滑条后 manualHoldSec 内完全不插手。
       刻意不做自动加力 —— 加力烧能量，误触发会毁掉玩家的能量管理决策。 */
    _updateBattleThrottle(dt) {
      const TC = AC.Touch;
      if (!TC || !TC.isActive || !TC.isActive()) return;
      const s = AC.Lobby && AC.Lobby.settings;
      if (!s || !s.battleThrottle) return;

      const now = (window.performance && performance.now()) || Date.now();
      if (this._throttleManualAt &&
          now - this._throttleManualAt < (CFG.touch.manualHoldSec * 1000)) return;

      const G = AC.Game;
      let want = CFG.touch.cruiseThrottle;

      if (G && G.missileProximity > 0.35) {
        want = 1;                                    // 被导弹咬上：满油逃逸
      } else {
        const t = this.gunTarget ||
          (this.locked && this.lockTarget && this.lockTarget.alive
            ? this.lockTarget : null);
        if (t) {
          const dx = t.x - this.pos.x, dy = t.y - this.pos.y, dz = t.z - this.pos.z;
          const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
          const ahead = (this.forward.x * dx + this.forward.y * dy +
                         this.forward.z * dz) / d;
          /* 接近率 = d'(t) = dot(vt − vp, dir)：负 = 在接近，正 = 在远离 */
          const closing = ((t.vx || 0) - this.vx) * (dx / d) +
                          ((t.vy || 0) - this.vy) * (dy / d) +
                          ((t.vz || 0) - this.vz) * (dz / d);
          if (ahead > 0.85 && d < 900 && closing < -10) {
            want = CFG.touch.chaseThrottle;          // 正咬住：收油
          } else if (closing > 20 || d > 1400) {
            want = 1;                                // 目标在跑：满油追
          }
        }
      }

      this.throttle = U.dampTau(this.throttle, U.clamp01(want),
        CFG.touch.battleDampTau || 0.8, dt);
    },

    /* ================================================== 飞行动力学 */
    updateFlight(dt, world) {
      const inp = this.input;
      const s = this.speed;
      const stall = CFG.player.speed.stall;
      /* 气动层参数（01-config.player.aero）。enabled=false 时可整体退回
         旧版"速度死贴机头"的手感 —— 出事时的退路。 */
      const A = CFG.player.aero || { enabled: false };

      /* ---- 失速判定（提前算：机头下垂要参与本轮旋转积分） ---- */
      const stallK = s < stall ? (1 - s / stall) : 0;

      /* ---- 失速深度：失速拖得越久越深（0→1），是"机头逐渐不受控制"的来源。
         脱离失速后按 1.5/s 快速回落，避免刚改出又被拖住。 ---- */
      this.stallDepth = stallK > 0
        ? Math.min(1, this.stallDepth + dt * 0.6)
        : Math.max(0, this.stallDepth - dt * 1.5);

      /* ---- 操纵效率：失速舵面发软、低速带内另给机动增益、高速俯仰受限 ---- */
      const lowK = U.smoothstep(stall, stall * C.lowBandEnd, s);
      const ctrlEff = U.lerp(C.lowSpeedFactor, 1, lowK);
      /* 低速机动增益：与 lowK 同起点上升、在 stall×lowBandEnd 处达峰，
         stall×3 处收回 1.0 —— 只在"低速但没失速"的机动带里加分，
         正是"收油门掉头"会自然落入的速度区间。 */
      const boostK = lowK * (1 - U.smoothstep(stall * 2.0, stall * 3.0, s));
      const turnEff = U.lerp(1, C.lowTurnBoost, boostK);
      const hsK = U.smoothstep(280, 430, s);
      const pitchEff = ctrlEff * U.lerp(1, C.highSpeedPitchCut, hsK) * turnEff;
      const rollEff = ctrlEff * turnEff;

      /* ---- 失速时操纵权限只对"把机头往世界上方拉"失效 ----
         升力不足时升降舵拉不出抬头力矩，而把机头压向世界下方永远有效
         （重力顺势）。判定 = inp.pitch × up.y：
           正飞（up.y>0）拉杆 → upAsk>0 → 这一杆是在求升 → 压制；
           倒飞（up.y<0）拉杆 → upAsk<0 → 其实是在求沉 → 不压制。
         所以倒飞拉杆俯冲改出顺畅，正飞硬拉杆只会越拉越沉。
         压制系数随失速深度由 stallClimbAuth 衰减到 stallClimbAuthMin。 */
      let auth = 1;
      if (stallK > 0) {
        const upAsk = inp.pitch * this.up.y;
        const authFloor = U.lerp(CFG.player.stallClimbAuth,
          CFG.player.stallClimbAuthMin, this.stallDepth);
        auth = U.lerp(1, authFloor, stallK * U.clamp01(upAsk));
      }

      /* ---- 机体轴角速率 ---- */
      let wPitch = U.rad(C.pitchRate) * inp.pitch * pitchEff * auth;
      let wRoll = U.rad(C.rollRate) * inp.roll * rollEff;
      let wYaw = U.rad(C.yawRate) * inp.yaw * ctrlEff;

      /* ---- 过载软限（P1）----
         旧版满杆在 200 m/s 下等效 22G：仪表爆表、视野全黑，但速度/操纵
         一点代价都没有。这里按**上一帧**的过载压俯仰权限：12G 起衰减，
         17G 只剩 35% —— 实际拉到的上限约 14~15G，黑视有反应时间，
         能量也真的会被烧掉。 */
      const gPrev = this.gLoad || 1;
      if (A.enabled !== false) {
        wPitch *= U.lerp(1, A.gSoftMin, U.smoothstep(A.gSoftFrom, A.gSoftTo, gPrev));
      }

      /* ---- 风标效应（P1）----
         侧滑时机身侧面迎风，会把机头"顺"回气流方向。β 正 = 速度偏在
         机体右侧 ⇒ 机头该向右偏（wYaw 正 = 右偏），所以同号。 */
      const betaPrev = Math.asin(U.clamp(this.velDir.dot(this.right), -1, 1));
      if (A.enabled !== false) {
        wYaw += U.clamp(betaPrev * A.yawBetaK,
          -U.rad(A.yawBetaMax), U.rad(A.yawBetaMax));
      }

      /* ---- 失速低频姿态抖振：两个不同频率的正弦叠加（避免白噪点感），
         随失速深度增强 —— 让"机头不受控"看得见摸得着 ---- */
      if (this.stallDepth > 0.02) {
        this._stallT = (this._stallT || 0) + dt;
        const jt = this.stallDepth * CFG.player.stallJitter;
        const n1 = Math.sin(this._stallT * 6.7) * 0.62
          + Math.sin(this._stallT * 2.9 + 1.3) * 0.38;
        const n2 = Math.sin(this._stallT * 5.1 + 0.7) * 0.58
          + Math.sin(this._stallT * 2.3 + 2.1) * 0.42;
        wPitch += U.rad(jt * n1);
        wRoll += U.rad(jt * 1.4 * n2);
      }

      /* ---- C2 一键改出：角度阻尼控制器接管俯仰/滚转 ----
         把机体姿态投到 YXZ 欧拉（x=俯仰 z=坡度），按 -角度×k 输出
         角速率把两者压回 0。k 与钳制保证改出动作果断但不暴力，
         期间完全忽略杆量（哪怕玩家还压着杆）。 */
      if (this.autoLevelT > 0) {
        this.autoLevelT -= dt;
        _eul.setFromQuaternion(this.quat, 'YXZ');
        const ak = 5;
        wPitch = U.clamp(-_eul.x * ak, -2.2, 2.2);   // 机体 +X 速率 = euler.x 导数
        wRoll = U.clamp(_eul.z * ak, -2.2, 2.2);     // 机体 +Z 速率 = -euler.z 导数
      }
      if (this.autoLevelCdT > 0) this.autoLevelCdT -= dt;

      /* ---- 高速：机头本身转不动（第 79 轮）----
         限的是 wPitch / wYaw（姿态角速率），不是航迹。玩家的"手感"来自机头
         怎么摆，所以必须在这里下手 —— 上一版只限航迹，机头依旧 62°/s，
         视觉上还是"高速也能急转"。
         开加力时再乘 burnerK：能量全给推力，舵面几乎没余量，"只能微调方向"。
         ⚠ 一键改出（autoLevelT）时放开，否则速度一高就改不出姿态。 */
      const NL = C.noseLimit;
      if (NL && this.autoLevelT <= 0) {
        const kv = U.clamp01((s - NL.from) / Math.max(1, NL.to - NL.from));
        let cap = U.lerp(NL.wLow, NL.wHigh, kv);
        /* 【2026-11】舵面权限改为**按速度连续衰减**。
           原来这里是 `if (this.burnerActive) cap *= NL.burnerK;` ——
           一个离散开关：按下加力的那一帧 cap 瞬间掉到 30%，
           而速度要好几秒才推得上去，手感就是"一按加力机头就僵住、还一顿"。
           真实情况是能量都给了推力、舵面余量随**速度**收窄，跟"按没按加力"
           没有直接关系。现在用 kv（当前速度在 170→340 区间的位置）线性过渡：
             · 低/中速段完全不受罚（kv < 0.55）；
             · 越接近极速越收紧，到 340 m/s 时与原来开加力完全一致（×0.30）；
             · 松开油门后随速度回落**同样连续**地恢复，不会再跳变。 */
        const burnK = U.smoothstep(0.55, 1.0, kv);
        cap *= U.lerp(1, NL.burnerK, burnK);
        if (Math.abs(wPitch) > cap) wPitch = (wPitch < 0 ? -1 : 1) * cap;
        const yCap = cap * NL.yawK;
        if (Math.abs(wYaw) > yCap) wYaw = (wYaw < 0 ? -1 : 1) * yCap;
        this.noseCap = cap;
      } else {
        this.noseCap = 0;
      }

      // 机体轴 → 世界轴（机头 = -Z，上 = +Y，右 = +X）
      //   pitch 正 = 抬头 → 绕 +X
      //   roll  正 = 右滚 → 绕 -Z
      //   yaw   正 = 右偏 → 绕 -Y
      _v.set(wPitch, -wYaw, -wRoll).applyQuaternion(this.quat);

      const wMag = _v.length();
      if (wMag > 1e-6) {
        _v2.copy(_v).divideScalar(wMag);
        _q.setFromAxisAngle(_v2, wMag * dt);
        this.quat.premultiply(_q);           // 世界系角速度用左乘
        this.quat.normalize();
      }

      /* ---- 失速低头力矩：机头朝「世界下方」旋转（世界系，不是机体轴）----
         转轴 = forward × down，速率 ∝ sin(机头与世界下方的夹角)：
         机头已压到接近垂直俯冲时力矩自动归零，不会过冲。
         写在世界系正是为了倒飞场景 —— 倒飞时机头同样被压向世界下方，
         "倒飞拉杆俯冲改出"才是顺的方向（旧版写在机体轴，倒飞时反了向）。 */
      if (stallK > 0) {
        _v3.set(0, 0, -1).applyQuaternion(this.quat);   // 当前机头方向
        _v5.crossVectors(_v3, _v4.set(0, -1, 0));       // forward × 世界下方
        const gm = _v5.length();
        if (gm > 1e-4) {
          _v5.divideScalar(gm);
          _q2.setFromAxisAngle(_v5,
            U.rad(CFG.player.stallPitchDown) * stallK * gm * dt);
          this.quat.premultiply(_q2);
          this.quat.normalize();
        }
      }

      /* ---- 协调转弯辅助（P1）----
         真实飞机"压坡度 + 带杆"就进入转弯；我们现在必须靠拉杆改变机头，
         压坡度本身只转机身。这里按坡度给一点**绕世界竖轴**的偏航：
             ω ≈ g·tan(bank)/V × k
         上限 18°/s、再乘 0.35 —— 只让"压过去"有转弯趋势，不接管操纵。
         小于 0.18rad（约 10°）不介入，平飞时不会被偷偷带偏。 */
      if (A.enabled !== false && this.alive) {
        const bank = Math.atan2(-this.right.y, this.up.y);   // 右滚为正
        if (Math.abs(bank) > 0.18) {
          const bAbs = Math.min(Math.abs(bank), 1.30);       // 74° 封顶，避免 tan 爆炸
          const rate = Math.min(U.rad(A.turnAssistMax),
            Math.tan(bAbs) * 9.81 / Math.max(70, s));
          _v.set(0, 1, 0);
          _q.setFromAxisAngle(_v, -Math.sign(bank) * rate * A.turnAssistK * dt);
          this.quat.premultiply(_q).normalize();
        }
      }

      /* ---- 机体基向量 ---- */
      this.forward.set(0, 0, -1).applyQuaternion(this.quat);
      this.right.set(1, 0, 0).applyQuaternion(this.quat);
      this.up.set(0, 1, 0).applyQuaternion(this.quat);
      this.burnUp.copy(this.forward).negate();

      /* ---- 加力能量 ---- */
      const wantBurner = inp.burner && this.burnerLockout <= 0 && this.energy > 0.5;
      this.burnerActive = wantBurner;
      if (wantBurner) {
        this.energy -= CFG.player.energy.burnRate * dt;
        this.energyRegenDelay = CFG.player.energy.regenDelay;
        if (this.energy <= 0) {
          this.energy = 0;
          this.burnerLockout = 0.9;         // 耗尽后强制冷却，不能立刻再点火
          this.burnerActive = false;
        }
      } else {
        if (this.burnerLockout > 0) this.burnerLockout -= dt;
        if (this.energyRegenDelay > 0) this.energyRegenDelay -= dt;
        else this.energy = Math.min(CFG.player.energy.max,
          this.energy + CFG.player.energy.regenRate * dt);
      }

      /* ---- 速度（标量）：推力 − 阻力 − 过载诱导阻力 − 侧滑阻力 ----
         重力不再单独投到"机头方向"，而是在下面的**速度矢量**里作为一个
         真正的力作用 —— 爬升丢速、俯冲加速、刀锋下沉都由同一个重力项
         产生，不会出现两套算法互相打架。
         旧版"固定 kTurn 14 m/s²"的转弯代价换成随过载增长：
         轻转便宜（3G≈1.2）、硬转昂贵（15G≈14、22G≈25），
         "用能量换角度"第一次成为真的取舍。 */
      const ES = CFG.player.speed;
      const thrust = (ES.idleThrust + (ES.maxThrust - ES.idleThrust) * this.throttle)
        * (this.burnerActive ? CFG.player.burnerThrustMul : 1);
      let dv = thrust - ES.dragK * s * s;

      // 连续满杆计时：只在 aero 关闭（退回旧模型）时参与计算
      const turnDemand = U.clamp01(
        Math.sqrt(inp.pitch * inp.pitch + inp.yaw * inp.yaw * 0.5)
        + Math.abs(inp.roll) * 0.18
      );
      this.turnHold = turnDemand > 0.5
        ? Math.min(1, this.turnHold + dt / ES.turnHoldRise)
        : Math.max(0, this.turnHold - dt / ES.turnHoldFall);

      if (A.enabled === false) {
        dv -= this.forward.y * ES.gEff;
        const qkSpeed = U.lerp(ES.kTurnLowK, 1,
          U.smoothstep(ES.turnQKLow, ES.turnQKHigh, s));
        const qkHold = U.lerp(ES.kTurnLowK, 1, this.turnHold);
        dv -= turnDemand * ES.kTurn * Math.max(qkSpeed, qkHold);
      } else {
        const nDrag = Math.max(0, this.gLoad || 1);
        dv -= A.kInduced * Math.pow(nDrag, A.inducedExp);
        dv -= A.kSide * s * s * betaPrev * betaPrev;
      }

      this.speed += dv * dt;
      const cap = this.burnerActive ? CFG.player.maxSpeedBurner : CFG.player.maxSpeed;
      this.speed = U.clamp(this.speed, ES.minSpeedFloor, cap);

      /* ---- 失速下沉 ---- */
      this.sinkRate = U.dampTau(this.sinkRate, stallK * CFG.player.stallSink, 0.7, dt);

      /* ================= 气动：升力 / 重力 / 迎角失速（P0） =================
         速度矢量不再"死贴机头"，而是由三个量共同决定：
           ① 气动对齐：速度朝机头收敛（街机转向的来源；托不住时会变弱）；
           ② 升力：沿机体 up 的托举，大小 = nCmd·G（手回中 1G、拉满 3G、
              推满 −1G —— 倒飞必须有负升力才能平飞）；
           ③ 重力：竖直向下，按 gravityScale 放大。
         于是：平飞松杆 = 升力刚好托住重力；压 90° 坡度 = 升力变水平、
         只剩重力 → 掉高；倒飞 = 升力朝下 → 2G 下坠；硬拉杆 = 迎角变大
         → 升力衰减 + 诱导阻力暴涨。
         ⚠ 姿态仍由角速率驱动，与 AI 同源的那套手感一点没动。 */
      if (A.enabled === false) {
        const alignT = C.velocityAlignTau;
        const k2 = alignT > 0 ? (1 - Math.exp(-dt / alignT)) : 1;
        this.velDir.lerp(this.forward, k2);
        if (this.velDir.lengthSq() < 1e-8) this.velDir.copy(this.forward);
        this.velDir.normalize();
      } else {
        /* 迎角：速度在机体上方向的分量（速度在机头下方 → 正迎角） */
        const vu = this.velDir.dot(this.up);
        const alpha = Math.asin(U.clamp(-vu, -1, 1));
        this.aoa = alpha;
        this.slipBeta = betaPrev;
        const kA = U.smoothstep(U.rad(A.alphaStall),
          U.rad(A.alphaStall + A.alphaStallSpan), Math.abs(alpha));
        this.aeroStall = kA > 0.35;

        /* 升力指令：1G（配平）+ 杆量。手一松就是 1G，所以还能"松杆平飞" */
        let nCmd = U.clamp(1 + A.liftStickK * inp.pitch, A.liftMin, A.liftMax);
        nCmd *= (1 - A.alphaLiftLoss * kA);

        /* 托举够不够 → 决定气动对齐的强度。
           刀锋（up.y≈0）与倒飞（up.y<0）时对齐变弱，重力接管轨迹，
           这就是"侧飞/倒飞终于会掉下去"的机制。 */
        const support = U.clamp(nCmd * this.up.y, -1.2, 1.2);
        const alignK = A.alignBase + (1 - A.alignBase) * U.clamp01(support);
        let kAlign = 1 - Math.exp(-dt * alignK / A.alignTau);

        /* ---- 高速转弯半径：按速度给"航迹转向"设角速率上限 ----
           ω_max 随速度线性下降（aero.turnLimit），再把本帧允许转过的角度
           夹到 ω_max·dt。姿态角速率完全不动 —— 改的只是"飞机能不能甩过去"。
           低速段 ω_max 远大于实际角速率，所以一行都不影响（逐位不变）。 */
        const TL = A.turnLimit;
        if (TL) {
          const kv = U.clamp01((this.speed - TL.from) / Math.max(1, TL.to - TL.from));
          const wCap = U.lerp(TL.wLow, TL.wHigh, kv);
          const maxStep = wCap * dt;
          const ang = Math.acos(U.clamp(this.velDir.dot(this.forward), -1, 1));
          if (ang > 1e-4 && kAlign * ang > maxStep) kAlign = maxStep / ang;
        }

        this.velDir.lerp(this.forward, kAlign);
        if (this.velDir.lengthSq() < 1e-8) this.velDir.copy(this.forward);
        this.velDir.normalize();

        /* 受力：速度写成矢量，再叠升力与重力（重力沿航迹的分量自然改变速度） */
        _v3.copy(this.velDir).multiplyScalar(this.speed);
        _v3.y -= A.gravityScale * 9.81 * dt;
        _v3.addScaledVector(this.up, nCmd * A.gravityScale * 9.81 * dt);
        const vLen = _v3.length();
        this.speed = U.clamp(vLen, ES.minSpeedFloor, cap);
        if (vLen > 1e-4) this.velDir.copy(_v3).divideScalar(vLen);
        this.nCmd = nCmd;

        /* 第 187 轮：反后飘约束。姿态可以快速掉头，但速度矢量必须留在机头前向锥内；
           只把超过锥面的那部分速度方向转回机头（保持速度模长），不撤销失速/下沉/能量消耗。
           默认 minDot=0.15（约 81° 迎角上限），此时仍可大迎角失速，却不会出现速度倒着走后持续后飘。 */
        const AR = A.antiReverse;
        if (AR && AR.enabled !== false) {
          const dotF = this.velDir.dot(this.forward);
          const _arBase = AR.minDot == null ? 0.15 : AR.minDot;
          const _arLow = 1 - U.smoothstep(stall * (AR.lowFrom || 1.6), stall * (AR.lowTo || 2.8), this.speed);
          const minD = _arBase * _arLow;
          if (dotF < minD) {
            _v.copy(this.forward).multiplyScalar(minD);
            _v2.copy(this.velDir).addScaledVector(this.forward, -dotF);
            const pl = _v2.length();
            if (pl > 1e-6) _v.addScaledVector(_v2, Math.sqrt(Math.max(0, 1 - minD * minD)) / pl);
            if (_v.lengthSq() > 1e-8) this.velDir.copy(_v).normalize();
            /* 方向被强行拉回前向锥时按偏离程度扣一点能量，避免满杆持续盘旋反而变得更省能量。 */
            const _sev = Math.max(0, Math.min(1, ((AR.minDot == null ? 0.15 : AR.minDot) - dotF) / (AR.minDot || 0.15)));
            if (_sev > 0 && AR.bleed) this.speed = Math.max(ES.minSpeedFloor, this.speed - AR.bleed * _sev * dt);
          }
        }
      }

      this.slipAngle = Math.acos(U.clamp(this.velDir.dot(this.forward), -1, 1));

      /* ---- 位置积分 ---- */
      this.pos.x += this.velDir.x * this.speed * dt;
      this.pos.y += this.velDir.y * this.speed * dt - this.sinkRate * dt;
      this.pos.z += this.velDir.z * this.speed * dt;

      /* ---- 世界边界：柔性推回，不硬切 ---- */
      const r = Math.sqrt(this.pos.x * this.pos.x + this.pos.z * this.pos.z);
      if (r > CFG.world.softBoundary) {
        const over = r - CFG.world.softBoundary;
        const push = over * 0.055 * dt;
        this.pos.x -= (this.pos.x / r) * push;
        this.pos.z -= (this.pos.z / r) * push;
      }

      /* ---- 升限 ---- */
      if (this.pos.y > CFG.world.hardCeiling) {
        this.pos.y = CFG.world.hardCeiling;
        this.speed = Math.max(this.speed, CFG.player.speed.stall * 0.9);
      }

      /* ---- 对外状态 ---- */
      this.vx = this.velDir.x * this.speed;
      this.vy = this.velDir.y * this.speed - this.sinkRate;
      this.vz = this.velDir.z * this.speed;

      // 角活动量：供敌机 AI 判断"这个玩家好不好打"
      const act = Math.sqrt(
        inp.pitch * inp.pitch * 1.3 + inp.yaw * inp.yaw * 0.9 + inp.roll * inp.roll * 0.5
      );
      this.angularActivity = U.dampTau(this.angularActivity, act * 1.5, 0.28, dt);

      /* G 载荷（真实口径，见下方 _updateGLoad） */
      this._updateGLoad(dt, wPitch, wRoll, wYaw);
    },

    /* ==================================================== G 载荷
     *
     * 【旧版错在哪】原实现是 `gLoad = clamp(1 + |wPitch·v/9.81|·0.34, 1, 9.5)`：
     *   ① `Math.abs()` 抹掉了符号，且下界钉在 1 —— **永远做不出负 G**，
     *      而"负 G 变红"正是本轮要的；
     *   ② `wPitch·v/9.81` 的量纲是 rad（rad/s × m/s ÷ m/s²），不是无量纲的 G，
     *      `×0.34` 是个凑出来的系数，读数不对应任何真实过载；
     *   ③ 只看俯仰。真实过载主要来自**盘旋的向心加速度**，拉杆 + 坡度共同决定，
     *      纯滚转（坡度 90° 但没拉杆）在旧式里算出 1G，实际是 0G（失重）。
     *
     * 【现在怎么算】座椅受到的合力（世界系）：
     *      F/m = −g·ŷ  +  a_向心
     *   其中 a_向心 = ω × v（ω 是世界系角速度，v 是速度矢量）。
     *   坐姿方向是机体的 up 轴，所以仪表读数 = (F/m)·up_world / g。
     *
     *   平飞静止：a_向心 = 0，合力 = −g·ŷ，up_world = +ŷ → (−g)·(+1)/g = −1…
     *   —— 注意符号：重力把飞行员往座椅里**压**，座椅对人的反力才是 +1G。
     *   所以正确写法是把重力项取正：合力/ m = +g·(ŷ·up 方向投影)，即
     *      G = ( (ω × v) · up_world + g·(ŷ·up_world) ) / g
     *   验证：平飞 ω=0、up=ŷ → G = g·1/g = **1G** ✔
     *        倒飞 ω=0、up=−ŷ → G = g·(−1)/g = **−1G** ✔（吊在安全带上的失重感）
     *        水平盘旋 90° 坡度、v=200、ω=v/r… 见 tests/probe-gload.js 的算例。 */
    _updateGLoad(dt, wPitch, wRoll, wYaw) {
      const GC = CFG.player.gLoad;
      const g = 9.81;

      /* 世界系角速度：与 updateFlight 里姿态积分的构造保持一致
         （pitch 正 = 绕 +X，roll 正 = 绕 −Z，yaw 正 = 绕 −Y）。 */
      _v.set(wPitch, -wYaw, -wRoll).applyQuaternion(this.quat);

      /* 世界系速度矢量（用 velDir×speed，与位置积分同源） */
      _v2.copy(this.velDir).multiplyScalar(this.speed);

      /* a_向心 = ω × v */
      _v3.crossVectors(_v, _v2);

      /* up_world：机体上方向在世界系里的表示 */
      const upY = this.up.y;

      /* 见上方推导：向心项投影到机体 up + 重力项投影到机体 up，除以 g */
      const gInst = (_v3.dot(this.up) + g * upY) / g;

      /* 失速下沉是不受控的自由下落，不该计成过载（否则失速瞬间读数会乱跳） */
      const gTarget = U.clamp(gInst, -8, 14);

      this._gRead = U.dampTau(
        this._gRead === undefined ? gTarget : this._gRead, gTarget, GC.readTau, dt);

      /* 黑视 / 红视两个强度量（0~1），带各自的上升/下降时间常数。
         上升快、下降慢：黑视"来得突然、缓过来慢"符合真实体感。 */
      const posG = this._gRead;                 // 正 G 用带符号原值
      const negG = -this._gRead;                // 负 G 转成正的模长便于比阈值

      const blackT = U.clamp01((posG - GC.blackFrom) / (GC.blackFull - GC.blackFrom));
      const redT = U.clamp01((negG - GC.redFrom) / (GC.redFull - GC.redFrom));

      const tauB = blackT > this._blackV ? GC.riseTau : GC.fallTau;
      const tauR = redT > this._redV ? GC.riseTau : GC.fallTau;
      this._blackV = U.dampTau(this._blackV || 0, blackT, tauB, dt);
      this._redV = U.dampTau(this._redV || 0, redT, tauR, dt);

      /* ---- 【本轮】负 G 持续惩罚 ----
         红视是"瞬时压力"，而长时间推杆是另一回事：飞行员被反向血液压着，
         先是视野泛红、再暗红、最后直接黑屏。
         三档判据（缺一不可）：
           · G < limit(−3)        → 计时累加；
           · G > recoverAt(−0.5)   → 计时缓慢回落（不是立刻清零）；
           · 中间这一段（−3 ~ −0.5）→ **既不加也不减**，否则会在阈值上抖。
         _negDark = 0 一切正常；= 1 全黑（见 11-hud._drawGVision）。 */
      const NG = GC.negG;
      if (NG) {
        if (this._gRead < NG.limit) this._negT += dt;
        else if (this._gRead > NG.recoverAt) {
          this._negT = Math.max(0, this._negT - dt * NG.recoverRate);
        }
        this._negDark = U.clamp01((this._negT - NG.hold) / NG.toBlack);
      }

      /* ---- 对外：gLoad 保持"正 G 读数"的口径（HUD / 抖动 / 仪表共用）----
         旧调用方（camera 抖动 gShake、11-hud 的"过载 x.x G"）只关心正 G，
         所以这里给绝对值不影响它们；仪表盘要显示符号，直接读 _gRead。 */
      this.gLoad = Math.abs(this._gRead);
    },

    /* ======================================================== 武器 */
    updateWeapons(dt, world) {
      const gun = CFG.player.gun;

      /* ---- 机炮过热与散热 ---- */
      this.heat -= gun.coolRate * dt;
      if (this.heat < 0) this.heat = 0;

      if (this.overheated) {
        if (this.heat <= gun.overheatReset) {
          this.overheated = false;
          AC.Audio.uiClick();
        }
      }

      this.gunTimer -= dt;
      const interval = 60 / gun.rpm;
      const wantFire = this.input.fire && this.heat < gun.maxHeat;

      /* 长时间没开火（扳机松开 / 过热冷却）后不要把欠账攒着 ——
         否则重新开火的第一帧会"补发"并且余量把节奏带偏。
         【注意】这个复位必须只在"确实没在开火"时执行。
         interval=23.8ms 小于主循环 dt 上限 1/24 s（41.7ms），若每帧无条件复位，
         欠账每帧都被抹平 → 下面的 while 永远只能补一发 → 射速被钳成 1/帧。 */
      if (!wantFire || this.overheated) {
        if (this.gunTimer < -interval) this.gunTimer = 0;
      }

      if (wantFire && !this.overheated) {
        /* 【关键 1】这里必须是"+="而不是"="。
           用"重置为 interval"时，射速会被帧长量化：60fps、配置 22 发/秒时
           interval=45ms，而帧长 16.7ms → 第 3 帧才攒够 → 实际 20 发/秒。 */
        /* 【关键 2】必须是 while 而不是 if。
           本轮射速提到 2520 发/分 → interval=23.8ms，已经**小于主循环的
           dt 上限 1/24 s（41.7ms）**。只发一发的写法在低帧率下会把射速
           直接钳成"1/帧"：30fps → 30 发/秒、跌到 24fps → 24 发/秒，
           配置值形同虚设。改成有界 while 后，欠账在同一帧内补完，
           长周期平均射速严格等于 gun.rpm，与帧率无关。
           guard 兜底：即使某帧 dt 异常巨大（切标签页回来）也不会喷出上百发。 */
        let guard = 0;
        while (this.gunTimer <= 0 && guard++ < 6) {
          this.gunTimer += interval;

          _v.copy(this.forward).multiplyScalar(3.9).add(this.pos);
          _v.y -= 0.12;

          /* 机炮自动锁定生效时，子弹沿**提前量方向**飞（枪口位置不变，
             仍在机头上 —— 变的是指向，不是炮位）。这就是"自动打提前量"：
             玩家只要把目标套进准星旁那个圈，剩下的交给解算。
             未锁定时 aim=null → 退回机头方向，手感与以前完全一致。 */
          AC.Projectiles.playerFire(
            _v, this.forward, this.right, this.up,
            this.vx, this.vy, this.vz,
            this.gunLocked ? this.gunAim : null
          );

          this.heat += gun.heatPerShot;
          if (this.heat >= gun.maxHeat) {
            this.heat = gun.maxHeat;
            this.overheated = true;
            break;
          }

          /* 【本轮】把开火间隔交给音频层：它据此在半个间隔后排"影子"第二声，
             听感炮声频率 ×2，而子弹本身仍按 interval 原样发射（射速不变）。 */
          AC.Audio.gun(1.0, interval);
          if (AC.Game) AC.Game.shotsFired++;
          /* 【第 51 轮】用户："机炮开火时飞机前端会有开火的火光的粒子效果，
             请移除该效果" —— 这里的枪口焰已删除。
             ⚠ 别把 hitSpark 挪到别处复用：它就是那团"火光粒子"。 */
        }
      }

      /* ---- 导弹 ---- */
      if (this.missileCooldown > 0) this.missileCooldown -= dt;
      this._updateMissileRail(dt);

      /* ---- 干扰弹（按住 X 连发） ---- */
      this.updateFlares(dt);

      if (this.input.missileFire) {
        this.input.missileFire = false;
        this._tryLaunchMissile();
      }
    },

    /* ---- 呼吸回血 ----
       脱离火力 CFG.combat.regenDelay 秒后开始缓慢修复。敌我同一套规则
       （Enemy 里是一模一样的实现），所以"打完一波各自退开舔伤口"是双方
       共同的行为，而不是玩家特权。 */
    updateRegen(dt) {
      const CB = CFG.combat;
      if (this.regenTimer > 0) { this.regenTimer -= dt; return; }
      if (this.health < CFG.player.maxHealth) {
        this.health = Math.min(
          CFG.player.maxHealth,
          this.health + CFG.player.maxHealth * CB.regenFracPerSec * dt
        );
      }
    },

    /* ---- 两段式发射（第 58 轮）----
       用户："发射导弹后、导弹离架前，先有一声机械'咔嚓'，然后再射出去"。
       现实里是发射架解锁 → 挂架脱离 → 弹体出筒三个动作，间隔零点几秒。
       所以这里把"扣扳机"和"弹体生成"拆成两步：
         ① 按下：扣弹药、进冷却、播离架机械音；
         ② `MSL_RAIL_DELAY` 秒后（走 update 的游戏时间，暂停即冻结）：
            用**那一刻**的机头方向生成弹体，再播原来的发射音效。
       取 0.36 s：短于玩家导弹冷却（1.2 s）的一半，不会让第二次发射被卡；
       长于人耳把两声分开所需的 ~0.15 s，机械音不会被发射音盖掉。 */
    _tryLaunchMissile() {
      if (!this.alive) return;
      if (this.missileCount <= 0) { AC.Audio.lockLost(); return; }
      if (this.missileCooldown > 0) return;
      if (this._mslArm) return;                    // 上一发还在离架流程里

      this.missileCount--;
      this.missileCooldown = CFG.player.missile.cooldown;
      this._mslArm = { t: MSL_RAIL_DELAY };
      AC.Audio.missileRail();
    },

    /* 离架计时：到点才真正生成导弹（方向取当下机头，避免"边转边射"时弹道歪） */
    _updateMissileRail(dt) {
      const arm = this._mslArm;
      if (!arm) return;
      if (!this.alive) { this._mslArm = null; return; }
      arm.t -= dt;
      if (arm.t > 0) return;
      this._mslArm = null;
      this._launchMissileNow();
    },

    _launchMissileNow() {
      const spec = CFG.player.missile;

      _v.copy(this.forward).multiplyScalar(2.6);
      _v.x += this.pos.x; _v.y += this.pos.y - 0.3; _v.z += this.pos.z;

      // 有锁定则制导，否则无制导直飞（玩家自己判断该不该浪费这一发）
      const target = (this.locked && this.lockTarget && this.lockTarget.alive)
        ? this.lockTarget : null;

      const m = AC.Projectiles.launchMissile({
        owner: 'player',
        shooter: this,
        x: _v.x, y: _v.y, z: _v.z,
        dx: this.forward.x, dy: this.forward.y, dz: this.forward.z,
        speed: spec.launchSpeed,
        life: spec.life,
        damage: spec.damage,
        target: target,
        armDelay: 0.18,
        spec: {
          turnRate: spec.turnRate,
          maxSpeed: spec.maxSpeed,
          accel: spec.accel,
          proximity: spec.proximity,
          blastRadius: spec.blastRadius,
          damage: spec.damage
        }
      });

      AC.Audio.missileLaunch();
      if (target) {
        target.notifyMissileThreat();
        if (AC.Game) AC.Game.onMissileLaunched(target);
        /* 吊舱要跟到"最后一枚"爆炸：把它登记进去 */
        if (AC.Cockpit && AC.Cockpit.podOnMissile) AC.Cockpit.podOnMissile(m, target);
      }
    },

    /* ---- 锁定：准星锥内最近的敌机，持续照射累积 ----
       【第 47 轮：对海优先锁舰】
         对海模式下候选表里同时有敌机与敌舰，而导弹锁定只按"角度最小"
         选目标 —— 结果玩家明明压着一艘驱逐舰的舰桥，却因为一架敌机
         刚好在 13° 而锁到了飞机上（导弹打出去拐了个弯）。
         现在分两轮：先扫舰船（锥角放宽 1.5 倍 —— 舰体横向几十上百米，
         按飞机那个 14° 的锥去卡它等于要求"必须对准舰桥正中"），
         锥内有舰就用舰；没有才回到飞机。 */
    updateLock(dt, enemies) {
      const MC = CFG.player.missile;
      const coneP = U.rad(MC.lockCone);
      const reg = this.lockReg || (this.lockReg = new Map());
      const fw = this.forward;
      const inCone = [];

      /* ① 每架在锥内的敌机**各自累加自己的进度**。
         旧版是"整个锥只认一个目标"，目标一抖就换人、进度清零 ——
         多目标同时进锥时会疯狂跳目标，永远锁不满。 */
      if (enemies) {
        for (let i = 0; i < enemies.length; i++) {
          const e = enemies[i];
          if (!e || !e.alive || e.sinking) continue;
          const dx = e.x - this.pos.x, dy = e.y - this.pos.y, dz = e.z - this.pos.z;
          const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
          const dot = (fw.x * dx + fw.y * dy + fw.z * dz) / d;
          if (dot <= 0) continue;
          const ang = Math.acos(U.clamp(dot, -1, 1));
          /* 舰体横向几十上百米：锥角放宽 1.5 倍（沿用旧版"对海优先锁舰"的尺度） */
          if (ang > coneP * (e.isShip ? 1.5 : 1)) continue;

          let r = reg.get(e);
          if (!r) { r = { prog: 0, locked: false, ang: 0, dist: 0 }; reg.set(e, r); }
          r.ang = ang; r.dist = d;
          inCone.push(e);
          if (!r.locked) {
            r.prog += dt / MC.lockTime;
            if (r.prog >= 1) { r.prog = 1; r.locked = true; }
          }
        }
      }

      /* ② 出锥 / 已死：各自衰减、脱锁、清理。
         衰减比累积快一倍多 —— "甩开锁定"应该比"建立锁定"干脆。 */
      const coneSet = new Set(inCone);
      reg.forEach(function (r, e) {
        if (!e.alive || e.sinking) { reg.delete(e); return; }
        if (coneSet.has(e)) return;
        r.prog -= dt / (MC.lockTime * 0.42);
        if (r.prog <= 0) { reg.delete(e); return; }
        if (r.locked) r.locked = false;
      });

      /* ③ 已锁定表（按离准星近排序）：Z 键沿它循环，脱锁后它自动短一格 */
      const seaOn = !!(AC.Sea && AC.Sea.active);
      const lockedList = [];
      reg.forEach(function (r, e) { if (r.locked) lockedList.push(e); });
      /* 排序：**对海时舰艇优先**，同组内才按"离准星近"。
         "导弹优先锁舰"是第 47 轮定下的规则（舰体横向几十上百米，玩家明明
         压着舰桥却锁到路过的飞机上，导弹会拐个大弯）—— 多目标锁定不能把它丢了。 */
      lockedList.sort(function (a, b) {
        if (seaOn && !!a.isShip !== !!b.isShip) return a.isShip ? -1 : 1;
        return reg.get(a).ang - reg.get(b).ang;
      });

      let cur = this.lockTarget;
      if (cur && (!cur.alive || !reg.has(cur))) cur = null;

      if (this._lockSwitch > 0) {
        /* 用**计数**而不是布尔：快速连按 Z（或快速点触屏）时，一帧内的
           多次按键不能合并成一次，否则玩家会以为"按了没反应"。 */
        const times = Math.min(this._lockSwitch, 4);
        this._lockSwitch = 0;
        /* 优先在"已锁满"里循环；一个都没锁满时退到"锥内全部"，
           让玩家至少能挑一个去照 —— 旧版这个选择权是抢不回来的。 */
        const pool = lockedList.length ? lockedList : inCone;
        if (pool.length > 1) {
          for (let k = 0; k < times; k++) {
            const i = pool.indexOf(cur);
            cur = pool[(i + 1) % pool.length];
          }
          AC.Audio.lockSwitch();
        } else if (pool.length === 1) {
          cur = pool[0];
        }
      } else if (!cur && lockedList.length) {
        cur = lockedList[0];      // 玩家没手动切、原目标脱锁 → 自动接上已锁定的下一个
      } else if (!cur) {
        /* 都没锁满：挑进度最高的继续照；对海时若有舰，优先把舰作为当前目标 */
        let best = null, bp = 0, bestShip = null, bsp = 0;
        reg.forEach(function (r, e) {
          if (r.prog > bp) { bp = r.prog; best = e; }
          if (seaOn && e.isShip && r.prog > bsp) { bsp = r.prog; bestShip = e; }
        });
        cur = bestShip || best;
      }

      const wasLocked = this.locked;
      const prevCount = this.lockCount || 0;
      const rc = cur ? reg.get(cur) : null;
      this.lockTarget = cur;
      this.lockProgress = rc ? rc.prog : 0;
      this.locked = !!(rc && rc.locked);
      this.lockList = lockedList;
      this.lockCount = lockedList.length;

      if (this.locked && !wasLocked) AC.Audio.lockAcquired();
      else if (!this.locked && wasLocked) AC.Audio.lockLost();
      else if (!this.locked && this.lockTarget) AC.Audio.lockAcquiring();

      /* 当前目标早已锁定时又有一架锁满 → 轻提示一声。
         "一次照出多个"这件事必须让玩家知道，否则他根本想不到去按 Z。 */
      if (this.locked && this.lockCount > prevCount && this.lockCount > 1) {
        AC.Audio.lockExtra();
      }
    },

    /* Z 键 / 触屏短按「雷达」：把"下一帧切目标"这件事挂起来。
       不在这里直接改 lockTarget —— 候选表只有 updateLock 那一帧才是最新的。 */
    requestLockSwitch() {
      this._lockSwitch = (this._lockSwitch || 0) + 1;
    },

    /* ================================================ 机炮自动锁定 */
    /* 与 updateLock（导弹）并列但**彼此独立**：这里只回答一个问题 ——
       "枪口现在该指向哪"。不碰 missile 的任何状态，也不参与开火判定。

       选取规则：准星锥（gun.lockCone，与 HUD 上那个圆圈同一个角）内、
       射程内、离准星最近的敌机。锥角小是刻意的：机炮是"点目标"武器，
       锁定锥放宽到导弹那么大，自动提前量就会把子弹泼到目标以外。 */
    updateGunLock(dt, enemies) {
      const gc = CFG.player.gun;
      const cone = U.rad(gc.lockCone);
      let best = null, bestAng = cone;

      if (enemies) {
        for (let i = 0; i < enemies.length; i++) {
          const e = enemies[i];
          if (!e.alive) continue;
          const dx = e.x - this.pos.x, dy = e.y - this.pos.y, dz = e.z - this.pos.z;
          const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
          if (d > gc.lockRange) continue;
          const dot = (this.forward.x * dx + this.forward.y * dy + this.forward.z * dz) / d;
          if (dot <= 0) continue;                    // 身后的目标直接排除（acos 也更稳）
          const ang = Math.acos(U.clamp(dot, -1, 1));
          if (ang < bestAng) { bestAng = ang; best = e; }
        }
      }

      this.gunTarget = best;
      this.gunLocked = !!best;
      if (best) this._solveGunLead(best);
    },

    /* 提前量解算（闭式解，不是"迭代凑"）。
       子弹初速完全继承本机速度：vb = dir·S + Vp。
       设 D = 目标现在位置 − 本机位置，W = 目标速度 − 本机速度，
       命中条件 P0 + vb·t = T0 + Vt·t 等价于 dir·S·t = D + W·t，两边取模：
           |D + W·t| = S·t  →  (W² − S²)·t² + 2(D·W)·t + D² = 0
       这是一个关于 t 的二次方程，取最小的正根即可 —— 不需要迭代，
       而且把"本机速度继承"这一项也算进去了（只用 dist/S 近似时，
       高速迎头/尾追会有几十米的系统误差）。
       退化情形（判别式 < 0，例如目标掉头远离且相对速度接近子弹速度）：
       退回一阶近似 t = dist / S，此时本来也打不中，给个合理方向即可。 */
    _solveGunLead(tgt) {
      const S = CFG.player.gun.speed;
      const dx = tgt.x - this.pos.x, dy = tgt.y - this.pos.y, dz = tgt.z - this.pos.z;
      const wx = (tgt.vx || 0) - this.vx;
      const wy = (tgt.vy || 0) - this.vy;
      const wz = (tgt.vz || 0) - this.vz;

      const c = dx * dx + dy * dy + dz * dz;
      const b = 2 * (dx * wx + dy * wy + dz * wz);
      const a = wx * wx + wy * wy + wz * wz - S * S;

      let t = -1;
      if (Math.abs(a) > 1e-6) {
        const disc = b * b - 4 * a * c;
        if (disc >= 0) {
          const sd = Math.sqrt(disc);
          const t1 = (-b - sd) / (2 * a);
          const t2 = (-b + sd) / (2 * a);
          t = t1 > 0 && (t1 < t2 || t2 <= 0) ? t1 : (t2 > 0 ? t2 : -1);
        }
      }
      if (t < 0) t = Math.sqrt(c) / S;      // 退化：一阶近似

      const ax = dx + wx * t, ay = dy + wy * t, az = dz + wz * t;
      const al = Math.sqrt(ax * ax + ay * ay + az * az) || 1;
      this.gunAim.set(ax / al, ay / al, az / al);
      this.gunLeadTime = t;
    },

    /* ======================================================== 伤害 */
    /* kind = 伤害来源（'missile' / undefined）：
       · 导弹命中 → 战斗部爆炸音（playerMissileHit，重击 + 金属撕裂）；
       · 机炮等其它 → playerHit（金属叮 + 闷撞，轻量）。 */
    applyDamage(amount, x, y, z, kind) {
      if (!this.alive) return;
      this.health -= amount;
      /* 座舱"机体状态屏"要知道**哪一块**该变红：把命中点换算到机体系
         （前 / 右 / 上）三个分量，交给 06-cockpit 按象限点亮。
         只留最新一次、不排队 —— 这一块的作用是氛围，不需要精确。
         ⚠ _hitSeq 是自增的"受击事件号"：比起比对坐标，它不会因为
         两帧内挨在同一位置而漏判。 */
      if (typeof x === 'number' && this.forward) {
        const hx = x - this.pos.x, hy = y - this.pos.y, hz = z - this.pos.z;
        this._hitDir = {
          r: hx * this.right.x + hy * this.right.y + hz * this.right.z,
          u: hx * this.up.x + hy * this.up.y + hz * this.up.z,
          f: hx * this.forward.x + hy * this.forward.y + hz * this.forward.z
        };
        this._hitSeq = (this._hitSeq || 0) + 1;
      }
      this.regenTimer = CFG.combat.regenDelay;      // 挨打就重置"呼吸回血"倒计时
      this.shake += CFG.combat.playerHitShake * U.clamp(amount / 8, 0.6, 2.0);
      if (kind === 'missile') AC.Audio.playerMissileHit();
      else AC.Audio.playerHit();
      AC.Effects.hitSpark({ x: x, y: y, z: z }, 0, 0, 0, 1.0, 0.7, 0.35, 8);
      if (this.health <= 0) {
        this.health = 0;
        this.destroy(kind);
      }
    },

    /* ---------------------------------------------------------- 被击落
       【第 109 轮】不再"一点血就整机炸开"。按死因分三种：
         crash   机体还在，只是彻底失控：剧烈抖动 + 机头下坠 + 偏向一侧滚转，
                 **撞海才炸**（机枪/碎片打下来的常见结局）
         spin    进入不可改出的尾旋：越转越快、高度掉得比下坠还快
         explode 直接炸（导弹直击核心的概率结局）
       dieMode 由 updateCamera 的死亡分支消费；抖动是**高频**（>10Hz），
       和原来那种 0.9~1.7 rad/s 的"慢晃"不是一回事。 */
    destroy(kind) {
      if (!this.alive) return;
      this.alive = false;
      /* 坠毁演出是"失控旋转"的既定镜头，头部偏移必须先清零，
         否则两个旋转叠在一起，画面会转得没有参照。 */
      this.lookOn = false;
      this.lookYaw = 0;
      this.lookPitch = 0;
      const r = Math.random();
      this.dieMode = (kind === 'missile')
        ? (r < 0.35 ? 'explode' : (r < 0.68 ? 'crash' : 'spin'))
        : (r < 0.12 ? 'explode' : (r < 0.72 ? 'crash' : 'spin'));
      this.spinRate = (Math.random() < 0.5 ? -1 : 1) * U.rand(1.4, 2.6);
      this.dieT = 0;
      /* 【第 112 轮】死亡计时改成"整段坠毁演出"的长度：
         3.2~4.2 秒的坠落 + 撞海 + 1 秒收尾，之后 12-game 才切结算。 */
      this.dieT = 0;
      this._dieStage = 'fall';
      this._dieVel = null;
      this._dieRates = null;
      this._dieImpactT = this.dieMode === 'spin' ? 4.0 : 3.2;
      /* 计时给足：真正的切换由「撞到地面」那一刻把 deathTimer 压到 1.0 完成。 */
      this.deathTimer = this.dieMode === 'explode' ? 2.4 : 9;
      this.shake = this.dieMode === 'explode' ? 4.5 : 2.2;
      if (this.dieMode === 'explode') {
        AC.Effects.explosion({ x: this.pos.x, y: this.pos.y, z: this.pos.z }, 5.2, { warm: 1.0 });
        AC.Effects.explosion({ x: this.pos.x, y: this.pos.y + 1, z: this.pos.z }, 3.0, { warm: 0.55 });
        AC.Audio.explosion(3.0, 0);
      } else {
        /* 不炸：只有一团火星，然后拖着火往下栽 */
        AC.Effects.hitSpark({ x: this.pos.x, y: this.pos.y, z: this.pos.z }, 0, 0, 0, 1.0, 0.9, 0.5, 16);
        AC.Audio.explosion(1.2, 0);
      }
      AC.Audio.stopEngine();
      if (AC.Game) AC.Game.onPlayerDestroyed();
    },

    /* ================================================== 摄像机 */
    updateCamera(dt, world) {
      const cam = this.camera;
      if (!cam) return;

      const camCfg = CFG.player.camera;

      // 座舱必须每帧挂到机体上（否则它留在世界原点，第一视角里什么都看不到）
      this._syncCockpit();

      if (this.alive) {
        /* ---- 座舱内眼位 ---- */
        _v.copy(this._camOffset).applyQuaternion(this.quat).add(this.pos);
        cam.position.copy(_v);
        cam.quaternion.copy(this.quat);

        /* ---- 视角增强：高速 FOV 拉宽 + 滚轮缩放 ----
           缩放做成"倍率"而不是"绝对 FOV"：倍率只压缩基准视场，
           高速拉宽量保持原样，于是放大瞄准时仍然保留速度感。 */
        /* 【白屏 2026-11】这条链上任何一步吃到 NaN 都会污染 camera.fov，
           而 fov=NaN 的结果是"3D 全灭、HUD 照常"（用户截图那张）。
           dampTau 是 `target + (cur-target)*exp(-dt/tau)`，dt 或 cur 一旦
           非有限，exp 就把它放大成永久 NaN。所以逐段兜底。 */
        let sp = U.clamp01((this.speed - 120) / 320);
        if (!isFinite(sp)) sp = 0;
        if (!isFinite(this._fovBase)) this._fovBase = CFG.player.camera.fov;
        if (!isFinite(this._fovCur)) this._fovCur = this._fovBase;
        if (!isFinite(this._fovZoom)) this._fovZoom = this._fovBase;
        const zoomK = CFG.player.camera.zoom.levels[this.zoomIndex] || 1;
        let targetFov = (this._fovBase / zoomK) + sp * 9;
        if (!isFinite(targetFov)) targetFov = this._fovBase;
        const tau = (zoomK === 1 ? 0.5 : CFG.player.camera.zoom.tau);
        const fovNext = U.dampTau(this._fovCur, targetFov, tau, dt);
        this._fovCur = isFinite(fovNext) ? fovNext : this._fovBase;
        /* HUD 专用视场：只跟"变焦"走，不跟"速度"走。
           直接拿 _fovCur 减 sp*9 是不行的 —— _fovCur 是**滞后**的平滑值，
           加速过程中 减掉的瞬时 sp 与滞后量对不上，HUD 仍会缓慢呼吸。 */
        const zoomFov = this._fovBase / zoomK;
        const fovZoomNext = U.dampTau(this._fovZoom, zoomFov, tau, dt);
        this._fovZoom = isFinite(fovZoomNext) ? fovZoomNext : this._fovBase;
        /* ⚠ 必须把"cam.fov 非有限"也写进条件：
           原来只有 `Math.abs(cam.fov - _fovCur) > 0.02`，
           两边都是 NaN 时恒 false ⇒ 永远不写回 ⇒ 永久白屏。 */
        if (!isFinite(cam.fov) || Math.abs(cam.fov - this._fovCur) > 0.02) {
          cam.fov = this._fovCur;
          cam.updateProjectionMatrix();
        }

        /* ---- 后视 ----
           第 204 轮：不再把座舱藏起来只看单独的尾部替身。后视时保留当前座舱/座椅，
           把镜头放到座椅上方一点并朝机尾看；座舱后隔板、靠背和头枕会遮住尾部模型
           的前端截面，画面里同时有座椅和后机身，避免大屏上的横截面穿帮。 */
        if (this.input.rearView) {
          _v.copy(this._camOffset).applyQuaternion(this.quat).add(this.pos);
          _v2.copy(REAR_CAM_LOCAL).applyQuaternion(this.quat).add(this.pos);
          cam.position.copy(_v2);
          if (this.cockpit) {
            this.cockpit.group.visible = true;
            if (this.cockpit.tail) this.cockpit.tail.visible = true;
          }
          cam.quaternion.multiply(REAR_Q);
          _q.setFromAxisAngle(new THREE.Vector3(1, 0, 0), REAR_PITCH);
          cam.quaternion.multiply(_q);
        } else if (this.cockpit) {
          /* 有相机覆盖（航母第三人称机位）时把座舱藏起来 ——
             否则从外面会看到一整套座舱连同 HUD 玻璃浮在甲板上。 */
          this.cockpit.group.visible = !this.camOverride;
          /* ---- 机尾模型：只在"转头"期间挂出来 ----
             自由视角转到侧后方时，画面里必须有座椅之后的机背/垂尾，
             否则就是"空荡荡"的一片海 —— 后视（V）用的就是这套机尾。
             ⚠ 不能常态可见：它是一整套曲面细分模型，正常前视时
               白挂上去只是白烧三角形，而且会从舱盖侧面透出来。 */
          if (this.cockpit.tail) {
            /* ⚠ 判据只看"偏角"，不看 lookOn：模式开着但视线已回正时，
               机尾在背后根本看不见，白挂一整套细分网格只是白烧三角形。 */
            const looking = Math.abs(this.lookYaw) > 1e-3 || Math.abs(this.lookPitch) > 1e-3;
            this.cockpit.tail.visible = looking && !this.camOverride;
          }
          /* 头部转动叠在机体姿态之上（后视模式下不叠，那已经是 180° 了） */
          if (!this.camOverride) this._applyLook(dt);
        }

        /* ---- HUD 玻璃投影缓存：必须在**转头之后**、抖动之前 ----
           【第 104 轮·锚点重做】HUD 从"钉在屏幕正中央"改成"钉在机体前方"。
           做法不是加一套新映射，而是把这次投影**挪到 _applyLook 之后**：
           相机在座舱里只做绕眼位的**纯旋转**（自由视角只转头、不平移），
           而一块固定在座舱里的玻璃，它四角的**方向**与"无限远同方向点"
           完全一致 —— 所以投影出来的位置天然随头一起转；角尺寸只由
           fov 与玻璃本身的张角决定，不随转头变化。
           这正好就是准直 HUD 的两条物理属性：
             · 配准在机体前方（转头它就移出视野，而不是跟着视线走）；
             · 成像在无限远（不做视差补偿，也不随头的位置缩放）。
           仍然放在抖动之前：飞机抖、符号不抖。 */
        if (AC.Cockpit && AC.Cockpit.captureHudRect) {
          AC.Cockpit.captureHudRect(cam, this._fovZoom);
        }
      } else {
        /* ---- 被击落：**留在座舱里**把整段坠毁看完（第 112 轮）----
           旧版一判死就把座舱藏起来、位置原地往下挪，于是用户看到的是
           "飞机凭空消失、画面抖两下" —— 完全没有沉静感。
           现在：座舱一直跟着机体，机体真的往海里/山上栽，撞上才炸，
           炸完 1 秒才切结算。 */
        this.deathTimer -= dt;
        this.dieT += dt;
        const mode = this.dieMode || 'crash';
        const stage = this._dieStage || 'fall';

        if (stage === 'fall') {
          /* ① 初速：死前的速度 + 一个"保证在 _dieImpactT 秒内落地"的垂速。
             从 3000 m 掉到海面如果按真实重力要 25 秒，玩家等不起，
             所以垂速是**按落点反算**的：坠得又急又沉，但时长可控。 */
          if (!this._dieVel) {
            const gh0 = (AC.World && AC.World.groundHeightAt)
              ? AC.World.groundHeightAt(this.pos.x, this.pos.z) : CFG.world.seaLevel;
            const floor0 = Math.max(CFG.world.seaLevel, gh0);
            /* 高空的坠毁时长按高度放宽（最多 6.5s），保证「撞到地面才炸」：
               之前死得太高时垂速被 -260 卡住，超时会在半空提前引爆。 */
            this._dieImpactT = Math.min(6.5,
              Math.max(this._dieImpactT, (this.pos.y - floor0) / 460));
            const need = (floor0 - this.pos.y) / Math.max(0.6, this._dieImpactT);
            this._dieVel = new THREE.Vector3(
              this.velDir.x * 55, Math.max(-460, Math.min(-40, need)), this.velDir.z * 55);
          }
          /* ② 角速度：不是匀速翻，而是按死法各自的轴在转（座舱跟着翻） */
          if (!this._dieRates) {
            this._dieRates = (mode === 'spin')
              ? { p: U.rand(0.5, 0.9), q: this.spinRate || 2, r: U.rand(1.8, 2.8) }
              : { p: U.rand(0.25, 0.5), q: U.rand(-0.35, 0.35), r: U.rand(0.5, 1.1) };
          }
          const grow = 1 + this.dieT * 0.35;      // 越掉越快、转得越来越急
          _e.set(this._dieRates.p * dt * grow,
            this._dieRates.q * dt * grow,
            this._dieRates.r * dt * grow);
          _q.setFromEuler(_e);
          this.quat.multiply(_q);

          /* ③ 玩家还剩**一点点**舵效（用户要求"可以有一点点方向偏移"）：
             只是横向加速度，改不出姿态，救不了命。 */
          const pIn = (this.input && this.input.pitch) || 0;
          const rIn = (this.input && this.input.roll) || 0;
          /* 【第 113 轮】舵效再放宽一点：坠落中你能"选择撞哪"，
             但改不出姿态、也拉不起来（这才是"判定死亡后仍保留操控权"的边界）。 */
          this._dieVel.x += (rIn * 28 - pIn * 6) * dt;
          this._dieVel.z -= pIn * 22 * dt;

          /* ④ 位移 */
          this.pos.x += this._dieVel.x * dt;
          this.pos.y += this._dieVel.y * dt;
          this.pos.z += this._dieVel.z * dt;

          /* ⑤ 拖火：不炸的两种是小火舌，炸过的是残火 */
          const fireRate = (mode === 'explode') ? 22 : (mode === 'breakup' ? 26 : 16);
          if (Math.random() < dt * fireRate) {
            AC.Effects.explosion({
              x: this.pos.x + U.rand(-4, 4),
              y: this.pos.y + U.rand(-3, 3),
              z: this.pos.z + U.rand(-4, 4)
            }, (mode === 'explode') ? 1.4 : 0.55, { warm: 1.0 });
          }

          /* ⑥ 解体：1 秒后"座舱画面不再抖"，舱体也藏起来（人已经不在了） */
          if (mode === 'breakup' && this.dieT > 1.0 && this.cockpit) {
            this.cockpit.group.visible = false;
            if (this.cockpit.tail) this.cockpit.tail.visible = false;
            this._dieNoShake = true;
          }

          /* ⑦ 撞海/撞地 */
          const gh = (AC.World && AC.World.groundHeightAt)
            ? AC.World.groundHeightAt(this.pos.x, this.pos.z) : CFG.world.seaLevel;
          const floor = Math.max(CFG.world.seaLevel, gh);
          if (this.pos.y <= floor + 1.5 || this.dieT > this._dieImpactT + 0.8) {
            this._dieStage = 'post';
            this.pos.y = Math.max(this.pos.y, floor + 0.6);
            const P = this.pos;
            AC.Effects.splash({ x: P.x, y: floor, z: P.z }, 3.4);
            AC.Effects.explosion({ x: P.x, y: floor + 1, z: P.z }, 7.0, { warm: 1.0 });
            AC.Effects.explosion({ x: P.x, y: floor + 2, z: P.z }, 4.0, { warm: 0.6 });
            AC.Audio.explosion(3.6, 0);
            if (this.cockpit) {
              this.cockpit.group.visible = false;
              if (this.cockpit.tail) this.cockpit.tail.visible = false;
            }
            this._dieNoShake = true;
            /* 【第 113 轮】"真正死亡"的判定点 = 撞上东西的那一帧：
               立刻黑屏（0.35s 淡入），之后要么等复活、要么直接弹结算。 */
            if (AC.Game && AC.Game.setBlackout) AC.Game.setBlackout(true);
            else if (AC.HUD && AC.HUD.blackout) AC.HUD.blackout(true);
            this.deathTimer = Math.min(this.deathTimer, 1.0);
          }
        } else {
          /* post：已经炸了，镜头留在原地缓降，等 12-game 切结算 */
          this.pos.y = Math.max(CFG.world.seaLevel + 2, this.pos.y - 6 * dt);
        }
        /* ⚠ 必须**再同步一次**座舱：本函数开头那次是用"上一帧"的 pos/quat，
           而坠毁时垂速 300~460 m/s，一帧就是 10~15 m —— 不补这一次，
           座舱会被落在相机后面十几米，画面里就"座舱没了"。 */
        this._syncCockpit();
        cam.quaternion.copy(this.quat);
        _v.copy(this._camOffset).applyQuaternion(cam.quaternion).add(this.pos);
        cam.position.copy(_v);
      }

      /* ---- 抖动：速度微振 + G 力 + 受击冲击 ----
         全部用 ≤27 rad/s（≤4.3Hz）的"不可公度"频率叠加。60fps 下每个周期
         至少 14 个采样点，不会与帧率拍频 —— 有振动质感，但不再整屏频闪。
         位移系数远大于角度系数：位移抖动经相机后几乎看不出来，而角度抖动
         会被 FOV 直接放大成十几像素的位移，是"画面很抖"的主要来源。 */
      this.shake = U.dampTau(this.shake, 0, camCfg.shakeDecay, dt);
      if (!this.alive && this.dieMode && this.dieMode !== 'explode' && !this._dieNoShake) {
        /* 【第 109 轮】被击落后的**剧烈抖动**：频率 23~53 rad/s（3.7~8.4 Hz），
           幅度小但很硬。用户原话是"剧烈抖动（注意是抖动不是晃动）"——
           原来死亡分支里只有 0.9~1.7 rad/s 的慢速翻滚，那是"晃"。
           位移只给一点点：幅度大了会变成整屏平移，反而更像晃。 */
        const t = this.dieT || 0;
        const amp = this.dieMode === 'spin' ? 0.0090 : 0.0125;
        _e.set(
          Math.sin(t * 41.0) * amp + Math.sin(t * 23.7) * amp * 0.55,
          Math.sin(t * 37.3) * amp + Math.sin(t * 29.1) * amp * 0.4,
          Math.cos(t * 33.7) * amp
        );
        cam.quaternion.multiply(_q.setFromEuler(_e));
        cam.position.x += Math.sin(t * 47.0) * 0.020;
        cam.position.y += Math.sin(t * 53.0) * 0.026;
      }
      if (this.alive) {
        const spd = U.clamp01(this.speed / CFG.player.maxSpeedBurner);
        const speedAmp = spd * spd * camCfg.speedShake;
        const gK = U.smoothstep(camCfg.gShakeFrom, camCfg.gShakeFull, this.gLoad);
        /* 失速前抖振：速度跌入 stall*1.18 以下渐起、stall*0.98 满值 ——
           "先抖后失速"的预警，也顺带让失速状态本身有持续的体感 */
        const buffetK = 1 - U.smoothstep(
          CFG.player.speed.stall * 0.98, CFG.player.speed.stall * 1.18, this.speed);
        let amp = speedAmp + gK * camCfg.gShake
          + buffetK * camCfg.buffetShake + this.shake * camCfg.hitShake;
        if (amp > camCfg.shakeMax) amp = camCfg.shakeMax;

        this._shakeT += dt;
        const t = this._shakeT;
        const n1 = Math.sin(t * 9.7) * 0.55 + Math.sin(t * 17.3) * 0.45;
        const n2 = Math.sin(t * 11.9) * 0.55 + Math.sin(t * 21.7) * 0.45;
        const n3 = Math.sin(t * 8.3) * 0.60 + Math.sin(t * 14.9) * 0.40;
        const n4 = Math.sin(t * 10.3) * 0.50 + Math.sin(t * 26.3) * 0.50;

        cam.position.x += n1 * amp;
        cam.position.y += n2 * amp;
        cam.position.z += n3 * amp * 0.6;

        if (amp > 0.0006) {
          _e.set(
            n1 * amp * camCfg.shakePitchMul,
            n2 * amp * camCfg.shakePitchMul,
            n4 * amp * camCfg.shakeRollMul + this.shake * 0.006
          );
          cam.quaternion.multiply(_q.setFromEuler(_e));
        }
      }

      /* ---- 【第 50 轮】弹射高频抖振 ----
         用户："弹射时加上一个剧烈晃动（幅度不要太大，但是频率非常高），
         离舰快速恢复稳定。"
         与上面那条 shake 通道完全分开：
           · shake     1.5~4 Hz、幅度大  —— 受击 / G 力 / 失速抖振；
           · catShake  8~20 Hz、幅度小  —— 蒸汽弹射的轨道颤振。
         频率取 51.7 / 67.1 / 83.9 / 103.1 / 127.3 rad/s（8.2~20.3 Hz），
         五个数互不成整数比，60 fps 下不会与帧率拍频成"整屏频闪"。
         幅度只有 2 cm / 0.4°，所以"抖得厉害"但不会把画面抖花；
         离舰后 catShake 快速掉 0，画面立刻稳住。 */
      if (!this.launchLock) {
        this.catShake = U.dampTau(this.catShake || 0, 0, 0.22, dt);
      }
      if (this.catShake > 0.004) {
        this._catT += dt;
        const ct = this._catT, ck = this.catShake;
        const c1 = Math.sin(ct * 51.7) * 0.55 + Math.sin(ct * 83.9) * 0.45;
        const c2 = Math.sin(ct * 67.1) * 0.55 + Math.sin(ct * 127.3) * 0.45;
        const c3 = Math.sin(ct * 59.3) * 0.60 + Math.sin(ct * 103.1) * 0.40;
        cam.position.x += c1 * ck * 0.022;
        cam.position.y += c2 * ck * 0.018;
        cam.position.z += c3 * ck * 0.010;
        _e.set(c2 * ck * 0.0044, c3 * ck * 0.0040, c1 * ck * 0.0076);
        cam.quaternion.multiply(_q.setFromEuler(_e));
      }

      /* ---- 抖动之后的玻璃投影（裁剪用）----
         上面那份 captureHudRect 是**抖动之前**取的，HUD 符号因此钉死不动；
         但玻璃本身跟着相机抖 —— 符号固定、窗口在动，超出玻璃的部分必须被裁掉。
         这里再取一次"实时"矩形交给 HUD 做 clip，两份互不覆盖。 */
      if (AC.Cockpit && AC.Cockpit.captureHudLive) {
        AC.Cockpit.captureHudLive(cam, this._fovZoom);
      }

      /* 对海：弹射等待 / 弹射行程期间的第三人称机位（由 18-sea 提供）。
         放在最后覆盖 —— 座位相机、抖动、HUD 投影都已经算完，
         这里换的是"这一帧给玩家看什么"，不影响 HUD 的准直基准。 */
      if (this.camOverride) this.camOverride(cam, dt);
    },

    /* 把座舱 group 挂到机体位姿上。
       这一步必不可少：Cockpit.build() 返回的只是"零件集合"，位于世界原点。
       旧版本把 cockpit.updateStick() 调得好好的，却从未同步过位置 ——
       于是座舱一直待在原点附近（海平面高度），而飞机在 1750m 高空，
       第一视角里就完全没有座舱，内饰层等于不存在。 */
    _syncCockpit() {
      const cp = this.cockpit;
      if (!cp || !cp.group) return;
      cp.group.position.copy(this.pos);
      cp.group.quaternion.copy(this.quat);
      // 机尾模型与座舱共用同一个机体位姿（后视时才显示）
      if (cp.tail) {
        cp.tail.position.copy(this.pos);
        cp.tail.quaternion.copy(this.quat);
      }
    },

    /* ================================================== 主更新 */
    update(dt, world, enemies) {
      /* 第 151 轮：V 后视与 X 干扰弹同时按住时，用 keys 状态兜底维持，避免组合键被某个中间处理吞掉。 */
      if (this.keys) { if (this.keys.KeyV) this.input.rearView = true; if (this.keys.KeyX) this.input.flare = true; }
      this._readInput(dt);

      /* 弹射中：位置由 18-sea 每帧写死，这里只更新相机与座舱。
         不跑 updateFlight 是关键 —— 否则还没离舰就会开始受重力/升力影响。 */
      if (this.launchLock) {
        this.updateCamera(dt, world);
        if (this.cockpit) {
          this.cockpit.updateStick(0, 0, this.throttle, dt);
          if (this.cockpit.updateLights) this.cockpit.updateLights(dt, this.lightsOn);
        }
        return;
      }

      if (this.alive) {
        this.updateFlight(dt, world);
        /* 机炮锁定必须在 updateWeapons 之前解算：本帧开火用的是本帧的提前量 */
        this.updateGunLock(dt, enemies);
        this.updateWeapons(dt, world);
        this.updateRegen(dt);
        /* 导弹锁定：对海模式下**舰艇也是可选目标**（否则导弹打不到舰）。
           用一个复用的数组拼起来，避免每帧 concat 分配；对空模式直接用 enemies。 */
        let lockList = enemies;
        if (AC.Sea && AC.Sea.active && AC.Sea.enemyShips && AC.Sea.enemyShips.length) {
          const L = this._lockList;
          L.length = 0;
          for (let i = 0; i < enemies.length; i++) L.push(enemies[i]);
          /* 只锁**敌舰** —— 锁到自己的航母上就等于把导弹往自家甲板送 */
          for (let i = 0; i < AC.Sea.enemyShips.length; i++) L.push(AC.Sea.enemyShips[i]);
          lockList = L;
        }
        this.updateLock(dt, lockList);
        this._checkTerrainCollision(world);
      }

      this.updateCamera(dt, world);
      if (this.cockpit) {
        this.cockpit.updateStick(this.input.pitch, this.input.roll, this.throttle, dt);
        /* 后视机尾的航行灯 / 防撞灯：**不在后视也每帧跑**，相位才不会停 */
        if (this.cockpit.updateLights) this.cockpit.updateLights(dt, this.lightsOn);
      }

      // 位置安全阀：任何 NaN 都会让整个场景消失，这里做最后一道防线
      if (!U.finite(this.pos.x) || !U.finite(this.pos.y) || !U.finite(this.pos.z)) {
        this.pos.set(0, 1800, 0);
        this.quat.identity();
        this.velDir.set(0, 0, -1);
        this.speed = 200;
      }
    },

    _checkTerrainCollision(world) {
      const gh = world.groundHeightAt(this.pos.x, this.pos.z);
      const floor = Math.max(CFG.world.seaLevel, gh);
      this.altitudeAGL = this.pos.y - floor;
      if (this.altitudeAGL < CFG.world.groundKillAlt) {
        this.pos.y = floor + CFG.world.groundKillAlt;
        this.destroy();
      }
    },

    /* 供 HUD / 敌机使用 */
    getSpeedKmh() { return this.speed * 3.6; },
    getAltitude() { return this.pos.y; },

    /* 【本轮】开 / 关全机灯光。返回切换后的状态。
       广播契约：CFG.lights.playerOn 跟着写，探针与触屏按钮都只读它。 */
    toggleLights() {
      this.lightsOn = !this.lightsOn;
      CFG.lights.playerOn = this.lightsOn;
      if (AC.Audio) AC.Audio.uiClick();
      if (AC.Game && AC.Game.toast) {
        AC.Game.toast(
          this.lightsOn ? '航行灯 开' : '航行灯 关',
          this.lightsOn
            ? '敌机更容易发现你'
            : (CFG.mode.current === 'night' ? '夜间隐蔽中 远离敌机时不轻易被锁定' : '白天关灯没有隐蔽收益'),
          1100, 'lights');
      }
      /* ⚠ 别写成 `if (AC.HUD.flashLights)` —— 它初值就是 0，那样守卫永远进不去。 */
      if (AC.HUD) AC.HUD.flashLights = 1;
      return this.lightsOn;
    },

    addHealth(v) {
      this.health = Math.min(CFG.player.maxHealth, this.health + v);
    },
    addMissiles(n) {
      this.missileCount = Math.min(CFG.player.missile.count, this.missileCount + n);
    },
    /* 每波结束：导弹与干扰弹一次补满（本轮明确要求的补充机制） */
    refillMissiles() {
      this.missileCount = CFG.player.missile.count;
    },
    refillFlares() {
      this.flareCount = CFG.player.flare.max;
    }
  };

  AC.Player = Player;

})(window.AC = window.AC || {});
