/** Análisis musical propio: pulso, compases e intensidad. Todo se calcula aquí, sin enviar la canción a nadie. */
export interface Section { start: number; end: number; energy: 'low' | 'medium' | 'high' }
export interface Analysis { duration: number; bpm: number | null; beats: number[]; downbeats: number[]; sections: Section[]; /** Intensidad de 0 a 1, una por segundo. */ energy: number[] }

export const RATE = 22050;
const HOP = 512, SIZE = 1024, FPS = RATE / HOP;

function fft(re: Float64Array, im: Float64Array) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) { let b = n >> 1; for (; j & b; b >>= 1) j ^= b; j ^= b; if (i < j) { [re[i], re[j]] = [re[j]!, re[i]!]; [im[i], im[j]] = [im[j]!, im[i]!]; } }
  for (let len = 2; len <= n; len <<= 1) {
    const a = -2 * Math.PI / len;
    for (let i = 0; i < n; i += len) for (let k = 0; k < len / 2; k++) {
      const c = Math.cos(a * k), s = Math.sin(a * k), p = i + k, q = p + len / 2;
      const r = re[q]! * c - im[q]! * s, m = re[q]! * s + im[q]! * c;
      re[q] = re[p]! - r; im[q] = im[p]! - m; re[p] = re[p]! + r; im[p] = im[p]! + m;
    }
  }
}

/** Ataques: cuánto crece el espectro de un instante al siguiente. `low` solo mira los graves (bombo). */
function onsets(x: Float32Array) {
  const n = Math.max(0, Math.floor((x.length - SIZE) / HOP) + 1), all = new Float64Array(n), low = new Float64Array(n);
  let prev = new Float64Array(SIZE / 2);
  const win = Float64Array.from({ length: SIZE }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / SIZE));
  for (let f = 0; f < n; f++) {
    const re = new Float64Array(SIZE), im = new Float64Array(SIZE), mag = new Float64Array(SIZE / 2);
    for (let i = 0; i < SIZE; i++) re[i] = x[f * HOP + i]! * win[i]!;
    fft(re, im);
    for (let k = 1; k < SIZE / 2; k++) {
      mag[k] = Math.log1p(100 * Math.hypot(re[k]!, im[k]!));
      const d = mag[k]! - prev[k]!; if (d > 0) { all[f]! += d; if (k <= 7) low[f]! += d; }
    }
    prev = mag;
  }
  if (n) all[0] = low[0] = 0;
  // Se resta la media local para que un pasaje fuerte no tape a uno suave.
  const w = Math.round(FPS / 2), out = new Float64Array(n);
  let sum = 0; for (let i = 0; i < Math.min(n, w); i++) sum += all[i]!;
  for (let i = 0; i < n; i++) { if (i + w < n) sum += all[i + w]!; if (i - w - 1 >= 0) sum -= all[i - w - 1]!; out[i] = Math.max(0, all[i]! - sum / (Math.min(n - 1, i + w) - Math.max(0, i - w) + 1)); }
  const sd = Math.sqrt(out.reduce((s, v) => s + v * v, 0) / (n || 1)) || 1;
  return { flux: out.map((v) => v / sd), low };
}

function tempo(flux: Float64Array): number | null {
  const lo = Math.floor(FPS * 60 / 190), hi = Math.ceil(FPS * 60 / 60);
  if (flux.length < hi * 4) return null;
  const ac = (lag: number) => { let s = 0; for (let i = lag; i < flux.length; i++) s += flux[i]! * flux[i - lag]!; return s / (flux.length - lag); };
  const zero = ac(0); if (!zero) return null;
  const v = Array.from({ length: hi * 2 + 2 }, (_, l) => l < lo ? 0 : ac(l));
  let best = 0, score = -Infinity;
  for (let l = lo; l <= hi; l++) {
    // Entre un tempo y su doble se prefiere el cercano a 115.
    const s = (v[l]! + 0.5 * v[l * 2]!) * Math.exp(-0.5 * (Math.log2(FPS * 60 / l / 115) / 0.9) ** 2);
    if (s > score) { score = s; best = l; }
  }
  if (v[best]! / zero < 0.08) return null; // sin pulso claro
  // Un bombo por compás puede parecer la mitad del tempo: si entre dos pulsos también hay golpes, se cuenta el doble.
  const half = Math.round(best / 2), h = [half - 1, half, half + 1].reduce((x, y) => v[y]! > v[x]! ? y : x);
  if (FPS * 60 / best < 80 && v[h]! > 0.45 * v[best]!) best = h;
  const a = v[best - 1]!, b = v[best]!, c = v[best + 1]!, d = a - 2 * b + c;
  return best + (d ? 0.5 * (a - c) / d : 0);
}

