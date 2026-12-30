import fsp from 'node:fs/promises';
import { UserError } from '../core/errors.ts';
import { mediaPath, type Asset } from '../core/media.ts';
import { faces, type Box } from '../visual/faces.ts';
import { cover, sizeOf, stills, type LyricStyle } from './compose.ts';
import type { Frame } from './providers/types.ts';
import { analysis, audioTask, type Voice } from './song.ts';

/** Versiones que salen de un mismo vídeo en el que el artista ya canta. `face`: alto del rostro respecto al vídeo final. */
export const CUTS = {
  full: { label: 'Entero', lyrics: 'karaoke', face: 0, zoom: [1, 1] },
  medium: { label: 'Medio cuerpo', lyrics: 'words', face: 0.15, zoom: [1.15, 1.5] },
  close: { label: 'Primer plano', lyrics: 'box', face: 0.2, zoom: [1.4, 1.9] },
} as const satisfies Record<string, { label: string; lyrics: LyricStyle; face: number; zoom: readonly [number, number] }>;
export type Cut = keyof typeof CUTS;
/** En estos vídeos la frase del principio va más arriba, y el pelo empieza justo debajo. */
export const HOOK_TOP = 0.073, HAIR = 0.135;

/** Recorte de cada versión (0 a 1). `head.y` es lo más alto que llega el rostro: así no se corta ni queda bajo el texto. */
export function cutFrame(w: number, h: number, ratio: number, head: Box | null, cut: Cut): Box {
  const base = cover(w, h, ratio, head), c = CUTS[cut]; if (cut === 'full' || !head) return base;
  const zoom = Math.max(c.zoom[0], Math.min(c.zoom[1], c.face / (head.h / base.h))), cw = base.w / zoom, ch = base.h / zoom, hair = head.y - head.h * 0.45, hold = (v: number, max: number) => Math.max(0, Math.min(max, v));
  return { x: hold(head.x + head.w / 2 - cw / 2, 1 - cw), y: hold(hair - HAIR * ch, 1 - ch), w: cw, h: ch };
}

/** Dónde está la cabeza a lo largo del vídeo. */
export async function headOf(a: Asset): Promise<Box | null> {
  const d = a.duration_ms! / 1000, files = await stills(a, [0.05, 0.2, 0.35, 0.5, 0.65, 0.8, 0.95].map((x) => x * d));
  try {
    const seen: Box[] = []; for (const file of files) { const f = (await faces.analyze({ file, width: a.width, height: a.height }))[0]; if (f) seen.push(f.box); }
    if (seen.length < 3) return null;
    const mid = (k: (b: Box) => number) => seen.map(k).sort((p, q) => p - q)[seen.length >> 1]!, w = mid((b) => b.w), h = mid((b) => b.h);
    return { x: mid((b) => b.x + b.w / 2) - w / 2, y: Math.min(...seen.map((b) => b.y)), w, h };
  } finally { for (const f of files) await fsp.rm(mediaPath(f), { force: true }); }
}

/** En qué segundo de la canción empieza el vídeo, escuchando su sonido. Vale la mezcla o solo la voz. */
export async function placeInSong(song: any, audio: Asset, voiceFile: string | undefined, video: Asset): Promise<number> {
  const find = (file: string) => audioTask<{ from: number; match: number; sure: boolean } | null>({ task: 'locate', file: mediaPath(file), clip: mediaPath(video.file) });
  const mix = await find(audio.file); if (mix?.sure) return mix.from;
  const v: Voice | null = song.voice, alone = mix && v && voiceFile ? await find(voiceFile) : null; if (alone?.sure) return alone.from + v!.offsetMs / 1000;
  throw new UserError(mix ? `En ese vídeo no se oye «${song.title}». Comprueba que sea esa canción o escribe en qué segundo empieza.` : 'Ese vídeo no tiene sonido. Escribe en qué segundo de la canción empieza.', 409);
}

export interface CutPlan { cut: Cut; from: number; to: number; at: number; crop: Box }
export async function planCuts(song: any, audio: Asset, voiceFile: string | undefined, video: Asset, format: Frame, cuts: Cut[], startAt?: number): Promise<{ plans: CutPlan[]; noFace: boolean }> {
  const { duration } = await analysis(song.id), start = startAt ?? await placeInSong(song, audio, voiceFile, video), from = Math.max(0, start), at = from - start, to = Math.min(duration, start + video.duration_ms! / 1000);
  if (to - from < 5) throw new UserError('El vídeo empieza demasiado cerca del final de la canción.', 409);
  const head = await headOf(video), { w, h } = sizeOf(format), use = head ? cuts : cuts.filter((c) => c === 'full');
  if (!use.length) throw new UserError('En ese vídeo no se ve bien el rostro. Solo se puede sacar la versión entera.', 409);
  return { noFace: !head, plans: use.map((cut) => ({ cut, from, to, at, crop: cutFrame(video.width!, video.height!, w / h, head, cut) })) };
}
