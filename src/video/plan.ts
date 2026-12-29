import { z } from 'zod';
import { llm } from '../artists/ai.ts';
import { findShot } from '../visual/catalog.ts';
import type { Traits } from '../visual/identity.ts';
import { nearest, type Analysis } from './audio.ts';
import { sung, type Line } from './song.ts';

export const MOTIONS = {
  push_in: { label: 'Acercarse', en: 'slow, smooth push in towards the subject' },
  pull_out: { label: 'Alejarse', en: 'slow, smooth pull back that reveals the location' },
  pan_left: { label: 'Hacia la izquierda', en: 'smooth lateral tracking to the left' },
  pan_right: { label: 'Hacia la derecha', en: 'smooth lateral tracking to the right' },
  tilt_up: { label: 'Hacia arriba', en: 'slow crane up' },
  tilt_down: { label: 'Hacia abajo', en: 'slow crane down' },
  still: { label: 'Casi quieta', en: 'almost static camera with a hint of handheld' },
} as const;
export type Motion = keyof typeof MOTIONS;
export type Mode = 'camera' | 'animate' | 'lipsync' | 'footage';
export type Pace = 'slow' | 'medium' | 'fast';
export const VIDEO_SHOTS = ['scene_empty', 'scene_artist', 'video_closeup', 'video_medium', 'video_wide'] as const;
/** Planos en los que la boca se ve lo bastante grande. */
export const SINGABLE = ['video_closeup', 'video_medium'];
export const MAX_LOOKS = 10;
export interface SceneDraft { start_ms: number; end_ms: number; mode: Mode; shot: string; description: string; motion: Motion; transition: 'cut' | 'fade' | 'flash'; image_asset_id: string | null }
export interface KitImage { id: string; shot: string | null; title: string; scene: string; face: boolean; ready: boolean }

const LENGTH: Record<Pace, Record<'low' | 'medium' | 'high', number>> = { slow: { low: 8, medium: 6.5, high: 5 }, medium: { low: 7, medium: 5, high: 3.5 }, fast: { low: 5, medium: 3.2, high: 2 } };

/** Cortes de toda la canción: caen en el pulso, respetan los cambios de intensidad y las entradas de la voz y evitan partir una palabra. */
export function cuts(a: Analysis, pace: Pace, lines: Line[] = [], ranges: [number, number][] = []): number[] {
  const grid = a.downbeats.length > 4 ? a.downbeats : a.beats, words = lines.flatMap((l) => l.words), out = [0], end = a.duration;
  const inWord = (t: number) => words.some((w) => t > w.start + 0.05 && t < w.end - 0.05);
  // Cuando la voz entra tras un silencio se corta justo antes: el plano cantado empieza con la frase.
  const entries = ranges.filter(([s], i) => s - (ranges[i - 1]?.[1] ?? 0) > 1.5).map(([s]) => a.beats.filter((b) => b <= s && b > s - 1).at(-1) ?? s);
  const parts = a.sections.flatMap((s) => { const at = [s.start, ...entries.filter((e) => e > s.start + 1.5 && e < s.end - 1.5), s.end]; return at.slice(1).map((e, i) => ({ energy: s.energy, start: at[i]!, end: e })); });
  for (const s of parts) {
    const want = LENGTH[pace][s.energy];
    for (;;) {
      const from = out.at(-1)!, left = s.end - from;
      if (left < want * 1.5) break;
      const near = [...grid, ...(want < 4 ? a.beats : [])].filter((t) => t > from + want * 0.6 && t < Math.min(from + want * 1.5, s.end - want * 0.5));
      const cost = (t: number) => Math.abs(t - from - want) + (inWord(t) ? want * 0.5 : 0);
      out.push(near.length ? near.reduce((x, y) => cost(y) < cost(x) ? y : x) : from + want);
    }
    if (s.end < end - 1 && s.end - out.at(-1)! > 1) out.push(s.end);
  }
  if (end - out.at(-1)! < 1 && out.length > 1) out.pop();
  return [...out, end];
}
export const energyAt = (a: Analysis, start: number, end: number) => a.sections.find((s) => (start + end) / 2 < s.end)?.energy ?? 'medium';

