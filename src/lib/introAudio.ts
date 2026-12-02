/**
 * Real-time E-major Web Audio soundtrack & SFX synthesizer for the first-install intro trailer.
 * Zero bundled audio files; every note is scheduled strictly in E major with odd-length WaveShaper
 * curves and master compressor + brickwall limiter to prevent DC offset and clipping.
 */

export const INTRO_BPM = 120;
export const INTRO_BEAT_MS = 60_000 / INTRO_BPM; // 500ms per beat
const SB = INTRO_BEAT_MS / 1000; // seconds per beat (0.5s)

export type IntroSfxTuple = [beat: number, name: string, arg?: number, arg2?: number];

export interface IntroSceneAudioSpec {
  beats: number;
  mute?: [number, number];
  sfx?: IntroSfxTuple[];
}

interface PadCfg {
  at: number;
  v: number;
  lp: number;
  ch: number[];
}

const PAD: (PadCfg | null)[] = [
  null, // 00 Hook: heartbeat + murmur + scratch only
  { at: 0.9, v: 0.55, lp: 700, ch: [164.8, 246.9, 370, 415.3] }, // 01 Reveal: E add9
  { at: 0, v: 0.7, lp: 1500, ch: [164.8, 246.9, 311.1, 415.3] }, // 02 Subscribe: E maj7
  { at: 0, v: 0.75, lp: 1700, ch: [138.6, 246.9, 329.6, 415.3] }, // 03 Bilingual: C#m7
  { at: 0, v: 0.8, lp: 1900, ch: [110, 277.2, 329.6, 415.3] }, // 04 AI Q&A: A maj7
  { at: 0, v: 0.85, lp: 2100, ch: [123.5, 246.9, 329.6, 415.3] }, // 05 Learn: B sus4
  { at: 0, v: 0.95, lp: 2400, ch: [164.8, 246.9, 311.1, 370, 415.3] }, // 06 Clip: E maj9
  { at: 0, v: 0.9, lp: 2000, ch: [164.8, 246.9, 370, 493.9, 659.3] }, // 07 Finale: E add9 high
];

interface AudioEngineState {
  ctx: AudioContext | null;
  master: GainNode | null;
  send: GainNode | null;
  noise: AudioBuffer | null;
  on: boolean;
  nodes: AudioScheduledSourceNode[];
}

function makeEcho(ctx: BaseAudioContext, out: AudioNode): GainNode {
  const inp = ctx.createGain();
  const dl = ctx.createDelay(1);
  const fb = ctx.createGain();
  const lp = ctx.createBiquadFilter();
  const wet = ctx.createGain();
  dl.delayTime.value = 0.19;
  fb.gain.value = 0.28;
  lp.type = "lowpass";
  lp.frequency.value = 2800;
  wet.gain.value = 0.22;
  inp.connect(dl);
  dl.connect(lp);
  lp.connect(fb);
  fb.connect(dl);
  lp.connect(wet);
  wet.connect(out);
  return inp;
}

export class IntroAudio {
  private s: AudioEngineState = { ctx: null, master: null, send: null, noise: null, on: true, nodes: [] };
  private unlockHandler: (() => void) | null = null;

  init(): Promise<void> | undefined {
    if (this.s.ctx) return this.s.ctx.resume();
    try {
      const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AC();
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -12;
      comp.ratio.value = 5;
      comp.attack.value = 0.003;
      comp.release.value = 0.12;
      const lim = ctx.createDynamicsCompressor();
      lim.threshold.value = -4;
      lim.knee.value = 0;
      lim.ratio.value = 20;
      lim.attack.value = 0.001;
      lim.release.value = 0.08;
      const master = ctx.createGain();
      master.gain.value = this.s.on ? 0.7 : 0;
      master.connect(comp);
      comp.connect(lim);
      lim.connect(ctx.destination);
      const send = makeEcho(ctx, master);
      const len = ctx.sampleRate;
      const noise = ctx.createBuffer(1, len, ctx.sampleRate);
      const d = noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
      this.s.ctx = ctx;
      this.s.master = master;
      this.s.send = send;
      this.s.noise = noise;
      return undefined;
    } catch {
      return undefined;
    }
  }

  canAutoplay(): boolean {
    if (/noautoplay/.test(window.location.search)) return false;
    void this.init();
    return this.s.ctx?.state === "running";
  }

