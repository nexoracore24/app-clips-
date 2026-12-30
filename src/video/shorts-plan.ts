import type { Box } from '../visual/faces.ts';
import type { Analysis } from './audio.ts';
import { energyAt, type Motion, type Pace } from './plan.ts';
import { sung, type Line } from './song.ts';

/** Tiempos en segundos de la canción, salvo los que acaban en Ms. */
export interface Still { id: string; framings: { zoom: number; /** Rostro tan grande que se nota la boca cerrada. */ mouth: boolean }[] }
/** Vídeo atado a un momento de la canción: la toma en la que canta esa frase. */
export interface Anchor { assetId: string; from: number; to: number; at: number }
/** Vídeo que vale para cualquier momento. */
export interface Loose { id: string; seconds: number }
export interface Shot { startMs: number; endMs: number; assetId: string; kind: 'image' | 'video'; atMs: number; motion: Motion; zoom: number; transition: 'cut' | 'flash'; /** Encuadre fijo dentro del vídeo, de 0 a 1. */ crop?: Box }
export interface Moment { from: number; to: number }
export interface Plan extends Moment { shots: Shot[] }
export interface Material { analysis: Analysis; lines: Line[]; ranges: [number, number][]; title: string; stills: Still[]; anchors: Anchor[]; loose: Loose[]; pace: Pace }

export const LENGTHS = { short: [8, 12], medium: [13, 20], long: [21, 30], minute: [45, 60], mix: [8, 30] } as const;
export type Length = keyof typeof LENGTHS;
/** Por encima de esto dos vídeos se consideran el mismo. */
export const TOO_ALIKE = 0.55;

