/* ============================================================================
 * 04-audio.js —— 程序化音效引擎（100% Web Audio 合成，零音频文件）
 *
 * 音色设计：
 *   · 发动机   —— 喷气式四层合成：涡轮啸叫（失谐锯齿对过带通，音高随油门
 *                 爬升）+ 核心轰鸣（中低频带通噪声）+ 尾喷嘶吼（高通宽频
 *                 噪声，加力时最猛）+ 亚音低频隆隆；无周期脉冲、无螺旋桨感
 *   · 风噪     —— 低通白噪声，增益随空速变化（速度感的主要听觉来源）
 *   · 机炮     —— 噪声脉冲过带通 + 低频"砰"体，带随机音高抖动避免机关枪感呆板
 *   · 爆炸     —— 噪声 + 下扫低通 + 长尾，按爆炸规模改变时长与低频量
 *   · 命中/擦过 —— 高频衰减正弦 ping
 *   · 导弹     —— 上扫高通噪声 whoosh + 低频推力
 *   · 告警     —— 方波双音 beep（锁定 / 低血 / 失速）
 * ========================================================================== */
(function (AC) {
  'use strict';

  const U = AC.U;
  const CFG = AC.CFG;

  /* 玩家机炮的整体响度系数（第 60 轮定稿）。
     实测峰值：旧版 0.36、第 58 版 0.83（太吵，也是"不像枪"的一半原因）。
     这里把新机炮压回 0.40 附近 —— 与旧版同量级，听感才像"同一把枪换了音色"。 */
  /* 机炮音效射速（与实弹 42 Hz 解耦）：95 Hz ≈ 5700 发/分。
     实弹一发都没多打，只是"听起来更快"。
     【第 97 轮】70 → 95：对参考录音做统计后得知，真实的加特林密度约
     100 Hz（6000 发/分）。密度上不去，"轰鸣墙"就会变成"一泵一泵的哒哒声" ——
     实测我们旧版调制深度 1.09，参考只有 0.55，差的就是这个密度。 */
  const GUN_SFX_HZ = 95;         // ≈5700 发/分
  /* 【第 99 轮】玩家机炮改为"连续循环"：
     实测有效听觉射速 = 每发子弹排 2 个音 = 84 Hz（子弹 42 发/秒）。
     循环长度取 168 发 / 84 Hz = 2.000 s，正好整数拍 —— 首尾可无缝折回。 */
  const GUN_LOOP_HZ = 84;
  const GUN_LOOP_BEATS = 168;
  const GUN_LOOP_LEVEL = 1.55;   // 循环整体电平（实测 pk≈0.78 / rms≈0.155）
  const GUN_LOOP_PEAK = 0.22;    // 循环缓冲的峰值目标（与单发变体同量级）


  /* 机炮音色配方（第 97 轮重做）——**按客观统计特征重新设计**，纯代码合成。
     依据：用户提供的第三方录屏（仅做频谱/包络统计，未取用任何波形）测得
       · 谱心 292 Hz、85% 滚降 596 Hz（我们的旧版只有 231 / 290 Hz）
       · 频段从 50 Hz 到 2 kHz 近乎平坦：800 Hz~6.4 kHz 比旧版高 11~17 dB
       · 起振 5.9 ms、调制深度 0.55、几乎无稳态成分（全是瞬态）
     旧版 = 一条 238→188 Hz 扫频正弦（0.58）压过一切，800 Hz 以上近乎空白
     ⇒ 听起来像"嗡、闷、蜂鸣"。新配方改成**宽带爆破 + 破空脆响**：
       ① 低频爆破（低通噪声，给"轰"的底盘，不再用窄带正弦）
       ② 主体中频  ③ 破空脆响（0.8~1.6 kHz，旧版完全没有）
       ④ 金属层    ⑤ 高频脆点  ⑥ 低频体感（正弦，仅做胸腔共振）
       ⑦ 高频斜坡（highshelf，复现参考录音顶部快速滚降）
     每层独立包络、滤波器固定 —— 符合本项目自定的合成四原则。
     实测（2.2 s 连射、真实 84 Hz 排发）：pk ≈ 0.69 / rms ≈ 0.23 / 饱和 0%，
     谱心 ~390 Hz、85% 滚降 ~700 Hz，各频段与参考偏差 ≤2.5 dB。
     【补丁】起振（attack）整组放慢：旧值 0.5~3.5 ms 过快，瞬态像"炸裂"，
     听感被用户报"破音"（实测孤立峰值只有 0.6~0.8，技术上并不削波，
     是**听感炸**）。参考录音的起振约 5.9 ms，放慢后我们到 ~2.5 ms，
     各频段与参考偏差仍在 ±2 dB 内。 */
  const GUN_RECIPE = {
    /* ① 低频爆破：hp 100 Hz 是关键 —— 84 Hz 排发的间隔是 11.9 ms，
       低通 250 Hz 里 100 Hz 以下的分量与"每发的重复周期"同相，
       连续开火时逐发相加（3 发重叠 ≈ 低频 +9.5 dB），听感就是
       "低频抖/破"。加 100 Hz 高通把它整段切掉，射速一点不动。 */
    rumble: { f: 250, hp: 100, q: 0.7, g: 0.64, a: 0.0060, d: 0.024 },  /* ① */
    body:   { f: 520, q: 1.6, g: 0.83, a: 0.0040, d: 0.020 },   /* ② 主体中频 */
    crack:  { f: 1200, q: 2.4, g: 0.51, a: 0.0035, d: 0.011 },  /* ③ 破空脆响 */
    metal:  { f: 2600, q: 8, g: 0.013, a: 0.0015, d: 0.006 },  /* ④ 金属层 */
    spark:  { f: 5200, q: 10, g: 0.005, a: 0.0010, d: 0.004 }, /* ⑤ 高频脆点 */
    /* ⑥ 低频体感：频率降到 88 Hz 并缩短衰减到 10 ms —— 原来 105→85 Hz、
       24 ms 衰减在 84 Hz 连发下会连成一条准连续音，每发相位重启，
       产生 1~20 Hz 的拍频毛刺（"嗡嗡的破"）。10 ms 衰减保证它在
       下一发之前就消失，只留"胸腔一下"的冲击。 */
    thump:  { f0: 105, f1: 88, g: 0.105, a: 0.0050, d: 0.010 },/* ⑥ 低频体感 */
    tilt:   { f: 3800, g: -11 }                               /* ⑦ 高频斜坡 */
  };

  /* 烘焙时的统一电平（调这一个数就能整体提/降机炮，不用动各层配比） */
  /* 烘焙电平：55 Hz 下峰值几乎不涨（每发是互不相关的短尖峰），
     响度全看 RMS。实测 1.0 时连射 RMS 只有 0.086，比旧版（5 响 0.144）轻 4.5 dB，
     ⚠ 不要靠抬 GUN_BAKE_LEVEL 来加响度：2.40 时**单发烘出来 pk 1.015**，
     也就是在 buffer 里就被硬削平了，音色直接毁掉。
     正确做法是"烘焙干净 + 压缩器压平 + makeup 补回"（见 init 里的 _gunMake）。 */
  const GUN_BAKE_LEVEL = 1.0;

  /* 导弹离架（闷雷 + 双响 的组合）整体响度。它是"动作提示"，不该盖过发射音。 */
  /* 命中敌机（G02 双爆）的整体电平 */
  const HIT_ARMOR_LEVEL = 0.60;     // 机炮连射时再叠一层，总峰值仍 < 0.88

  const RAIL_LEVEL = 1.00;

  /* 试听页的主增益是 0.9，游戏内 master 是 0.62 —— 差 1.45 倍。
     武器族统一补这个差额，才能做到"页面按下去多响，游戏里就多响"。 */
  const SFX_TRIM = 1.00;


  const Audio = {

    ctx: null,
    ready: false,
    muted: false,
    master: null,
    engineBus: null,
    boomBus: null,
    _noiseBuf: null,
    _last: Object.create(null),
    _engine: null,
    _wind: null,
    _engineParams: { throttle: 0, burner: 0, speed: 0, running: false },
    _warnTimer: 0,
    _buzzTimer: 0,
    _warnPhase: 0,
    /* ---- 警报（本轮补齐）----
       _pullTimer / _rwrTimer：危险级重复音的节拍；
       _edge：提示级警报"状态翻转"记忆 —— 连续为真只响第一帧。 */
    _pullTimer: 0,
    _pullFlip: false,
    _rwrTimer: 0,
    _rwrFlip: false,
    _hullTimer: 0,
    _hullFlip: false,
    _edge: Object.create(null),
    /* ---- 座舱氛围音（纯氛围层，无游戏后果）----
       _ambGain 是总线增益的**运行值**（每帧由 updateAmbient 回写），
       _cabinTimer 是零散继电器的下一次触发倒计时（泊松式）。 */
    ambientBus: null,
    _ambGain: 0,          // 总线增益的目标值（每帧由 updateAmbient 平滑出来）
    _ambApplied: 0,       // 已经**写进** ambientBus 的值（见 updateAmbient 的说明）
    _cabinTimer: 0,

    /* ------------------------------------------------------------ 初始化 */
    init() {
      if (this.ctx) return this.ready;
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) { this.ready = false; return false; }
      try {
        this.ctx = new Ctx();
      } catch (e) {
        this.ctx = null; this.ready = false; return false;
      }
      const ctx = this.ctx;

      this.master = ctx.createGain();
      this.master.gain.value = this.muted ? 0 : CFG.audio.masterVolume;
      /* 总线末端**软削波**（第 63 轮定稿）。
         ⚠⚠ 这里原本挂的是 DynamicsCompressor —— 实测发现它把武器瞬态砍掉
         **12 dB（4 倍）**：机炮峰值 0.54 → 0.12，干扰弹 0.36 → 0.09。
         不管阈值怎么调（−12 / −2 / 0 dB 都试过），只要经过它，音色就变了。
         这就是"试听页一个音、游戏里另一个音"的真正原因。
         现在换成 WaveShaper 软削波：|x| ≤ 0.6 完全线性（一个采样都不碰），
         只有多声叠加逼近 0 dBFS 时才平滑压顶 —— 没有时间常数，不会抽吸。 */
      /* 机炮专属子链（第 91 轮）：55 Hz 连射时每发都是独立短尖峰，
         峰值几乎不涨、RMS 涨到 8 倍 —— 听感是"更响"但动态没有压平。
         用户规格要求主链带压缩器（ratio 4 / attack 1 ms / release 30 ms），
         它把 55 个尖峰的动态压平，才真正形成"脉冲墙"。
         ⚠ 只挂在机炮这一条子链上，**绝不能挂到 master**：
            第 63 轮实测过，总线压缩器会把所有武器瞬态砍掉 12 dB。 */
      this._gunBus = ctx.createGain();
      this._gunBus.gain.value = 1;
      /* 【第 92 轮】压缩器参数按"把连射的尖峰压成一条墙"来设：
         threshold −30 dB / ratio 8 / attack 2 ms / release 60 ms，makeup 2.2。
         这是"不削波前提下能到的最大响度"，实测扫描（2.2 秒连射）：
           −26/6/1.7 → pk 0.740  rms 0.217  over 0%
           −34/12/2.8 → pk 0.952  rms 0.306  over 2.24%   ← 第 94 轮改取这组
         【第 97 轮】换新配方后踩过两坑：① 快起振（0.5~3.5 ms）听着"炸"，
           被用户报破音（参考录音起振 5.9 ms，旧值快 6~10 倍）→ 起振整组放慢；
           ② makeup 3.2 实测**最坏随机波动下 pk 冲到 0.95**（压在软削波
           拐点 EDGE 0.92 上）= 真破音 → 改取 **2.6**：
           真实链路（84 Hz 排发、v=1.0）典型 pk 0.69 / rms 0.23、
           最坏波动 pk ≈ 0.78，离拐点有 ≥1.5 dB 余量。
           ⚠ 标定要走 `A._playGun` + 真实链路（或 A._gunMake 读实际值），
             别用简化复刻 —— 本轮 2.8 与 3.2 两档的假读数就是这么来的。
         ⚠ 只有先压平再补，才能做到"更响但不破"：
           直接抬烘焙电平的话，单发会在 buffer 里就削平（实测 2.40 时 pk 1.015）。 */
      const gcomp = ctx.createDynamicsCompressor();
      gcomp.threshold.value = -34;
      gcomp.knee.value = 6;
      gcomp.ratio.value = 12;
      gcomp.attack.value = 0.002;
      gcomp.release.value = 0.06;
      const gmake = ctx.createGain();
      gmake.gain.value = 2.6;
      /* 暴露给验收探针读取（避免探针里的复刻链路与实际值不同步） */
      this._gunMake = gmake;
      this._gunBus.connect(gcomp);
      gcomp.connect(gmake);
      gmake.connect(this.master);

      /* 低频"机体振动"（第 93 轮）：开火时机身结构的低频余振。
         取机炮声 → 120 Hz 低通 → 55 ms 短反馈延迟（0.32 反馈）→ 0.10 电平。
         ⚠ 电平必须压在 0.10 以下：它是"体感"，一旦抬到能单独听清就不是振动了，
           而是"低频轰鸣糊住整个炮声"。用户明确要求"不要喧宾夺主"。 */
      const rumbleLp = ctx.createBiquadFilter();
      rumbleLp.type = 'lowpass';
      rumbleLp.frequency.value = 120;
      const rumbleDly = ctx.createDelay(0.2);
      rumbleDly.delayTime.value = 0.055;
      const rumbleFb = ctx.createGain();
      rumbleFb.gain.value = 0.32;
      const rumbleG = ctx.createGain();
      rumbleG.gain.value = 0.06;   /* 第 98 轮：0.10 → 0.06，连射时低频不累积 */
      gmake.connect(rumbleLp);
      rumbleLp.connect(rumbleDly);
      rumbleDly.connect(rumbleFb); rumbleFb.connect(rumbleDly);
      rumbleDly.connect(rumbleG); rumbleG.connect(this.master);

      const shaper = ctx.createWaveShaper();
      shaper.curve = this._softClipCurve();
      shaper.oversample = '2x';
      this.master.connect(shaper);
      shaper.connect(ctx.destination);

      this._noiseBuf = this._makeNoise(2.0);
      this._buildEngine();
      /* 爆炸/发射专用总线：多层瞬态叠加时由这一级的压缩器兜住峰值，
         不会在总线上削波 —— 这也是本轮"去失真"的结构性解法
         （之前只靠压低单层增益，层数一多照样爆）。 */
      this._buildBoomBus();
      /* 座舱氛围音总线：独立一条，让路门（告警响时整族压低）靠它一个增益完成。 */
      this._buildAmbientBus();

      this.ready = true;
      return true;
    },

    /* 用户手势后调用：解锁被浏览器挂起的音频上下文 */
    resume() {
      if (!this.ctx) this.init();
      if (this.ctx && this.ctx.state === 'suspended') {
        this.ctx.resume().catch(function () {});
      }
    },

    /* 软削波曲线：|x| ≤ EDGE 线性通过，之上用 tanh 平滑压向 ±1 */
    _softClipCurve() {
      /* ⚠⚠ 【第 84 轮】EDGE 0.6 → 0.88。
         用户报"命中音效有破音"，实测根因就在这里：
           命中单发峰值 0.47（不碰限幅，干净）；
           但它和机炮同时响时总峰值 **0.925** —— 旧 EDGE=0.6 意味着
           从 0.6 就开始 tanh 压顶，0.43% 的采样被压成接近方波，听感就是"破"。
         真实混音里 0.9 附近是正常瞬态，只有逼近满刻度（±1.0 会被浏览器硬削）
         才需要出手。线性区扩到 0.92，只在最后 8% 平滑压向 ±1 ——
         这样"机炮连射 + 命中"这种常态叠加完全不被碰，只有 14 响叠满才轻压。 */
      const n = 2048, c = new Float32Array(n), EDGE = 0.92, CEIL = 0.97;
      for (let i = 0; i < n; i++) {
        const x = (i / (n - 1)) * 2 - 1;
        const a = Math.abs(x);
        /* ⚠ CEIL 0.97：oversample='2x' 在上采样时会产生过冲（Gibbs），
           曲线端点给 ±1.0 的话，输出实测能冲到 1.06，仍然被浏览器硬削。
           端点收到 0.97 后，过冲峰值落在 1.0 以内 —— 整体只降 0.26 dB，听不出来。 */
        const y = a <= EDGE ? a
          : EDGE + (1 - EDGE) * Math.tanh((a - EDGE) / (1 - EDGE));
        c[i] = (x < 0 ? -1 : 1) * y * CEIL;
      }
      return c;
    },

    _makeNoise(seconds) {
      const ctx = this.ctx;
      const len = Math.max(1, Math.floor(ctx.sampleRate * seconds));
      const buf = ctx.createBuffer(1, len, ctx.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
      return buf;
    },

    _noiseSource() {
      const s = this.ctx.createBufferSource();
      s.buffer = this._noiseBuf;
      s.loop = true;
      return s;
    },

    /* ------------------------------------------------ 爆炸/发射专用总线
       为什么单独一条：爆炸是"瞬态 + 主体 + 次声 + 尾音"四层同时起振，
       峰值天然是单层的 2~3 倍；靠压低每一层来防削波，结果是"不炸了但也不响了"。
       正确做法是给这一族音效一条自己的总线：入口增益先给足（保住冲击力），
       末端挂一个**限幅器**把峰值兜住 —— 听感是"更响更实但不会破"。
       【本轮实测校准】满油门引擎 RMS ≈ 0.036，而爆炸原本只有 0.023 ——
       爆炸比引擎还轻，等于被引擎盖掉。所以入口增益 0.9 → 2.6，
       压缩器从"压扁"（threshold -10 / ratio 14）改成"限幅"
       （threshold -6 / ratio 8）：只兜峰值，不牺牲响度。 */
    _buildBoomBus() {
      const ctx = this.ctx;
      const g = ctx.createGain();
      g.gain.value = 2.6;
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -6;
      comp.knee.value = 6;
      comp.ratio.value = 8;
      comp.attack.value = 0.003;    // 快攻击：瞬态一冒头就兜住
      comp.release.value = 0.18;
      g.connect(comp);
      comp.connect(this.master);
      this.boomBus = g;
    },

    /* ------------------------------------------------------------ 发动机 */
    /* 【本轮 v3：真喷气感的关键是"噪声为主、音调为辅"】
       v2 仍以响亮的锯齿波为主体 —— 锯齿波自带"电流蜂鸣"谐波列，
       无论如何调都会读成"电机/螺旋桨"。真实涡喷/涡扇在座舱里的听感
       更像一台巨型吹风机：主体是**纯噪声轰鸣**，音调成分只是一层
       较高频率的**纯哨音**（涡轮叶片通过谐波，接近正弦、没有毛刺）。
       因此 v3 的配比彻底反过来：
        A. 主轰鸣（主导）—— 白噪声过低通，随油门开合，加 LFO 湍流抖动；
        B. 涡轮哨音（点缀）—— 锯齿对过**高 Q 带通**提取近正弦的"啸叫"，
           基频 520~1080 Hz（真实叶频段），音量刻意压小；
        C. 尾喷嘶声 —— 高通宽频噪声，油门/加力越大越"呼"；
        D. 亚音隆隆 —— 极低音量正弦垫底。
       锯齿波只作为带通的激励源存在，听不到它本身的蜂鸣感。 */
    _buildEngine() {
      const ctx = this.ctx;

      const bus = ctx.createGain();
      bus.gain.value = 0;
      this.engineBus = bus;

      const shape = ctx.createGain();
      shape.gain.value = 1.0;
      shape.connect(bus);
      bus.connect(this.master);

      // ---- A. 主轰鸣：白噪声 → 低通（随油门开合）----
      const roarNoise = this._noiseSource();
      const roarLp = ctx.createBiquadFilter();
      roarLp.type = 'lowpass';
      roarLp.frequency.value = 480;
      roarLp.Q.value = 0.4;
      const roarGain = ctx.createGain();
      roarGain.gain.value = 0.20;
      roarNoise.connect(roarLp);
      roarLp.connect(roarGain);
      roarGain.connect(shape);

      // 湍流抖动：LFO 轻微调制轰鸣增益。【v6】深度 0.10 → 0.035：
      // 之前的"气流翻涌"被用户听成不好听的"回旋声"，只留一点点活性。
      const roarLfo = ctx.createOscillator();
      roarLfo.type = 'sine';
      roarLfo.frequency.value = 11;
      const roarLfoAmt = ctx.createGain();
      roarLfoAmt.gain.value = 0.035;
      roarLfo.connect(roarLfoAmt);
      roarLfoAmt.connect(roarGain.gain);
      roarLfo.start();

      // ---- B. 涡轮哨音：锯齿对 → 高 Q 带通（提取近正弦啸叫）----
      const whineBp = ctx.createBiquadFilter();
      whineBp.type = 'bandpass';
      whineBp.frequency.value = 900;
      whineBp.Q.value = 4.0;          // 高 Q → 哨音纯净、无锯齿毛刺

      const osc1 = ctx.createOscillator();
      osc1.type = 'sawtooth';
      osc1.frequency.value = 620;

      const osc2 = ctx.createOscillator();
      osc2.type = 'sawtooth';
      /* 【v6】失谐 1.006 → 1.0（同频）：之前的极小失谐会产生约 5Hz 拍频，
         听感是"回旋/飘忽"的旋转感 —— 用户不喜欢，改回纯同频叠加。 */
      osc2.frequency.value = 620;

      const g1 = ctx.createGain(); g1.gain.value = 0.50;
      const g2 = ctx.createGain(); g2.gain.value = 0.34;
      const whineGain = ctx.createGain(); whineGain.gain.value = 0.20;

      osc1.connect(g1); osc2.connect(g2);
      g1.connect(whineBp); g2.connect(whineBp);
      whineBp.connect(whineGain);
      whineGain.connect(shape);

      // ---- C. 尾喷嘶声：高通宽频噪声 ----
      const exhNoise = this._noiseSource();
      const exhHp = ctx.createBiquadFilter();
      exhHp.type = 'highpass';
      exhHp.frequency.value = 1100;
      const exhGain = ctx.createGain();
      exhGain.gain.value = 0.06;
      exhNoise.connect(exhHp);
      exhHp.connect(exhGain);
      exhGain.connect(shape);

      // ---- D. 亚音隆隆（极低音量垫底） ----
      const oscSub = ctx.createOscillator();
      oscSub.type = 'sine';
      oscSub.frequency.value = 42;
      const gSub = ctx.createGain(); gSub.gain.value = 0.10;
      oscSub.connect(gSub);
      gSub.connect(shape);

      osc1.start(); osc2.start(); oscSub.start();
      roarNoise.start(); exhNoise.start();

      // 风噪（独立于发动机，随空速）
      const windSrc = this._noiseSource();
      const windLp = ctx.createBiquadFilter();
      windLp.type = 'lowpass';
      windLp.frequency.value = 700;
      windLp.Q.value = 0.5;
      const windHp = ctx.createBiquadFilter();
      windHp.type = 'highpass';
      windHp.frequency.value = 180;
      const windGain = ctx.createGain();
      windGain.gain.value = 0;
      windSrc.connect(windHp); windHp.connect(windLp);
      windLp.connect(windGain); windGain.connect(this.master);
      windSrc.start();

      this._engine = {
        osc1: osc1, osc2: osc2, oscSub: oscSub,
        whineBp: whineBp, whineGain: whineGain,
        roarLp: roarLp, roarGain: roarGain,
        exhHp: exhHp, exhGain: exhGain
      };
      this._wind = { lp: windLp, gain: windGain };
    },

    /* 每帧调用：把飞行状态映射到音色（用 setTargetAtTime 平滑，避免爆音） */
    updateEngine(dt, throttle, burner, speed, playerAlive) {
      if (!this.ready) return;
      const t = this.ctx.currentTime;
      const tc = 0.06;
      const E = this._engine;

      if (!playerAlive) {
        E.roarLp.frequency.setTargetAtTime(240, t, 0.35);
        this.engineBus.gain.setTargetAtTime(0.0, t, 0.5);
        this._wind.gain.gain.setTargetAtTime(0.0, t, 0.4);
        return;
      }

      /* 涡轮哨音：基频 520 ~ 1080 Hz（真实叶频段），随油门爬升；
         带通中心跟着基频走（约 1.7 倍），高 Q 把锯齿激励滤成纯哨音。 */
      const f = (520 + throttle * 560) * (burner ? 1.08 : 1.0);
      E.osc1.frequency.setTargetAtTime(f, t, tc);
      E.osc2.frequency.setTargetAtTime(f * 1.006, t, tc);
      E.whineBp.frequency.setTargetAtTime(f * 1.7, t, 0.12);

      /* 低频隆隆：40 ~ 54 Hz，极低音量，只提供座舱体感 */
      E.oscSub.frequency.setTargetAtTime(40 + throttle * 14, t, tc);

      /* 主轰鸣：低通随油门开合（"气流通道"越推越大）。
         【v5 降噪】用户反馈"吵"：轰鸣再降（0.24+0.24 → 0.15+0.15）。 */
      E.roarLp.frequency.setTargetAtTime(
        320 + throttle * 560 + (burner ? 220 : 0), t, 0.15);
      E.roarGain.gain.setTargetAtTime(
        0.15 + throttle * 0.15 + (burner ? 0.05 : 0), t, 0.12);

      /* 尾喷嘶声：高通开门 + 增益随油门/加力。【v5】高频嘶声是"吵"的
         主要来源，增益再降、加力补偿同步收缩。 */
      E.exhHp.frequency.setTargetAtTime(1000 + throttle * 900, t, 0.15);
      E.exhGain.gain.setTargetAtTime(
        0.03 + throttle * 0.12 + (burner ? 0.10 : 0), t, 0.12);

      /* 涡轮哨音：【v4】0.10+0.12 → 0.15+0.16，噪声回落后
         哨音重新可闻，成为第二主体。 */
      E.whineGain.gain.setTargetAtTime(0.15 + throttle * 0.16, t, 0.12);

      /* 【v5 降噪】总线总音量整体下调：0.42+0.58 → 0.30+0.45，
         加力增益 1.25 → 1.15 —— 满油门/加力时不再压耳。 */
      const vol = CFG.audio.engineVolume * (0.30 + throttle * 0.45) * (burner ? 1.15 : 1.0);
      this.engineBus.gain.setTargetAtTime(vol, t, 0.10);

      // 风噪：空速的听觉映射。【本轮】增益 0.26 → 0.20、
      // 低通上限 420+sp*1700 → 420+sp*1350：高速时的"沙沙"更柔和不刺耳
      const sp = U.clamp01((speed - 40) / 380);
      this._wind.gain.gain.setTargetAtTime(sp * sp * 0.20, t, 0.14);
      this._wind.lp.frequency.setTargetAtTime(420 + sp * 1350, t, 0.14);
    },

    /* --------------------------------------------------------- 限流工具 */
    _allow(key, gap) {
      if (!this.ready) return false;
      const now = this.ctx.currentTime;
      const last = this._last[key];
      if (last !== undefined && now - last < gap) return false;
      this._last[key] = now;
      return true;
    },

    /* 距离衰减：0 近 → 1 远。
       注意必须挡掉 NaN/Infinity —— Web Audio 的 AudioParam 收到非有限值会直接抛
       TypeError，一个坏坐标就能把整条音频链打断，所以这里做硬防御。 */
    _atten(distance, far) {
      if (distance === undefined || !isFinite(distance)) return 1;
      return U.clamp(1 - distance / (far || 2200), 0.02, 1);
    },

    /* 所有合成参数的总闸门 */
    _finite() {
      for (let i = 0; i < arguments.length; i++) {
        if (!isFinite(arguments[i])) return false;
      }
      return true;
    },

    /* -------------------------------------------------------------- 机炮 */
    /* 【本轮·双发】一次开火事件排**两个**发声点：第二声落在半个"开火间隔"
       处（_gunEchoOffset），于是耳朵听到的炮声次数 = 实际开火次数的 2 倍，
       而子弹仍按 gun.rpm 原样发射 —— 用户要的"只动音效"。
       ⚠ 第二声**不另起定时器**，直接写在同一时刻轴上：Web Audio 本来就按
       时间戳排程（排未来时刻的 gain 自动化是标准用法），既精确又不会在
       切标签页时攒下一堆欠账。影子声**不经过 _allow**，否则会被节流吞掉
       （玩家 42 发/秒时第一声已被节流砍到 ~22 声/秒，40ms 后的影子必然
       落在 gap 内），双发就整个失效了。
       interval 由调用点传入（玩家 60/rpm、敌机 60/(rpm×rof)）；漏传时退到
       0.024（≈玩家 2520 rpm），保证任何时候都还是双发。 */
    /* ================= 机炮（第 91 轮：C03 抬频版 + 音效射速解耦） =================
       两件事：

       ① 音色 = 试听页 gun10fast 的 **C03**（206→146 Hz）再抬一档到 **238→168 Hz**，
          并保留"机件撞击"层（2.8 kHz / Q14 / 6 ms）—— 那是供弹机构每打一发的"咔"。

       ② **音效射速与实弹解耦**：
          实弹仍是 `CFG.player.gun.rpm 2520`（42 发/秒），一发都没多打；
          但音效按 **GUN_SFX_HZ = 70 Hz**（≈4200 发/分）排发，玩家听到的是"更快的炮"。
          调度**不用 setTimeout**：每次 `gun()` 被调用时，就把未来 26 ms 内的发一次排完，
          因为排的时刻是 `ctx.currentTime + n/55`，所以它跟着音频时钟走 ——
          暂停、掉帧、后台切回都不会乱序。

       ⚠ 单发走**预渲染 buffer + playbackRate 变速**（与试听页同一套做法）：
         70 Hz 下每秒要发 70 次，如果每次现建十几个节点，手机会扛不住；
         预渲染之后每发只有 BufferSource + Gain 两个节点。
       ⚠ 建库是异步的（5 个 OfflineAudioContext），首次 `gun()` 触发。建库期间静默 ——
         实测只要几十毫秒，而玩家从大厅到开火必超过这个时间。 */
    _gunBank: null,
    _gunBanking: false,
    _gunNext: 0,
    _gunBus: null,

    /* 玩家机炮（第 99 轮：连续循环）。
       调用点仍是 10-player 的"每发子弹一次 gun(1.0, interval)"，
       但这里不再逐发排声音，只维护两件事：
         ① 第一次开火触发循环烘焙；烘好后起播一条 2 秒无缝循环；
         ② 每发调用刷新 `_gunFireT`，updateAmbient 里超过 90 ms 没刷新
            就判定停火 → 淡出（见 gunStop）。
       为什么改：旧的 26 ms 窗口排发有量化误差，相邻发的间隔不是严格等距，
       听感上就是"一抖一抖的破"。连续循环把时间轴交给音频线程，
       间隔绝对均匀。 */
    gun(vol, interval) {
      if (!this.ready) return;
      const ctx = this.ctx;
      const v = (vol === undefined ? 0.9 : vol) * CFG.audio.sfxVolume;
      if (!this._finite(v, v)) return;
      this._gunFireT = ctx.currentTime;

      if (!this._gunLoop) {
        if (!this._gunBank) { this._buildGunBank(); return; }
        if (!this._buildGunLoop()) return;
      }
      if (this._gunLoopSrc) return;                 // 已经在响

      const t = ctx.currentTime;
      const src = ctx.createBufferSource();
      src.buffer = this._gunLoop;
      src.loop = true;
      const g = ctx.createGain();
      /* 10 ms 起音：直接满电平起播会在静音→满幅的跳变处产生"咔" */
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(v * GUN_LOOP_LEVEL, t + 0.010);
      src.connect(g);
      g.connect(this._gunBus || this.master);
      src.start(t);
      this._gunLoopSrc = src;
      this._gunLoopG = g;
      void interval;
    },

    /* 停火：40~60 ms 指数淡出（硬停会在波形中间截断，听起来就是"啪"） */
    gunStop(fade) {
      if (!this._gunLoopSrc) return;
      const ctx = this.ctx, t = ctx.currentTime;
      const f = Math.max(0.02, fade === undefined ? 0.05 : fade);
      const src = this._gunLoopSrc, g = this._gunLoopG;
      this._gunLoopSrc = null;
      this._gunLoopG = null;
      try {
        g.gain.cancelScheduledValues(t);
        g.gain.setValueAtTime(Math.max(0.0005, g.gain.value || 0.0005), t);
        g.gain.exponentialRampToValueAtTime(0.0004, t + f);
        src.stop(t + f + 0.02);
      } catch (e) {
        try { src.stop(); } catch (e2) { /* 已停 */ }
      }
    },

    /* 连续机炮循环的拼装（第 99 轮）。
       不再"重新烘 168 发"（那要 1 秒以上，首发会延迟），而是**拿已烘好的
       8 个变体直接拼**：按 84 Hz 网格逐发写入 2.000 s 的缓冲，
       每发随机取变体 + 音高散布 0.96~1.04 + 音量抖动，越界部分用取模
       折回开头 —— 天然无缝，纯 JS 采样运算，毫秒级完成。
       音色 100% 等于变体（同一份 GUN_RECIPE），只是时间轴绝对均匀。 */
    /* 排一发（从变体池随机取 + playbackRate 0.96~1.04 变速 + 音量抖动） */
    /* 排一发。`muffle`（Hz）可选：传了就在源后面串一个低通，
       用于 AI 的距离闷化（远处机炮只剩低频，高频被空气吃掉）。 */
    _playGun(t, v, muffle) {
      const bank = this._gunBank;
      if (!bank || !bank.length) return;
      const ctx = this.ctx;
      const src = ctx.createBufferSource();
      src.buffer = bank[(Math.random() * bank.length) | 0];
      src.playbackRate.value = 0.94 + Math.random() * 0.12;   /* 第 98 轮：散布加大，抑制相干叠加 */
      const g = ctx.createGain();
      g.gain.value = v * (0.94 + Math.random() * 0.12);
      if (muffle && muffle < 12000) {
        const f = ctx.createBiquadFilter();
        f.type = 'lowpass';
        f.frequency.value = muffle;
        src.connect(f); f.connect(g);
      } else {
        src.connect(g);
      }
      g.connect(this._gunBus || this.master);
      src.start(t);
    },

    _buildGunLoop() {
      if (this._gunLoop) return true;
      const bank = this._gunBank;
      if (!bank || !bank.length || !this.ctx) return false;
      const ctx = this.ctx;
      const sr = bank[0].sampleRate;
      const L = Math.round(sr * GUN_LOOP_BEATS / GUN_LOOP_HZ);   // 2.000 s
      const step = sr / GUN_LOOP_HZ;
      const out = new Float32Array(L);
      for (let k = 0; k < GUN_LOOP_BEATS; k++) {
        const src = bank[(Math.random() * bank.length) | 0];
        const d = src.getChannelData(0);
        const rate = 0.96 + Math.random() * 0.08;
        const gain = 0.94 + Math.random() * 0.12;
        const startI = Math.round(k * step) % L;
        const n = Math.min(Math.floor(d.length / rate), d.length - 2);
        for (let i = 0; i < n; i++) {
          const pos = i * rate;
          const i0 = pos | 0;
          const frac = pos - i0;
          const v = (d[i0] + (d[i0 + 1] - d[i0]) * frac) * gain;
          out[(startI + i) % L] += v;
        }
      }
      /* 归一化到单发量级（168 发叠加会把峰值顶穿） */
      let pk = 0;
      for (let i = 0; i < L; i++) { const a = Math.abs(out[i]); if (a > pk) pk = a; }
      const k2 = pk > 0 ? GUN_LOOP_PEAK / pk : 1;
      if (k2 !== 1) for (let i = 0; i < L; i++) out[i] *= k2;
      const loop = ctx.createBuffer(1, L, sr);
      loop.getChannelData(0).set(out);
      this._gunLoop = loop;
      return true;
    },

    _buildGunBank() {
      if (this._gunBanking) return;
      this._gunBanking = true;
      const sr = 48000, dur = 0.075, N = 8;   /* 第 98 轮：5 → 8，降重叠相干 */
      const jobs = [];
      for (let n = 0; n < N; n++) {
        try {
          const off = new OfflineAudioContext(1, Math.ceil(sr * dur), sr);
          this._bakeGun(off, 9000 + n * 7919);
          jobs.push(off.startRendering());
        } catch (e) { /* 旧浏览器没有 OfflineAudioContext：留空，走即时合成兜底 */ }
      }
      if (!jobs.length) { this._gunBanking = false; return; }
      Promise.all(jobs).then((list) => {
        this._gunBank = list;
        this._gunBanking = false;
        /* 变体池就绪后立刻把连续循环拼好（纯 JS 采样运算，几毫秒），
           这样真正开火时零延迟 —— 否则首发要等拼接。 */
        try { this._buildGunLoop(); } catch (e) { /* 忽略：下次 gun() 再试 */ }
      }, () => { this._gunBanking = false; });
    },

    /* 烘焙一发（第 97 轮：按 GUN_RECIPE 的六层配方重做）。
       旧版是"扫频正弦 + 470 Hz 带通"，能量全在 150~400 Hz，
       800 Hz 以上没有"噼啪"成分 ⇒ 听着像蜂鸣器。
       新版：宽带爆破打底 + 破空脆响在中高频 + 金属/脆点提供颗粒感，
       各层独立包络、滤波器固定（不做扫频滤波，避免"AI 味"）。 */
    _gunShotInto(off, out, t0, seed) {
      const sr = off.sampleRate;
      const t = t0;
      let sd = seed >>> 0;
      const r = function () { sd = (sd * 1664525 + 1013904223) >>> 0; return sd / 4294967296; };
      const L = GUN_BAKE_LEVEL;
      const R = GUN_RECIPE;
      const dest = out;

      const nb = off.createBuffer(1, Math.ceil(sr * 0.05), sr);
      const nd = nb.getChannelData(0);
      for (let i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;
      const src = off.createBufferSource(); src.buffer = nb; src.loop = true;

      /* ⑦ 高频斜坡：所有层先汇到这里再出去。参考录音的顶部滚降很快
         （6.4 kHz 以上比中频低 23 dB），不加这个斜坡噪声层会把毛刺
         带到 12 kHz 以上，听着发"毛"。 */
      const tilt = off.createBiquadFilter();
      tilt.type = 'highshelf';
      tilt.frequency.value = R.tilt.f;
      tilt.gain.value = R.tilt.g;
      tilt.connect(dest);

      /* ① 低频爆破：宽带闷响 + 100 Hz 高通（切掉与排发频率同相的子频段） */
      const rf = off.createBiquadFilter();
      rf.type = 'lowpass';
      rf.frequency.value = R.rumble.f * (1 + (r() - 0.5) * 0.10);
      rf.Q.value = R.rumble.q;
      const rhp = off.createBiquadFilter();
      rhp.type = 'highpass';
      rhp.frequency.value = R.rumble.hp;
      rhp.Q.value = 0.7;
      const rg = off.createGain();
      rg.gain.setValueAtTime(0, t);
      rg.gain.linearRampToValueAtTime(R.rumble.g * L, t + R.rumble.a);
      rg.gain.exponentialRampToValueAtTime(0.0006, t + R.rumble.d);
      src.connect(rf); rf.connect(rhp); rhp.connect(rg); rg.connect(tilt);

      /* ②③④⑤ 噪声层（各带独立中心频率与包络） */
      const layer = function (cfg) {
        const f = off.createBiquadFilter();
        f.type = 'bandpass';
        f.frequency.value = cfg.f * (1 + (r() - 0.5) * 0.08);
        f.Q.value = cfg.q;
        const g = off.createGain();
        g.gain.setValueAtTime(0, t);
        g.gain.linearRampToValueAtTime(cfg.g * L, t + cfg.a);
        g.gain.exponentialRampToValueAtTime(0.0006, t + cfg.d);
        src.connect(f); f.connect(g); g.connect(tilt);
      };
      layer(R.body);
      layer(R.crack);
      layer(R.metal);
      layer(R.spark);

      /* ⑥ 低频体感：一点正弦，给胸腔共振（幅度刻意压低，不许变成"嗡"） */
      const o = off.createOscillator();
      o.type = 'sine';
      o.frequency.setValueAtTime(R.thump.f0 * (1 + (r() - 0.5) * 0.06), t);
      o.frequency.exponentialRampToValueAtTime(R.thump.f1, t + 0.020);
      const og = off.createGain();
      og.gain.setValueAtTime(0, t);
      og.gain.linearRampToValueAtTime(R.thump.g * L, t + R.thump.a);
      og.gain.exponentialRampToValueAtTime(0.0006, t + R.thump.d);
      o.connect(og); og.connect(tilt);
      o.start(t); o.stop(t + 0.05);

      src.start(t); src.stop(t + 0.045);
    },

    _bakeGun(off, seed) { this._gunShotInto(off, off.destination, 0.0005, seed); },

    /* 单发（开发者试听台用；bank 未就绪时也走这里兜底）。
       ⚠ 必须与 _bakeGun 的配方一致 —— 否则变体池还没烘好的头几发
         会是另一种音色，听着像"换了把枪"。 */
    _gunShot(v, off) {
      const t0 = this.ctx.currentTime + (off || 0);
      if (this._gunBank) { this._playGun(t0, v); return; }
      const ctx = this.ctx;
      const t = t0;
      const L = GUN_BAKE_LEVEL * v;
      const R = GUN_RECIPE;

      const src = this._noiseSource();
      const tilt = ctx.createBiquadFilter();
      tilt.type = 'highshelf';
      tilt.frequency.value = R.tilt.f;
      tilt.gain.value = R.tilt.g;
      tilt.connect(this.master);
      const mk = function (type, hz, q, g, a, d) {
        const f = ctx.createBiquadFilter();
        f.type = type; f.frequency.value = hz; if (q) f.Q.value = q;
        const gg = ctx.createGain();
        gg.gain.setValueAtTime(0, t);
        gg.gain.linearRampToValueAtTime(g * L, t + a);
        gg.gain.exponentialRampToValueAtTime(0.0006, t + d);
        src.connect(f); f.connect(gg); gg.connect(tilt);
      }.bind(this);
      /* ① 低频爆破：低通 → 高通（与 _bakeGun 同构） */
      const rlp = ctx.createBiquadFilter();
      rlp.type = 'lowpass'; rlp.frequency.value = R.rumble.f; rlp.Q.value = R.rumble.q;
      const rhp = ctx.createBiquadFilter();
      rhp.type = 'highpass'; rhp.frequency.value = R.rumble.hp; rhp.Q.value = 0.7;
      const rgc = ctx.createGain();
      rgc.gain.setValueAtTime(0, t);
      rgc.gain.linearRampToValueAtTime(R.rumble.g * L, t + R.rumble.a);
      rgc.gain.exponentialRampToValueAtTime(0.0006, t + R.rumble.d);
      src.connect(rlp); rlp.connect(rhp); rhp.connect(rgc); rgc.connect(tilt);
      mk('bandpass', R.body.f, R.body.q, R.body.g, R.body.a, R.body.d);
      mk('bandpass', R.crack.f, R.crack.q, R.crack.g, R.crack.a, R.crack.d);
      mk('bandpass', R.metal.f, R.metal.q, R.metal.g, R.metal.a, R.metal.d);
      mk('bandpass', R.spark.f, R.spark.q, R.spark.g, R.spark.a, R.spark.d);
      src.start(t); src.stop(t + 0.045);

      const o = ctx.createOscillator();
      o.type = 'sine';
      o.frequency.setValueAtTime(R.thump.f0, t);
      o.frequency.exponentialRampToValueAtTime(R.thump.f1, t + 0.020);
      const og = ctx.createGain();
      og.gain.setValueAtTime(0, t);
      og.gain.linearRampToValueAtTime(R.thump.g * L, t + R.thump.a);
      og.gain.exponentialRampToValueAtTime(0.0006, t + R.thump.d);
      o.connect(og); og.connect(tilt);
      o.start(t); o.stop(t + 0.05);
    },

    /* 敌我双方 AI 开火（敌机与友军都走这条）：更闷、更远。
       专属音色：低通 520~820 Hz 的闷响（不与玩家共用 _gunBank）。
       整体响度旋钮：EGUN_GAIN，1.0 = 更早一版，当前 1.6（按用户要求提响）。
       双发：与玩家机炮同一套做法，第二声落在半个开火间隔处。 */
    enemyGun(distance, interval) {
      if (!this._allow('egun', 0.05)) return;
      if (distance === undefined || !isFinite(distance)) distance = 0;
      if (distance > 1600) return;
      const EGUN_GAIN = 1.6;                       // AI 机炮整体响度系数
      const att = Math.min(this._atten(distance, 1600) * 0.85 + 0.12, 0.85);
      const v = att * CFG.audio.sfxVolume * EGUN_GAIN;
      this._egunShot(v, 0);
      this._egunShot(v, this._gunEchoOffset(interval));
    },

    /* 双发间隔 = 半个开火间隔。下限 0.012 s：后期 AI 的 scale.rof 把射速
       顶得很高时，影子不能贴到本体身上（那会变成一坨而不是两响）。 */
    _gunEchoOffset(interval) {
      const iv = (isFinite(interval) && interval > 0) ? interval : 0.024;
      return Math.max(iv * 0.5, 0.012);
    },

    /* AI 机炮的单次发声（off 同上） */
    _egunShot(v, off) {
      const ctx = this.ctx;
      const t = ctx.currentTime + off;
      const src = this._noiseSource();
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = U.rand(520, 820);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(0.30 * v, t + 0.004);
      g.gain.exponentialRampToValueAtTime(0.0008, t + 0.11);
      src.connect(lp); lp.connect(g); g.connect(this.master);
      src.start(t); src.stop(t + 0.14);
    },

    /* -------------------------------------------------------------- 爆炸 */
    /* 【v8 重构】旧版 = "白噪声下扫低通 + 正弦下扫"，听感是"嘶——"，
       缺的是**起爆瞬态**与**低频冲击**。真实爆炸的包络是：
         ① 起爆 crack（几毫秒的宽带尖峰，全频段一起响）→ "啪"
         ② 主体爆轰（低频噪声，快起振 + 中速衰减）→ 主"轰"
         ③ 次声冲击（正弦快速下扫）→ 胸腔体感
         ④ 尾音轰鸣（长低频噪声缓慢衰减）→ 体积与余响
       额外加"距离闷化"：距离越远整体低通越低 —— 远处的爆炸是闷响，
       本就听不到高频，这一层同时天然消掉了多余的"嘶"。
       size 决定时长与低频比例（大爆炸更闷更长），distance 决定响度与闷度。 */
    explosion(size, distance) {
      if (!this.ready) return;
      if (distance === undefined || !isFinite(distance)) distance = 0;
      if (distance > 1800) return;                 // 远处坠机：不播放
      const att = this._atten(distance, 1800) * 0.62 + 0.10;
      if (att < 0.04) return;
      const ctx = this.ctx;
      const t = ctx.currentTime;
      const s = U.clamp(size || 1, 0.4, 3.0);
      const v = Math.min(att, 0.72) * CFG.audio.sfxVolume *
        U.clamp(1.15 - s * 0.10, 0.7, 1.15);
      const out = this.boomBus || this.master;

      /* 距离闷化：近处 9 kHz（全频），远处收到 1.3 kHz（只剩闷响）。
         三层的干声都从这里过，等于一个"随距离变化的空气吸收"。 */
      const muffle = ctx.createBiquadFilter();
      muffle.type = 'lowpass';
      muffle.frequency.value = U.lerp(9000, 1300, U.clamp01(distance / 1800));
      muffle.Q.value = 0.6;
      muffle.connect(out);

      /* ---- ① 起爆瞬态：3~7 kHz 带通噪声，20ms 内烧完 ----
         这一层是"炸"与"嘶"的分界线：没有它就只是漏气声。
         峰值 0.85 —— 靠 boomBus 的压缩器兜住，不用为了"不破"而压低；
         压低了反而变成"没炸点"的闷响（v7 的教训）。
         【本轮修整】中心 4200 → 3600 Hz、Q 0.8 → 0.7、衰减 45 → 55 ms：
         更宽的频带把"叮"的金属感磨掉，留一个更厚实的"啪"。 */
      const crack = this._noiseSource();
      const cBp = ctx.createBiquadFilter();
      cBp.type = 'bandpass';
      cBp.frequency.value = 3600;
      cBp.Q.value = 0.7;
      const cg = ctx.createGain();
      cg.gain.setValueAtTime(0, t);
      cg.gain.linearRampToValueAtTime(0.85 * v, t + 0.002);          // 2ms 起爆
      cg.gain.exponentialRampToValueAtTime(0.0008, t + 0.055);
      crack.connect(cBp); cBp.connect(cg); cg.connect(muffle);
      crack.start(t); crack.stop(t + 0.09);

      /* ---- ② 主体爆轰：低频噪声，1 秒内从 ~900Hz 下扫到 110Hz ----
         大爆炸起步更低（size 越大 lpStart 越小）= 更闷更厚。
         【本轮修整】Q 1.2 → 0.9：原来的微共振会在爆轰上叠一个音调峰，
         容易被读成"哨"；去掉共振后是更干净的"轰"。 */
      const body = this._noiseSource();
      const bLp = ctx.createBiquadFilter();
      bLp.type = 'lowpass';
      bLp.frequency.setValueAtTime(U.clamp(900 / Math.sqrt(s), 320, 900), t + 0.01);
      bLp.frequency.exponentialRampToValueAtTime(110, t + 0.30 * s);
      bLp.Q.value = 0.9;
      const bg = ctx.createGain();
      const bDur = 0.34 + 0.22 * s;
      bg.gain.setValueAtTime(0, t);
      bg.gain.linearRampToValueAtTime(0.95 * v, t + 0.006);          // 6ms 快起振
      bg.gain.exponentialRampToValueAtTime(0.0008, t + bDur);
      body.connect(bLp); bLp.connect(bg); bg.connect(muffle);
      body.start(t); body.stop(t + bDur + 0.05);

      /* ---- ③ 次声冲击：正弦 90→30 Hz，直接进总线（不经闷化，保住体感）---- */
      const thump = ctx.createOscillator();
      thump.type = 'sine';
      thump.frequency.setValueAtTime(U.clamp(112 / Math.pow(s, 0.5), 46, 112), t);
      thump.frequency.exponentialRampToValueAtTime(30, t + 0.16 * s);
      const tg = ctx.createGain();
      const tDur = 0.22 + 0.16 * s;
      tg.gain.setValueAtTime(0, t);
      tg.gain.linearRampToValueAtTime(0.80 * v, t + 0.008);
      tg.gain.exponentialRampToValueAtTime(0.001, t + tDur);
      thump.connect(tg); tg.connect(out);
      thump.start(t); thump.stop(t + tDur + 0.05);

      /* ---- ④ 尾音轰鸣：长低频噪声，缓慢衰减（体积感/回声余响）---- */
      const tail = this._noiseSource();
      const tLp = ctx.createBiquadFilter();
      tLp.type = 'lowpass';
      tLp.frequency.setValueAtTime(220, t);
      tLp.frequency.exponentialRampToValueAtTime(90, t + 0.9 * s);
      tLp.Q.value = 0.7;
      const tg2 = ctx.createGain();
      const tailDur = 0.75 + 0.45 * s;
      tg2.gain.setValueAtTime(0, t);
      tg2.gain.linearRampToValueAtTime(0.30 * v, t + 0.05);          // 缓入 → 像余响
      tg2.gain.exponentialRampToValueAtTime(0.0006, t + tailDur);
      tail.connect(tLp); tLp.connect(tg2); tg2.connect(muffle);
      tail.start(t); tail.stop(t + tailDur + 0.05);
    },

    /* ---------------------------------------------------------- 命中反馈 */
    hitArmor(distance) {           // 打中敌机（G02「双爆」）
      /* ============ 【第 85 轮 · 临时停用】============
         用户要求「先暂时取消播放命中音效」。**只在这个函数里加一行 return**，
         调用点（12-game:287 对空、18-sea:2347 对海）一律不动 ——
         将来要恢复，删掉下面这行 `return;` 即可，别去找调用点。
         注：命中判定、得分、飘字、HUD 命中提示全都不受影响，只是没声音。 */
      return;

      /* 【第 74 轮】用户指定：命中敌机统一成试听页 gun20 的 **G02「双爆」**。
         配方与页面 1:1（主增益 0.85 + 软削波，同一条链路）：
           噪声  带通 700/Q1.0  0.58  40 ms  ← 第一记炮膛
                 18 ms 后 带通 640/Q1.2 0.34 40 ms  ← 第二记，更重
                 高通 2600      0.34   8 ms  ← 起音的爆点
           低频  正弦 120→60     0.58  75 ms
                 18 ms 后 112→56 0.34  70 ms
         ⚠ 两次命中间隔可能小于 90 ms，`_allow` 保持 0.03 —— 重叠是设计意图
         （连续命中本来就是"啪啪啪"叠起来的）。 */
      if (!this._allow('hit', 0.03)) return;
      const att = this._atten(distance, 1800);
      if (att < 0.1) return;
      const ctx = this.ctx;
      const t = ctx.currentTime;
      /* ---- 多次命中自动分摊（第 84 轮）----
         机炮扫射时可能**一帧内同时命中 2~3 架**（每架各调一次 hitArmor），
         三层 0.45 直接叠到 ~1.3 —— 这才是玩家听到的"破"。
         按 1/√n 分摊：3 架齐中时每层降到 0.58 倍，总能量约 1.7 倍而不是 3 倍。
         单发不受影响（n=1 时系数 1.0），所以打击感一点没减。 */
      const now = this.ctx.currentTime;
      const times = this._hitTimes || (this._hitTimes = []);
      /* ⚠ 窗口只能取**极短**（8 ms ≈ 同一帧）。取 90 ms 会把"密集扫射"当成
         叠加来分摊 —— 命中频率本来是 33 Hz，那样每一发都会被压到 0.58 倍，
         整体反而变小声。这里只针对"同一帧内多个目标各调一次"。 */
      while (times.length && now - times[0] > 0.008) times.shift();
      times.push(now);
      const share = 1 / Math.sqrt(times.length);
      const v = att * CFG.audio.sfxVolume * HIT_ARMOR_LEVEL * share;
      if (!this._finite(t, v)) return;

      const src = this._noiseSource();
      const boom = (at, type, hz, q, peak, dec) => {
        const f = ctx.createBiquadFilter();
        f.type = type;
        f.frequency.value = hz;
        if (q) f.Q.value = q;
        const g = ctx.createGain();
        g.gain.setValueAtTime(0, t + at);
        g.gain.linearRampToValueAtTime(peak * v, t + at + 0.0015);
        g.gain.exponentialRampToValueAtTime(0.0006, t + at + dec);
        src.connect(f); f.connect(g); g.connect(this.master);
      };
      boom(0, 'bandpass', 700, 1.0, 0.58, 0.040);
      boom(0.018, 'bandpass', 640, 1.2, 0.34, 0.040);
      boom(0, 'highpass', 2600, 0, 0.34, 0.008);
      src.start(t); src.stop(t + 0.09);

      const thump = (at, f0, f1, peak, dec) => {
        const o = ctx.createOscillator();
        o.type = 'sine';
        o.frequency.setValueAtTime(f0, t + at);
        o.frequency.exponentialRampToValueAtTime(f1, t + at + dec * 0.9);
        const g = ctx.createGain();
        g.gain.setValueAtTime(0, t + at);
        g.gain.linearRampToValueAtTime(peak * v, t + at + 0.002);
        g.gain.exponentialRampToValueAtTime(0.0006, t + at + dec);
        o.connect(g); g.connect(this.master);
        o.start(t + at); o.stop(t + at + dec + 0.01);
      };
      /* 低频层从 0.58/0.34 收到 0.46/0.26（第 84 轮）：120→60 Hz 这一段
         是峰值的主要贡献者，机炮连射时正是它把总线顶到 1.0 造成破音。 */
      thump(0, 120, 60, 0.46, 0.075);
      thump(0.018, 112, 56, 0.26, 0.070);
    },

    playerHit() {                  // 玩家被机炮击中（A01「闷撞」）
      /* 【第 75 轮】用户选定试听页 cues10 的 **A01「闷撞」**，与页面 1:1：
           噪声  低通 300 / Q0.8   0.55  90 ms   ← 隔装甲的闷
                 带通 900 / Q1.2   0.30  50 ms   ← 打中蒙皮的实体
           低频  正弦 68→36 Hz     0.85 140 ms   ← 机身的腔体反应
         三层的比例就是"闷"的来源：几乎没有 1 kHz 以上的能量。 */
      if (!this._allow('phit', 0.06)) return;
      const ctx = this.ctx;
      const t = ctx.currentTime;
      const v = CFG.audio.sfxVolume;
      if (!this._finite(t, v)) return;

      const src = this._noiseSource();
      const hiss = (type, hz, q, peak, dec) => {
        const f = ctx.createBiquadFilter();
        f.type = type;
        f.frequency.value = hz;
        if (q) f.Q.value = q;
        const g = ctx.createGain();
        g.gain.setValueAtTime(0, t);
        g.gain.linearRampToValueAtTime(peak * v, t + 0.0015);
        g.gain.exponentialRampToValueAtTime(0.0006, t + dec);
        src.connect(f); f.connect(g); g.connect(this.master);
      };
      hiss('lowpass', 300, 0.8, 0.55, 0.090);
      hiss('bandpass', 900, 1.2, 0.30, 0.050);
      src.start(t); src.stop(t + 0.11);

      const o = ctx.createOscillator();
      o.type = 'sine';
      o.frequency.setValueAtTime(68, t);
      o.frequency.exponentialRampToValueAtTime(36, t + 0.126);
      const og = ctx.createGain();
      og.gain.setValueAtTime(0, t);
      og.gain.linearRampToValueAtTime(0.85 * v, t + 0.002);
      og.gain.exponentialRampToValueAtTime(0.0006, t + 0.140);
      o.connect(og); og.connect(this.master);
      o.start(t); o.stop(t + 0.15);
    },

    /* -------------------------------------------------- 玩家被导弹命中 */
    /* 【新增】参考 explosion 的四层爆轰结构，但按"战斗部贴着机身炸开"重新配平：
         ① 起爆 crack —— 宽带瞬态（"啪"）
         ② 主体爆轰 —— 低频噪声快速下扫（主"轰"）
         ③ 次声冲击 —— 正弦下扫，直连总线保住胸腔体感
         ④ 金属撕裂 —— 碎片打在蒙皮上的碎裂层
       这是与机炮命中（playerHit 的"叮+闷撞"）最大的区别：导弹命中应该是
       "炸在身上的重击"，而机炮是"被敲了一下"。
       整体过一层低通模拟舱体遮挡，末端仍交给 boomBus 限幅兜峰值；
       响度刻意略低于玩家坠毁的 explosion(3.0, 0) —— 这是"挨了一发"，
       不是"掉下来了"，坠毁爆炸仍应是全场最重的那个音。 */
    playerMissileHit() {
      /* 【第 74 轮】用户要求：直接**复用开发者试听台里的 `fx.boom.big`**
         （= explosion(2.4, 0)），不再维护一套独立的"导弹命中"配方。
         好处是音色只有一个真源 —— 试听台听到什么，被打中就听到什么。 */
      this.explosion(2.4, 0);
    },

    /* ------------------------------------------------------------ 导弹 */
    /* 【v9 重写：座舱内的真实发射顺序 + 距离分级】
       v8 把"点火 → 轰鸣 → 尾焰 → 推力"四层同时铺满，从座舱里听是"轰"的
       一坨 —— 既没有发射架动作，也不像固体火箭（其中主体用的是 600~1300 Hz
       带通噪声，那是**中频**，听感偏"电流/气流"，不像火箭的闷吼）。
       真实的多发导弹，从座舱内听到的顺序是：
         ① 发射架释放 —— 沉闷的 thunk"咚"，经机身结构传导（高频全被吃掉）
         ② ③ 结构振动 —— 与 thunk 同步的短促阻尼余振（"透过机身穿过来"）
         ② 固体火箭点火 —— 先是被隔音的低频轰响（低通噪声，闷），
            随后转为**持续嘶嘶**（燃烧的稳定宽带噪声）
         ④ 飞离衰减 —— 主体 1 s 内退掉，只留远处隆隆的尾迹
       【距离分级】distance = 发射点到玩家的距离：
         · 0 / undefined（玩家自己发射）= 完整第一人称四层；
         · 远处敌机发射 = 同一套音色但整体闷化 + 衰减，且**不含 thunk 与
           结构振动** —— 发射架的机械撞击声不可能穿过空气传进玩家座舱；
         · 2200 m 外不播放。
       这一条同时修掉了"我没发射却听到发射音"：敌机以前不传距离，
       等于在任何距离都按贴脸全音量播放。 */
    missileLaunch(distance) {
      if (!this.ready) return;
      if (distance === undefined || !isFinite(distance)) distance = 0;
      const self = distance <= 1;                       // 玩家自己发射
      if (!self && distance > 2200) return;             // 远处敌机：超出可闻半径
      const ctx = this.ctx;
      const t = ctx.currentTime;
      const att = self ? 1 : (this._atten(distance, 2200) * 0.72 + 0.06);
      const v = att * CFG.audio.sfxVolume;
      const out = this.boomBus || this.master;

      /* 距离闷化：自己发射全频；敌机发射按距离收到 5.2 kHz ~ 700 Hz ——
         远处的点火只剩低频隆隆，这既是物理规律也天然去掉了"嘶"的刺感。 */
      const muffle = ctx.createBiquadFilter();
      muffle.type = 'lowpass';
      muffle.frequency.value = self ? 16000
        : U.lerp(5200, 700, U.clamp01(distance / 2200));
      muffle.Q.value = 0.5;
      muffle.connect(out);

      if (self) {
        /* ---- ① 发射架释放 thunk：150→58 Hz 正弦下扫 ----
           第一声"咚"，是"导弹真的出去了"的确认。机械撞击声没有远场传播，
           所以只有玩家自己发射才有这一层。直连总线：体感不经闷化。 */
        const thunk = ctx.createOscillator();
        thunk.type = 'sine';
        thunk.frequency.setValueAtTime(150, t);
        thunk.frequency.exponentialRampToValueAtTime(58, t + 0.11);
        const thunkG = ctx.createGain();
        thunkG.gain.setValueAtTime(0, t);
        thunkG.gain.linearRampToValueAtTime(0.40 * v, t + 0.004);
        thunkG.gain.exponentialRampToValueAtTime(0.0008, t + 0.16);
        thunk.connect(thunkG); thunkG.connect(out);
        thunk.start(t); thunk.stop(t + 0.2);

        // 机械细节：挂架释放的"咔"，很短很干，被结构挡掉高频
        const mech = this._noiseSource();
        const mLp = ctx.createBiquadFilter();
        mLp.type = 'lowpass';
        mLp.frequency.value = 520;
        mLp.Q.value = 1.4;
        const mg = ctx.createGain();
        mg.gain.setValueAtTime(0, t);
        mg.gain.linearRampToValueAtTime(0.20 * v, t + 0.002);
        mg.gain.exponentialRampToValueAtTime(0.0008, t + 0.09);
        mech.connect(mLp); mLp.connect(mg); mg.connect(muffle);
        mech.start(t); mech.stop(t + 0.12);

        /* ---- ② 结构振动：与 thunk 同步的阻尼余振 ----
           机身把撞击变成一个短促的低频嗡振 —— 这正是"透过机体传来"的听感。 */
        const vib = ctx.createOscillator();
        vib.type = 'sine';
        vib.frequency.setValueAtTime(78, t);
        vib.frequency.exponentialRampToValueAtTime(64, t + 0.30);
        const vg = ctx.createGain();
        vg.gain.setValueAtTime(0, t);
        vg.gain.linearRampToValueAtTime(0.15 * v, t + 0.006);
        vg.gain.exponentialRampToValueAtTime(0.0008, t + 0.30);
        vib.connect(vg); vg.connect(out);
        vib.start(t); vib.stop(t + 0.34);
      }

      /* ---- ③ 固体火箭点火：被隔音的低频轰响 ----
         关键在于用**低通**（220→520 Hz）而不是 v8 的 600~1300 Hz 带通 ——
         从座舱里听到的火箭是"闷吼"，不是中频的气流声。 */
      const roar = this._noiseSource();
      const rLp = ctx.createBiquadFilter();
      rLp.type = 'lowpass';
      rLp.frequency.setValueAtTime(220, t + 0.02);
      rLp.frequency.linearRampToValueAtTime(520, t + 0.45);
      rLp.Q.value = 0.7;
      const rg = ctx.createGain();
      rg.gain.setValueAtTime(0, t);
      rg.gain.linearRampToValueAtTime(0.30 * v, t + 0.07);            // 缓起 → 推力建立
      rg.gain.setValueAtTime(0.30 * v, t + 0.34);
      rg.gain.exponentialRampToValueAtTime(0.0008, t + 1.05);         // 飞离：迅速衰减
      roar.connect(rLp); rLp.connect(rg); rg.connect(muffle);
      roar.start(t); roar.stop(t + 1.1);

      /* ---- ④ 持续嘶嘶：固体燃料稳定燃烧的宽带噪声 ----
         低 Q 带通（不是 highpass）→ 是"厚"的嘶声而不是尖锐漏气；
         它比轰鸣活得久，是"火箭还在推"的主要线索。 */
      const hiss = this._noiseSource();
      const hBp = ctx.createBiquadFilter();
      hBp.type = 'bandpass';
      hBp.frequency.setValueAtTime(2600, t);
      hBp.frequency.linearRampToValueAtTime(3400, t + 0.4);
      hBp.Q.value = 0.6;
      const hg = ctx.createGain();
      hg.gain.setValueAtTime(0, t);
      hg.gain.linearRampToValueAtTime(0.15 * v, t + 0.10);
      hg.gain.setValueAtTime(0.15 * v, t + 0.40);
      hg.gain.exponentialRampToValueAtTime(0.0008, t + 1.25);
      hiss.connect(hBp); hBp.connect(hg); hg.connect(muffle);
      hiss.start(t); hiss.stop(t + 1.3);

      /* ---- ⑤ 飞离后的远处隆隆：主体退掉后才浮现的长低频尾迹 ---- */
      const tail = this._noiseSource();
      const tLp = ctx.createBiquadFilter();
      tLp.type = 'lowpass';
      tLp.frequency.setValueAtTime(160, t);
      tLp.frequency.exponentialRampToValueAtTime(95, t + 1.2);
      tLp.Q.value = 0.6;
      const tg = ctx.createGain();
      tg.gain.setValueAtTime(0, t);
      tg.gain.linearRampToValueAtTime(0.14 * v, t + 0.30);            // 缓入：像导弹远去
      tg.gain.exponentialRampToValueAtTime(0.0006, t + 1.70);
      tail.connect(tLp); tLp.connect(tg); tg.connect(muffle);
      tail.start(t); tail.stop(t + 1.75);
    },

    /* 导弹逼近告警 —— 蜂鸣器（RWR）。
       设计要点：
        · 音色用"方波 + 二倍频"并加很短的攻击包络，听感清脆、有辨识度，
          和锁定提示（三角波）/失速（锯齿波）明确区分开；
        · 音量刻意压到 buzzerVolume（低于其它音效），因为它会连续响很久，
          响度大了会盖过发动机与机炮；
        · 间隔与音高由接近度驱动（proximity 0 远 → 1 眼前），
          越近越急促、越高亢 —— 这是玩家判断"还有多少时间"的主要线索。 */
    missileWarning(dt, proximity) {
      if (!this.ready) return;
      const p = U.clamp01(proximity === undefined ? 0.5 : proximity);
      const A = CFG.audio;
      this._buzzTimer -= dt;
      if (this._buzzTimer > 0) return;
      this._buzzTimer = U.lerp(A.buzzerFarGap, A.buzzerNearGap, p);
      const f = U.lerp(A.buzzerFarHz, A.buzzerNearHz, p);
      this._buzz(f, 0.055, A.buzzerVolume);
    },

    /* 蜂鸣器单响：方波 + 二倍频，短促清脆。
       【降刺耳】音色不动（还是方波蜂鸣），只削掉三处"扎耳朵"的东西：
         · 方波的谐波一直堆到奈奎斯特，连续响会发刺 —— 后面串一个
           2.6kHz / Q 0.7 的低通，毛刺没了，辨识度还在；
         · 二倍频那一层从 0.30 降到 0.14（它落在 1.4~3kHz，是最刺的一段）；
         · 攻击包络 4ms → 8ms（原来的 4ms 会带一个"咔"的瞬态）。 */
    _buzz(freq, duration, vol) {
      if (!this.ready || this.muted) return;
      if (!this._finite(freq, duration, vol)) return;
      const ctx = this.ctx;
      const t = ctx.currentTime;
      const v = vol * CFG.audio.sfxVolume;

      const g = ctx.createGain();
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(v, t + 0.008);        // 稍缓的攻击 → 不"咔"
      g.gain.setValueAtTime(v, t + duration * 0.55);
      g.gain.exponentialRampToValueAtTime(0.0006, t + duration);

      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 2600;
      lp.Q.value = 0.7;
      g.connect(lp); lp.connect(this.master);

      const o1 = ctx.createOscillator();
      o1.type = 'square';
      o1.frequency.value = freq;
      const o2 = ctx.createOscillator();
      o2.type = 'square';
      o2.frequency.value = freq * 2.0;
      const g2 = ctx.createGain();
      g2.gain.value = 0.14;
      o1.connect(g);
      o2.connect(g2); g2.connect(g);

      o1.start(t); o1.stop(t + duration + 0.02);
      o2.start(t); o2.stop(t + duration + 0.02);
    },

    /* 干扰弹释放（第 65 轮 · 按 DCS ALE-47 / CMDS 的听感重做）
       DCS 里按投放键的听感是**一声很实的"咚"**，不是"啪-砰"的烟火声：
         · 机身结构低频重击（210→112 Hz）—— 像从里面踹了机腹一脚；
         · 紧跟 900 Hz 药筒爆声，短而干（45 ms）；
         · 极短的高频"嗒"（锁扣/活塞，10 ms）；
         · 30 ms 后才起来的燃烧嘶声（干扰弹本身）。
       四层时间错开，总长 120 ms；节奏仍是 10 发/秒、一发一声。 */
    flareRelease(distance, delay) {
      /* 【第 76 轮 · 修"偶发不连续"】用户报"释放干扰弹的音效有一定概率不会连续播放"。
         两个原因，都在**节流**上，音色本身没问题：

         ① **与 AI 共用节流键**（主因）。
            旧版第一行 `if (!this.ready || !this._allow('flare', 0.045)) return;`，
            而 AI 放干扰弹走的是同一个 key（`09-enemy` 也调 flareRelease(dist)）。
            空战里敌我双方都在放，只要 45 ms 内附近有 AI 放过一发，
            玩家自己的那一声就被直接 return 掉 —— 按下的是一串，听到的却断断续续。
            现在：玩家自身音效用独立键 `flareself`，AI 保留原键。

         ② **同一帧内的连发被丢弃**。
            `updateFlares` 用 while 补欠账（帧卡顿时一帧内会连弹 2~3 发），
            但同一轮 JS 里 `ctx.currentTime` 是同一个值 ⇒ 后几发全部 `< 0.045` 被拒。
            现在：改为**按预定时刻**节流，并用 `delay` 参数把同帧的多发错开播放
            （`10-player` 每发递增 32 ms），既不会丢也不会糊成一坨。 */
      if (!this.ready) return;
      if (distance === undefined || !isFinite(distance)) distance = 0;
      if (distance > 900) return;

      const self = (distance === undefined || distance <= 1);
      const ctx = this.ctx;
      const off = (isFinite(delay) && delay > 0) ? delay : 0;
      const t = ctx.currentTime + off;          // 预定时刻（自身连发用得上）

      if (self) {
        /* 自身：按预定时刻判重，18 ms 只是兜底（正常射速 100 ms 一发） */
        const last = this._last.flareself;
        if (last !== undefined && t - last < 0.018) return;
        this._last.flareself = t;
      } else if (!this._allow('flare', 0.045)) {
        return;                                  // AI：保留距离衰减那套节流
      }

      const att = self ? 1 : Math.min(this._atten(distance, 900) * 0.70 + 0.16, 0.72);
      const v = att * CFG.audio.sfxVolume * SFX_TRIM;

      const src = this._noiseSource();

      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 6000;
      const g1 = ctx.createGain();
      g1.gain.setValueAtTime(0, t);
      g1.gain.linearRampToValueAtTime(0.90 * v, t + 0.001);
      g1.gain.exponentialRampToValueAtTime(0.0006, t + 0.025);
      src.connect(lp); lp.connect(g1); g1.connect(this.master);

      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 1200;
      bp.Q.value = 0.8;
      const g2 = ctx.createGain();
      g2.gain.setValueAtTime(0, t);
      g2.gain.linearRampToValueAtTime(0.50 * v, t + 0.001);
      g2.gain.exponentialRampToValueAtTime(0.0006, t + 0.030);
      src.connect(bp); bp.connect(g2); g2.connect(this.master);

      src.start(t); src.stop(t + 0.04);

      const o = ctx.createOscillator();
      o.type = 'sine';
      o.frequency.setValueAtTime(100, t);
      o.frequency.exponentialRampToValueAtTime(55, t + 0.050);
      const og = ctx.createGain();
      og.gain.setValueAtTime(0, t);
      og.gain.linearRampToValueAtTime(0.70 * v, t + 0.002);
      og.gain.exponentialRampToValueAtTime(0.0006, t + 0.060);
      o.connect(og); og.connect(this.master);
      o.start(t); o.stop(t + 0.065);

      /* 【第 73 轮】用户要的是**离架之后那一"嗖/嘶"**（火箭点火后的气流段），
         不是发射架的金属声。所以删掉 thunk/机构/余振三层，改为
         `missileLaunch` ③④⑤ 的**缩短版**（原版 1.05~1.7 s，这里压到 0.35 s）：
           ① 点火闷吼：低通 200→450 Hz 扫频，0.22，28 ms 起音，300 ms 收
           ② 持续嘶声：带通 2600→3400 Hz / Q0.6，0.09，300 ms 收（"嗖"的芯）
           ③ 极轻远尾：低通 150→95 Hz，0.05，360 ms 收 */
      const mk = this._noiseSource();

      const roarLp = ctx.createBiquadFilter();
      roarLp.type = 'lowpass';
      roarLp.frequency.setValueAtTime(200, t + 0.010);
      roarLp.frequency.linearRampToValueAtTime(450, t + 0.150);
      roarLp.Q.value = 0.7;
      const roarG = ctx.createGain();
      roarG.gain.setValueAtTime(0, t);
      roarG.gain.linearRampToValueAtTime(0.22 * v, t + 0.028);
      roarG.gain.exponentialRampToValueAtTime(0.0006, t + 0.300);
      mk.connect(roarLp); roarLp.connect(roarG); roarG.connect(this.master);

      const hissBp = ctx.createBiquadFilter();
      hissBp.type = 'bandpass';
      hissBp.frequency.setValueAtTime(2600, t);
      hissBp.frequency.linearRampToValueAtTime(3400, t + 0.140);
      hissBp.Q.value = 0.6;
      const hissG = ctx.createGain();
      hissG.gain.setValueAtTime(0, t);
      hissG.gain.linearRampToValueAtTime(0.09 * v, t + 0.040);
      hissG.gain.exponentialRampToValueAtTime(0.0006, t + 0.300);
      mk.connect(hissBp); hissBp.connect(hissG); hissG.connect(this.master);

      const tailLp = ctx.createBiquadFilter();
      tailLp.type = 'lowpass';
      tailLp.frequency.setValueAtTime(150, t);
      tailLp.frequency.exponentialRampToValueAtTime(95, t + 0.300);
      tailLp.Q.value = 0.6;
      const tailG = ctx.createGain();
      tailG.gain.setValueAtTime(0, t);
      tailG.gain.linearRampToValueAtTime(0.05 * v, t + 0.090);
      tailG.gain.exponentialRampToValueAtTime(0.0006, t + 0.360);
      mk.connect(tailLp); tailLp.connect(tailG); tailG.connect(this.master);

      mk.start(t); mk.stop(t + 0.38);
    },

    /* 导弹**离架**的机械音（第 64 轮：用户选定试听页的 **V4 重挂架**）。
       配方与试听页逐位一致：
         ① 高通 1500 Hz 噪声爆点，0.45，14 ms —— 挂钩脱开的"咔"
         ② 40 ms 后 带通 1200 Hz / Q6，0.40，30 ms —— 挂架回弹的"哐"
         ③ 正弦 110→55 Hz，0.32，100 ms —— 重物落下的重量
       总长约 130 ms，短于两段式发射的 0.36 s 延迟，不会与发射音叠住。 */
    missileRail(distance) {
      /* 【第 66 轮】用户选定 **R12（双爆-C）**：2210 Hz 锁扣 → 55 ms 后
         119→58 Hz 重物落下，再 10 ms 补一记 2210 Hz 高频爆点。
         参数与试听页 1:1（含 ×0.85 的频率档与 ×1.08 的增益档）。 */
      if (!this.ready || !this._allow('mrail', 0.05)) return;
      const ctx = this.ctx;
      const t = ctx.currentTime + 0.01;
      const v = RAIL_LEVEL * CFG.audio.sfxVolume;

      /* ① 锁扣 */
      const src = this._noiseSource();
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass'; bp.frequency.value = 2210; bp.Q.value = 12;
      const g1 = ctx.createGain();
      g1.gain.setValueAtTime(0, t);
      g1.gain.linearRampToValueAtTime(0.54 * v, t + 0.001);
      g1.gain.exponentialRampToValueAtTime(0.0006, t + 0.013);
      src.connect(bp); bp.connect(g1); g1.connect(this.master);

      /* ② 重物落下（55 ms 后） */
      const s2 = this._noiseSource();
      const bp2 = ctx.createBiquadFilter();
      bp2.type = 'bandpass'; bp2.frequency.value = 1020; bp2.Q.value = 5;
      const g2 = ctx.createGain();
      g2.gain.setValueAtTime(0, t + 0.055);
      g2.gain.linearRampToValueAtTime(0.38 * v, t + 0.057);
      g2.gain.exponentialRampToValueAtTime(0.0006, t + 0.085);
      s2.connect(bp2); bp2.connect(g2); g2.connect(this.master);

      /* ③ 高频爆点（65 ms） */
      const s3 = this._noiseSource();
      const hp = ctx.createBiquadFilter();
      hp.type = 'highpass'; hp.frequency.value = 2210;
      const g3 = ctx.createGain();
      g3.gain.setValueAtTime(0, t + 0.065);
      g3.gain.linearRampToValueAtTime(0.32 * v, t + 0.066);
      g3.gain.exponentialRampToValueAtTime(0.0006, t + 0.078);
      s3.connect(hp); hp.connect(g3); g3.connect(this.master);

      src.start(t); src.stop(t + 0.02);
      s2.start(t + 0.055); s2.stop(t + 0.09);
      s3.start(t + 0.065); s3.stop(t + 0.08);

      const o = ctx.createOscillator();
      o.type = 'sine';
      o.frequency.setValueAtTime(119, t);
      o.frequency.exponentialRampToValueAtTime(58, t + 0.095);
      const og = ctx.createGain();
      og.gain.setValueAtTime(0, t);
      og.gain.linearRampToValueAtTime(0.76 * v, t + 0.002);
      og.gain.exponentialRampToValueAtTime(0.0006, t + 0.110);
      o.connect(og); og.connect(this.master);
      o.start(t); o.stop(t + 0.115);
    },



    /* 导弹被干扰弹骗走 / 被机炮打爆 */
    /* 导弹被干扰诱爆（第 75 轮）：用户要求**直接复用近处爆炸**，
       不再单独维护"叮-叮"的提示音。取 fx.boom.mid 的尺寸、贴脸距离 ——
       诱爆本来就在几十到几百米内，尺寸取中等的 1.2 比大爆炸更准。 */
    missileDefeated() {
      this.explosion(1.2, 0);
    },

    /* 干扰弹生效（更明亮的一串上行音，给玩家正反馈） */
    /* 干扰生效（第 75 轮）：同上，直接复用近处爆炸。
       语义上它就是"导弹在附近炸了"，用同一个音比另做一个确认音更直接。 */
    flareSuccess() {
      this.explosion(1.2, 0);
    },

    /* -------------------------------------------------- 对海：舰艇音效族

       【第 48 轮：整族重做】
       用户点名的两条（`wpn.vls` 舰载垂发出筒、`fx.catapult` 航母弹射）
       "听起来非常奇怪、不像现实、而且这种音色很多 AI 都喜欢用"。

       问题不在参数，在**写法本身**：旧版三个音效都是同一个模板 ——
         「一条正弦扫频（120→52 Hz）+ 一层带通/高通噪声扫频」。
       这正是生成式音频最典型的做法，听感是"合成器在模仿爆炸"：
         · 正弦扫频没有谐波，听起来是"电子哔——"而不是"砰"；
         · 单层噪声过带通是"一坨嘶"，没有**瞬态**（谁在什么时候爆的）；
         · 扫频让整段声音一直在"变"，真实机械是"一下就够了，剩下是尾音"。

       重做原则（整族通用）：
         1. **先有瞬态**：任何冲击/发射都是 3~8 ms 的起振，能量集中在开头；
         2. **分层**：冲击（噪声过低通）+ 低频体（正弦，只垫底不主导）
            + 气团（中频带通）+ 尾音（高频噪声，慢起慢落），
            每层**独立包络** —— 真实声音的"头"和"尾"不是同一条曲线；
         3. **滤波器固定或单调**，不做来回扫（扫频 = 合成味）；
         4. **距离闷化**：远处高频先没（空气吸收），不是单纯调小音量。
        */

    /* 近防炮单发：短促的低频**爆响**。
       真实的 20 mm 弹丸出膛不是"哒"（那是电子音效里的枪声），
       而是一记闷而硬的爆裂，高频只是撕裂的毛边。 */
    ciws(distance) {
      if (!this.ready || !this._allow('ciws', 0.03)) return;
      if (distance === undefined || !isFinite(distance)) distance = 0;
      if (distance > 1800) return;
      const att = Math.min(this._atten(distance, 1800) * 0.55 + 0.06, 0.40);
      if (att < 0.03) return;
      const ctx = this.ctx;
      const t = ctx.currentTime;
      const v = att * CFG.audio.sfxVolume;
      const muf = U.clamp(1 - distance / 2400, 0.25, 1);

      /* ① 爆响主体：噪声 → 带通 760 Hz / Q 0.7，3 ms 起、42 ms 落。
         中心频率随距离下移（远处只剩闷响）。 */
      const n1 = this._noiseSource();
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 760 * (0.45 + 0.55 * muf);
      bp.Q.value = 0.7;
      const g1 = ctx.createGain();
      g1.gain.setValueAtTime(0, t);
      g1.gain.linearRampToValueAtTime(0.115 * v, t + 0.003);
      g1.gain.exponentialRampToValueAtTime(0.0004, t + 0.042);
      n1.connect(bp); bp.connect(g1); g1.connect(this.master);

      /* ② 膛口低频"噗"：210→96 Hz，只有 45 ms，给实体感 */
      const o = ctx.createOscillator();
      o.type = 'sine';
      o.frequency.setValueAtTime(210, t);
      o.frequency.exponentialRampToValueAtTime(96, t + 0.045);
      const og = ctx.createGain();
      og.gain.setValueAtTime(0.085 * v, t);
      og.gain.exponentialRampToValueAtTime(0.0005, t + 0.055);
      o.connect(og); og.connect(this.master);

      n1.start(t); n1.stop(t + 0.07);
      o.start(t); o.stop(t + 0.07);
    },

    /* 弹丸掠过：高频"咻"往下滑（多普勒）。
       这是整关里**唯一"越近越响"、而且从耳边过去**的声音 ——
       压迫感全靠它，不是靠爆炸。 */
    ciwsPass(distance, pan) {
      if (!this.ready || !this._allow('cpass', 0.055)) return;
      if (distance === undefined || !isFinite(distance)) distance = 0;
      const near = U.clamp01(1 - distance / 55);
      if (near < 0.12) return;
      const ctx = this.ctx;
      const t = ctx.currentTime;
      const v = near * near * CFG.audio.sfxVolume;

      const src = this._noiseSource();
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.Q.value = 2.4;
      bp.frequency.setValueAtTime(3200, t);
      bp.frequency.exponentialRampToValueAtTime(1050, t + 0.085);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(0.055 * v, t + 0.010);
      g.gain.exponentialRampToValueAtTime(0.0003, t + 0.095);

      /* 声像：从哪一侧掠过就往哪边偏（浏览器不支持时静默跳过） */
      let node = g;
      if (ctx.createStereoPanner && isFinite(pan)) {
        const p = ctx.createStereoPanner();
        p.pan.value = U.clamp(pan, -1, 1) * 0.85;
        g.connect(p); node = p;
      }
      src.connect(bp); bp.connect(g); node.connect(this.master);
      src.start(t); src.stop(t + 0.10);
    },

    /* 垂发导弹出筒（MK41 式"冷发射"）：
       燃气发生器在筒底爆一下（闷响）→ 导弹被顶出筒口（一团气）→
       白烟持续喷（长尾）。**没有**上升的正弦扫频 —— 那是"火箭音效"的刻板印象，
       真实垂发在出筒那 0.3 秒里几乎听不到发动机。 */
    vlsLaunch(distance) {
      if (!this.ready || !this._allow('vls', 0.10)) return;
      if (distance === undefined || !isFinite(distance)) distance = 0;
      if (distance > 4200) return;
      const att = Math.min(this._atten(distance, 4200) * 0.7 + 0.10, 0.55);
      if (att < 0.04) return;
      const ctx = this.ctx;
      const t = ctx.currentTime;
      const v = att * CFG.audio.sfxVolume;
      const muf = U.clamp(1 - distance / 5600, 0.16, 1);
      const out = this.boomBus || this.master;

      /* ① 燃气发生器"砰"：噪声 → 低通 230 Hz / Q 0.6，5 ms 起、170 ms 落 */
      const n1 = this._noiseSource();
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 230 * (0.5 + 0.5 * muf);
      lp.Q.value = 0.6;
      const g1 = ctx.createGain();
      g1.gain.setValueAtTime(0, t);
      g1.gain.linearRampToValueAtTime(0.18 * v, t + 0.005);
      g1.gain.exponentialRampToValueAtTime(0.0006, t + 0.17);
      n1.connect(lp); lp.connect(g1); g1.connect(out);

      /* ② 筒体共振：68→34 Hz，只负责"胸口那一下" */
      const o = ctx.createOscillator();
      o.type = 'sine';
      o.frequency.setValueAtTime(68, t);
      o.frequency.exponentialRampToValueAtTime(34, t + 0.20);
      const og = ctx.createGain();
      og.gain.setValueAtTime(0.11 * v, t);
      og.gain.exponentialRampToValueAtTime(0.0008, t + 0.28);
      o.connect(og); og.connect(out);

      /* ③ 气团从筒口涌出：带通 600 Hz / Q 0.55，20 ms 起、0.9 s 落 */
      const n2 = this._noiseSource();
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 600 * (0.6 + 0.4 * muf);
      bp.Q.value = 0.55;
      const g2 = ctx.createGain();
      g2.gain.setValueAtTime(0, t);
      g2.gain.linearRampToValueAtTime(0.19 * v * muf, t + 0.02);
      g2.gain.exponentialRampToValueAtTime(0.0005, t + 0.95);
      n2.connect(bp); bp.connect(g2); g2.connect(this.master);

      /* ④ 白烟嘶声：高通 2.3 kHz，80 ms 慢起、1.7 s 长尾（这是"垂发"的签名） */
      if (muf > 0.3) {
        const n3 = this._noiseSource();
        const hp = ctx.createBiquadFilter();
        hp.type = 'highpass';
        hp.frequency.value = 2300;
        const g3 = ctx.createGain();
        g3.gain.setValueAtTime(0, t);
        g3.gain.linearRampToValueAtTime(0.07 * v * muf, t + 0.08);
        g3.gain.exponentialRampToValueAtTime(0.0003, t + 1.75);
        n3.connect(hp); hp.connect(g3); g3.connect(this.master);
        n3.start(t); n3.stop(t + 1.8);
      }

      n1.start(t); n1.stop(t + 0.22);
      o.start(t); o.stop(t + 0.32);
      n2.start(t); n2.stop(t + 1.0);
    },

    /* 航母蒸汽弹射：
       蓄压器释放（一记低频轰）→ 活塞在轨道里跑（金属摩擦，音高随速度上扬）
       → 大量蒸汽从泄放口喷出（宽频"嗤——"，这是整段最长的声音）
       → 飞机被甩出去（气流呼啸渐强）。
       旧版只有"96→38 Hz 正弦 + 高通噪声扫频"，听起来像电子音效库里
       直接拖出来的"catapult_01"。 */
    catapult() {
      if (!this.ready || !this._allow('cat', 0.35)) return;
      const ctx = this.ctx;
      const t = ctx.currentTime;
      const v = CFG.audio.sfxVolume;
      const out = this.boomBus || this.master;

      /* ① 蓄压器释放：噪声 → 低通 170 Hz，4 ms 起、0.30 s 落 */
      const n1 = this._noiseSource();
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 170;
      lp.Q.value = 0.8;
      const g1 = ctx.createGain();
      g1.gain.setValueAtTime(0, t);
      g1.gain.linearRampToValueAtTime(0.26 * v, t + 0.004);
      g1.gain.exponentialRampToValueAtTime(0.0007, t + 0.30);
      n1.connect(lp); lp.connect(g1); g1.connect(out);

      /* ② 低频体：56→28 Hz，0.45 s（甲板会跟着震） */
      const o = ctx.createOscillator();
      o.type = 'sine';
      o.frequency.setValueAtTime(56, t);
      o.frequency.exponentialRampToValueAtTime(28, t + 0.40);
      const og = ctx.createGain();
      og.gain.setValueAtTime(0.17 * v, t);
      og.gain.exponentialRampToValueAtTime(0.001, t + 0.48);
      o.connect(og); og.connect(out);

      /* ③ 活塞金属摩擦：锯齿过窄带通（480→1150 Hz / Q 6），
         音量刻意小 —— 它是"这条轨道在动"的细节，不是主角。 */
      const sz = ctx.createOscillator();
      sz.type = 'sawtooth';
      sz.frequency.setValueAtTime(60, t);
      sz.frequency.linearRampToValueAtTime(105, t + 1.15);
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.Q.value = 6;
      bp.frequency.setValueAtTime(480, t);
      bp.frequency.linearRampToValueAtTime(1150, t + 1.15);
      const gs = ctx.createGain();
      gs.gain.setValueAtTime(0, t);
      gs.gain.linearRampToValueAtTime(0.05 * v, t + 0.12);
      gs.gain.linearRampToValueAtTime(0.055 * v, t + 1.0);
      gs.gain.exponentialRampToValueAtTime(0.0004, t + 1.3);
      sz.connect(bp); bp.connect(gs); gs.connect(this.master);

      /* ④ 蒸汽爆发：高通 2.2 kHz，3 ms 起、2.6 s —— 整段最长的一层 */
      const n2 = this._noiseSource();
      const hp = ctx.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 2200;
      const g2 = ctx.createGain();
      g2.gain.setValueAtTime(0, t);
      g2.gain.linearRampToValueAtTime(0.15 * v, t + 0.003);
      g2.gain.exponentialRampToValueAtTime(0.0005, t + 2.6);
      n2.connect(hp); hp.connect(g2); g2.connect(this.master);

      /* ⑤ 气团主体：带通 520 Hz，0.12 s 起、2.0 s 落 */
      const n3 = this._noiseSource();
      const bp2 = ctx.createBiquadFilter();
      bp2.type = 'bandpass';
      bp2.frequency.value = 520;
      bp2.Q.value = 0.5;
      const g3 = ctx.createGain();
      g3.gain.setValueAtTime(0, t);
      g3.gain.linearRampToValueAtTime(0.16 * v, t + 0.12);
      g3.gain.exponentialRampToValueAtTime(0.0006, t + 2.0);
      n3.connect(bp2); bp2.connect(g3); g3.connect(this.master);

      /* ⑥ 飞机被甩出去：噪声 → 带通从 700 上扬到 1900 Hz、音量渐强 */
      const n4 = this._noiseSource();
      const bp3 = ctx.createBiquadFilter();
      bp3.type = 'bandpass';
      bp3.Q.value = 1.1;
      bp3.frequency.setValueAtTime(700, t + 0.2);
      bp3.frequency.linearRampToValueAtTime(1900, t + 1.5);
      const g4 = ctx.createGain();
      g4.gain.setValueAtTime(0.0005, t + 0.2);
      g4.gain.linearRampToValueAtTime(0.10 * v, t + 1.3);
      g4.gain.exponentialRampToValueAtTime(0.0004, t + 1.7);
      n4.connect(bp3); bp3.connect(g4); g4.connect(this.master);

      n1.start(t); n1.stop(t + 0.34);
      o.start(t); o.stop(t + 0.52);
      sz.start(t); sz.stop(t + 1.36);
      n2.start(t); n2.stop(t + 2.7);
      n3.start(t); n3.stop(t + 2.1);
      n4.start(t + 0.2); n4.stop(t + 1.75);
    },

    /* ---------------------------------------------------------- 锁定/UI */
    lockAcquiring() {
      if (!this._allow('locka', 0.24)) return;
      this._beep(620, 0.045, 0.07, 'square');
    },
    lockAcquired() {
      /* 【第 75 轮】用户要求改成**老式蜂鸣器「滴滴」两声**。
         写法（有意保留"廉价电子"的粗糙感，不加任何软包络）：
           · 方波 2380 Hz —— 压电蜂鸣器的基频落在 2~3 kHz；
           · 带通 2380 / Q1.6 串在前后 —— 模拟塑料壳的窄腔共鸣，
             把方波削成"扁"的一条，听起来像小喇叭而不是正弦；
           · 起音 3 ms、保持、3 ms 收 —— 蜂鸣器只有通断，没有渐变。
         两声完全同音高（老式提示音不会做音程），间隔 100 ms。 */
      if (!this.ready || !this._allow('lockq', 0.25)) return;
      const ctx = this.ctx;
      const t = ctx.currentTime;
      const v = CFG.audio.sfxVolume;

      const buzz = (at, dur) => {
        const o = ctx.createOscillator();
        o.type = 'square';
        o.frequency.value = 2380;
        const bp = ctx.createBiquadFilter();
        bp.type = 'bandpass';
        bp.frequency.value = 2380;
        bp.Q.value = 1.6;
        const g = ctx.createGain();
        g.gain.setValueAtTime(0, t + at);
        g.gain.linearRampToValueAtTime(0.34 * v, t + at + 0.003);
        g.gain.setValueAtTime(0.34 * v, t + at + dur - 0.004);
        g.gain.linearRampToValueAtTime(0, t + at + dur);
        o.connect(bp); bp.connect(g); g.connect(this.master);
        o.start(t + at); o.stop(t + at + dur + 0.01);
      };
      buzz(0, 0.070);
      buzz(0.100, 0.070);
    },
    lockLost() {
      this._beep(340, 0.10, 0.09, 'square');
    },

    /* 切换锁定目标（Z / 触屏短按「雷达」）：
       一声干硬的"选挡"咔 + 一记很轻的 1500 Hz 短音。
       它是"换人"的提示，绝不能盖过锁定完成的那串 2380 Hz 蜂鸣 ——
       所以高频咔只给 12 ms、短音只给 0.10。 */
    lockSwitch() {
      if (!this.ready || !this._allow('lsw', 0.05)) return;
      const ctx = this.ctx;
      const t = ctx.currentTime;
      const v = CFG.audio.sfxVolume;

      const src = this._noiseSource();
      const hp = ctx.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 3600;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(0.22 * v, t + 0.001);
      g.gain.exponentialRampToValueAtTime(0.0006, t + 0.012);
      src.connect(hp); hp.connect(g); g.connect(this.master);
      src.start(t); src.stop(t + 0.03);

      const o = ctx.createOscillator();
      o.type = 'triangle';
      o.frequency.value = 1500;
      const og = ctx.createGain();
      og.gain.setValueAtTime(0, t);
      og.gain.linearRampToValueAtTime(0.10 * v, t + 0.004);
      og.gain.exponentialRampToValueAtTime(0.0006, t + 0.045);
      o.connect(og); og.connect(this.master);
      o.start(t); o.stop(t + 0.05);
    },

    /* 又多锁住一架（当前目标早已锁定）：一声很轻的短滴。
       多目标锁定是这轮新机制，"我又多了一个能打的"必须能被听见，
       但也不能喧宾夺主 —— 0.10 的电平只够"注意到"。 */
    lockExtra() {
      if (!this.ready || !this._allow('lext', 0.12)) return;
      this._beep(1875, 0.045, 0.10, 'triangle');
    },
    stallWarning(dt) {
      if (!this.ready) return;
      this._warnTimer -= dt;
      if (this._warnTimer > 0) return;
      this._warnTimer = 0.30;
      this._beep(210, 0.12, 0.16, 'sawtooth');
    },

    /* =================================================== 危险级警报（重复型）
       共同点：被**每帧**调用、内部自己节拍；间隔与音高由紧迫度驱动。
       分开两条是刻意的：低空用的是"高-低交替双音"，被锁定用的是
       "上行叮-叮"，两者常常同时出现，音型不同才分得清是"要撞地"
       还是"被咬住了"。（这是真实座舱里靠不同音色区分告警位的原因。） */

    /* 低空拉起：agl = 离地高度（米）。220m（HUD 的拉起线）→ 0m 映射紧迫度 0→1。
       越高越舒服？反过来 —— 越**低**越急。 */
    pullUp(dt, agl) {
      if (!this.ready) return;
      const A = CFG.audio;
      const u = U.clamp01(1 - (isFinite(agl) ? agl : 9999) / 220);
      this._pullTimer -= dt;
      if (this._pullTimer > 0) return;
      this._pullTimer = U.lerp(A.pullUpFarGap, A.pullUpNearGap, u);
      this._pullFlip = !this._pullFlip;
      this._beep(this._pullFlip ? A.pullUpHzHi : A.pullUpHzLo,
        0.075, A.pullUpVolume * (0.70 + 0.30 * u), 'square');
    },

    /* 被锁定（RWR）：level = 敌方导引头的锁定进度 0~1。
       进度 ≤ 0.10 视为没被咬（与 HUD 的四角括号同一个阈值），直接静默。 */
    rwr(dt, level) {
      if (!this.ready) return;
      const p = U.clamp01(level || 0);
      if (p <= 0.10) { this._rwrTimer = 0; this._rwrFlip = false; return; }
      const A = CFG.audio;
      this._rwrTimer -= dt;
      if (this._rwrTimer > 0) return;
      this._rwrTimer = U.lerp(A.rwrFarGap, A.rwrNearGap, p);
      this._rwrFlip = !this._rwrFlip;
      this._beep(this._rwrFlip ? A.rwrHz2 : A.rwrHz,
        0.055, A.rwrVolume * (0.72 + 0.28 * p), 'square');
    },

    /* ------------------------------------------------- RWR「新威胁」提示
       **单次**音型：一次快速上滑的啾声。只在威胁集合**新增**时被调用
       （是谁判定"新增"在 12-game._updateThreats，这里只管发声 + 节流）。

       与 rwr() 是两件事，刻意不合并：
         · rwr()      = 状态持续音，"它还在照我"，节奏由锁定进度驱动；
         · 这一条      = 事件音，"又冒出来一个"，只在集合新增的那一瞬间响。

       音型为什么不用 _beep：_beep 是固定频率的方波单击，做不出滑音。
       这里直接建振荡器 + 频率线性斜坡 —— 非旋律化的一声"啾"，
       与上行双音（被锁定）、下行音（过热/弹药耗尽）都不会听混。

       ⚠ 返回 true 表示**真的响了**。调用方要拿它决定"这个目标算不算已提示"
       —— 被节流吞掉的那一次不能记账，否则新目标会被静默丢弃。 */
    rwrNewThreat() {
      if (!this.ready || this.muted) return false;
      const A = CFG.audio;
      if (!this._finite(A.rwrNewHzFrom, A.rwrNewHzTo, A.rwrNewDur,
                        A.rwrNewVolume)) return false;
      if (!this._allow('rwrNew', A.rwrNewGap)) return false;

      const ctx = this.ctx;
      const t = ctx.currentTime;
      const dur = A.rwrNewDur;
      const v = A.rwrNewVolume * A.sfxVolume;

      const o = ctx.createOscillator();
      o.type = 'triangle';
      o.frequency.setValueAtTime(A.rwrNewHzFrom, t);
      /* 上滑只走前 72% 的时长，尾巴停在终点——不然滑音会一直拖到
         包络已经很小的地方，听起来像"没滑到位就没了"。 */
      o.frequency.linearRampToValueAtTime(A.rwrNewHzTo, t + dur * 0.72);

      const g = ctx.createGain();
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(v, t + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0008, t + dur);

      o.connect(g); g.connect(this.master);
      o.start(t); o.stop(t + dur + 0.02);
      return true;
    },

    /* 机体完好度告警：frac = health / maxHealth（0~1）。
       低于 CFG.audio.hullWarnFrac（0.50）开始响，**血量越低越急促、越高亢**。

       音色 = 复用低空拉起的双音交替（pullUpHzHi/Lo）—— 用户指定。
       音高随伤势轻微上抬（最多 +12%）：既保留"同一套音源"的辨识度，
       又能让"半血"和"快没了"听出区别（间隔差 2.6 倍是更主要的线索）。

       【为什么不做成 pullUp 的第二个参数】两者都可能同时为真，做成一个
       函数就只能响一条；分开两个 timer，两条告警才能**叠加共存**
       （用户明确要求血量告警可与导弹告警共存 —— 同理它与低空拉起也共存）。 */
    hullWarn(dt, frac) {
      if (!this.ready) return;
      const A = CFG.audio;
      const f = isFinite(frac) ? frac : 1;
      const thr = A.hullWarnFrac === undefined ? 0.50 : A.hullWarnFrac;
      if (f >= thr) { this._hullTimer = 0; this._hullFlip = false; return; }
      /* 紧迫度 u：刚跌破阈值 0 → 归零 1 */
      const u = U.clamp01(thr > 0 ? (thr - f) / thr : 0);
      this._hullTimer -= dt;
      if (this._hullTimer > 0) return;
      this._hullTimer = U.lerp(A.hullWarnFarGap, A.hullWarnNearGap, u);
      this._hullFlip = !this._hullFlip;
      const k = 1 + 0.12 * u;   // 越伤越尖，但不改音色家族
      this._beep(this._hullFlip ? A.pullUpHzHi * k : A.pullUpHzLo * k,
        0.075, A.hullWarnVolume * (0.72 + 0.28 * u), 'square');
    },

    /* ================================================== 提示级警报（单次型）
       状态翻转时才响一次。用 _edge 记上一次的布尔值 —— 否则"弹药耗尽"
       这种会持续很久的状态会变成一个每秒响的闹钟，比不响还烦。 */
    _edgeFire(key, active, fn) {
      const on = !!active;
      const was = !!this._edge[key];
      this._edge[key] = on;
      if (on && !was) fn.call(this);
      return on;
    },

    /* 机炮过热：三音下行（"废了"的语义）—— 与击落的上行琶音正好相反，
       听感上不会误判成好事。锯齿波延续失速告警的音色家族。 */
    /* 机炮过热：**与导弹耗尽统一**（第 74 轮用户要求）。
       同一套双音下行 620→430，三角波，间隔 88 ms —— 语义都是"这个武器没得用了"，
       音色统一后玩家不用记两套。 */
    overheatAlarm(active) {
      const self = this;
      this._edgeFire('overheat', active, function () {
        self._beep(620, 0.075, CFG.audio.ammoOutVolume, 'triangle');
        setTimeout(function () {
          self._beep(430, 0.13, CFG.audio.ammoOutVolume * 0.85, 'triangle');
        }, 88);
      });
    },

    /* 导弹/干扰弹/能量耗尽：双音下行，三种音高不同以便分辨。
       kind 分开记状态：三项各自只在"从有到无"的那一帧响一次。 */
    ammoOutAlarm(kind, active) {
      const self = this;
      const f = { missile: [620, 430], flare: [560, 360], energy: [500, 300] }[kind]
        || [620, 430];
      this._edgeFire('ammo:' + kind, active, function () {
        self._beep(f[0], 0.075, CFG.audio.ammoOutVolume, 'triangle');
        setTimeout(function () {
          self._beep(f[1], 0.13, CFG.audio.ammoOutVolume * 0.85, 'triangle');
        }, 88);
      });
    },
    uiClick() { this._beep(760, 0.045, 0.08, 'triangle'); },
    uiConfirm() {
      this._beep(560, 0.07, 0.10, 'triangle');
      const self = this;
      setTimeout(function () { self._beep(920, 0.12, 0.10, 'triangle'); }, 80);
    },

    /* 击落奖励音：【本轮改为三音上行琶音（A4→D5→F#5，正弦+三角混合）】
       旧版两声方波偏"电子表"；琶音的音程是大三度转纯四度，
       听感明亮悦耳，与"击落得手"的正反馈匹配。 */
    /* 击落提示音（第 88 轮：用户选定试听页 kill10 的 **K10「砰加叮」**）。
       结构：0 ms 一记 90→48 Hz 低频冲击（"砰"），60 ms 后同时落下
             2800 Hz / Q10 的金属尾 + 1400 Hz 短音（"叮"）。
       三层增益是试听页归一化后的实测值（原始峰值 0.545 → 缩放 0.514，
       目标 0.28），所以**在游戏里听起来和多响，在页面上就是多响**。
       ⚠ 旧版是三连上行 880/1174/1480、总长 215 ms —— 连续击落时上一声还没
         结束下一声就来了，会糊成一片。K10 只有 81 ms，同一节奏下干净得多。 */
    killChime() {
      if (!this._allow('kill', 0.10)) return;
      const ctx = this.ctx;
      const t = ctx.currentTime;
      const v = CFG.audio.sfxVolume;
      if (!this._finite(t, v)) return;

      /* ① 砰：低频冲击 90→48 Hz */
      const o = ctx.createOscillator();
      o.type = 'sine';
      o.frequency.setValueAtTime(90, t);
      o.frequency.exponentialRampToValueAtTime(48, t + 0.077);
      const og = ctx.createGain();
      og.gain.setValueAtTime(0, t);
      og.gain.linearRampToValueAtTime(0.370 * v, t + 0.002);
      og.gain.exponentialRampToValueAtTime(0.0008, t + 0.085);
      o.connect(og); og.connect(this.master);
      o.start(t); o.stop(t + 0.10);

      /* ② 60 ms 后的金属尾（带通噪声，Q10 才有"叮"的音高感） */
      const src = this._noiseSource();
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 2800;
      bp.Q.value = 10;
      const bg = ctx.createGain();
      bg.gain.setValueAtTime(0, t + 0.060);
      bg.gain.linearRampToValueAtTime(0.216 * v, t + 0.0615);
      bg.gain.exponentialRampToValueAtTime(0.0006, t + 0.115);
      src.connect(bp); bp.connect(bg); bg.connect(this.master);
      src.start(t + 0.060); src.stop(t + 0.13);

      /* ③ 同时落下的 1400 Hz 短音：给"叮"一个明确音高 */
      const o2 = ctx.createOscillator();
      o2.type = 'sine';
      o2.frequency.value = 1400;
      const og2 = ctx.createGain();
      og2.gain.setValueAtTime(0, t + 0.060);
      og2.gain.linearRampToValueAtTime(0.051 * v, t + 0.062);
      og2.gain.exponentialRampToValueAtTime(0.0008, t + 0.110);
      o2.connect(og2); og2.connect(this.master);
      o2.start(t + 0.060); o2.stop(t + 0.12);
    },

    waveStart() {
      /* 【本轮】方波 → 三角波（523/659/784 = C5-E5-G5 主三和弦）：
         同样的"开战三连音"，但不再有方波的金属毛刺。 */
      const self = this;
      this._beep(523, 0.16, 0.11, 'triangle');
      setTimeout(function () { self._beep(659, 0.16, 0.11, 'triangle'); }, 150);
      setTimeout(function () { self._beep(784, 0.28, 0.11, 'triangle'); }, 300);
    },

    /* ================================================== 座舱氛围音（纯氛围层）
       这一族**刻意没有任何游戏后果**，只为把座舱"填满"。三条音的触发语义：
         · relayCheck()  —— 波次自检继电器（开波 / 波次结束）
         · wingmanRadio()—— 僚机通讯（就位 / 友军击落 / 友军被击落）
         · updateAmbient()—— 座舱零散继电器 + 让路门（每帧）

       三条设计约束（完整论证见 01-config.CFG.audio 的 ambient 注释）：
         ① 音色只走**噪声 / 瞬态** —— 纯净音调那条维度已被告警音占满
            （210 锯齿 / 900-640 方波 / 1090-1460 方波 / 1180→2460 上滑 /
             620-430 三角下行 / 760-560-380 锯齿下行 / 1520-720 蜂鸣）；
         ② 峰值 0.040~0.055，不超过任何一条告警音的 1/3；
         ③ 让路门：危险级告警在响时整条总线压低（ambientDuck 倍）。
       其中 ② 的口径修正过一版，是这一族最贵的一课：初版写 0.010~0.018，
       结果**被引擎完全淹没** —— 满油门+加力引擎峰值 0.123 / RMS 0.035，
       而氛围音峰值只有 0.0105，叠加后总电平只抬了 0.00~0.01dB，等于没做。
       根因是拿"1400m 外发射 0.009"那种**距离衰减过的远处音**当了上限，
       而氛围音是**座舱内**的音，该对齐的是座上确实听得见的瞬态：
       UI 点击 0.050 / 击落铃 0.059。取证 tests/dbg-ambient-hear.js。
       全部挂在 ambientBus 上（**不是** master），这样一个增益就能整族提降。 */

    /* 氛围专用总线。初始就给到目标增益 —— 若从 0 淡入，开局第一秒
       玩家会以为"氛围音没做出来"。 */
    _buildAmbientBus() {
      const ctx = this.ctx;
      const A = CFG.audio;
      const on = A.ambient !== false;
      const full = A.ambientGain === undefined ? 1 : A.ambientGain;
      const g = ctx.createGain();
      this._ambGain = on ? full : 0;
      this._ambApplied = this._ambGain;
      g.gain.value = this._ambGain;
      g.connect(this.master);
      this.ambientBus = g;
    },

    /* 座舱氛围音开关（Lobby.applySettings → 这里）。
       立刻生效不做渐变：开关是"我按了"的显式意图，慢吞吞反而像失灵。 */
    setAmbient(on) {
      const A = CFG.audio;
      A.ambient = !!on;
      const full = A.ambientGain === undefined ? 1 : A.ambientGain;
      const g = on ? full : 0;
      this._ambGain = g;
      this._ambApplied = g;
      if (this.ready && this.ambientBus) this.ambientBus.gain.value = g;
      return A.ambient;
    },

    /* 新开一局：重掷零散继电器的倒计时 —— 否则新一局的第一个咔哒会
       承接上一局的剩余时间。刻意给一个"完整间隔的一半"而不是 0：
       0 会让开局 0.1s 内就响一声，听着像故障而不是氛围。 */
    resetAmbient() {
      const A = CFG.audio;
      const lo = A.cabinGapMin === undefined ? 4.5 : A.cabinGapMin;
      const hi = A.cabinGapMax === undefined ? 13.0 : A.cabinGapMax;
      this._cabinTimer = U.rand(lo, hi) * 0.5;
      const full = A.ambientGain === undefined ? 1 : A.ambientGain;
      this._ambGain = A.ambient === false ? 0 : full;
      this._ambApplied = this._ambGain;
      if (this.ready && this.ambientBus) this.ambientBus.gain.value = this._ambGain;
    },

    /* 不飞行时（菜单 / 暂停 / 已阵亡）把氛围总线压到 0。
       与 setAmbient(false) 的区别：那是**玩家的显式开关**（会写回 CFG、
       设置页也跟着变）；这里只是"这一刻别响"，回到 playing 之后
       updateAmbient 会自己把它淡回来（tau 1.10 ⇒ 约 1 秒的淡入）。
       存在的理由：12-game 在离开 playing 时会 stopEngine()，
       氛围音若继续响就成了"暂停了还有咔哒"的不一致。 */
    quietAmbient() {
      this._ambGain = 0;
      this._ambApplied = 0;
      if (this.ready && this.ambientBus) this.ambientBus.gain.value = 0;
    },

    /* ---- 继电器咔哒 ------------------------------------------------------
       ⚠ 本族**唯一**的发声单元，三种音都复用它，只是换音量与中心频率。
       真实继电器 / 断路器的咔哒 = 极短的宽带瞬态 + 一点点金属腔体共振，
       **没有音高**。这正是它能塞进告警音频谱缝隙的原因：告警音全是
       "有音高的方波/锯齿/正弦"，而咔哒在音高这个维度上根本不存在。

       playbackRate 每下都抖动 —— 固定音色听 20 分钟会变成节拍器。 */
    _relayClick(vol, freq) {
      if (!this.ready || this.muted) return;
      if (CFG.audio.ambient === false) return;
      if (!this._finite(vol, freq)) return;
      const ctx = this.ctx;
      const t = ctx.currentTime;
      const v = vol * CFG.audio.sfxVolume;
      /* ⚠ 带通会削掉宽带噪声的能量（同 _squelch 的道理）：Q=0.85 时实测
         通过率只有 0.64，所以**噪声层单独补偿**回来。
         下面的"体"层是无滤波的低频三角波，通过率 1.0，不参与补偿 ——
         若整体乘同一个系数，体层反而会超过设计值。 */
      const vN = v * 1.56;

      /* A. 宽带瞬态（"哒"的齿音）—— 噪声缓冲 2s，offset 取 1.5 以内安全 */
      const src = this._noiseSource();
      src.playbackRate.value = U.rand(0.88, 1.18);
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = freq;
      bp.Q.value = 0.85;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(vN, t + 0.0015);
      g.gain.exponentialRampToValueAtTime(0.0006, t + 0.017);
      src.connect(bp); bp.connect(g); g.connect(this.ambientBus);
      src.start(t, U.rand(0, 1.5));
      src.stop(t + 0.03);

      /* B. 极短的"体"（金属外壳那一下）—— 频率取中心频率的 4~9%，
            低到不构成音调，只给咔哒一点厚度。 */
      const o = ctx.createOscillator();
      o.type = 'triangle';
      o.frequency.setValueAtTime(freq * 0.085, t);
      o.frequency.exponentialRampToValueAtTime(freq * 0.042, t + 0.013);
      const og = ctx.createGain();
      /* 体层 0.55 → 0.32：它落在 122~246Hz，正是引擎 0~500Hz 最浓的地方
         （实测该段引擎比氛围音高约 9dB），能量几乎全花在**已经被淹没**的
         频段上。削它、把预算让给 3~4kHz 的宽带齿音层 —— 音色仍留有"厚度"，
         但真正听得见的部分变多了。 */
      og.gain.setValueAtTime(v * 0.32, t);
      og.gain.exponentialRampToValueAtTime(0.0005, t + 0.015);
      o.connect(og); og.connect(this.ambientBus);
      o.start(t); o.stop(t + 0.022);
    },

    /* 无线电静噪（squelch burst）：极短的带通噪声脉冲。
       真机里它是"松开通讯发射键"那一瞬的爆音，是这一族最标志性的部分。

       ⚠ **带通会把宽带噪声的能量削掉一大截，所以入级增益必须补偿。**
       白噪声的功率铺满 0~22kHz，带通只放行中心频率附近那一小段，
       通过率大致是 sqrt(带宽/奈奎斯特)。第一版用 Q=4.5（带宽仅 278Hz），
       实测只剩 9.4% —— 静噪小到听不见（dbg-ambient-gain 量到 0.0002）。
       这里把 Q 降到 1.6（带宽 780Hz，仍有明确的"无线电"染色），
       再乘 6.0 的补偿系数把峰值拉回设计值。
       Q 也不宜再低：低于 1 就没有染色了，会读成普通白噪声。 */
    _squelch(vol) {
      if (!this.ready || this.muted) return;
      if (!this._finite(vol)) return;
      const ctx = this.ctx;
      const t = ctx.currentTime;
      const v = vol * CFG.audio.sfxVolume * 6.0;   // ← 带通能量补偿
      const src = this._noiseSource();
      src.playbackRate.value = U.rand(0.9, 1.1);
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      /* ⚠ 中心频率 1250 → 3100Hz：**按引擎频谱实测挑的缝隙**。
         满油门引擎的能量压在 0~500Hz（主轰鸣）与 1~2kHz（涡轮哨音 + 尾喷
         嘶声）两处，实测 3~4kHz 有 -18dB 的深凹陷（其余频段都在 -10dB 内）。
         1250Hz 正好砸在最响的 1~2kHz 上 —— 静噪再响也被埋（量到 SNR -29dB）。
         挪进 3~4kHz 后，同一音量下的可闻度直接上一个台阶。
         频谱取证：tests/dbg-ambient-hear.js + .workbuddy/tmp-hear.py。 */
      bp.frequency.value = 3100;
      bp.Q.value = 1.6;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(v, t + 0.0012);
      g.gain.exponentialRampToValueAtTime(0.0005, t + 0.014);
      src.connect(bp); bp.connect(g); g.connect(this.ambientBus);
      src.start(t, U.rand(0, 1.5));
      src.stop(t + 0.025);
    },

    /* 氛围专用 beep —— 与 _beep 的唯一区别是**落点在 ambientBus**。
       为什么不改 _beep：它被全项目几十处调用，动它的落点会牵动所有音效；
       而氛围音必须能被让路门一次性压低。 */
    _ambBeep(freq, duration, vol, type) {
      if (!this.ready || this.muted) return;
      const v = vol * CFG.audio.sfxVolume;
      if (!this._finite(freq, duration, v)) return;
      const ctx = this.ctx;
      const t = ctx.currentTime;
      const o = ctx.createOscillator();
      o.type = type || 'sine';
      o.frequency.value = freq;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(v, t + 0.006);
      g.gain.exponentialRampToValueAtTime(0.0008, t + duration);
      o.connect(g); g.connect(this.ambientBus);
      o.start(t); o.stop(t + duration + 0.02);
    },

    /* ---- ① 波次自检继电器 -----------------------------------------------
       真机语义：挂弹 / 系统自检时一排继电器依次动作。开波与波次结束各一次。
       用 setTimeout 排一次性序列（同 overheatAlarm 的三音下行）——
       它不需要每帧维护状态。

       delay（可选，秒）= 整串往后推的起始延迟。存在理由：开波时
       waveStart() 的三连音（523/659/784）正在响，继电器瞬态会把它的音头
       吃掉；错开一拍两条都听得见。 */
    relayCheck(delay) {
      if (!this.ready || !this.ambientBus) return;
      const A = CFG.audio;
      if (A.ambient === false) return;
      /* 防连发：开波与结束若挨得极近（速通波次）只响一次 */
      if (!this._allow('relay', 0.45)) return;
      const n = Math.max(1, Math.round(A.relayCount === undefined ? 3 : A.relayCount));
      const gap = A.relayGap === undefined ? 0.07 : A.relayGap;
      const v = A.relayVolume === undefined ? 0.017 : A.relayVolume;
      const d0 = (isFinite(delay) && delay > 0) ? delay : 0;
      const self = this;
      for (let i = 0; i < n; i++) {
        setTimeout(function () {
          self._relayClick(v, U.rand(3200, 4300));
        }, (d0 + i * gap) * 1000);
      }
    },

    /* ---- ② 僚机通讯 ------------------------------------------------------
       真机语义：座舱里听到"咔哒 + 短哔"= 无线电静噪 + 通讯提示音，
       代表**编队里有人说话 / 报点**。这里绑在友军事件上：
         'ready' —— 僚机就位（开波时友军加入）
         'kill'  —— 友军击落敌机（"Fox two, splash"）
         'loss'  —— 友军被击落（"Mayday"）

       ⚠ 刻意**不接**"友军开火"：友军机炮每 0.1s 就可能响一次（而且是
       09-enemy 里的公共 `_fireGun`，改了会牵动那个"逐字节一致"的约束），
       全接上会变成电报机。radioThrottle(1.1s) 是第二道防线。

       ⚠ 哔音固定 1780Hz —— 刻意避开所有告警音的**驻留频点**
       （1090/1460 被锁定、1520 蜂鸣、1180/2460 新威胁、1960 干扰生效）。
       三个语义靠**节奏**区分而不是音高：ready = 两声 / kill = 一声 /
       loss = 三声急促。用音高区分就会掉回"和告警音撞型"的坑里。 */
    wingmanRadio(kind) {
      if (!this.ready || !this.ambientBus) return;
      const A = CFG.audio;
      if (A.ambient === false) return;
      const gap = A.radioThrottle === undefined ? 1.10 : A.radioThrottle;
      if (!this._allow('radio', gap)) return;
      const v = A.radioVolume === undefined ? 0.015 : A.radioVolume;

      this._squelch(v);       // 先"按键"，再说话

      const seq = kind === 'loss' ? [60, 125, 190]
        : kind === 'ready' ? [60, 135]
          : [60];
      const self = this;
      /* ⚠ 哔音 1780 → 2960Hz。原频点落在 1~2kHz（引擎最响段，实测被压
         -29dB，等于按了键没人听见）；2960Hz 进 3~4kHz 缝隙。
         同时仍避开告警频点：最近的告警频点是 2460Hz（rwrNewThreat 的上滑
         终点，只在滑动中瞬时经过、不是驻留音），距此 20.3%；下一近的
         1960Hz（干扰生效）距 51%。原来的 1780 距 1520（蜂鸣）只有 17.1%。
         判据沿用探针里的"相对距离 > 12%"。 */
      for (let i = 0; i < seq.length; i++) {
        setTimeout(function () {
          self._ambBeep(2960, 0.055, v * 0.92, 'square');
        }, seq[i]);
      }
    },

    /* ---- ③ 座舱零散继电器 + 让路门（每帧）------------------------------
       danger = 任一危险级告警在响（或玩家已死）；busy = 场上有敌机。

       两件事放在同一个函数里，是因为它们共用"这一刻氛围音该多大声"
       这一个判断 —— 分两处写迟早会不一致。

       让路门做成**快压慢放**：告警一冒头立刻压低（tau 0.08），解除后
       慢慢回来（tau 1.10）。反过来会很难受：危险来了氛围音还赖着不走，
       危险刚过又"啪"地弹回来。 */
    updateAmbient(dt, danger, busy) {
      /* 连续机炮的"停火"判定（第 99 轮）：开火时每次 gun() 会刷新 _gunFireT，
         超过 90 ms 没有新的开火就是松扳机了 → 淡出。
         ⚠ 必须放在 ambientBus 早退**之前** —— 对海把氛围音关掉时机炮还得能停。 */
      if (this._gunLoopSrc && this.ctx) {
        const idle = this.ctx.currentTime - (this._gunFireT || 0);
        if (idle > 0.09) this.gunStop(0.05);
      }
      if (!this.ready || !this.ambientBus) return;
      const A = CFG.audio;
      const on = A.ambient !== false;
      const full = A.ambientGain === undefined ? 1 : A.ambientGain;
      const duck = A.ambientDuck === undefined ? 0.20 : A.ambientDuck;
      const target = on ? (danger ? full * duck : full) : 0;
      /* dt 防御：非有限值会让 dampTau 产出 NaN，而 AudioParam 收到非有限值
         会直接抛 TypeError —— 一帧的坏 dt 就能把整条音频链打断。
         同 _atten 的硬防御。 */
      const step = (isFinite(dt) && dt > 0) ? dt : 0;
      const tau = target < this._ambGain ? 0.08 : 1.10;
      this._ambGain = U.dampTau(this._ambGain, target, tau, step);
      /* ⚠ **只在增益真的变了才回写**（阈值 1e-4）。
         每帧无条件写 `.value` 的代价是实测出来的：稳态下每秒往 AudioParam
         堆 60 个自动化事件，而这些事件在离线上文里全挤在 time 0 —— 会在
         某一次发声处爆出 12 倍的伪影峰值（dbg-ambient-cabin 量到 0.059，
         而不回写的对照组全程稳定 0.005）。变化时写、不变时不动，
         听感完全相同而代价归零。 */
      if (Math.abs(this._ambGain - this._ambApplied) > 1e-4) {
        this.ambientBus.gain.value = this._ambGain;
        this._ambApplied = this._ambGain;
      }

      /* 让路期间**不再排新音**，否则告警解除的一瞬会积压出一串咔哒。
         把倒计时至少往后推 0.6s 就是"清理积压"的手段。 */
      if (!on || danger || this._ambGain < full * 0.35) {
        if (this._cabinTimer < 0.6) this._cabinTimer = 0.6;
        return;
      }

      /* 零散继电器：泊松式随机区间，交战时区间乘 cabinCombatGapMul。
         为什么不能固定周期 —— 固定间隔的咔哒在 20 分钟内一定会被听成节拍器。 */
      this._cabinTimer -= dt;
      if (this._cabinTimer > 0) return;
      const lo = A.cabinGapMin === undefined ? 4.5 : A.cabinGapMin;
      const hi = A.cabinGapMax === undefined ? 13.0 : A.cabinGapMax;
      const mul = busy ? (A.cabinCombatGapMul === undefined ? 0.45 : A.cabinCombatGapMul) : 1;
      this._cabinTimer = U.rand(lo, hi) * mul;
      this._relayClick(A.cabinVolume === undefined ? 0.012 : A.cabinVolume,
        U.rand(3200, 4500));
    },

    /* 通用 beep */
    _beep(freq, duration, vol, type) {
      if (!this.ready || this.muted) return;
      const v = (vol === undefined ? 0.1 : vol) * CFG.audio.sfxVolume;
      if (!this._finite(freq, duration, v)) return;
      const ctx = this.ctx;
      const t = ctx.currentTime;
      const o = ctx.createOscillator();
      o.type = type || 'sine';
      o.frequency.value = freq;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(v, t + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0008, t + duration);
      o.connect(g); g.connect(this.master);
      o.start(t); o.stop(t + duration + 0.02);
    },

    /* ------------------------------------------------------------ 全局控制 */
    setMuted(m) {
      this.muted = m;
      if (this.master) {
        const t = this.ctx.currentTime;
        this.master.gain.setTargetAtTime(m ? 0 : CFG.audio.masterVolume, t, 0.05);
      }
    },
    /* 设定主音量（0~1）。写回配置，保证 uiConfirm 等新音源沿用同一基准。 */
    setVolume(v) {
      CFG.audio.masterVolume = U.clamp01(v);
      if (this.master && !this.muted) {
        this.master.gain.setTargetAtTime(CFG.audio.masterVolume, this.ctx.currentTime, 0.04);
      }
      return CFG.audio.masterVolume;
    },

    toggleMute() { this.setMuted(!this.muted); return this.muted; },

    stopEngine() {
      this._engineParams.running = false;
      if (this.ready) {
        this.engineBus.gain.setTargetAtTime(0, this.ctx.currentTime, 0.2);
        this._wind.gain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.2);
      }
    }
  };

  AC.Audio = Audio;

})(window.AC = window.AC || {});