/** Programación dinámica: los pulsos caen en ataques fuertes y a distancia regular. */
function track(flux: Float64Array, period: number): number[] {
  const n = flux.length, score = Float64Array.from(flux), back = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    let best = -Infinity, at = -1;
    for (let j = Math.max(0, Math.round(i - period * 1.6)); j <= i - period * 0.6; j++) { const s = score[j]! - 100 * Math.log((i - j) / period) ** 2; if (s > best) { best = s; at = j; } }
    if (at >= 0 && best > 0) { score[i]! += best; back[i] = at; }
  }
  let i = n - 1; for (let j = Math.max(0, Math.floor(n - period * 1.5)); j < n; j++) if (score[j]! > score[i]!) i = j;
  const out: number[] = []; for (; i >= 0; i = back[i]!) out.push(i);
  return out.reverse();
}

export function analyze(x: Float32Array): Analysis {
  const duration = x.length / RATE, seconds = Math.ceil(duration);
  const rms = Array.from({ length: seconds }, (_, s) => { let t = 0; const a = s * RATE, b = Math.min(x.length, a + RATE); for (let i = a; i < b; i++) t += x[i]! ** 2; return Math.sqrt(t / Math.max(1, b - a)); });
  const sorted = [...rms].sort((a, b) => a - b), q = (p: number) => sorted[Math.floor(p * (sorted.length - 1))] ?? 0, floor = q(0.05), top = q(0.95);
  const energy = rms.map((v) => top - floor > 0.1 * top ? Math.max(0, Math.min(1, (v - floor) / (top - floor))) : 0.5);
  const { flux, low } = onsets(x), period = tempo(flux);
  let beats: number[] = [], downbeats: number[] = [];
  if (period) {
    const frames = track(flux, period);
    beats = frames.map((f) => (f * HOP + SIZE / 2) / RATE);
    // Compás de 4: empieza donde más pega el bombo.
    const near = (f: number) => Math.max(...[-2, -1, 0, 1, 2].map((d) => low[f + d] ?? 0));
    const phase = [0, 1, 2, 3].map((p) => frames.reduce((s, f, i) => s + (i % 4 === p ? near(f) : 0), 0));
    downbeats = beats.filter((_, i) => i % 4 === phase.indexOf(Math.max(...phase)));
  }
  return { duration, bpm: beats.length > 1 ? Math.round(600 * (beats.length - 1) / (beats.at(-1)! - beats[0]!)) / 10 : null, beats, downbeats, sections: sections(duration, downbeats, energy), energy };
}

/** Tramos de intensidad parecida, de al menos 6 s. No pretende saber cuál es la estrofa o el estribillo. */
export function sections(duration: number, downbeats: number[], energy: number[]): Section[] {
  const smooth = energy.map((_, i) => { const w = energy.slice(Math.max(0, i - 2), i + 3); return w.reduce((a, b) => a + b, 0) / w.length; });
  const level = (v: number): Section['energy'] => v < 0.35 ? 'low' : v < 0.6 ? 'medium' : 'high';
  const out: Section[] = [];
  smooth.forEach((v, i) => { const e = level(v), l = out.at(-1); if (l?.energy === e) l.end = Math.min(duration, i + 1); else out.push({ start: i, end: Math.min(duration, i + 1), energy: e }); });
  for (let i; out.length > 1 && (i = out.findIndex((s) => s.end - s.start < 6)) >= 0;) { const [s] = out.splice(i, 1); if (i) out[i - 1]!.end = s!.end; else out[0]!.start = s!.start; }
  const merged: Section[] = []; for (const s of out) { const l = merged.at(-1); if (l?.energy === s.energy) l.end = s.end; else merged.push(s); }
  for (let i = 1; i < merged.length; i++) { const at = nearest(downbeats, merged[i]!.start, 2); merged[i]!.start = merged[i - 1]!.end = at; }
  return merged;
}
export function nearest(list: number[], t: number, within: number): number {
  let best = t, d = within; for (const x of list) if (Math.abs(x - t) < d) { d = Math.abs(x - t); best = x; } return best;
}

