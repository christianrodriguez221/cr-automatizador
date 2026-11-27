import initWasm, { analyze_file, decode_file } from '../pkg/cr_audio.js';
import type { Track } from './types.js';

export const extOf = (name: string): string => (name.split('.').pop() ?? '').toLowerCase();
export const loadWasm = async (): Promise<void> => { await initWasm(); };

export type Analyzed = Pick<Track, 'duration' | 'start' | 'end' | 'mix' | 'gain' | 'peak' | 'waveform'>;

/** Analiza un archivo con el motor Rust (WebAssembly). */
export function analyze(bytes: Uint8Array, ext: string): Analyzed {
  const a = analyze_file(bytes, ext);
  const out: Analyzed = {
    duration: a.duration, start: a.start, end: a.end, mix: a.mix, gain: a.gain, peak: a.peak,
    waveform: Array.from(a.waveform, (v) => Math.round(v * 100) / 100),
  };
  a.free();
  return out;
}

export interface Hooks {
  peek(): Track | undefined;            // siguiente pista de la cola, sin sacarla
  started(t: Track): void;              // una pista entró al aire
  idle(): void;                         // se terminó la emisión
  failed(t: Track, e: unknown): void;   // la automática no pudo cargar una pista
}

interface Deck { gain: GainNode; src: AudioBufferSourceNode | null; track: Track | null; t0: number; }

/** Curva de potencia constante para el crossfade. */
function curve(g: number, up: boolean): Float32Array {
  const n = 128, c = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = i / (n - 1);
    c[i] = g * (up ? Math.sin((x * Math.PI) / 2) : Math.cos((x * Math.PI) / 2));
  }
  return c;
}

/** Dos platos (A/B) con mezcla automática en el punto de mezcla de cada pista. */
export class Engine {
  readonly files = new Map<string, File>();
  crossfade = 4;
  auto = true;
  private volume = 1;
  private ctx: AudioContext | null = null;
  private master!: GainNode;   // bus de programa: lo que sale al aire
  private monitor!: GainNode;  // volumen de escucha local (no afecta a la transmisión)
  private tap: MediaStreamAudioDestinationNode | null = null;
  private analyser!: AnalyserNode;
  private decks: Deck[] = [];
  private active = -1;
  private advancing = false;
  private cache = new Map<string, Promise<AudioBuffer>>();
  private samples = new Float32Array(1024);

  constructor(private hooks: Hooks) {
    window.setInterval(() => this.tick(), 100);
  }

  /** Debe llamarse desde un gesto del usuario (clic): los navegadores bloquean el audio sin él. */
  unlock(): void {
    if (!this.ctx) {
      const ctx = new AudioContext();
      this.ctx = ctx;
      this.master = ctx.createGain();
      this.monitor = ctx.createGain();
      this.monitor.gain.value = this.volume;
      this.analyser = ctx.createAnalyser();
      this.analyser.fftSize = 1024;
      this.master.connect(this.analyser);
      this.analyser.connect(this.monitor);
      this.monitor.connect(ctx.destination);
      this.decks = [0, 1].map(() => {
        const gain = ctx.createGain();
        gain.gain.value = 0;
        gain.connect(this.master);
        return { gain, src: null, track: null, t0: 0 };
      });
    }
    void this.ctx.resume();
  }

  setVolume(v: number): void {
    this.volume = v;
    if (this.ctx) this.monitor.gain.value = v;
  }

  /** Flujo de audio del programa (sin el volumen de escucha), para el encoder de Icecast. */
  captureStream(): MediaStream {
    this.unlock();
    if (!this.tap) {
      this.tap = this.ctx!.createMediaStreamDestination();
      this.master.connect(this.tap);
    }
    return this.tap.stream;
  }

  get now(): { track: Track; pos: number } | null {
    if (!this.ctx || this.active < 0) return null;
    const d = this.decks[this.active];
    return d.track && d.src ? { track: d.track, pos: this.ctx.currentTime - d.t0 } : null;
  }

  level(): number {
    if (!this.ctx) return 0;
    this.analyser.getFloatTimeDomainData(this.samples);
    let s = 0;
    for (const v of this.samples) s += v * v;
    return Math.sqrt(s / this.samples.length);
  }

