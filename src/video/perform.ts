import { one, tx } from '../core/db.ts';
import { UserError } from '../core/errors.ts';
import type { Asset } from '../core/media.ts';
import type { Analysis } from './audio.ts';
import { faceOf, type Settings } from './engine.ts';
import { pickVideoModel } from './providers/registry.ts';
import type { Frame } from './providers/types.ts';
import { analysis, songById, sung, type Line, type Voice } from './song.ts';

export const MIN_PERFORM = 5, MAX_PERFORM = 120;
/** Cómo se mueve. El movimiento de cuerpo es una indicación al modelo: cuánto obedece depende de él y de cuánto cuerpo enseña la foto. */
export const MOVES = {
  soft: { label: 'Íntimo', en: 'Intimate performance: the singer sways gently with the music, breathes, closes the eyes on the long notes, one hand rising with the phrase.' },
  groove: { label: 'Con ritmo', en: 'Rhythmic performance: shoulders, chest and hips move on every beat, weight shifting from side to side, both hands gesturing with the lyrics.' },
  power: { label: 'Con fuerza', en: 'Powerful stage performance: big arm gestures, torso leaning into the strong notes, head moving with the drums, intense eyes.' },
} as const;
export type Move = keyof typeof MOVES;

/** El mejor tramo cantado: empieza y acaba con una frase, mucha voz y fuerza, sin silencios largos. */
export function pickWindow(a: Analysis, v: Voice, lines: Line[], seconds: number): { from: number; to: number } {
  const marks = lines.length ? lines.map((l) => ({ start: l.start, end: l.end })) : v.ranges.map(([start, end]) => ({ start, end }));
  let best: { from: number; to: number } | null = null, top = -1;
  for (const m of marks) {
    const from = Math.max(0, m.start - 0.25), limit = Math.min(a.duration, from + seconds);
    const last = marks.filter((x) => x.end <= limit && x.end > from + Math.min(seconds * 0.6, 8)).at(-1), to = last ? Math.min(limit, last.end + 0.3) : limit;
    if (to - from < MIN_PERFORM) continue;
    let e = 0, n = 0; for (let i = Math.floor(from); i < to; i++) { e += a.energy[i] ?? 0; n++; }
    const score = sung(v.ranges, from, to) + 0.6 * e / Math.max(1, n) + 0.3 * (to - from) / seconds;
    if (score > top) { top = score; best = { from, to }; }
  }
  if (!best || sung(v.ranges, best.from, best.to) < 0.3) throw new UserError('En esta canción no hay un tramo cantado de esa duración.');
  return best;
}
/** Tomas seguidas de como mucho `max` segundos, cortadas en las pausas entre frases. */
export function splitWindow(from: number, to: number, lines: Line[], max: number): number[] {
  const out = [from];
  while (to - out.at(-1)! > max) {
    const s = out.at(-1)!, gaps = lines.slice(1).map((l, i) => (lines[i]!.end + l.start) / 2).filter((t) => t > s + max * 0.45 && t < s + max && to - t > 2.5);
    out.push(gaps.at(-1) ?? s + Math.min(max, (to - s) / 2));
  }
  return [...out, to];
}

export interface PerformRequest { photoId: string; songId: string; seconds: number; fromMs?: number; format: Frame; move: Move; hd: boolean; lyrics: boolean; productionId?: string }
/** Crea un videoclip con una sola foto en el que solo hay que grabar el tramo elegido. A partir de ahí usa el motor de siempre. */
export async function createPerformance(artistId: string, q: PerformRequest) {
  const song = await songById(q.songId), artist = await one('SELECT status FROM artists WHERE id=$1', [artistId]);
  if (artist?.status !== 'active' || song.artist_id !== artistId) throw new UserError('Esa canción no es de este artista.', 409);
  const photo = await one<Asset>(`SELECT * FROM assets WHERE id=$1 AND artist_id=$2 AND mime='image/jpeg' AND review='approved'`, [q.photoId, artistId]);
  if (!photo) throw new UserError('Esa foto no es de este artista.');
  const face = await faceOf(photo); if (!face) throw new UserError('En esa foto no se ve bien el rostro. Usa una nítida, de frente y con la boca despejada.');
  if (face.w < 0.07) throw new UserError('El rostro sale demasiado pequeño para que se note cómo canta. Usa una foto más cercana.');
  if (!song.voice) throw new UserError('Prepara primero la voz de la canción.', 409);
  const { model } = pickVideoModel('lipsync'), a = await analysis(song.id), lines: Line[] = song.lyric_lines ?? [], v: Voice = song.voice;
  const w = q.fromMs === undefined ? pickWindow(a, v, lines, q.seconds) : { from: q.fromMs / 1000, to: Math.min(a.duration, q.fromMs / 1000 + q.seconds) };
  if (w.to - w.from < MIN_PERFORM || sung(v.ranges, w.from, w.to) < 0.15) throw new UserError('En ese momento de la canción nadie canta. Elige otro.');
  // Cuanto más larga es una toma, más se pierde el parecido: se corta cada 20 s como mucho, siempre entre frases.
  const at = splitWindow(w.from, w.to, lines, Math.min(20, (q.hd && model.hdSeconds ? model.hdSeconds : model.seconds)[0]! - 1)).map((t) => Math.round(t * 1000)), end = Math.round(a.duration * 1000), shot = face.h > 0.3 ? 'video_closeup' : 'video_medium';
  const settings: Settings = { pace: 'slow', sing: at.length - 1, animate: 0, director: 'template', look: 'none', lyrics: q.lyrics && lines.length > 0, title: false, hd: q.hd }, text = `${MOVES[q.move].en}${a.bpm ? ` The song is at ${Math.round(a.bpm)} BPM: the body follows that beat.` : ''}`;
  return tx(async (c) => {
    const clip = await one(`INSERT INTO videoclips(artist_id,song_id,title,concept,format,settings,status,production_id) VALUES($1,$2,$3,$4,$5,$6,'editing',$7) RETURNING *`, [artistId, song.id, `${song.title} · actuación`, text, q.format, { ...settings, window: { fromMs: at[0], toMs: at.at(-1) } }, q.productionId ?? null], c);
    const add = (from: number, to: number, mode: string) => to - from > 0 && c.query('INSERT INTO video_scenes(clip_id,start_ms,end_ms,mode,shot,description,motion,transition,image_asset_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)', [clip.id, from, to, mode, shot, text, mode === 'lipsync' ? 'still' : 'push_in', 'cut', photo.id]);
    await add(0, at[0]!, 'camera'); for (let i = 1; i < at.length; i++) await add(at[i - 1]!, at[i]!, 'lipsync'); await add(at.at(-1)!, end, 'camera');
    return { clipId: clip.id as string, fromMs: at[0]!, toMs: at.at(-1)!, takes: at.length - 1 };
  });
}