const norm = (t: string) => t.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N} ]/gu, '').replace(/\s+/g, ' ').trim();
const overlap = (a: Moment, b: Moment) => Math.max(0, Math.min(a.to, b.to) - Math.max(a.from, b.from));
export function random(seed: number) { let s = seed >>> 0; return () => { s = s + 0x6d2b79f5 >>> 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

/** Todos los fragmentos que empiezan y acaban en el pulso sin partir una frase, con su nota. */
export function moments(m: Pick<Material, 'analysis' | 'lines' | 'ranges' | 'title' | 'anchors'>, [min, max]: readonly [number, number]): (Moment & { score: number })[] {
  const a = m.analysis, grid = a.beats.length ? a.beats : a.energy.map((_, i) => i), L = m.lines, times = new Map<string, number>();
  for (const l of L) times.set(norm(l.text), (times.get(norm(l.text)) ?? 0) + 1);
  // Sin letra colocada se usa dónde suena la voz.
  const busy: [number, number][] = L.length ? L.map((l) => [l.start, l.end]) : m.ranges, free = (t: number) => !busy.some(([s, e]) => t > s + 0.04 && t < e - 0.04);
  const starts = new Set<number>(), ends = new Set<number>();
  busy.forEach(([s, e], i) => {
    const before = busy[i - 1]?.[1] ?? 0, after = busy[i + 1]?.[0] ?? a.duration;
    starts.add(Math.max(before, grid.filter((b) => b <= s - 0.05 && b > s - 0.9).at(-1) ?? s - 0.25, 0));
    ends.add(Math.min(after, grid.find((b) => b >= e + 0.1 && b < e + 1) ?? e + 0.4, a.duration));
  });
  for (const d of a.downbeats) if (free(d)) { starts.add(d); ends.add(d); }
  for (const x of m.anchors) if (free(x.from)) starts.add(x.from); // empezar ya cantando a cámara engancha más
  if (!busy.length) { starts.add(0); ends.add(a.duration); }
  const title = norm(m.title), out: (Moment & { score: number })[] = [];
  for (const from of starts) if (free(from)) for (const to of ends) {
    const len = to - from; if (len < min - 0.01 || len > max + 0.01 || !free(to)) continue;
    const inside = L.filter((l) => l.start >= from - 0.05 && l.end <= to + 0.05), bars = a.energy.slice(Math.floor(from), Math.ceil(to));
    const chorus = inside.length ? inside.filter((l) => times.get(norm(l.text))! > 1).length / inside.length : 0;
    const sings = m.anchors.reduce((n, x) => n + overlap(x, { from, to }), 0) / len, voice = sung(m.ranges, from, Math.min(to, from + 1.5));
    out.push({ from, to, score: bars.reduce((x, y) => x + y, 0) / Math.max(1, bars.length) + 0.5 * chorus + (title.length > 3 && inside.some((l) => norm(l.text).includes(title)) ? 0.3 : 0) + Math.min(0.8, 1.5 * sings) + 0.35 * Math.max(voice, (a.energy[Math.floor(from)] ?? 0) > 0.75 ? 0.7 : 0) });
  }
  return out;
}

/** Cuánto se parecen dos vídeos: parte en la que se ve la misma imagen mientras suena lo mismo, sobre el más corto. */
export function alike(a: Plan, b: Plan): number {
  let same = 0; for (const x of a.shots) for (const y of b.shots) if (x.assetId === y.assetId && x.zoom === y.zoom) same += Math.max(0, Math.min(x.endMs, y.endMs) - Math.max(x.startMs, y.startMs));
  return same / 1000 / Math.min(a.to - a.from, b.to - b.from);
}

const WANT: Record<Pace, Record<'low' | 'medium' | 'high', number>> = { slow: { low: 4, medium: 3.4, high: 2.8 }, medium: { low: 3, medium: 2.4, high: 1.9 }, fast: { low: 2.2, medium: 1.7, high: 1.2 } };
const MOVES: Motion[] = ['push_in', 'pull_out', 'pan_left', 'pan_right', 'tilt_up', 'tilt_down'];
const MIN = 0.7;

/** Planos de un fragmento. Cada toma cantada va en su frase; el resto alterna imágenes, encuadres y movimientos. */
export function shoot(m: Material, w: Moment, rnd: () => number, used: Map<string, number> = new Map()): Shot[] {
  const a = m.analysis, beats = a.beats.filter((b) => b > w.from && b < w.to), out: Shot[] = [], shuffled = <T>(l: T[]) => l.map((x) => ({ x, r: rnd() })).sort((p, q) => p.r - q.r).map((p) => p.x);
  const fixed: Anchor[] = [];
  for (const x of shuffled(m.anchors)) {
    let from = Math.max(x.from, w.from), to = Math.min(x.to, w.to);
    // Dos tomas seguidas pueden pisarse unas centésimas al llevarlas a otra vuelta del estribillo.
    for (const f of fixed) if (overlap(f, { from, to }) < 0.2) { if (f.to > from && f.from < from) from = f.to; else if (f.from < to && f.to > to) to = f.from; }
    if (to - from >= 1 && !fixed.some((f) => overlap(f, { from, to }) > 0.001)) fixed.push({ assetId: x.assetId, from, to, at: x.at + from - x.from });
  }
  fixed.sort((x, y) => x.from - y.from);
  // Entre dos tomas, y al empezar y acabar, no quedan restos más cortos que un plano: se recorta la toma, que sigue cuadrada con su frase.
  let edge = w.from;
  for (const f of [...fixed]) {
    const gap = f.from - edge, shift = gap > 0.001 && gap < MIN ? MIN - gap : 0; f.from += shift; f.at += shift;
    const tail = w.to - f.to; if (tail > 0.001 && tail < MIN) f.to = w.to - MIN;
    if (f.to - f.from < MIN) fixed.splice(fixed.indexOf(f), 1); else edge = f.to;
  }
  type Look = { key: string; id: string; kind: 'image' | 'video'; zoom: number; at: number; seconds: number; mouth: boolean };
  const looks: Look[] = [...m.stills.flatMap((s) => s.framings.map(({ zoom, mouth }) => ({ key: `${s.id}:${zoom}`, id: s.id, kind: 'image' as const, zoom, at: 0, seconds: Infinity, mouth }))),
    ...m.loose.flatMap((v) => Array.from({ length: Math.max(1, Math.floor(v.seconds / 4)) }, (_, i) => ({ key: `${v.id}@${i}`, id: v.id, kind: 'video' as const, zoom: 1, at: i * 4, seconds: v.seconds - i * 4, mouth: false })))];
  const here = new Map<string, number>(); let turn = Math.floor(rnd() * MOVES.length);
  const fill = (from: number, to: number, next?: string) => {
    let at = from;
    while (to - at > 0.001) {
      const energy = energyAt(a, at, Math.min(to, at + 2)), voice = sung(m.ranges, at, Math.min(to, at + 2)) > 0.5, want = WANT[m.pace][energy], left = to - at;
      let end = to;
      if (left > want * 1.45) { const near = beats.filter((b) => b > at + Math.max(MIN, want * 0.6) && b < at + want * 1.45 && to - b >= MIN); end = near.length ? near.reduce((x, y) => Math.abs(y - at - want) < Math.abs(x - at - want) ? y : x) : at + Math.min(want, left - MIN); }
      const last = out.at(-1), cost = (l: Look) => 3 * (here.get(l.key) ?? 0) + 1.2 * [...here].reduce((n, [k, v]) => n + (k.startsWith(l.id) ? v : 0), 0) + 0.8 * (used.get(l.key) ?? 0) * (out.length ? 0.4 : 1)
        + (l.id === last?.assetId ? 6 : 0) + (l.id === next && to - end < 0.01 ? 4 : 0) + (voice && l.mouth ? 4.5 : 0) + (l.seconds < end - at ? 50 : 0) + rnd() * 1.5;
      const pick = looks.reduce<{ l: Look; c: number } | null>((b, l) => { const c = cost(l); return !b || c < b.c ? { l, c } : b; }, null)!.l;
      const louder = out.length > 0 && energy === 'high' && energyAt(a, at - 2, at - 0.05) !== 'high';
      out.push({ startMs: Math.round(at * 1000), endMs: Math.round(end * 1000), assetId: pick.id, kind: pick.kind, atMs: Math.round(pick.at * 1000), motion: MOVES[turn++ % MOVES.length]!, zoom: pick.zoom, transition: louder ? 'flash' : 'cut' });
      here.set(pick.key, (here.get(pick.key) ?? 0) + 1); at = end;
    }
  };
  let at = w.from;
  for (const f of fixed) {
    fill(at, f.from, f.assetId); at = f.to;
    out.push({ startMs: Math.round(f.from * 1000), endMs: Math.round(f.to * 1000), assetId: f.assetId, kind: 'video', atMs: Math.round(f.at * 1000), motion: 'still', zoom: 1, transition: 'cut' });
  }
  fill(at, w.to);
  return out;
}

/**
 * Hasta `count` vídeos distintos entre sí y de los que ya existen. Puede devolver menos:
 * cuando el material no da para otro sin repetirse, es mejor decirlo que llenar las redes de copias.
 */
export function planShorts(m: Material, q: { count: number; length: Length; seed: number; before?: Plan[]; only?: Moment; /** Cada vídeo usa una sola imagen, repartidas por igual. */ solo?: boolean }): Plan[] {
  const rnd = random(q.seed), made: Plan[] = [], before = q.before ?? [], used = new Map<string, number>();
  const note = (p: Plan) => p.shots.forEach((s, i) => { const k = s.kind === 'image' ? `${s.assetId}:${s.zoom}` : `${s.assetId}@${Math.floor(s.atMs / 4000)}`; used.set(k, (used.get(k) ?? 0) + (i ? 0.5 : 2)); });
  before.slice(0, 60).forEach(note);
  const cycle: Exclude<Length, 'mix'>[] = q.length === 'mix' ? ['medium', 'short', 'long', 'medium', 'short'] : [q.length], pools = new Map<Length, (Moment & { score: number })[]>();
  const pool = (l: Length) => { let p = pools.get(l); if (!p) pools.set(l, p = q.only ? [{ ...q.only, score: 1 }] : moments(m, LENGTHS[l])); return p; };
  for (let i = 0; made.length < q.count && i < q.count; i++) {
    const all = [...made, ...before], own = pool(cycle[i % cycle.length]!), list = own.length ? own : q.length === 'mix' ? pool('mix') : [];
    const ranked = list.map((w) => { const o = all.map((p) => overlap(p, w) / Math.min(w.to - w.from, p.to - p.from)); return { w, v: w.score - 0.9 * Math.max(0, ...o) - 0.3 * Math.min(4, o.filter((x) => x > 0.5).length) + rnd() * 0.05 }; }).sort((x, y) => y.v - x.v).slice(0, 25);
    let found: Plan | null = null;
    const uses = (id: string) => all.filter((p) => p.shots.every((s) => s.assetId === id)).length;
    const sets = q.solo ? m.stills.map((s) => ({ s, n: uses(s.id) })).sort((a, b) => a.n - b.n).map(({ s }) => ({ ...m, stills: [s], anchors: [], loose: [] })) : [m];
    search: for (const set of sets) for (const { w } of ranked) for (let k = 0; k < 8; k++) {
      const p = { from: w.from, to: w.to, shots: shoot(set, w, rnd, used) }; if (all.every((o) => alike(p, o) <= TOO_ALIKE)) { found = p; break search; }
    }
    if (!found) break;
    made.push(found); note(found);
  }
  return made;
}

/**
 * Un estribillo que se repite permite usar la misma toma cantada en cada vuelta, siempre que las palabras caigan igual.
 * Devuelve cuánto hay que desplazarse para encontrar la misma frase. Quien llama comprueba después la voz.
 */
export function repeats(lines: Line[], from: number, to: number): number[] {
  const words = lines.flatMap((l) => l.words).filter((w) => w.text.trim()), here = words.filter((w) => w.end > from + 0.1 && w.start < to - 0.1);
  if (here.length < 3) return [];
  const first = words.indexOf(here[0]!), out: number[] = [];
  for (let i = 0; i + here.length <= words.length; i++) {
    if (Math.abs(i - first) < here.length) continue;
    const there = words.slice(i, i + here.length); if (!there.every((w, k) => norm(w.text) === norm(here[k]!.text))) continue;
    const d = there.map((w, k) => w.start - here[k]!.start).sort((a, b) => a - b), mid = d[Math.floor(d.length / 2)]!;
    if (d.every((x) => Math.abs(x - mid) <= 0.12)) out.push(mid);
  }
  return out;
}