  isRunning(): boolean {
    return this.s.ctx?.state === "running";
  }

  isSoundOn(): boolean {
    return this.s.on;
  }

  setSound(on: boolean): void {
    this.s.on = on;
    if (on) {
      void this.init();
      if (this.s.ctx && this.s.master) {
        this.s.master.gain.setTargetAtTime(0.7, this.s.ctx.currentTime, 0.02);
      }
    } else if (this.s.ctx && this.s.master) {
      this.s.master.gain.setTargetAtTime(0, this.s.ctx.currentTime, 0.02);
    }
  }

  armUnlock(onUnlocked: () => void): void {
    this.disarmUnlock();
    const go = () => {
      if (!this.s.on || !this.s.ctx) return;
      void this.s.ctx.resume().then(onUnlocked).catch(() => {});
    };
    this.unlockHandler = go;
    window.addEventListener("pointerdown", go, { once: true, capture: true });
    window.addEventListener("keydown", go, { once: true, capture: true });
  }

  private disarmUnlock(): void {
    if (!this.unlockHandler) return;
    window.removeEventListener("pointerdown", this.unlockHandler, true);
    window.removeEventListener("keydown", this.unlockHandler, true);
    this.unlockHandler = null;
  }

  stopAll(): void {
    for (const n of this.s.nodes) {
      try {
        n.stop(0);
      } catch {
        // node already stopped
      }
    }
    this.s.nodes = [];
  }

  dispose(): void {
    this.disarmUnlock();
    this.stopAll();
    const ctx = this.s.ctx;
    this.s.ctx = null;
    this.s.master = null;
    this.s.send = null;
    this.s.noise = null;
    if (ctx) void ctx.close().catch(() => {});
  }