/** El fragmento con más fuerza, empezando en un compás. Para adelantos en redes. */
export function bestWindow(a: Analysis, seconds: number): { start: number; end: number } {
  const len = Math.min(seconds, a.duration); let best = 0, score = -1;
  for (const s of a.downbeats.length ? [0, ...a.downbeats] : a.energy.map((_, i) => i)) {
    if (s + len > a.duration + 0.01) break;
    let e = 0; for (let i = Math.floor(s); i < s + len; i++) e += a.energy[i] ?? 0;
    if (e > score + 0.01) { score = e; best = s; }
  }
  return { start: best, end: best + len };
}

/** Dónde se canta, según la pista de voz: tramos en segundos. */
export function voiceRanges(x: Float32Array, step = 0.05): [number, number][] {
  const n = Math.round(RATE * step), rms: number[] = [];
  for (let i = 0; i + n <= x.length; i += n) { let t = 0; for (let k = i; k < i + n; k++) t += x[k]! ** 2; rms.push(Math.sqrt(t / n)); }
  const loud = [...rms].sort((a, b) => a - b)[Math.floor(rms.length * 0.95)] ?? 0;
  if (loud < 1e-3) return [];
  const out: [number, number][] = [];
  rms.forEach((v, i) => { if (v < loud * 0.08) return; const l = out.at(-1), s = i * step; if (l && s - l[1] < 0.4) l[1] = s + step; else out.push([s, s + step]); });
  return out.filter(([a, b]) => b - a >= 0.2);
}

/** Cuánto hay que retrasar la pista de voz para que cuadre con la mezcla, y si de verdad es de esta canción. */
export function matchVoice(mix: Float32Array, voice: Float32Array): { offset: number; match: number } {
  const D = 8, rate = RATE / D, small = (x: Float32Array) => { const y = new Float32Array(Math.floor(x.length / D)); for (let i = 0; i < y.length; i++) { let s = 0; for (let k = 0; k < D; k++) s += x[i * D + k]!; y[i] = s / D; } return y; };
  const a = small(mix), v = small(voice), len = Math.min(v.length, Math.round(rate * 20)), reach = Math.round(rate * 1.5);
  let at = 0, best = -1; for (let s = 0; s + len <= v.length; s += Math.round(rate * 5)) { let e = 0; for (let i = s; i < s + len; i += 4) e += v[i]! ** 2; if (e > best) { best = e; at = s; } }
  let top = 0, lag = 0, ev = 0; for (let i = at; i < at + len; i++) ev += v[i]! ** 2;
  for (let l = -reach; l <= reach; l++) {
    let s = 0, ea = 0; for (let i = at; i < at + len; i++) { const m = a[i + l]; if (m === undefined) continue; s += v[i]! * m; ea += m * m; }
    const r = s / (Math.sqrt(ev * ea) || 1); if (r > top) { top = r; lag = l; }
  }
  return { offset: lag / rate, match: top };
}

/** Busca un trozo grabado dentro de la canción entera. `sure`: coincide en un único sitio, o es idéntico. */
export function locate(song: Float32Array, clip: Float32Array): { from: number; match: number; sure: boolean } | null {
  const D = 5, rate = RATE / D, small = (x: Float32Array) => { const y = new Float32Array(Math.floor(x.length / D)); for (let i = 0; i < y.length; i++) { let s = 0; for (let k = 0; k < D; k++) s += x[i * D + k]!; y[i] = s / D; } return y; };
  const a = small(song), b = small(clip), N = a.length, M = b.length; let eb = 0; for (const v of b) eb += v * v; if (M < rate * 2 || eb / M < 1e-7) return null;
  let n = 1; while (n < N + M) n <<= 1;
  const ar = new Float64Array(n), ai = new Float64Array(n), br = new Float64Array(n), bi = new Float64Array(n); ar.set(a); br.set(b); fft(ar, ai); fft(br, bi);
  // a · conj(b), y la inversa se hace conjugando a la entrada.
  for (let i = 0; i < n; i++) { const r = ar[i]! * br[i]! + ai[i]! * bi[i]!, m = ai[i]! * br[i]! - ar[i]! * bi[i]!; ar[i] = r; ai[i] = -m; } fft(ar, ai);
  const sum = new Float64Array(N + 1); for (let i = 0; i < N; i++) sum[i + 1] = sum[i]! + a[i]! ** 2;
  const first = -Math.round(rate * 5), last = N - Math.round(rate * 3), score = (l: number) => { const e = sum[Math.min(N, Math.max(0, l + M))]! - sum[Math.max(0, l)]!; return ar[l < 0 ? l + n : l]! / n / Math.sqrt(Math.max(e, sum[N]! * 0.02 * M / N) * eb); };
  let top = -1, at = 0; for (let l = first; l < last; l++) { const s = score(l); if (s > top) { top = s; at = l; } }
  let next = 0; for (let l = first; l < last; l++) if (Math.abs(l - at) > rate / 2) next = Math.max(next, score(l));
  return { from: at / rate, match: top, sure: top >= 0.9 || (top >= 0.12 && top >= next * 1.25) };
}

