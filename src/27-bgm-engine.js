/* 海上空战配乐实验室 —— 100% Web Audio 实时合成，无外部音频素材。 */
(function () {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  function N(name) { const m = /^([A-G])([#b]?)(-?\d)$/.exec(name); if (!m) throw new Error('bad note ' + name); return (parseInt(m[3], 10) + 1) * 12 + PC[m[1]] + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0); }
  const hz = (m) => 440 * Math.pow(2, (m - 69) / 12);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const CH = { m: [0, 3, 7], M: [0, 4, 7], m7: [0, 3, 7, 10], M7: [0, 4, 7, 11], sus2: [0, 2, 7], sus4: [0, 5, 7], dim: [0, 3, 6] };

  let ctx = null, master = null, comp = null, analyser = null, revIn = null, convolver = null, wet = null, noiseBuf = null;
  const MASTER_BASE = 7.0;
  let T = null, current = null, playToken = 0;

  function lcg(seed) { let x = seed >>> 0; return () => { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; return (x / 4294967296) * 2 - 1; }; }
  function makeIR(seconds, power) {
    const sr = ctx.sampleRate, len = Math.floor(sr * seconds), buf = ctx.createBuffer(2, len, sr);
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch), rnd = lcg(1411 + ch * 821); let prev = 0;
      for (let i = 0; i < len; i++) {
        const w = rnd(); prev = prev * 0.72 + w * 0.28;
        const env = Math.pow(1 - i / len, power) * Math.min(1, i / (sr * 0.012));
        d[i] = prev * env;
      }
    }
    return buf;
  }
  function makeNoise(seconds) {
    const sr = ctx.sampleRate, len = Math.floor(sr * seconds), buf = ctx.createBuffer(1, len, sr), d = buf.getChannelData(0), rnd = lcg(7321);
    for (let i = 0; i < len; i++) d[i] = rnd() * 0.75;
    return buf;
  }
  function buildGraph() {
    master = ctx.createGain(); master.gain.value = MASTER_BASE * 0.82;
    comp = ctx.createDynamicsCompressor(); comp.threshold.value = -15; comp.knee.value = 22; comp.ratio.value = 3.2; comp.attack.value = 0.004; comp.release.value = 0.24;
    master.connect(comp); comp.connect(ctx.destination);
    analyser = ctx.createAnalyser(); analyser.fftSize = 256; analyser.smoothingTimeConstant = 0.8; comp.connect(analyser);
    revIn = ctx.createGain();
    convolver = ctx.createConvolver(); convolver.buffer = makeIR(3.3, 2.7);
    wet = ctx.createGain(); wet.gain.value = 0.50;
    revIn.connect(convolver); convolver.connect(wet); wet.connect(master);
    noiseBuf = makeNoise(3.0);
  }
  async function ensureAudio() {
    if (!ctx) { const AC = window.AudioContext || window.webkitAudioContext; if (!AC) throw new Error('当前浏览器不支持 Web Audio'); ctx = new AC(); buildGraph(); }
    if (ctx.state === 'suspended') await ctx.resume();
  }
  function route(node, pan, send) {
    const p = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
    if (p) { p.pan.value = clamp(pan || 0, -0.85, 0.85); node.connect(p); p.connect(T.dry); if (send !== 0) { const s = ctx.createGain(); s.gain.value = send == null ? 1 : send; p.connect(s); s.connect(T.send); } }
    else { node.connect(T.dry); if (send !== 0) { const s = ctx.createGain(); s.gain.value = send == null ? 1 : send; node.connect(s); s.connect(T.send); } }
  }
  function panFor(midi, extra) { return clamp(((midi - 60) / 48) + (extra || 0), -0.55, 0.55); }
  function env(g, t, peak, attack, decay, sustain, holdUntil, release) {
    const p = (g && g.gain) ? g.gain : g;
    const a = Math.max(0.003, attack), d = Math.max(0.005, decay), r = Math.max(0.03, release), h = Math.max(t + a + d, holdUntil || t);
    p.setValueAtTime(0.0001, t);
    p.linearRampToValueAtTime(peak, t + a);
    p.linearRampToValueAtTime(Math.max(0.0002, peak * sustain), t + a + d);
    if (h > t + a + d) p.setValueAtTime(Math.max(0.0002, peak * sustain), h);
    p.exponentialRampToValueAtTime(0.0001, h + r);
    return h + r;
  }
  function osc(type, f, det, gain, dest, t, stopAt) { const o = ctx.createOscillator(); o.type = type; o.frequency.value = f; if (det) o.detune.value = det; const g = ctx.createGain(); g.gain.value = gain; o.connect(g); g.connect(dest); o.start(t); o.stop(stopAt); return o; }
  function vibrato(os, t, stopAt, cents, rate) { const l = ctx.createOscillator(), g = ctx.createGain(); l.frequency.value = rate || 5.1; g.gain.value = cents || 5; l.connect(g); os.forEach(o => g.connect(o.detune)); l.start(t); l.stop(stopAt); }

  function instStrings(midi, t, dur, vel, opts) {
    opts = opts || {}; const f = hz(midi), peak = (opts.gain == null ? 0.115 : opts.gain) * vel;
    const sum = ctx.createGain(); sum.gain.value = 0.30;
    const filt = ctx.createBiquadFilter(); filt.type = 'lowpass'; filt.frequency.value = clamp(f * (opts.bright || 3.4), 520, 3900); filt.Q.value = 0.55;
    const eg = ctx.createGain(); sum.connect(filt); filt.connect(eg);
    const end = env(eg.gain, t, peak, opts.attack == null ? 0.26 : opts.attack, opts.decay == null ? 0.22 : opts.decay, opts.sustain == null ? 0.82 : opts.sustain, t + Math.max(0.08, dur), opts.release == null ? 0.75 : opts.release);
    route(eg, opts.pan == null ? panFor(midi) : opts.pan, opts.send == null ? 0.9 : opts.send);
    const os = [osc('triangle', f, 0, 0.92, sum, t, end + 0.04), osc('sawtooth', f, -6.5, 0.43, sum, t, end + 0.04), osc('sawtooth', f, 6.5, 0.43, sum, t, end + 0.04)];
    if (opts.vib) vibrato(os, t, end + 0.04, opts.vib, opts.vibRate || 5.0);
  }
  function instChoir(midi, t, dur, vel, opts) {
    opts = opts || {}; const f = hz(midi), peak = (opts.gain == null ? 0.085 : opts.gain) * vel;
    const sum = ctx.createGain(); sum.gain.value = 0.30;
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = clamp(f * 3.0, 600, 1900); lp.Q.value = 0.35;
    const eg = ctx.createGain(); sum.connect(lp); lp.connect(eg);
    const end = env(eg.gain, t, peak, opts.attack == null ? 0.42 : opts.attack, 0.25, 0.84, t + Math.max(0.15, dur), opts.release == null ? 1.0 : opts.release);
    route(eg, opts.pan == null ? panFor(midi, 0.08) : opts.pan, 1.1);
    const os = [osc('triangle', f, -5, 0.9, sum, t, end + 0.05), osc('triangle', f, 6, 0.75, sum, t, end + 0.05), osc('sine', f * 2, 4, 0.22, sum, t, end + 0.05)];
    vibrato(os, t, end + 0.05, 4.5, 4.7);
  }
  function instCello(midi, t, dur, vel, opts) {
    opts = opts || {}; const f = hz(midi), peak = (opts.gain == null ? 0.135 : opts.gain) * vel;
    const sum = ctx.createGain(); sum.gain.value = 0.30;
    const filt = ctx.createBiquadFilter(); filt.type = 'lowpass'; filt.frequency.value = clamp(f * (opts.bright || 3.8), 420, 2100); filt.Q.value = 0.55;
    const eg = ctx.createGain(); sum.connect(filt); filt.connect(eg);
    const end = env(eg.gain, t, peak, opts.attack == null ? 0.11 : opts.attack, 0.24, 0.83, t + Math.max(0.1, dur), opts.release == null ? 0.5 : opts.release);
    route(eg, opts.pan == null ? -0.16 : opts.pan, opts.send == null ? 0.85 : opts.send);
    const os = [osc('sawtooth', f, -5, 0.72, sum, t, end + 0.04), osc('triangle', f, 4, 0.88, sum, t, end + 0.04), osc('sine', f * 2, 2, 0.14, sum, t, end + 0.04)];
    vibrato(os, t, end + 0.04, opts.vib || 6.5, 5.2);
  }
  function instSpiccato(midi, t, vel, opts) {
    opts = opts || {}; const f = hz(midi), peak = (opts.gain == null ? 0.072 : opts.gain) * vel;
    const sum = ctx.createGain(); sum.gain.value = 0.28;
    const filt = ctx.createBiquadFilter(); filt.type = 'lowpass'; filt.frequency.value = clamp(f * (opts.bright || 4.8), 900, 4200); filt.Q.value = 0.7;
    const eg = ctx.createGain(); sum.connect(filt); filt.connect(eg);
    const end = env(eg.gain, t, peak, 0.007, 0.105, 0.12, t + 0.025, 0.17);
    route(eg, opts.pan == null ? panFor(midi) : opts.pan, opts.send == null ? 0.72 : opts.send);
    osc('triangle', f, 0, 0.85, sum, t, end + 0.02); osc('sawtooth', f, -4, 0.50, sum, t, end + 0.02); osc('sawtooth', f, 5, 0.50, sum, t, end + 0.02);
  }
  function instPizz(midi, t, vel, opts) {
    opts = opts || {}; const f = hz(midi), peak = (opts.gain == null ? 0.09 : opts.gain) * vel;
    const eg = ctx.createGain(); const end = env(eg.gain, t, peak, 0.006, 0.085, 0.15, t + 0.025, 0.28); route(eg, opts.pan == null ? panFor(midi) : opts.pan, 0.65);
    osc('triangle', f, 0, 0.9, eg, t, end + 0.02); osc('sine', f * 2, 0, 0.25, eg, t, end + 0.02);
  }
  function instHorn(midi, t, dur, vel, opts) {
    opts = opts || {}; const f = hz(midi), peak = (opts.gain == null ? 0.145 : opts.gain) * vel;
    const sum = ctx.createGain(); sum.gain.value = 0.29;
    const filt = ctx.createBiquadFilter(); filt.type = 'lowpass'; filt.Q.value = 0.85;
    filt.frequency.setValueAtTime(clamp(f * 1.6, 280, 1300), t); filt.frequency.linearRampToValueAtTime(clamp(f * (opts.bright || 4.1), 700, 3000), t + 0.12); filt.frequency.linearRampToValueAtTime(clamp(f * 2.5, 450, 2200), t + Math.max(0.22, dur + 0.05));
    const eg = ctx.createGain(); sum.connect(filt); filt.connect(eg);
    const end = env(eg.gain, t, peak, opts.attack == null ? 0.085 : opts.attack, 0.19, 0.82, t + Math.max(0.1, dur), opts.release == null ? 0.3 : opts.release);
    route(eg, opts.pan == null ? -0.10 : opts.pan, opts.send == null ? 0.95 : opts.send);
    const os = [osc('sawtooth', f, -4, 0.68, sum, t, end + 0.04), osc('sawtooth', f, 4, 0.58, sum, t, end + 0.04), osc('triangle', f, 0, 0.5, sum, t, end + 0.04)];
    if (opts.vib) vibrato(os, t, end + 0.04, opts.vib, 4.8);
  }
  function instTrumpet(midi, t, dur, vel, opts) {
    opts = opts || {}; const f = hz(midi), peak = (opts.gain == null ? 0.10 : opts.gain) * vel;
    const sum = ctx.createGain(); sum.gain.value = 0.27;
    const filt = ctx.createBiquadFilter(); filt.type = 'lowpass'; filt.Q.value = 0.8; filt.frequency.setValueAtTime(clamp(f * 2.1, 500, 1800), t); filt.frequency.linearRampToValueAtTime(clamp(f * 5.3, 1100, 4800), t + 0.07); filt.frequency.linearRampToValueAtTime(clamp(f * 3.1, 650, 3000), t + Math.max(0.2, dur + 0.05));
    const eg = ctx.createGain(); sum.connect(filt); filt.connect(eg);
    const end = env(eg.gain, t, peak, 0.035, 0.13, 0.82, t + Math.max(0.08, dur), opts.release == null ? 0.2 : opts.release);
    route(eg, opts.pan == null ? 0.22 : opts.pan, 0.9);
    osc('sawtooth', f, -4, 0.62, sum, t, end + 0.03); osc('sawtooth', f, 5, 0.52, sum, t, end + 0.03); osc('square', f, 0, 0.18, sum, t, end + 0.03);
  }
  function instTimpani(midi, t, vel, opts) {
    opts = opts || {}; const f = hz(midi), peak = (opts.gain == null ? 0.32 : opts.gain) * vel;
    const eg = ctx.createGain(); eg.gain.setValueAtTime(0.0001, t); eg.gain.linearRampToValueAtTime(peak, t + 0.012); eg.gain.exponentialRampToValueAtTime(0.0001, t + 1.6); route(eg, opts.pan == null ? -0.10 : opts.pan, 0.55);
    const o = ctx.createOscillator(); o.type = 'sine'; o.frequency.setValueAtTime(f * 1.22, t); o.frequency.exponentialRampToValueAtTime(f * 0.93, t + 0.22); const og = ctx.createGain(); og.gain.value = 0.85; o.connect(og); og.connect(eg); o.start(t); o.stop(t + 1.7);
    const o2 = ctx.createOscillator(); o2.type = 'triangle'; o2.frequency.value = f * 1.5; const g2 = ctx.createGain(); g2.gain.value = 0.22; o2.connect(g2); g2.connect(eg); o2.start(t); o2.stop(t + 0.8);
    if (noiseBuf) { const ns = ctx.createBufferSource(); ns.buffer = noiseBuf; const nf = ctx.createBiquadFilter(); nf.type = 'lowpass'; nf.frequency.value = 180; const ng = ctx.createGain(); ng.gain.setValueAtTime(peak * 0.35, t); ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.22); ns.connect(nf); nf.connect(ng); ng.connect(eg); ns.start(t); ns.stop(t + 0.3); }
  }
  function instTaiko(t, vel, opts) {
    opts = opts || {}; const peak = (opts.gain == null ? 0.27 : opts.gain) * vel;
    const eg = ctx.createGain(); eg.gain.setValueAtTime(0.0001, t); eg.gain.linearRampToValueAtTime(peak, t + 0.005); eg.gain.exponentialRampToValueAtTime(0.0001, t + 0.55); route(eg, opts.pan == null ? 0.08 : opts.pan, 0.35);
    const o = ctx.createOscillator(); o.type = 'sine'; o.frequency.setValueAtTime(145, t); o.frequency.exponentialRampToValueAtTime(52, t + 0.22); o.connect(eg); o.start(t); o.stop(t + 0.6);
    if (noiseBuf) { const ns = ctx.createBufferSource(); ns.buffer = noiseBuf; const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = 250; const g = ctx.createGain(); g.gain.setValueAtTime(peak * 0.5, t); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.2); ns.connect(f); f.connect(g); g.connect(eg); ns.start(t, 0.2); ns.stop(t + 0.25); }
  }
  function instKick(t, vel, opts) {
    opts = opts || {}; const peak = (opts.gain == null ? 0.25 : opts.gain) * vel;
    const eg = ctx.createGain(); eg.gain.setValueAtTime(0.0001, t); eg.gain.linearRampToValueAtTime(peak, t + 0.004); eg.gain.exponentialRampToValueAtTime(0.0001, t + 0.32); route(eg, 0, 0.15);
    const o = ctx.createOscillator(); o.type = 'sine'; o.frequency.setValueAtTime(100, t); o.frequency.exponentialRampToValueAtTime(38, t + 0.15); o.connect(eg); o.start(t); o.stop(t + 0.35);
  }
  function instSnare(t, vel, opts) {
    opts = opts || {}; if (!noiseBuf) return; const peak = (opts.gain == null ? 0.095 : opts.gain) * vel;
    const src = ctx.createBufferSource(); src.buffer = noiseBuf; src.loop = true;
    const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 2100; bp.Q.value = 0.75;
    const eg = ctx.createGain(); eg.gain.setValueAtTime(0.0001, t); eg.gain.linearRampToValueAtTime(peak, t + 0.008); eg.gain.exponentialRampToValueAtTime(0.0001, t + 0.18); src.connect(bp); bp.connect(eg); route(eg, -0.04, 0.45); src.start(t, 0.3); src.stop(t + 0.22);
    const o = ctx.createOscillator(); o.type = 'triangle'; o.frequency.value = 185; const g = ctx.createGain(); g.gain.setValueAtTime(peak * 0.45, t); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.09); o.connect(g); g.connect(eg); o.start(t); o.stop(t + 0.12);
  }
  function instHat(t, vel, opts) {
    opts = opts || {}; if (!noiseBuf) return; const peak = (opts.gain == null ? 0.026 : opts.gain) * vel;
    const src = ctx.createBufferSource(); src.buffer = noiseBuf; src.loop = true; const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 6500; const eg = ctx.createGain(); eg.gain.setValueAtTime(0.0001, t); eg.gain.linearRampToValueAtTime(peak, t + 0.004); eg.gain.exponentialRampToValueAtTime(0.0001, t + 0.065); src.connect(hp); hp.connect(eg); route(eg, 0.25, 0.35); src.start(t, 0.5); src.stop(t + 0.09);
  }
  function instCymbal(t, vel, opts) {
    opts = opts || {}; if (!noiseBuf) return;
    const src = ctx.createBufferSource(); src.buffer = noiseBuf; src.loop = true; const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = opts.swell ? 3000 : 3900; const eg = ctx.createGain(); const peak = (opts.gain == null ? 0.07 : opts.gain) * vel;
    const sw = opts.swell || 0;
    if (sw > 0) { eg.gain.setValueAtTime(0.0001, t); eg.gain.linearRampToValueAtTime(peak, t + sw); eg.gain.exponentialRampToValueAtTime(0.0001, t + sw + 1.7); }
    else { eg.gain.setValueAtTime(0.0001, t); eg.gain.linearRampToValueAtTime(peak, t + 0.02); eg.gain.exponentialRampToValueAtTime(0.0001, t + (opts.decay || 2.0)); }
    src.connect(hp); hp.connect(eg); route(eg, opts.pan == null ? 0.12 : opts.pan, 1.0); src.start(t, 0.8); src.stop(t + (sw || 0) + 2.1);
  }

  const INST = { strings: instStrings, choir: instChoir, cello: instCello, spiccato: instSpiccato, pizz: instPizz, horn: instHorn, trumpet: instTrumpet, timpani: instTimpani, taiko: instTaiko, kick: instKick, snare: instSnare, hat: instHat, cymbal: instCymbal };
  function playEvent(ev, t) {
    const fn = INST[ev.k]; if (!fn) return;
    switch (ev.k) {
      case 'spiccato': case 'pizz': fn(ev.midi, t, ev.vel, ev.opts); break;
      case 'timpani': fn(ev.midi, t, ev.vel, ev.opts); break;
      case 'taiko': case 'kick': case 'snare': case 'hat': case 'cymbal': fn(t, ev.vel, ev.opts); break;
      default: fn(ev.midi, t, ev.dur, ev.vel, ev.opts);
    }
  }
  function chordTone(root, type, idx) { const a = CH[type] || CH.m; const i = Math.max(0, idx | 0); return root + 12 * Math.floor(i / 3) + a[i % 3]; }
  function buildScore(def) {
    const sub = def.sub || 4, bpb = def.beatsPerBar || 4, beat = 60 / def.bpm, stepDur = beat / sub, barSteps = bpb * sub, totalSteps = def.bars * barSteps;
    const ev = Array.from({ length: totalSteps }, () => []);
    const add = (step, e) => { step = Math.round(step); if (step < 0) return; ev[step % totalSteps].push(e); };
    const addBar = (bar, stepOff, e) => add(bar * barSteps + stepOff, e);
    const dynAt = (bar) => typeof def.dyn === 'function' ? def.dyn(bar) : (def.dyn && def.dyn[bar] != null ? def.dyn[bar] : 1);
    const bars = def.bars, prog = def.prog;
    for (let bar = 0; bar < bars; bar++) {
      const c = prog[bar % prog.length], root = N(c.root), type = c.type || 'm', d = dynAt(bar);
      // sustained string/choir pads
      for (const p of def.pads || []) {
        const g = (p.gain == null ? 1 : p.gain) * d; if (g <= 0) continue;
        if (bar < (p.from || 0) || (p.to != null && bar > p.to)) continue;
        const idxs = p.indices || [0, 1, 2, 3]; const notes = idxs.map(i => p.octave == null ? root + i : root + (p.octave || 0) + i);
        for (const n of notes) addBar(bar, 0, { k: p.inst || 'strings', midi: n, dur: (bpb * beat) * (p.len || 0.97), vel: g, opts: p.opts || {} });
      }
      // sustained bass roots / fifth
      for (const b of def.basses || []) {
        if (bar < (b.from || 0) || (b.to != null && bar > b.to)) continue;
        const g = (b.gain == null ? 1 : b.gain) * d; if (g <= 0) continue;
        addBar(bar, 0, { k: b.inst || 'cello', midi: root + (b.octave == null ? -12 : b.octave), dur: (bpb * beat) * 0.97, vel: g, opts: b.opts || {} });
      }
      // ostinati / pulses
      for (const o of def.ost || []) {
        if (bar < (o.from || 0) || (o.to != null && bar > o.to)) continue;
        const g = (o.gain == null ? 1 : o.gain) * d; if (g <= 0) continue;
        const steps = o.steps || Array.from({ length: Math.ceil(barSteps / (o.every || 2)) }, (_, i) => i * (o.every || 2));
        let n = 0;
        for (const st of steps) {
          const pat = o.pattern || [0]; const pv = pat[n % pat.length]; n++;
          let midi; if (o.source === 'root') midi = root + (o.octave == null ? -12 : o.octave) + pv; else midi = chordTone(root, type, pv) + (o.octave || 0);
          const acc = o.accent && (st % o.accent === 0) ? 1.12 : 1;
          addBar(bar, st, { k: o.inst || 'spiccato', midi: midi, vel: g * acc, opts: o.opts || {} });
        }
      }
      // percussion
      for (const p of def.perc || []) {
        if (bar < (p.from || 0) || (p.to != null && bar > p.to)) continue;
        const g = (p.gain == null ? 1 : p.gain) * d; if (g <= 0) continue;
        const steps = p.steps || [0];
        for (const st of steps) {
          const accent = p.accentSteps && p.accentSteps.indexOf(st) >= 0 ? 1.22 : 1;
          if (p.inst === 'timpani') addBar(bar, st, { k: 'timpani', midi: root + (p.octave == null ? -12 : p.octave) + (p.offset || 0), vel: g * accent, opts: p.opts || {} });
          else addBar(bar, st, { k: p.inst, vel: g * accent, opts: Object.assign({}, p.opts || {}, p.swell ? { swell: p.swell * beat } : {}) });
        }
      }
    }
    // melodies
    for (const mline of def.melodies || []) {
      for (const e of mline.events) {
        const bar = e[0], beatOff = e[1], midi = N(e[2]), dBeats = e[3], vel = (e[4] == null ? 1 : e[4]) * (mline.gain == null ? 1 : mline.gain) * dynAt(bar);
        add(bar * barSteps + Math.round(beatOff * sub), { k: mline.inst || 'strings', midi: midi, dur: dBeats * beat * 0.96, vel: vel, opts: mline.opts || {} });
      }
    }
    return { ev, stepDur, totalSteps, beat, barSteps, totalDur: totalSteps * stepDur };
  }

  function buildClassicalScore(def) {
    const c = def.classicalData; if (!c) return null;
    const stepDur = c.stepDur || 0.022, totalSteps = Math.ceil(c.total / stepDur), ev = Array.from({ length: totalSteps }, () => []);
    for (const n of c.events) {
      const step = Math.round(n.t / stepDur); if (step < 0 || step >= totalSteps) continue;
      const P = c.parts[n.part || 0] || c.parts[0]; if (!P) continue;
      ev[step].push({ k: P.inst, midi: n.midi, dur: Math.max(0.035, n.d * 1.02), vel: n.vel * (P.gain == null ? 1 : P.gain), opts: P.opts || {} });
    }
    return { ev, stepDur, totalSteps, beat: 0, barSteps: 0, totalDur: totalSteps * stepDur };
  }

  // ---- original compositions -------------------------------------------------
  function phrase(startBar, arr) { return arr.map(e => [startBar, e[0], e[1], e[2], e[3]]); }
  const plain = (x) => x;

  const TRACKS = [];
  TRACKS.push({
    id: 'dawn', title: '破晓舰队', subtitle: '弦乐史诗 · 英雄主题', desc: '缓慢起势，铜管与高弦把主题推向海天交接的晨光。', bpm: 92, beatsPerBar: 4, sub: 4, bars: 24,
    tags: ['D 小调', '92 BPM', '弦乐 + 圆号', '约 1:03'],
    prog: ['D3:m', 'Bb2:M', 'F3:M', 'C3:M', 'D3:m', 'Bb2:M', 'G3:m', 'A2:M', 'D3:m', 'Bb2:M', 'F3:M', 'C3:M', 'D3:m', 'Bb2:M', 'G3:m', 'A2:M', 'D3:m', 'Bb2:M', 'F3:M', 'C3:M', 'D3:m', 'Bb2:M', 'G3:m', 'A2:M'].map(s => { const a = s.split(':'); return { root: a[0], type: a[1] }; }),
    dyn: [0.55, 0.58, 0.62, 0.65, 0.72, 0.75, 0.78, 0.80, 0.83, 0.86, 0.9, 0.92, 0.95, 0.97, 1, 1, 1, 1, 1, 1, 0.95, 0.92, 0.92, 0.88],
    pads: [{ inst: 'strings', octave: 0, gain: 0.72, opts: { bright: 3.5, send: 1.0 } }, { inst: 'strings', octave: -12, indices: [0, 2], gain: 0.46, opts: { bright: 2.5, send: 0.75 } }, { inst: 'choir', octave: 0, indices: [0, 2, 3], gain: 0.45, from: 12, opts: { send: 1.2 } }],
    basses: [{ inst: 'cello', octave: -12, gain: 0.58, from: 0, opts: { gain: 0.11, bright: 2.5 } }],
    ost: [{ inst: 'spiccato', source: 'root', every: 2, octave: -12, pattern: [0, 0, 7, 0, 0, 7, 12, 7], gain: 0.52, from: 4, opts: { gain: 0.056 } }, { inst: 'pizz', source: 'chord', every: 2, octave: 0, pattern: [0, 2, 1, 2, 0, 2, 1, 2], gain: 0.45, from: 8 }],
    perc: [{ inst: 'timpani', steps: [0, 8], octave: -12, gain: 0.58, from: 4, opts: { gain: 0.25 } }, { inst: 'taiko', steps: [0, 8, 12], gain: 0.58, from: 12, accentSteps: [0] }, { inst: 'snare', steps: [4, 12], gain: 0.48, from: 16 }, { inst: 'cymbal', steps: [0], gain: 0.5, from: 15, to: 15, swell: 2.4 }, { inst: 'cymbal', steps: [0], gain: 0.55, from: 23, to: 23, swell: 3.0 }],
    melodies: [
      { inst: 'strings', gain: 1.0, opts: { gain: 0.175, attack: 0.12, release: 0.6, vibrato: 4.5, send: 1.05 }, events: [
        ...phrase(4, [[0, 'D5', 1.5, .84], [1.5, 'F5', .5, .82], [2, 'G5', 1, .86], [3, 'A5', 1, .9]]),
        ...phrase(5, [[0, 'Bb5', 1.5, .9], [1.5, 'A5', .5, .84], [2, 'F5', 1.5, .84], [3.5, 'D5', .5, .78]]),
        ...phrase(6, [[0, 'F5', 1, .82], [1, 'A5', 1, .86], [2, 'C6', 1.5, .9], [3.5, 'Bb5', .5, .82]]),
        ...phrase(7, [[0, 'G5', 1.5, .86], [1.5, 'E5', .5, .8], [2, 'C5', 2, .82]]),
        ...phrase(8, [[0, 'D5', 1, .86], [1, 'F5', .5, .85], [1.5, 'A5', .5, .9], [2, 'D6', 2, .94]]),
        ...phrase(9, [[0, 'C6', 1, .9], [1, 'Bb5', 1, .86], [2, 'F5', 1, .82], [3, 'D5', 1, .8]]),
        ...phrase(10, [[0, 'F5', 1, .84], [1, 'A5', 1, .88], [2, 'C6', 1, .9], [3, 'A5', 1, .86]]),
        ...phrase(11, [[0, 'G5', 1.5, .86], [1.5, 'F5', .5, .8], [2, 'E5', 1, .8], [3, 'C5', 1, .8]]),
        ...phrase(16, [[0, 'D6', 1.5, .94], [1.5, 'C6', .5, .9], [2, 'Bb5', 1, .9], [3, 'A5', 1, .88]]),
        ...phrase(17, [[0, 'Bb5', 1.5, .9], [1.5, 'A5', .5, .84], [2, 'F5', 1, .82], [3, 'D5', 1, .82]]),
        ...phrase(18, [[0, 'F5', 1, .84], [1, 'A5', 1, .88], [2, 'C6', 1.5, .9], [3.5, 'D6', .5, .9]]),
        ...phrase(19, [[0, 'D6', 1, .92], [1, 'C6', 1, .9], [2, 'G5', 2, .86]]),
        ...phrase(20, [[0, 'A5', 1.5, .88], [1.5, 'G5', .5, .82], [2, 'F5', 1, .82], [3, 'E5', 1, .8]]),
        ...phrase(21, [[0, 'D5', 1.5, .84], [1.5, 'E5', .5, .8], [2, 'F5', 2, .84]]),
        ...phrase(22, [[0, 'G5', 1.5, .84], [1.5, 'E5', .5, .8], [2, 'C5', 2, .8]]),
        ...phrase(23, [[0, 'E5', 2, .75], [2, 'A4', 2, .72]])
      ] },
      { inst: 'horn', gain: 0.9, opts: { gain: 0.125, send: 1.1, vib: 2 }, events: [
        ...phrase(8, [[0, 'D4', 1.5, .78], [1.5, 'F4', .5, .75], [2, 'A4', 1, .8], [3, 'D5', 1, .84]]),
        ...phrase(9, [[0, 'D5', 1.5, .84], [1.5, 'C5', .5, .78], [2, 'Bb4', 1, .8], [3, 'F4', 1, .76]]),
        ...phrase(10, [[0, 'A4', 1, .78], [1, 'C5', 1, .82], [2, 'F5', 1.5, .86], [3.5, 'E5', .5, .8]]),
        ...phrase(11, [[0, 'D5', 1.5, .82], [1.5, 'C5', .5, .78], [2, 'G4', 2, .78]]),
        ...phrase(16, [[0, 'D4', 1.5, .82], [1.5, 'F4', .5, .78], [2, 'A4', 1, .82], [3, 'D5', 1, .86]]),
        ...phrase(17, [[0, 'D5', 1.5, .86], [1.5, 'C5', .5, .8], [2, 'Bb4', 2, .82]]),
        ...phrase(18, [[0, 'A4', 1.5, .82], [1.5, 'C5', .5, .8], [2, 'F5', 1.5, .86], [3.5, 'G5', .5, .82]]),
        ...phrase(19, [[0, 'G5', 1.5, .86], [1.5, 'F5', .5, .82], [2, 'C5', 2, .8]]),
        ...phrase(20, [[0, 'F4', 1.5, .76], [1.5, 'E4', .5, .72], [2, 'D4', 2, .75]]),
        ...phrase(21, [[0, 'D4', 1.5, .74], [1.5, 'F4', .5, .72], [2, 'Bb4', 2, .78]]),
        ...phrase(22, [[0, 'Bb4', 1.5, .76], [1.5, 'A4', .5, .72], [2, 'G4', 2, .74]]),
        ...phrase(23, [[0, 'A4', 2, .72], [2, 'A4', 1.5, .65]])
      ] }
    ]
  });

  TRACKS.push({
    id: 'oath', title: '云海誓约', subtitle: '抒情史诗 · 空灵合唱', desc: 'F# 小调的宽广慢板，独奏弦乐与合唱像云层上的誓言。', bpm: 72, beatsPerBar: 4, sub: 2, bars: 20,
    tags: ['F# 小调', '72 BPM', '慢板', '约 1:07'],
    prog: ['F#3:m', 'D3:M', 'A3:M', 'E3:M', 'F#3:m', 'D3:M', 'A3:M', 'E3:M', 'F#3:m', 'D3:M', 'A3:M', 'E3:M', 'F#3:m', 'D3:M', 'A3:M', 'E3:M', 'D3:M', 'A3:M', 'E3:M', 'F#3:m'].map(s => { const a = s.split(':'); return { root: a[0], type: a[1] }; }),
    dyn: [0.5, 0.52, 0.6, 0.64, 0.7, 0.72, 0.78, 0.8, 0.86, 0.88, 0.92, 0.94, 0.97, 0.98, 1, 1, 0.88, 0.84, 0.82, 0.78],
    pads: [{ inst: 'strings', octave: 0, gain: 0.66, opts: { bright: 2.9, attack: 0.5, release: 1.2, send: 1.25 } }, { inst: 'strings', octave: -12, indices: [0, 2], gain: 0.4, opts: { bright: 2.3, attack: 0.55, release: 1.1, send: 0.9 } }, { inst: 'choir', octave: 0, indices: [0, 2, 3], gain: 0.55, from: 4, opts: { attack: 0.6, release: 1.3, send: 1.45 } }],
    basses: [{ inst: 'cello', octave: -12, gain: 0.58, opts: { gain: 0.11, attack: 0.2, release: 0.7, bright: 2.6 } }],
    ost: [{ inst: 'pizz', source: 'chord', every: 2, octave: 0, pattern: [0, 2, 1, 2, 0, 2, 1, 2], gain: 0.42, from: 4, opts: { gain: 0.064 } }, { inst: 'spiccato', source: 'chord', every: 4, octave: 12, pattern: [0, 1, 2, 1], gain: 0.30, from: 8, opts: { gain: 0.05, bright: 2.6 } }],
    perc: [{ inst: 'timpani', steps: [0], octave: -12, gain: 0.48, from: 4, opts: { gain: 0.2, pan: -0.15 } }, { inst: 'taiko', steps: [0, 6], gain: 0.44, from: 10 }, { inst: 'cymbal', steps: [0], gain: 0.42, from: 9, to: 9, swell: 3.4 }, { inst: 'cymbal', steps: [0], gain: 0.46, from: 15, to: 15, swell: 3.5 }],
    melodies: [
      { inst: 'cello', gain: 1.0, opts: { gain: 0.18, attack: 0.18, release: 0.65, vib: 7, send: 1.1, pan: -0.12 }, events: [
        ...phrase(2, [[0, 'F#4', 1.5, .78], [1.5, 'A4', .5, .78], [2, 'C#5', 2, .84]]),
        ...phrase(3, [[0, 'D5', 1.5, .84], [1.5, 'C#5', .5, .8], [2, 'A4', 2, .78]]),
        ...phrase(4, [[0, 'E5', 1.5, .84], [1.5, 'C#5', .5, .82], [2, 'A4', 1, .78], [3, 'B4', 1, .8]]),
        ...phrase(5, [[0, 'G#4', 1.5, .8], [1.5, 'B4', .5, .8], [2, 'E5', 2, .84]]),
        ...phrase(6, [[0, 'A5', 1.5, .88], [1.5, 'G#5', .5, .82], [2, 'E5', 1, .82], [3, 'C#5', 1, .8]]),
        ...phrase(7, [[0, 'D5', 1.5, .82], [1.5, 'E5', .5, .82], [2, 'F#5', 2, .88]]),
        ...phrase(8, [[0, 'E5', 1, .84], [1, 'C#5', 1, .8], [2, 'A4', 1, .78], [3, 'C#5', 1, .8]]),
        ...phrase(9, [[0, 'B4', 1.5, .8], [1.5, 'G#4', .5, .78], [2, 'E5', 2, .84]]),
        ...phrase(16, [[0, 'F#5', 2, .82], [2, 'A5', 1, .82], [3, 'F#5', 1, .8]]),
        ...phrase(17, [[0, 'E5', 2, .82], [2, 'C#5', 1, .78], [3, 'A4', 1, .76]]),
        ...phrase(18, [[0, 'B4', 2, .8], [2, 'G#4', 1, .76], [3, 'B4', 1, .78]]),
        ...phrase(19, [[0, 'C#5', 2, .78], [2, 'F#4', 2, .74]])
      ] },
      { inst: 'strings', gain: 1.0, opts: { gain: 0.15, attack: 0.15, release: 0.9, vibrato: 4.5, send: 1.2, pan: 0.16 }, events: [
        ...phrase(10, [[0, 'F#5', 2, .86], [2, 'A5', 1, .86], [3, 'C#6', 1, .9]]),
        ...phrase(11, [[0, 'D6', 1.5, .9], [1.5, 'C#6', .5, .86], [2, 'A5', 2, .86]]),
        ...phrase(12, [[0, 'E5', 1.5, .85], [1.5, 'A5', .5, .86], [2, 'C#6', 1, .9], [3, 'E6', 1, .92]]),
        ...phrase(13, [[0, 'D6', 1.5, .9], [1.5, 'C#6', .5, .86], [2, 'B5', 2, .86]]),
        ...phrase(14, [[0, 'C#6', 1, .86], [1, 'B5', 1, .84], [2, 'A5', 1, .84], [3, 'G#5', 1, .82]]),
        ...phrase(15, [[0, 'B5', 1.5, .86], [1.5, 'G#5', .5, .8], [2, 'E5', 2, .82]])
      ] },
      { inst: 'horn', gain: 0.8, opts: { gain: 0.10, attack: 0.25, release: 0.6, vib: 2, send: 1.2, pan: -0.25 }, events: [
        ...phrase(6, [[0, 'F#3', 2, .7], [2, 'C#4', 2, .72]]),
        ...phrase(7, [[0, 'D4', 2, .74], [2, 'A3', 2, .72]]),
        ...phrase(8, [[0, 'E4', 2, .76], [2, 'A3', 2, .74]]),
        ...phrase(9, [[0, 'B3', 2, .74], [2, 'E4', 2, .76]]),
        ...phrase(10, [[0, 'F#3', 2, .74], [2, 'C#4', 2, .76]]),
        ...phrase(11, [[0, 'D4', 2, .76], [2, 'A3', 2, .74]]),
        ...phrase(12, [[0, 'E4', 2, .78], [2, 'C#4', 2, .76]]),
        ...phrase(13, [[0, 'B3', 2, .76], [2, 'E4', 2, .78]])
      ] }
    ]
  });

  TRACKS.push({
    id: 'iron', title: '铁翼奔腾', subtitle: '高速弦乐 · 追逐战', desc: 'E 小调十六分弦乐固定音型，鼓点与铜管持续推高速度感。', bpm: 128, beatsPerBar: 4, sub: 4, bars: 32,
    tags: ['E 小调', '128 BPM', '高速节奏', '约 1:00'],
    prog: ['E3:m', 'E3:m', 'C3:M', 'D3:M', 'E3:m', 'C3:M', 'G3:M', 'D3:M', 'E3:m', 'E3:m', 'C3:M', 'D3:M', 'E3:m', 'C3:M', 'G3:M', 'D3:M', 'E3:m', 'E3:m', 'C3:M', 'D3:M', 'E3:m', 'C3:M', 'G3:M', 'D3:M', 'E3:m', 'C3:M', 'G3:M', 'D3:M', 'E3:m', 'C3:M', 'D3:M', 'E3:m'].map(s => { const a = s.split(':'); return { root: a[0], type: a[1] }; }),
    dyn: Array.from({ length: 32 }, (_, b) => b < 4 ? 0.62 + b * 0.045 : b < 12 ? 0.78 + (b - 4) * 0.015 : b < 24 ? 0.9 + (b - 12) * 0.008 : 1 - Math.max(0, b - 29) * 0.04),
    pads: [{ inst: 'strings', octave: 12, gain: 0.55, opts: { bright: 3.8, attack: 0.11, release: 0.35, send: 0.85 } }, { inst: 'choir', octave: 12, indices: [0, 2, 3], gain: 0.38, from: 8, opts: { attack: 0.2, release: 0.45, send: 1.0 } }],
    basses: [{ inst: 'cello', octave: -12, gain: 0.55, opts: { gain: 0.105, bright: 2.4, attack: 0.06, release: 0.25 } }],
    ost: [{ inst: 'spiccato', source: 'chord', every: 1, octave: 0, pattern: [0, 1, 2, 1, 3, 2, 1, 2, 0, 1, 2, 1, 3, 2, 3, 2], gain: 0.68, from: 0, accent: 4, opts: { gain: 0.058, bright: 4.6 } }, { inst: 'spiccato', source: 'root', every: 2, octave: -12, pattern: [0, 0, 7, 0, 0, 7, 12, 7], gain: 0.58, from: 4, opts: { gain: 0.055, bright: 3.0 } }],
    perc: [{ inst: 'kick', steps: [0, 8], gain: 0.55, from: 0 }, { inst: 'taiko', steps: [0, 6, 8, 11, 14], gain: 0.55, from: 4, accentSteps: [0, 8] }, { inst: 'snare', steps: [4, 12], gain: 0.48, from: 8 }, { inst: 'hat', steps: [0, 2, 4, 6, 8, 10, 12, 14], gain: 0.5, from: 8 }, { inst: 'timpani', steps: [0, 8], octave: -12, gain: 0.55, from: 4, to: 27 }, { inst: 'cymbal', steps: [0], gain: 0.48, from: 3, to: 3, swell: 2 }, { inst: 'cymbal', steps: [0], gain: 0.52, from: 11, to: 11, swell: 2 }, { inst: 'cymbal', steps: [0], gain: 0.55, from: 19, to: 19, swell: 2 }],
    melodies: [
      { inst: 'strings', gain: 1.0, opts: { gain: 0.165, attack: 0.07, release: 0.4, vibrato: 3.5, send: 0.95, pan: 0.12 }, events: [
        ...phrase(4, [[0, 'E5', 1, .86], [1, 'G5', .5, .86], [1.5, 'A5', .5, .86], [2, 'B5', 2, .9]]),
        ...phrase(5, [[0, 'B5', 1, .86], [1, 'A5', .5, .84], [1.5, 'G5', .5, .8], [2, 'E5', 2, .84]]),
        ...phrase(6, [[0, 'G5', 1, .86], [1, 'E5', .5, .8], [1.5, 'G5', .5, .86], [2, 'C6', 2, .9]]),
        ...phrase(7, [[0, 'B5', 1, .86], [1, 'A5', .5, .82], [1.5, 'F#5', .5, .8], [2, 'D5', 2, .82]]),
        ...phrase(8, [[0, 'E5', 1, .86], [1, 'G5', .5, .86], [1.5, 'B5', .5, .9], [2, 'E6', 2, .92]]),
        ...phrase(9, [[0, 'C6', 1, .88], [1, 'B5', .5, .84], [1.5, 'G5', .5, .8], [2, 'E5', 2, .82]]),
        ...phrase(10, [[0, 'D5', 1, .82], [1, 'G5', .5, .84], [1.5, 'B5', .5, .88], [2, 'D6', 2, .92]]),
        ...phrase(11, [[0, 'A5', 1, .86], [1, 'F#5', .5, .82], [1.5, 'A5', .5, .86], [2, 'D5', 2, .82]]),
        ...phrase(16, [[0, 'E5', 1, .88], [1, 'G5', .5, .86], [1.5, 'A5', .5, .86], [2, 'B5', 2, .92]]),
        ...phrase(17, [[0, 'B5', 1, .88], [1, 'A5', .5, .84], [1.5, 'G5', .5, .82], [2, 'E5', 2, .84]]),
        ...phrase(18, [[0, 'G5', 1, .88], [1, 'E5', .5, .82], [1.5, 'G5', .5, .86], [2, 'C6', 2, .92]]),
        ...phrase(19, [[0, 'B5', 1, .88], [1, 'A5', .5, .84], [1.5, 'F#5', .5, .82], [2, 'D6', 2, .9]]),
        ...phrase(20, [[0, 'E6', 1.5, .93], [1.5, 'D6', .5, .88], [2, 'B5', 1, .88], [3, 'G5', 1, .84]]),
        ...phrase(21, [[0, 'G5', 1, .84], [1, 'C6', 1, .88], [2, 'E6', 1.5, .92], [3.5, 'D6', .5, .88]]),
        ...phrase(22, [[0, 'D6', 1.5, .9], [1.5, 'B5', .5, .86], [2, 'G5', 1, .84], [3, 'B5', 1, .88]]),
        ...phrase(23, [[0, 'A5', 1.5, .88], [1.5, 'F#5', .5, .84], [2, 'D5', 2, .84]]),
        ...phrase(24, [[0, 'E5', 1, .84], [1, 'G5', .5, .84], [1.5, 'A5', .5, .86], [2, 'B5', 2, .88]]),
        ...phrase(25, [[0, 'G5', 1, .84], [1, 'E5', .5, .8], [1.5, 'G5', .5, .84], [2, 'C6', 2, .88]]),
        ...phrase(26, [[0, 'B5', 1, .86], [1, 'D6', 1, .88], [2, 'G5', 2, .82]]),
        ...phrase(27, [[0, 'A5', 1.5, .84], [1.5, 'F#5', .5, .8], [2, 'D5', 2, .78]]),
        ...phrase(28, [[0, 'E5', 1, .8], [1, 'G5', .5, .8], [1.5, 'B5', .5, .84], [2, 'E6', 2, .86]]),
        ...phrase(29, [[0, 'C6', 1.5, .84], [1.5, 'B5', .5, .8], [2, 'G5', 2, .8]]),
        ...phrase(30, [[0, 'A5', 1.5, .82], [1.5, 'F#5', .5, .78], [2, 'D5', 2, .78]]),
        ...phrase(31, [[0, 'E5', 2, .8], [2, 'B4', 2, .74]])
      ] },
      { inst: 'horn', gain: 0.9, opts: { gain: 0.12, attack: 0.06, release: 0.24, send: 0.95, pan: -0.15 }, events: [
        ...phrase(12, [[0, 'E4', 1.5, .8], [1.5, 'G4', .5, .8], [2, 'B4', 2, .84]]),
        ...phrase(13, [[0, 'G4', 1.5, .8], [1.5, 'E4', .5, .76], [2, 'C5', 2, .84]]),
        ...phrase(14, [[0, 'D5', 1.5, .84], [1.5, 'B4', .5, .8], [2, 'G4', 2, .8]]),
        ...phrase(15, [[0, 'A4', 1.5, .8], [1.5, 'F#4', .5, .76], [2, 'D4', 2, .78]]),
        ...phrase(20, [[0, 'E4', 1, .84], [1, 'G4', 1, .84], [2, 'B4', 2, .88]]),
        ...phrase(21, [[0, 'C5', 1, .86], [1, 'G4', 1, .82], [2, 'E4', 2, .82]]),
        ...phrase(22, [[0, 'D5', 1, .86], [1, 'B4', 1, .84], [2, 'G4', 2, .82]]),
        ...phrase(23, [[0, 'A4', 1.5, .84], [1.5, 'F#4', .5, .8], [2, 'D4', 2, .8]])
      ] }
    ]
  });

  TRACKS.push({
    id: 'watch', title: '长夜守望', subtitle: '暗色氛围 · 电影感', desc: 'B 小调的低声部长音、独奏大提琴与远方定音鼓，安静但有压迫感，适合夜战。', bpm: 60, beatsPerBar: 4, sub: 2, bars: 16,
    tags: ['B 小调', '60 BPM', '暗色氛围', '约 1:04'],
    prog: ['B2:m', 'G2:M', 'D3:M', 'A2:M', 'B2:m', 'G2:M', 'E3:m', 'F#2:m', 'B2:m', 'G2:M', 'D3:M', 'A2:M', 'E3:m', 'G2:M', 'F#2:m', 'B2:m'].map(s => { const a = s.split(':'); return { root: a[0], type: a[1] }; }),
    dyn: [0.5, 0.52, 0.56, 0.58, 0.62, 0.64, 0.68, 0.7, 0.74, 0.78, 0.82, 0.84, 0.88, 0.9, 0.86, 0.78],
    pads: [{ inst: 'strings', octave: 0, gain: 0.58, opts: { bright: 2.2, attack: 0.8, release: 1.5, send: 1.3 } }, { inst: 'strings', octave: -12, indices: [0, 2], gain: 0.5, opts: { bright: 1.9, attack: 0.9, release: 1.5, send: 1.0 } }, { inst: 'choir', octave: 12, indices: [0, 2, 3], gain: 0.36, from: 4, opts: { attack: 0.8, release: 1.6, send: 1.5 } }],
    basses: [{ inst: 'cello', octave: -12, gain: 0.5, opts: { gain: 0.10, attack: 0.35, release: 1.0, bright: 2.1, vib: 3 } }],
    ost: [{ inst: 'pizz', source: 'root', every: 4, octave: -12, pattern: [0, 0, 0, 7], gain: 0.34, from: 4, opts: { gain: 0.06 } }, { inst: 'spiccato', source: 'chord', every: 8, octave: 12, pattern: [0, 2, 1, 2], gain: 0.22, from: 8, opts: { gain: 0.044, bright: 2.3 } }],
    perc: [{ inst: 'timpani', steps: [0], octave: -12, gain: 0.42, from: 4, opts: { gain: 0.24, pan: -0.1 } }, { inst: 'taiko', steps: [0, 6], gain: 0.35, from: 10 }, { inst: 'cymbal', steps: [0], gain: 0.3, from: 7, to: 7, swell: 4.0 }, { inst: 'cymbal', steps: [0], gain: 0.35, from: 15, to: 15, swell: 4.0 }],
    melodies: [
      { inst: 'cello', gain: 1.0, opts: { gain: 0.2, attack: 0.25, release: 0.9, vib: 7, send: 1.25, pan: -0.12 }, events: [
        ...phrase(1, [[0, 'B3', 2.5, .72], [2.5, 'D4', .5, .7], [3, 'E4', 1, .74]]),
        ...phrase(2, [[0, 'D4', 2, .76], [2, 'B3', 1.5, .72]]),
        ...phrase(3, [[0, 'F#4', 1.5, .8], [1.5, 'E4', .5, .74], [2, 'D4', 2, .76]]),
        ...phrase(4, [[0, 'E4', 2, .76], [2, 'F#4', 1, .8], [3, 'G4', 1, .82]]),
        ...phrase(5, [[0, 'F#4', 1.5, .82], [1.5, 'E4', .5, .76], [2, 'B3', 2, .76]]),
        ...phrase(6, [[0, 'D4', 1.5, .78], [1.5, 'E4', .5, .78], [2, 'G4', 2, .82]]),
        ...phrase(7, [[0, 'F#4', 1.5, .82], [1.5, 'A4', .5, .84], [2, 'F#4', 2, .8]]),
        ...phrase(8, [[0, 'B3', 2.5, .78], [2.5, 'C#4', .5, .74], [3, 'D4', 1, .78]]),
        ...phrase(9, [[0, 'G4', 2, .82], [2, 'E4', 1.5, .78]]),
        ...phrase(10, [[0, 'F#4', 1.5, .82], [1.5, 'E4', .5, .78], [2, 'D4', 2, .8]]),
        ...phrase(11, [[0, 'E4', 2, .8], [2, 'A4', 1, .84], [3, 'C#5', 1, .86]]),
        ...phrase(12, [[0, 'B4', 1.5, .86], [1.5, 'A4', .5, .8], [2, 'G4', 2, .82]]),
        ...phrase(13, [[0, 'F#4', 2, .82], [2, 'D4', 1, .78], [3, 'B3', 1, .76]]),
        ...phrase(14, [[0, 'A3', 2, .74], [2, 'C#4', 2, .78]]),
        ...phrase(15, [[0, 'B3', 2.5, .72], [2.5, 'F#3', 1.5, .68]])
      ] },
      { inst: 'horn', gain: 0.72, opts: { gain: 0.09, attack: 0.4, release: 0.8, send: 1.3, pan: -0.26 }, events: [
        ...phrase(8, [[0, 'B3', 2, .68], [2, 'F#3', 2, .68]]),
        ...phrase(9, [[0, 'G3', 2, .7], [2, 'D4', 2, .72]]),
        ...phrase(10, [[0, 'D4', 2, .72], [2, 'A3', 2, .7]]),
        ...phrase(11, [[0, 'E4', 2, .74], [2, 'A3', 2, .72]]),
        ...phrase(12, [[0, 'G3', 2, .72], [2, 'B3', 2, .74]]),
        ...phrase(13, [[0, 'B3', 2, .74], [2, 'D4', 2, .74]]),
        ...phrase(14, [[0, 'F#3', 2, .72], [2, 'A3', 2, .72]]),
        ...phrase(15, [[0, 'B3', 2, .7], [2, 'F#3', 2, .68]])
      ] }
    ]
  });

  TRACKS.push({
    id: 'final', title: '决战苍穹', subtitle: '高燃总攻 · 铜管 + 合唱', desc: 'C 小调快板，十六分弦乐与重鼓一路推进，适合大规模空战和宣传片高潮。', bpm: 144, beatsPerBar: 4, sub: 4, bars: 32,
    tags: ['C 小调', '144 BPM', '大编制', '约 0:53'],
    prog: ['C3:m', 'Ab2:M', 'Eb3:M', 'Bb2:M', 'C3:m', 'Ab2:M', 'Eb3:M', 'Bb2:M', 'C3:m', 'Ab2:M', 'Eb3:M', 'Bb2:M', 'C3:m', 'Ab2:M', 'Eb3:M', 'Bb2:M', 'C3:m', 'Ab2:M', 'Eb3:M', 'Bb2:M', 'C3:m', 'Ab2:M', 'Eb3:M', 'Bb2:M', 'C3:m', 'Ab2:M', 'Eb3:M', 'Bb2:M', 'C3:m', 'Ab2:M', 'Bb2:M', 'C3:m'].map(s => { const a = s.split(':'); return { root: a[0], type: a[1] }; }),
    dyn: Array.from({ length: 32 }, (_, b) => b < 2 ? 0.74 + b * 0.04 : b < 12 ? 0.86 + (b - 2) * 0.012 : b < 24 ? 0.96 : 1 - Math.max(0, b - 29) * 0.05),
    pads: [{ inst: 'strings', octave: 12, gain: 0.62, opts: { bright: 4.0, attack: 0.08, release: 0.35, send: 0.85 } }, { inst: 'choir', octave: 12, indices: [0, 2, 3], gain: 0.48, from: 4, opts: { attack: 0.16, release: 0.4, send: 1.1 } }],
    basses: [{ inst: 'cello', octave: -12, gain: 0.6, opts: { gain: 0.11, bright: 2.5, attack: 0.05, release: 0.22 } }],
    ost: [{ inst: 'spiccato', source: 'chord', every: 1, octave: 0, pattern: [0, 1, 2, 1, 3, 2, 1, 2, 0, 1, 2, 1, 3, 2, 4, 2], gain: 0.66, from: 0, accent: 4, opts: { gain: 0.06, bright: 4.8 } }, { inst: 'spiccato', source: 'root', every: 2, octave: -12, pattern: [0, 0, 7, 0, 0, 7, 12, 7], gain: 0.6, from: 0, opts: { gain: 0.058, bright: 3.0 } }],
    perc: [{ inst: 'kick', steps: [0, 8], gain: 0.56, from: 0 }, { inst: 'taiko', steps: [0, 3, 6, 8, 11, 14], gain: 0.58, from: 2, accentSteps: [0, 8] }, { inst: 'snare', steps: [4, 12], gain: 0.48, from: 4 }, { inst: 'hat', steps: [0, 2, 4, 6, 8, 10, 12, 14], gain: 0.48, from: 4 }, { inst: 'timpani', steps: [0, 8], octave: -12, gain: 0.56, from: 2, to: 27 }, { inst: 'cymbal', steps: [0], gain: 0.52, from: 3, to: 3, swell: 2 }, { inst: 'cymbal', steps: [0], gain: 0.55, from: 11, to: 11, swell: 2 }, { inst: 'cymbal', steps: [0], gain: 0.58, from: 19, to: 19, swell: 2 }, { inst: 'cymbal', steps: [0], gain: 0.6, from: 27, to: 27, swell: 2 }],
    melodies: [
      { inst: 'trumpet', gain: 0.95, opts: { gain: 0.105, attack: 0.03, release: 0.19, send: 0.95, pan: 0.18 }, events: [
        ...phrase(2, [[0, 'C5', .5, .86], [.5, 'Eb5', .5, .86], [1, 'G5', 1, .9], [2, 'G5', .5, .88], [2.5, 'F5', .5, .84], [3, 'Eb5', .5, .86], [3.5, 'D5', .5, .84]]),
        ...phrase(3, [[0, 'Ab4', .5, .8], [.5, 'C5', .5, .82], [1, 'Eb5', 1, .86], [2, 'F5', .5, .84], [2.5, 'Eb5', .5, .84], [3, 'C5', 1, .82]]),
        ...phrase(4, [[0, 'Bb4', .5, .82], [.5, 'Eb5', .5, .84], [1, 'G5', 1, .88], [2, 'Bb5', .5, .88], [2.5, 'G5', .5, .86], [3, 'Eb5', 1, .84]]),
        ...phrase(5, [[0, 'F5', .5, .84], [.5, 'Bb5', .5, .88], [1, 'D6', 1, .92], [2, 'C6', .5, .88], [2.5, 'Bb5', .5, .86], [3, 'F5', 1, .84]]),
        ...phrase(6, [[0, 'C5', .5, .88], [.5, 'Eb5', .5, .86], [1, 'G5', 1, .92], [2, 'C6', 1, .92], [3, 'Bb5', .5, .88], [3.5, 'G5', .5, .86]]),
        ...phrase(7, [[0, 'Ab5', .5, .88], [.5, 'G5', .5, .84], [1, 'Eb5', 1, .86], [2, 'G5', .5, .86], [2.5, 'Ab5', .5, .88], [3, 'Bb5', 1, .9]]),
        ...phrase(8, [[0, 'Bb5', .5, .9], [.5, 'G5', .5, .86], [1, 'Eb5', 1, .86], [2, 'Bb5', .5, .88], [2.5, 'C6', .5, .9], [3, 'D6', 1, .93]]),
        ...phrase(9, [[0, 'Eb6', 1, .94], [1, 'D6', .5, .9], [1.5, 'C6', .5, .86], [2, 'Bb5', 1, .86], [3, 'G5', 1, .84]]),
        ...phrase(10, [[0, 'Ab5', .5, .88], [.5, 'Bb5', .5, .88], [1, 'C6', 1, .92], [2, 'Eb6', .5, .92], [2.5, 'D6', .5, .9], [3, 'C6', 1, .88]]),
        ...phrase(11, [[0, 'Bb5', .5, .88], [.5, 'G5', .5, .84], [1, 'Eb5', 1, .84], [2, 'F5', .5, .84], [2.5, 'G5', .5, .86], [3, 'Bb5', 1, .9]]),
        ...phrase(12, [[0, 'C6', 1, .93], [1, 'Bb5', .5, .88], [1.5, 'G5', .5, .86], [2, 'Eb5', 1, .86], [3, 'G5', 1, .88]]),
        ...phrase(13, [[0, 'Ab5', 1, .9], [1, 'G5', .5, .86], [1.5, 'Eb5', .5, .84], [2, 'C5', 2, .84]]),
        ...phrase(14, [[0, 'Bb5', 1, .9], [1, 'G5', 1, .88], [2, 'Eb5', 2, .86]]),
        ...phrase(15, [[0, 'D6', 1, .91], [1, 'C6', .5, .88], [1.5, 'Bb5', .5, .86], [2, 'F5', 2, .84]])
      ] },
      { inst: 'horn', gain: 0.9, opts: { gain: 0.125, attack: 0.055, release: 0.24, send: 1.0, pan: -0.16 }, events: [
        ...phrase(16, [[0, 'C4', 1, .84], [1, 'Eb4', 1, .84], [2, 'G4', 2, .88]]),
        ...phrase(17, [[0, 'Ab3', 1, .82], [1, 'C4', 1, .84], [2, 'Eb4', 2, .86]]),
        ...phrase(18, [[0, 'Bb3', 1, .84], [1, 'Eb4', 1, .86], [2, 'G4', 2, .88]]),
        ...phrase(19, [[0, 'F4', 1, .88], [1, 'Bb4', 1, .88], [2, 'D5', 2, .92]]),
        ...phrase(20, [[0, 'C4', 1, .86], [1, 'G4', 1, .88], [2, 'C5', 2, .92]]),
        ...phrase(21, [[0, 'Ab3', 1, .84], [1, 'Eb4', 1, .86], [2, 'Ab4', 2, .9]]),
        ...phrase(22, [[0, 'Bb3', 1, .86], [1, 'Eb4', 1, .86], [2, 'Bb4', 2, .9]]),
        ...phrase(23, [[0, 'F4', 1, .88], [1, 'Bb4', 1, .9], [2, 'D5', 2, .92]]),
        ...phrase(24, [[0, 'C4', 1, .88], [1, 'G4', 1, .9], [2, 'C5', 2, .94]]),
        ...phrase(25, [[0, 'Ab3', 1, .86], [1, 'Eb4', 1, .88], [2, 'Ab4', 2, .92]]),
        ...phrase(26, [[0, 'Bb3', 1, .88], [1, 'Eb4', 1, .9], [2, 'Bb4', 2, .92]]),
        ...phrase(27, [[0, 'F4', 1, .9], [1, 'Bb4', 1, .92], [2, 'D5', 2, .95]]),
        ...phrase(28, [[0, 'C5', 1, .92], [1, 'G4', 1, .88], [2, 'Eb4', 2, .86]]),
        ...phrase(29, [[0, 'Ab4', 1, .9], [1, 'Eb4', 1, .86], [2, 'C4', 2, .84]]),
        ...phrase(30, [[0, 'Bb4', 1, .9], [1, 'F4', 1, .86], [2, 'D4', 2, .84]]),
        ...phrase(31, [[0, 'C5', 2, .9], [2, 'G4', 2, .84]])
      ] }
    ]
  });

  TRACKS.push({
    id: 'home', title: '归航', subtitle: '明亮凯旋 · 温暖收束', desc: 'D 大调的胜利主题，小提琴与圆号展开成宽广的旋律，像穿过云层回到母港。', bpm: 84, beatsPerBar: 4, sub: 2, bars: 20,
    tags: ['D 大调', '84 BPM', '明亮凯旋', '约 0:57'],
    prog: ['D3:M', 'A3:M', 'B3:m', 'G3:M', 'D3:M', 'A3:M', 'B3:m', 'G3:M', 'D3:M', 'A3:M', 'B3:m', 'G3:M', 'D3:M', 'F#3:m', 'G3:M', 'A3:M', 'B3:m', 'G3:M', 'A3:M', 'D3:M'].map(s => { const a = s.split(':'); return { root: a[0], type: a[1] }; }),
    dyn: [0.55, 0.58, 0.62, 0.65, 0.72, 0.75, 0.78, 0.8, 0.84, 0.87, 0.9, 0.92, 0.95, 0.97, 1, 1, 0.92, 0.9, 0.86, 0.78],
    pads: [{ inst: 'strings', octave: 0, gain: 0.7, opts: { bright: 3.3, attack: 0.3, release: 0.9, send: 1.05 } }, { inst: 'strings', octave: -12, indices: [0, 2], gain: 0.45, opts: { bright: 2.5, attack: 0.32, release: 0.8, send: 0.8 } }, { inst: 'choir', octave: 12, indices: [0, 2, 3], gain: 0.42, from: 8, opts: { attack: 0.45, release: 1.0, send: 1.25 } }],
    basses: [{ inst: 'cello', octave: -12, gain: 0.58, opts: { gain: 0.11, attack: 0.13, release: 0.55, bright: 2.8 } }],
    ost: [{ inst: 'pizz', source: 'chord', every: 2, octave: 0, pattern: [0, 2, 1, 2, 0, 2, 3, 2], gain: 0.46, from: 4, opts: { gain: 0.065 } }, { inst: 'spiccato', source: 'chord', every: 4, octave: 12, pattern: [0, 1, 2, 1], gain: 0.28, from: 8, opts: { gain: 0.05, bright: 3.1 } }],
    perc: [{ inst: 'timpani', steps: [0, 8], octave: -12, gain: 0.48, from: 4, opts: { gain: 0.22 } }, { inst: 'taiko', steps: [0, 8, 12], gain: 0.4, from: 8, accentSteps: [0] }, { inst: 'cymbal', steps: [0], gain: 0.34, from: 7, to: 7, swell: 2.8 }, { inst: 'cymbal', steps: [0], gain: 0.42, from: 15, to: 15, swell: 3.0 }],
    melodies: [
      { inst: 'strings', gain: 1.0, opts: { gain: 0.175, attack: 0.13, release: 0.65, vibrato: 4.8, send: 1.1, pan: 0.12 }, events: [
        ...phrase(4, [[0, 'F#5', 1, .82], [1, 'A5', 1, .86], [2, 'D6', 1.5, .9], [3.5, 'A5', .5, .82]]),
        ...phrase(5, [[0, 'E5', 1, .82], [1, 'A5', 1, .86], [2, 'C#6', 1.5, .9], [3.5, 'B5', .5, .84]]),
        ...phrase(6, [[0, 'D6', 1, .9], [1, 'B5', 1, .86], [2, 'F#5', 1.5, .84], [3.5, 'A5', .5, .82]]),
        ...phrase(7, [[0, 'B5', 1, .86], [1, 'G5', 1, .82], [2, 'D5', 2, .82]]),
        ...phrase(8, [[0, 'F#5', 1, .82], [1, 'A5', .5, .82], [1.5, 'D6', .5, .88], [2, 'F#6', 1.5, .9], [3.5, 'E6', .5, .86]]),
        ...phrase(9, [[0, 'E6', 1, .88], [1, 'C#6', 1, .86], [2, 'A5', 1.5, .84], [3.5, 'B5', .5, .82]]),
        ...phrase(10, [[0, 'D6', 1, .88], [1, 'B5', 1, .84], [2, 'F#5', 1.5, .82], [3.5, 'A5', .5, .82]]),
        ...phrase(11, [[0, 'G5', 1.5, .84], [1.5, 'B5', .5, .82], [2, 'D6', 2, .86]]),
        ...phrase(12, [[0, 'F#6', 1.5, .9], [1.5, 'E6', .5, .86], [2, 'D6', 1, .86], [3, 'A5', 1, .82]]),
        ...phrase(13, [[0, 'C#6', 1.5, .86], [1.5, 'B5', .5, .82], [2, 'A5', 1, .82], [3, 'F#5', 1, .8]]),
        ...phrase(14, [[0, 'G5', 1, .82], [1, 'B5', 1, .84], [2, 'D6', 1.5, .88], [3.5, 'E6', .5, .84]]),
        ...phrase(15, [[0, 'E6', 2, .86], [2, 'A5', 2, .82]]),
        ...phrase(16, [[0, 'D6', 1.5, .86], [1.5, 'B5', .5, .8], [2, 'F#5', 2, .8]]),
        ...phrase(17, [[0, 'B5', 1, .8], [1, 'D6', 1, .82], [2, 'G5', 2, .8]]),
        ...phrase(18, [[0, 'A5', 1.5, .8], [1.5, 'E5', .5, .76], [2, 'C#5', 2, .78]]),
        ...phrase(19, [[0, 'D5', 2, .76], [2, 'A4', 2, .7]])
      ] },
      { inst: 'horn', gain: 0.85, opts: { gain: 0.115, attack: 0.12, release: 0.35, vib: 1.5, send: 1.05, pan: -0.16 }, events: [
        ...phrase(8, [[0, 'D4', 1, .8], [1, 'A4', 1, .82], [2, 'D5', 2, .86]]),
        ...phrase(9, [[0, 'A4', 1, .8], [1, 'E5', 1, .84], [2, 'A4', 2, .8]]),
        ...phrase(10, [[0, 'B4', 1, .82], [1, 'F#5', 1, .84], [2, 'D5', 2, .82]]),
        ...phrase(11, [[0, 'G4', 1, .8], [1, 'B4', 1, .82], [2, 'D5', 2, .84]]),
        ...phrase(12, [[0, 'D4', 1, .84], [1, 'A4', 1, .86], [2, 'D5', 2, .88]]),
        ...phrase(13, [[0, 'F#4', 1, .82], [1, 'C#5', 1, .84], [2, 'A4', 2, .84]]),
        ...phrase(14, [[0, 'G4', 1, .84], [1, 'D5', 1, .86], [2, 'G5', 2, .9]]),
        ...phrase(15, [[0, 'A4', 1, .86], [1, 'E5', 1, .88], [2, 'A5', 2, .9]]),
        ...phrase(16, [[0, 'B4', 1, .82], [1, 'F#5', 1, .84], [2, 'D5', 2, .82]]),
        ...phrase(17, [[0, 'G4', 1, .8], [1, 'D5', 1, .82], [2, 'B4', 2, .8]]),
        ...phrase(18, [[0, 'A4', 1, .78], [1, 'E4', 1, .76], [2, 'A3', 2, .74]]),
        ...phrase(19, [[0, 'D4', 2, .76], [2, 'A3', 2, .72]])
      ] }
    ]
  });

  // ---- scheduler / UI --------------------------------------------------------
  const state = { idx: -1, playing: false, score: null, startTime: 0, totalDur: 0, raf: 0 };
  function stopScheduler() {
    if (current && current.timer) { clearInterval(current.timer); current.timer = null; }
    if (current) {
      const old = current; current = null; playToken++;
      try {
        const now = ctx ? ctx.currentTime : 0;
        old.dry.gain.cancelScheduledValues(now); old.dry.gain.setTargetAtTime(0.0001, now, 0.045);
        old.send.gain.cancelScheduledValues(now); old.send.gain.setTargetAtTime(0.0001, now, 0.045);
      } catch (e) {}
      setTimeout(() => { try { old.dry.disconnect(); old.send.disconnect(); } catch (e) {} }, 350);
    }
    state.playing = false;
  }
  function tick(my) {
    if (!current || my !== playToken) return;
    const c = current;
    while (c.nextTime < ctx.currentTime + 0.32) {
      if (c.step === 0 && c.loops > 0) c.nextTime += 0.08; // tiny breath between loops
      const evs = c.score.ev[c.step];
      for (let i = 0; i < evs.length; i++) { try { playEvent(evs[i], c.nextTime); } catch (e) { console.warn(e); } }
      c.nextTime += c.score.stepDur; c.step++;
      if (c.step >= c.score.totalSteps) { c.step = 0; c.loops++; }
    }
  }
  async function playTrack(idx) {
    if (idx === state.idx && state.playing) { await togglePlay(); return; }
    await ensureAudio();
    const volEl = $('#vol'); if (volEl && master) master.gain.value = MASTER_BASE * Number(volEl.value) / 100;
    stopScheduler();
    const def = TRACKS[idx]; const score = def.classical ? buildClassicalScore(def) : buildScore(def);
    const dry = ctx.createGain(), send = ctx.createGain();
    dry.gain.value = 0.95; send.gain.value = 0.52; dry.connect(master); send.connect(revIn);
    T = { dry, send, def };
    const my = ++playToken; const start = ctx.currentTime + 0.14;
    current = { def, idx, dry, send, score, step: 0, loops: 0, nextTime: start, startTime: start, timer: null, token: my };
    current.timer = setInterval(() => tick(my), 55);
    state.idx = idx; state.playing = true; state.score = score; state.startTime = start; state.totalDur = score.totalDur;
    updateNowPlaying(); tick(my); startVisualizer();
  }
  async function togglePlay() {
    if (!ctx) { await ensureAudio(); }
    if (state.playing) { stopScheduler(); updateNowPlaying(); }
    else if (state.idx >= 0) { await playTrack(state.idx); }
  }
  function elapsed() { if (!ctx || !state.playing) return state.lastElapsed || 0; const e = ctx.currentTime - state.startTime; return ((e % state.totalDur) + state.totalDur) % state.totalDur; }
  function fmt(s) { s = Math.max(0, Math.floor(s)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); }

  function renderCards() {
    const list = $('#tracks'); if (!list) return;
    list.innerHTML = '';
    TRACKS.forEach((t, i) => {
      const el = document.createElement('button'); el.type = 'button'; el.className = 'track-card'; el.dataset.idx = String(i);
      el.innerHTML = '<div class="tc-head"><span class="tc-num">' + String(i + 1).padStart(2, '0') + '</span><span class="tc-play">▶</span></div><h3>' + t.title + '</h3><div class="tc-sub">' + t.subtitle + '</div><p class="tc-desc">' + t.desc + '</p><div class="tc-tags">' + t.tags.map(x => '<span>' + x + '</span>').join('') + '</div><div class="tc-bars"><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i></div>';
      el.addEventListener('click', () => { playTrack(i).catch(err => showError(err)); });
      list.appendChild(el);
    });
  }
  function updateNowPlaying() {
    document.querySelectorAll('.track-card').forEach((el, i) => el.classList.toggle('on', i === state.idx && state.playing));
    const bar = $('#nowbar'), title = $('#npTitle'), sub = $('#npSub'), btn = $('#npToggle');
    if (bar) bar.classList.toggle('on', state.idx >= 0);
    if (state.idx >= 0) { const t = TRACKS[state.idx]; if (title) title.textContent = t.title; if (sub) sub.textContent = t.subtitle; }
    if (btn) btn.textContent = state.playing ? '⏸' : '▶';
    if (btn) btn.setAttribute('aria-label', state.playing ? '暂停' : '播放');
    const status = $('#status'); if (status) status.textContent = state.playing ? '正在实时合成 · ' + TRACKS[state.idx].title : (state.idx >= 0 ? '已暂停 · 点击播放继续' : '选择一首开始试听');
  }
  function showError(err) { const s = $('#status'); if (s) s.textContent = '播放失败：' + (err && err.message ? err.message : err); }
  function startVisualizer() {
    if (!analyser) return;
    const cv = $('#viz'); if (!cv) return;
    const g = cv.getContext('2d'), data = new Uint8Array(analyser.frequencyBinCount);
    function dpr() { const d = Math.min(2, window.devicePixelRatio || 1); const r = cv.getBoundingClientRect(); if (cv.width !== Math.round(r.width * d) || cv.height !== Math.round(r.height * d)) { cv.width = Math.round(r.width * d); cv.height = Math.round(r.height * d); } return [cv.width, cv.height, d]; }
    function frame() {
      state.raf = requestAnimationFrame(frame);
      if (!state.playing || !analyser) return;
      const [w, h, d] = dpr(); analyser.getByteFrequencyData(data);
      g.clearRect(0, 0, w, h);
      const n = 28, bw = w / n;
      for (let i = 0; i < n; i++) {
        const idx = Math.floor(Math.pow(i / n, 1.45) * (data.length * 0.72)); const v = data[idx] / 255;
        const bh = Math.max(2 * d, v * h * 0.92);
        const grd = g.createLinearGradient(0, h - bh, 0, h); grd.addColorStop(0, 'rgba(244,213,156,.92)'); grd.addColorStop(1, 'rgba(120,158,156,.2)');
        g.fillStyle = grd; g.fillRect(i * bw + bw * 0.2, h - bh, bw * 0.6, bh);
      }
      if (state.playing) { const p = elapsed() / state.totalDur; const pf = $('#npFill'); if (pf) pf.style.width = (p * 100).toFixed(1) + '%'; const pt = $('#npTime'); if (pt) pt.textContent = fmt(elapsed()) + ' / ' + fmt(state.totalDur); }
    }
    cancelAnimationFrame(state.raf); state.raf = requestAnimationFrame(frame);
  }

  window.addEventListener('DOMContentLoaded', () => {
    renderCards();
    const toggle = $('#npToggle'); if (toggle) toggle.addEventListener('click', () => togglePlay().catch(showError));
    const prev = $('#npPrev'), next = $('#npNext');
    if (prev) prev.addEventListener('click', () => { if (state.idx >= 0) playTrack((state.idx - 1 + TRACKS.length) % TRACKS.length).catch(showError); });
    if (next) next.addEventListener('click', () => { if (state.idx >= 0) playTrack((state.idx + 1) % TRACKS.length).catch(showError); });
    const vol = $('#vol'); if (vol) { vol.addEventListener('input', () => { if (master) master.gain.value = MASTER_BASE * Number(vol.value) / 100; }); }
    const bar = $('#progress'); if (bar) { bar.addEventListener('click', () => { /* audition loops continuously; progress is read-only */ }); }
    updateNowPlaying();
    window.addEventListener('resize', () => {});
  });
  window.MusicLab = { tracks: TRACKS, play: playTrack, toggle: togglePlay, state: () => state, _bgmUnlock: ensureAudio, _bgmStop: stopScheduler, _bgmIsRunning: function () { return !!ctx && ctx.state === 'running'; }, _bgmSetLevel: function (level) { if (master) master.gain.value = MASTER_BASE * clamp(level, 0, 1); }, _bgmFade: function (level, secs) { if (!ctx || !master) return; var p = master.gain, now = ctx.currentTime, target = MASTER_BASE * clamp(level, 0, 1), dur = Math.max(0.03, secs || 0.03); try { if (p.cancelAndHoldAtTime) p.cancelAndHoldAtTime(now); else { var cur = p.value; p.cancelScheduledValues(now); p.setValueAtTime(cur, now); } p.linearRampToValueAtTime(target, now + dur); } catch (e) { try { var cur2 = p.value; p.cancelScheduledValues(now); p.setValueAtTime(cur2, now); p.linearRampToValueAtTime(target, now + dur); } catch (e2) {} } }, _bgmLevel: function () { return master ? master.gain.value / MASTER_BASE : 0; }, _buildScore: (t) => t.classical ? buildClassicalScore(t) : buildScore(t), level: () => { if (!analyser || !ctx) return null; const buf = new Uint8Array(analyser.fftSize); analyser.getByteTimeDomainData(buf); let sum = 0, peak = 0; for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v; if (Math.abs(v) > peak) peak = Math.abs(v); } return { state: ctx.state, rms: Math.sqrt(sum / buf.length), peak: peak }; } };
})();