  private gainEnv(t: number, peak: number, a: number, d: number, dest?: AudioNode): GainNode {
    const ctx = this.s.ctx!;
    const n = ctx.createGain();
    n.gain.value = 0.0001;
    n.gain.setValueAtTime(0.0001, t);
    n.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + a);
    n.gain.exponentialRampToValueAtTime(0.0001, t + a + d);
    n.connect(dest ?? this.s.master!);
    return n;
  }

  private gainFixed(dest: AudioNode, v: number): GainNode {
    const n = this.s.ctx!.createGain();
    n.gain.value = v;
    n.connect(dest);
    return n;
  }

  private gainParam(param: AudioParam, v: number): GainNode {
    const n = this.s.ctx!.createGain();
    n.gain.value = v;
    n.connect(param);
    return n;
  }

  private osc(type: OscillatorType, f: number, t: number, dur: number, dest: AudioNode, detune = 0): OscillatorNode {
    const o = this.s.ctx!.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f, t);
    o.detune.value = detune;
    o.connect(dest);
    o.start(t);
    o.stop(t + dur);
    this.s.nodes.push(o);
    return o;
  }

  private noiseSrc(t: number, dur: number, dest: AudioNode): void {
    const ctx = this.s.ctx!;
    const s = ctx.createBufferSource();
    s.buffer = this.s.noise;
    s.connect(dest);
    s.start(t, Math.random() * 0.5);
    s.stop(t + dur);
    this.s.nodes.push(s);
  }

  private filt(type: BiquadFilterType, f: number, q: number, dest: AudioNode): BiquadFilterNode {
    const x = this.s.ctx!.createBiquadFilter();
    x.type = type;
    x.frequency.value = f;
    x.Q.value = q || 0.7;
    x.connect(dest);
    return x;
  }

  private playSfx(name: string, t: number, arg = 0, arg2 = 1): void {
    switch (name) {
      case "heart": {
        [0, 0.2].forEach((x, k) => {
          const o = this.osc("sine", 80, t + x, 0.35, this.gainEnv(t + x, k ? 0.32 : 0.45, 0.004, 0.26));
          o.frequency.exponentialRampToValueAtTime(45, t + x + 0.08);
        });
        break;
      }
      case "murmur": {
        const d = (arg || 3) * SB;
        for (let x = 0; x < d * 14; x++) {
          const tt = t + x / 14 + Math.random() * 0.04;
          const dest = this.filt("bandpass", 700 + Math.random() * 900, 2, this.gainEnv(tt, 0.05 + (x / (d * 14)) * 0.05, 0.01, 0.07));
          this.osc("sawtooth", 110 + Math.random() * 110, tt, 0.1, dest);
        }
        break;
      }
      case "scratch": {
        const f = this.filt("bandpass", 600, 3, this.gainEnv(t, 0.4, 0.005, 0.32));
        ([
          [0, 600],
          [0.06, 3200],
          [0.12, 700],
          [0.2, 2600],
          [0.3, 300],
        ] as const).forEach(([x, hz]) => f.frequency.linearRampToValueAtTime(hz, t + x));
        this.noiseSrc(t, 0.36, f);
        const o = this.osc("sawtooth", 300, t + 0.2, 0.25, this.filt("lowpass", 900, 0.7, this.gainEnv(t + 0.2, 0.08, 0.005, 0.2)));
        o.frequency.exponentialRampToValueAtTime(40, t + 0.44);
        break;
      }
      case "impact": {
        const o = this.osc("sine", 90, t, 1, this.gainEnv(t, 0.26, 0.004, 0.7));
        o.frequency.exponentialRampToValueAtTime(42, t + 0.2);
        this.noiseSrc(t, 0.5, this.filt("lowpass", 1800, 0.7, this.gainEnv(t, 0.1, 0.003, 0.35)));
        const root = 82.4;
        [4, 5.04, 6, 8].forEach((m, k) =>
          this.osc("sine", root * m, t + k * 0.012, 1.4, this.gainEnv(t + k * 0.012, 0.07, 0.004, 1.2)),
        );
        break;
      }
      case "chime": {
        const f = arg || 784;
        this.osc("sine", f, t, 1.8, this.gainEnv(t, 0.11, 0.006, 1.6));
        this.osc("sine", f * 2, t, 1.2, this.gainEnv(t, 0.04, 0.006, 1));
        this.osc("triangle", f / 2, t, 1.4, this.gainEnv(t, 0.05, 0.02, 1.2));
        break;
      }
      case "key": {
        this.noiseSrc(t, 0.03, this.filt("bandpass", 2300, 1.5, this.gainEnv(t, 0.03, 0.001, 0.015)));
        this.osc("sine", 170, t, 0.05, this.gainEnv(t, 0.025, 0.002, 0.03));
        break;
      }
      case "bub": {
        const f = arg || 520;
        const o = this.osc("sine", f, t, 0.14, this.gainEnv(t, 0.07, 0.006, 0.1));
        o.frequency.exponentialRampToValueAtTime(f * 1.9, t + 0.07);
        break;
      }
      case "tick": {
        this.osc("sine", arg || 2200, t, 0.1, this.gainEnv(t, 0.07, 0.002, 0.05));
        break;
      }
      case "ding": {
        const f = arg || 1319;
        this.osc("sine", f, t, 1, this.gainEnv(t, 0.08, 0.004, 0.8));
        this.osc("sine", f * 2.01, t, 0.6, this.gainEnv(t, 0.025, 0.004, 0.4));
        break;
      }
      case "mar": {
        const f = arg || 880;
        const v = arg2 ?? 1;
        const bus = this.s.ctx!.createGain();
        bus.gain.value = 1;
        bus.connect(this.s.master!);
        if (this.s.send) bus.connect(this.s.send);
        this.osc("sine", f, t, 0.5, this.gainEnv(t, 0.075 * v, 0.004, 0.38, bus));
        this.osc("sine", f * 3.98, t, 0.12, this.gainEnv(t, 0.016 * v, 0.002, 0.07, bus));
        break;
      }
      case "snap": {
        const v = arg || 1;
        this.noiseSrc(t, 0.06, this.filt("bandpass", 2600, 2.2, this.gainEnv(t, 0.07 * v, 0.001, 0.045)));
        this.osc("sine", 3200, t, 0.02, this.gainEnv(t, 0.02 * v, 0.001, 0.012));
        break;
      }
      case "swoop": {
        const o = this.osc("sine", 520, t, 0.55, this.filt("lowpass", 2400, 0.7, this.gainEnv(t, 0.06, 0.12, 0.38)));
        o.frequency.exponentialRampToValueAtTime(1350, t + 0.45);
        break;
      }
      case "collect": {
        this.playSfx("mar", t, 987.8, 0.8);
        this.playSfx("mar", t + 0.09, 1318.5, 1);
        this.osc("sine", 2637, t + 0.09, 0.9, this.gainEnv(t + 0.09, 0.03, 0.01, 0.8));
        break;
      }
      case "levelup": {
        [659.3, 830.6, 987.8, 1318.5, 1661.2, 1975.5].forEach((f, k) =>
          this.playSfx("mar", t + k * 0.055, f, 0.55 + k * 0.08),
        );
        const sh = this.osc("sine", 2637, t + 0.33, 1.2, this.gainEnv(t + 0.33, 0.035, 0.02, 1));
        this.osc("sine", 9, t + 0.33, 1.2, this.gainParam(sh.frequency, 40));
        break;
      }
      case "whoosh": {
        const d = arg || 0.35;
        const f = this.filt("bandpass", 400, 1.4, this.gainEnv(t, 0.2, d * 0.6, d * 0.4));
        f.frequency.setValueAtTime(400, t);
        f.frequency.exponentialRampToValueAtTime(5200, t + d);
        this.noiseSrc(t, d + 0.05, f);
        break;
      }
      case "shutter": {
        [0, 0.055].forEach((x) =>
          this.noiseSrc(t + x, 0.03, this.filt("highpass", 1800, 0.7, this.gainEnv(t + x, 0.35, 0.001, 0.016))),
        );
        this.osc("sine", 110, t, 0.08, this.gainEnv(t, 0.25, 0.002, 0.05));
        break;
      }
    }
  }

  private padChord(t0: number, t1: number, cfg: PadCfg, last: boolean): void {
    const ctx = this.s.ctx!;
    const rise = 0.9;
    const fall = last ? 3.2 : 1.2;
    const peak = cfg.v;
    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = cfg.lp;
    lp.Q.value = 0.5;
    const env = ctx.createGain();
    env.gain.value = 0.0001;
    env.gain.setValueAtTime(0.0001, t0);
    env.gain.linearRampToValueAtTime(peak, t0 + rise);
    env.gain.setValueAtTime(peak, Math.max(t0 + rise, t1));
    env.gain.linearRampToValueAtTime(0.0001, t1 + fall);
    lp.connect(env);
    env.connect(this.s.master!);
    if (this.s.send) {
      const w = ctx.createGain();
      w.gain.value = 0.35;
      env.connect(w);
      w.connect(this.s.send);
    }
    const end = t1 + fall + 0.05;
    cfg.ch.forEach((f, k) => {
      this.osc("triangle", f * 2, t0, end - t0, this.gainFixed(lp, 0.018));
      this.osc("sawtooth", f, t0, end - t0, this.gainFixed(lp, 0.009), k % 2 ? 7 : -7);
    });
    this.osc("sine", cfg.ch[0] / 2, t0, end - t0, this.gainFixed(env, 0.05));
  }

  private ostinato(t: number, beats: number, ch: number[], mute?: [number, number]): void {
    const top = ch.slice(-4).map((f) => f * 2);
    const PAT = [0, 2, 1, 3, 2, 1, 3, 2];
    for (let s = 0; s < beats * 2; s++) {
      const beat = s / 2;
      if (mute && beat >= mute[0] && beat < mute[1]) continue;
      const tt = t + (s * SB) / 2 + (s % 2 ? 0.035 : 0);
      const accent = s % 8 === 0 ? 1 : s % 2 ? 0.55 : 0.75;
      this.playSfx("mar", tt, top[PAT[s % 8] % top.length], 0.42 * accent);
      if (s % 4 === 2) this.playSfx("snap", tt, 0.9);
    }
  }

  scheduleFrom(sceneIndex: number, scenes: IntroSceneAudioSpec[]): void {
    if (!this.s.ctx) return;
    this.stopAll();
    let t = this.s.ctx.currentTime + 0.04;
    for (let k = sceneIndex; k < scenes.length; k++) {
      const sc = scenes[k];
      const pad = PAD[k];
      if (pad) {
        const t0 = t + (k === sceneIndex ? Math.max(pad.at, 0) * SB : pad.at * SB - 0.3);
        this.padChord(Math.max(t0, this.s.ctx.currentTime + 0.02), t + sc.beats * SB, pad, k === scenes.length - 1);
        if (k >= 2 && k < scenes.length - 1) this.ostinato(t, sc.beats, pad.ch, sc.mute);
      }
      for (const [beat, name, arg, arg2] of sc.sfx ?? []) {
        this.playSfx(name, t + beat * SB, arg, arg2);
      }
      t += sc.beats * SB;
    }
  }
}