export interface PlanInput { analysis: Analysis; pace: Pace; lines: Line[]; ranges: [number, number][]; images: KitImage[]; concept: string; sing: number; animate: number }

/** Guion sin IA: planos según la intensidad, artista cantando donde se canta y sin repetir imagen seguida. */
export function template(p: PlanInput): SceneDraft[] {
  const at = cuts(p.analysis, p.pace, p.lines, p.ranges), S = at.slice(0, -1).map((s, i) => ({ start: s, end: at[i + 1]!, energy: energyAt(p.analysis, s, at[i + 1]!) }));
  const singing = new Set(p.sing ? spread(S.map((s, i) => ({ i, v: sung(p.ranges, s.start, s.end) })).filter((x) => x.v >= 0.5), p.sing) : []);
  const animated = new Set(p.animate ? spread(S.map((s, i) => ({ i, v: s.energy === 'high' ? 1 : s.energy === 'medium' ? 0.7 : 0.5 })).filter((x) => !singing.has(x.i) && S[x.i]!.end - S[x.i]!.start <= 8), p.animate) : []);
  const cycle = { low: ['scene_empty', 'video_wide', 'scene_artist'], medium: ['video_wide', 'scene_artist', 'video_medium'], high: ['video_medium', 'video_wide', 'scene_artist'] }, moves: Motion[] = ['push_in', 'pan_right', 'pull_out', 'pan_left', 'tilt_up'];
  let last: string | null = null, turn = 0;
  return S.map((s, i) => {
    const mode: Mode = singing.has(i) ? 'lipsync' : animated.has(i) ? 'animate' : 'camera';
    const shot = mode === 'lipsync' ? SINGABLE[turn++ % 2]! : i === 0 ? 'scene_empty' : cycle[s.energy][i % 3]!;
    const options = p.images.filter((x) => x.shot === shot && x.ready), image = options.find((x, k) => x.id !== last && k >= i % options.length) ?? options.find((x) => x.id !== last) ?? options[0]; last = image?.id ?? null;
    const change = i > 0 && energyAt(p.analysis, S[i - 1]!.start, S[i - 1]!.end) !== s.energy;
    return { ...ms(s), mode, shot, description: p.concept, motion: mode === 'lipsync' ? 'still' : moves[i % moves.length]!, transition: i === 0 ? 'fade' : change && s.energy === 'high' ? 'flash' : 'cut', image_asset_id: image?.id ?? null };
  });
}
const ms = (s: { start: number; end: number }) => ({ start_ms: Math.round(s.start * 1000), end_ms: Math.round(s.end * 1000) });
/** Elige n repartidos por la canción; dentro de cada parte, el de más valor. */
function spread(list: { i: number; v: number }[], n: number): number[] {
  if (list.length <= n) return list.map((x) => x.i);
  return Array.from({ length: n }, (_, k) => list.slice(Math.floor(k * list.length / n), Math.floor((k + 1) * list.length / n)).reduce((a, b) => b.v > a.v ? b : a).i);
}