  private async bytes(t: Track): Promise<Uint8Array> {
    const f = this.files.get(t.id);
    if (f) return new Uint8Array(await f.arrayBuffer());
    if (!t.url) throw new Error('el archivo no está disponible');
    const r = await fetch(t.url);
    if (!r.ok) throw new Error('no se pudo leer el archivo del servidor');
    return new Uint8Array(await r.arrayBuffer());
  }

  private async decodeNow(t: Track): Promise<AudioBuffer> {
    const ctx = this.ctx!;
    const bytes = await this.bytes(t);
    try {
      const pcm = decode_file(bytes, t.ext); // Rust (symphonia)
      const ch = pcm.channels, rate = pcm.sample_rate, data = pcm.samples;
      pcm.free();
      const frames = Math.floor(data.length / ch);
      const buf = ctx.createBuffer(ch, frames, rate);
      for (let c = 0; c < ch; c++) {
        const out = buf.getChannelData(c);
        for (let i = 0, j = c; i < frames; i++, j += ch) out[i] = data[j];
      }
      return buf;
    } catch {
      // Respaldo: decodificador del navegador
      const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      return ctx.decodeAudioData(copy);
    }
  }

  private decode(t: Track): Promise<AudioBuffer> {
    let p = this.cache.get(t.id);
    if (!p) {
      p = this.decodeNow(t);
      this.cache.set(t.id, p);
      p.catch(() => this.cache.delete(t.id));
      if (this.cache.size > 3) {
        const oldest = this.cache.keys().next().value;
        if (oldest !== undefined) this.cache.delete(oldest);
      }
    }
    return p;
  }

  private preloadNext(): void {
    const n = this.hooks.peek();
    if (n && this.ctx) this.decode(n).catch(() => {});
  }

  /** Saca una pista al aire; si hay otra sonando, la mezcla con un crossfade de `xf` segundos. */
  async start(t: Track, xf: number): Promise<void> {
    this.unlock();
    const ctx = this.ctx!;
    const buffer = await this.decode(t);
    const now = ctx.currentTime;
    const prev = this.active >= 0 ? this.decks[this.active] : null;
    const idx = this.active === 0 ? 1 : 0;
    const deck = this.decks[idx];

    if (deck.src) { deck.src.onended = null; try { deck.src.stop(now + 0.03); } catch { /* ya detenida */ } deck.src = null; }

    const fading = !!prev?.src && !!prev.track;
    const remaining = fading ? Math.max(0.05, prev!.track!.end - (now - prev!.t0)) : 0;
    const fade = fading ? Math.max(0.05, Math.min(xf, remaining)) : 0.02;

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(deck.gain);
    const g = deck.gain.gain;
    g.cancelScheduledValues(now);
    g.setValueAtTime(0, now);
    g.setValueCurveAtTime(curve(t.gain, true), now, fade);
    const offset = Math.min(t.start, Math.max(0, buffer.duration - 0.1));
    src.start(now, offset);
    src.onended = () => {
      if (deck.src === src) {
        deck.src = null;
        if (this.active === idx) { this.active = -1; this.hooks.idle(); }
      }
    };
    deck.src = src; deck.track = t; deck.t0 = now - offset;

    if (fading && prev?.src) {
      const pg = prev.gain.gain, cur = pg.value;
      pg.cancelScheduledValues(now);
      pg.setValueAtTime(cur, now);
      pg.setValueCurveAtTime(curve(cur, false), now, fade);
      prev.src.onended = null;
      prev.src.stop(now + fade + 0.05);
      prev.src = null;
    }
    this.active = idx;
    this.advancing = false;
    this.hooks.started(t);
    this.preloadNext();
  }

  stop(): void {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    for (const d of this.decks) {
      if (!d.src) continue;
      const g = d.gain.gain, cur = g.value;
      g.cancelScheduledValues(now);
      g.setValueAtTime(cur, now);
      g.linearRampToValueAtTime(0, now + 0.4);
      d.src.onended = null;
      d.src.stop(now + 0.45);
      d.src = null;
    }
    this.active = -1;
    this.advancing = false;
    this.hooks.idle();
  }

  /** Automatización: al llegar al punto de mezcla, entra la siguiente pista de la cola. */
  private tick(): void {
    const n = this.now;
    if (!n || !this.auto || this.advancing || n.pos < n.track.mix) return;
    const next = this.hooks.peek();
    if (!next) return;
    this.advancing = true;
    this.start(next, this.crossfade).catch((e) => { this.advancing = false; this.hooks.failed(next, e); });
  }
}
