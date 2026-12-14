/* ============================================================================
 * 02-utils.js —— 数学 / 随机 / 通用工具
 * 全部零依赖，挂在 AC.U 下。
 * ========================================================================== */
(function (AC) {
  'use strict';

  const TAU = Math.PI * 2;
  const DEG = 180 / Math.PI;
  const RAD = Math.PI / 180;

  const U = {

    TAU, DEG, RAD, HALF_PI: Math.PI / 2,

    /* 复用向量，避免每帧 new（GC 压力是这类游戏最常见的卡顿源） */
    _v1: null, _v2: null, _v3: null,
    initScratch() {
      if (this._v1) return;
      this._v1 = new THREE.Vector3();
      this._v2 = new THREE.Vector3();
      this._v3 = new THREE.Vector3();
    },

    clamp(v, a, b) { return v < a ? a : (v > b ? b : v); },
    clamp01(v) { return v < 0 ? 0 : (v > 1 ? 1 : v); },
    lerp(a, b, t) { return a + (b - a) * t; },
    invLerp(a, b, v) { return b === a ? 0 : (v - a) / (b - a); },

    /* 帧率无关的指数逼近：lambda 越大越快 */
    damp(cur, target, lambda, dt) {
      return target + (cur - target) * Math.exp(-lambda * dt);
    },
    /* 用"时间常数"表达的版本 */
    dampTau(cur, target, tau, dt) {
      if (tau <= 0) return target;
      return target + (cur - target) * Math.exp(-dt / tau);
    },

    smoothstep(e0, e1, x) {
      const t = this.clamp01((x - e0) / (e1 - e0 || 1e-6));
      return t * t * (3 - 2 * t);
    },

    rand(a, b) { return a + Math.random() * (b - a); },
    randInt(a, b) { return Math.floor(a + Math.random() * (b - a + 1)); },
    randSign() { return Math.random() < 0.5 ? -1 : 1; },
    pick(arr) { return arr[(Math.random() * arr.length) | 0]; },
    chance(p) { return Math.random() < p; },

    /* 近似高斯（三次均匀分布求和），比 Box-Muller 便宜且足够 */
    gauss() { return (Math.random() + Math.random() + Math.random()) / 1.5 - 1; },

    deg(r) { return r * DEG; },
    rad(d) { return d * RAD; },

    /* 把角度规整到 (-PI, PI] */
    wrapPi(a) {
      a = a % TAU;
      if (a > Math.PI) a -= TAU;
      if (a <= -Math.PI) a += TAU;
      return a;
    },
    /* 角度插值（走最短弧） */
    lerpAngle(a, b, t) { return a + this.wrapPi(b - a) * t; },

    /* 限制绝对值 */
    clampAbs(v, m) { return v > m ? m : (v < -m ? -m : v); },

    /* 两个单位向量的夹角（弧度）。SAT 的 acos 版本对数值噪声敏感，
       这里统一走 clamp 后再 acos。 */
    angleBetween(ax, ay, az, bx, by, bz) {
      const d = this.clamp(ax * bx + ay * by + az * bz, -1, 1);
      return Math.acos(d);
    },

    /* 按权重抽签：weights 为 {key: number} */
    pickWeighted(weights) {
      let total = 0;
      for (const k in weights) total += weights[k];
      let r = Math.random() * total;
      for (const k in weights) {
        r -= weights[k];
        if (r <= 0) return k;
      }
      return Object.keys(weights)[0];
    },

    /* 最大余数法配额分配：把 total 按权重分给 key，和恰好等于 total。
       （波次编成用它把"3n+1 架"分到各机型，避免四舍五入后总数对不上。） */
    allocate(total, weights) {
      const keys = Object.keys(weights);
      const out = Object.create(null);
      let sum = 0;
      for (let i = 0; i < keys.length; i++) sum += Math.max(0, weights[keys[i]]);
      if (sum <= 0 || total <= 0) {
        for (let i = 0; i < keys.length; i++) out[keys[i]] = 0;
        return out;
      }
      const rema = [];
      let used = 0;
      for (let i = 0; i < keys.length; i++) {
        const exact = total * Math.max(0, weights[keys[i]]) / sum;
        const base = Math.floor(exact);
        out[keys[i]] = base;
        used += base;
        rema.push({ k: keys[i], r: exact - base });
      }
      rema.sort(function (a, b) { return b.r - a.r; });
      for (let i = 0; used < total; i++, used++) {
        out[rema[i % rema.length].k]++;
      }
      return out;
    },

    /* 最短角差，结果落在 (-PI, PI] */
    shortAngle(from, to) {
      let d = (to - from) % TAU;
      if (d > Math.PI) d -= TAU;
      if (d <= -Math.PI) d += TAU;
      return d;
    },

    /* 把单位向量 from 朝 to 转动至多 maxRad 弧度（近似 slerp，性能足够） */
    rotateTowards(from, to, maxRad, out) {
      out = out || new THREE.Vector3();
      const dot = this.clamp(from.dot(to), -1, 1);
      const ang = Math.acos(dot);
      if (ang < 1e-5) return out.copy(to);
      const t = Math.min(1, maxRad / ang);
      out.copy(from).lerp(to, t).normalize();
      return out;
    },

    /* 点到线段的最短距离（用于高速子弹的连续碰撞检测） */
    distPointSegment(px, py, pz, ax, ay, az, bx, by, bz) {
      const abx = bx - ax, aby = by - ay, abz = bz - az;
      const apx = px - ax, apy = py - ay, apz = pz - az;
      const ab2 = abx * abx + aby * aby + abz * abz;
      let t = ab2 > 1e-9 ? (apx * abx + apy * aby + apz * abz) / ab2 : 0;
      t = t < 0 ? 0 : (t > 1 ? 1 : t);
      const dx = apx - abx * t, dy = apy - aby * t, dz = apz - abz * t;
      return Math.sqrt(dx * dx + dy * dy + dz * dz);
    },

    /* 数值格式化：1234 → "1,234" */
    comma(n) {
      return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    },
    pad(n, len) {
      let s = String(n);
      while (s.length < len) s = '0' + s;
      return s;
    },

    /* 罗马数字（波次显示用，前 20 足够） */
    roman(n) {
      const map = [[10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
      let r = '';
      for (const [v, s] of map) { while (n >= v) { r += s; n -= v; } }
      return r || '—';
    },

    /* 把十六进制颜色按系数调亮/调暗，返回 THREE.Color */
    shade(hex, k) {
      const c = new THREE.Color(hex);
      if (k >= 0) c.lerp(new THREE.Color(0xffffff), k);
      else c.lerp(new THREE.Color(0x000000), -k);
      return c;
    },

    /* 判断值是否安全（用于防御性编程：任何 NaN 都可能导致整个场景消失） */
    finite(v) { return typeof v === 'number' && isFinite(v); },
    safeVec(v) {
      if (!v || !isFinite(v.x) || !isFinite(v.y) || !isFinite(v.z)) {
        return new THREE.Vector3(0, 0, 0);
      }
      return v;
    }
  };

  AC.U = U;

})(window.AC = window.AC || {});