const Plan = z.object({
  concept: z.string(),
  looks: z.array(z.object({ key: z.string(), shot: z.enum(VIDEO_SHOTS), brief: z.string() })),
  scenes: z.array(z.object({ index: z.number().int(), image: z.string(), mode: z.enum(['camera', 'animate', 'lipsync']), motion: z.enum(Object.keys(MOTIONS) as [Motion, ...Motion[]]), transition: z.enum(['cut', 'fade', 'flash']) })),
});
export async function direct(p: PlanInput & { artist: string; traits: Traits | null; song: { title: string; notes: string } }): Promise<{ concept: string; scenes: SceneDraft[] }> {
  const base = template(p), known = new Map(p.images.filter((x) => x.ready).map((x) => [x.id, x]));
  const slots = base.map((s, index) => ({ index, desde: s.start_ms / 1000, hasta: s.end_ms / 1000, intensidad: energyAt(p.analysis, s.start_ms / 1000, s.end_ms / 1000), se_canta_pct: Math.round(100 * sung(p.ranges, s.start_ms / 1000, s.end_ms / 1000)),
    letra: p.lines.filter((l) => l.start < s.end_ms / 1000 && l.end > s.start_ms / 1000).map((l) => l.text).join(' / ') }));
  const r = await llm.ask(Plan, `Diriges el videoclip de un artista musical virtual. Los cortes ya están puestos sobre el ritmo: decide qué se ve en cada escena.
Cuenta una historia visual sencilla ligada a la letra, con pocos lugares que se repiten y evolucionan. Alterna tamaños de plano y no pongas la misma imagen en dos escenas seguidas.
Cada escena usa una imagen existente (su id) o una nueva: decláralas en looks, como mucho ${MAX_LOOKS}, y reutilízalas. brief describe en una o dos frases lugar, luz, acción y encuadre; no describas el rostro ni inventes otro vestuario salvo que la historia lo pida.
mode: "lipsync" = el artista canta a cámara. Solo en escenas con se_canta_pct de 50 o más y con planos ${SINGABLE.join(' o ')}; como mucho ${p.sing}, en las frases más importantes. "animate" = la imagen cobra vida sin cantar, solo en escenas de 8 s o menos; como mucho ${p.animate}. El resto "camera".
transition: "cut" casi siempre; "fade" al empezar o en un cambio de lugar; "flash" solo en un golpe fuerte.
Devuelve todas las escenas, con su index.`,
    [{ type: 'text', text: JSON.stringify({ artista: p.artist, estilo: p.traits?.style, vestuario: p.traits?.wardrobe, evitar: p.traits?.avoid, cancion: p.song, idea_del_usuario: p.concept, imagenes: [...known.values()].map(({ id, shot, scene, title }) => ({ id, shot, scene: scene || title })), escenas: slots }) }], 'high');
  // Lo que decide la IA se comprueba: los límites de gasto y de canto no dependen de que obedezca.
  const looks = new Map(r.looks.slice(0, MAX_LOOKS).map((l) => [l.key, l])); let sing = 0, animate = 0;
  return { concept: r.concept, scenes: base.map((s, i) => {
    const x = r.scenes.find((y) => y.index === i), old = x && known.get(x.image), look = x && looks.get(x.image);
    if (!x || (!old && !look)) return { ...s, mode: 'camera' };
    const shot = old ? old.shot ?? s.shot : look!.shot; let mode: Mode = x.mode;
    if (mode === 'lipsync' && (slots[i]!.se_canta_pct < 50 || !SINGABLE.includes(shot) || (old && !old.face) || ++sing > p.sing)) mode = 'camera';
    if (mode === 'animate' && (s.end_ms - s.start_ms > 8000 || ++animate > p.animate)) mode = 'camera';
    return { ...s, mode, shot, description: old ? old.scene : look!.brief, motion: x.motion, transition: x.transition, image_asset_id: old?.id ?? null };
  }) };
}

/** Instrucción de animación. Fuera del canto la boca va cerrada: unos labios moviéndose sin voz romperían la sincronía. */
export function videoPrompt(p: { shot: string; motion: Motion; description: string; mode: Mode; feedback: string[] }): string {
  if (p.mode === 'lipsync') return ['The singer performs the song to the camera with real emotion. Natural head and shoulder movement following the phrase, hands gesturing expressively when visible. Keep exactly the same face, hair, clothes and location. The mouth stays fully visible, never covered. Steady camera, one continuous take.',
    p.description && `Scene: ${p.description}`, ...p.feedback.map((f) => `Correction: ${f}`), 'No text, captions, logos or watermarks.'].filter(Boolean).join('\n').slice(0, 2000);
  const person = findShot(p.shot)?.person ?? true;
  return [`Music video shot. Camera: ${MOTIONS[p.motion].en}. One continuous take, no cuts.`,
    person ? 'Animate the person in the first frame with natural, subtle performance: breathing, blinking, hair and clothes moving. Keep exactly the same face, hair, body, clothes and location. Mouth closed the whole time: not singing, not speaking.' : 'Bring the location to life with light, air and atmosphere. No people appear.',
    p.description && `Scene: ${p.description}`, ...p.feedback.map((f) => `Correction: ${f}`), 'Cinematic, realistic motion. No text, captions, logos or watermarks.'].filter(Boolean).join('\n');
}
export const snap = (a: Analysis, t: number) => nearest(a.beats, t, 0.35);