/** Volumen de la voz, `fps` valores por segundo. */
export function envelope(x: Float32Array, fps: number): number[] {
  const n = RATE / fps; return Array.from({ length: Math.floor(x.length / n) }, (_, i) => { let t = 0; const a = Math.floor(i * n), b = Math.floor((i + 1) * n); for (let k = a; k < b; k++) t += x[k]! ** 2; return Math.sqrt(t / (b - a)); });
}

/**
 * Lo abierta que suena la vocal, `fps` valores por segundo: en «a» y «o» la energía sube a la zona de 600-1400 Hz; en «i», «u», «m» o «p» se queda en los graves.
 * En canto fuerte y sostenido describe la boca mejor que el volumen (comprobado con una toma real).
 */
export function vowels(x: Float32Array, fps: number): number[] {
  const win = Float64Array.from({ length: SIZE }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / SIZE)), hz = RATE / SIZE, mid: number[] = [], low: number[] = [];
  for (let i = 0; i < Math.floor(x.length / (RATE / fps)); i++) {
    const c = Math.floor((i + 0.5) * RATE / fps) - SIZE / 2, re = new Float64Array(SIZE), im = new Float64Array(SIZE); for (let k = 0; k < SIZE; k++) re[k] = (x[c + k] ?? 0) * win[k]!;
    fft(re, im); const band = (a: number, b: number) => { let t = 0; for (let k = Math.ceil(a / hz); k * hz < b; k++) t += re[k]! ** 2 + im[k]! ** 2; return Math.sqrt(t); };
    mid.push(band(600, 1400)); low.push(band(150, 500));
  }
  const floor = 0.05 * Math.max(1e-9, ...mid, ...low); return mid.map((m, i) => m / (low[i]! + floor));
}

/**
 * Compara la apertura de la boca con la voz (`envelope` o `vowels`). Retraso positivo = la boca llega tarde.
 * Es una medida orientativa: detecta labios quietos o desplazados, no si cada sílaba tiene la forma correcta.
 */
export function compareLips(mouth: (number | null)[], voice: number[], fps: number, reach = 0.4): { score: number; lagMs: number; atZero: number } | null {
  const soft = (v: (number | null)[]) => v.map((x, i) => { const w = [v[i - 1], x, v[i + 1]].filter((y): y is number => typeof y === 'number'); return x === null || !w.length ? null : w.reduce((a, b) => a + b, 0) / w.length; });
  const m = soft(mouth), top = Math.max(...voice, 1e-9), v = voice.map((x) => Math.log1p(20 * x / top));
  if (m.filter((x) => x !== null).length < fps * 1.2) return null;
  const at = (lag: number) => {
    const p: [number, number][] = []; m.forEach((x, i) => { const y = v[i - lag]; if (x !== null && y !== undefined) p.push([x, y]); });
    const n = p.length; if (n < fps) return -1; const mx = p.reduce((s, q) => s + q[0], 0) / n, my = p.reduce((s, q) => s + q[1], 0) / n;
    let a = 0, b = 0, c = 0; for (const [x, y] of p) { a += (x - mx) * (y - my); b += (x - mx) ** 2; c += (y - my) ** 2; }
    return b < n * 1e-6 || !c ? 0 : a / Math.sqrt(b * c); // boca inmóvil = 0
  };
  const R = Math.round(reach * fps), all = Array.from({ length: 2 * R + 1 }, (_, i) => at(i - R)); let i = R; all.forEach((s, k) => { if (s > all[i]! + 1e-9) i = k; });
  const l = all[i - 1], r = all[i + 1], d = l !== undefined && r !== undefined ? l - 2 * all[i]! + r : 0;
  return { score: all[i]!, lagMs: Math.round((i - R + (d < 0 ? 0.5 * (l! - r!) / d : 0)) * 1000 / fps), atZero: all[R]! };
}
