import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { Readable } from 'node:stream';
import { config } from '../core/config.ts';
import { db, one, rows, tx } from '../core/db.ts';
import { UserError } from '../core/errors.ts';
import { ingest, mediaPath, type Asset } from '../core/media.ts';
import { notify } from '../core/notify.ts';
import { paidCall } from '../core/paid.ts';
import { enqueue, type Handler } from '../core/queue.ts';
import { findShot } from '../visual/catalog.ts';
import { checkIdentity, faces, type Box } from '../visual/faces.ts';
import { activeIdentity } from '../visual/identity.ts';
import { createCollection, MAX_BATCH } from '../visual/studio.ts';
import { bestWindow, compareLips } from './audio.ts';
import { compose, frame, sizeOf, sliceAudio, sliceVideo, startFrame, stills, subtitles, type Look, type Segment } from './compose.ts';
import { direct, MAX_LOOKS, snap, template, videoPrompt, VIDEO_SHOTS, type KitImage, type Mode, type Motion, type Pace, type SceneDraft } from './plan.ts';
import { pickVideoModel } from './providers/registry.ts';
import type { Frame } from './providers/types.ts';
import { analysis, audioTask, songAudio, songById, sung, type Line, type Voice } from './song.ts';

export interface Settings { pace: Pace; sing: number; animate: number; director: 'ai' | 'template'; look: Look; lyrics: boolean; title: boolean; hd: boolean }
interface Scene { id: string; clip_id: string; start_ms: number; end_ms: number; mode: Mode; shot: string; description: string; motion: Motion; transition: 'cut' | 'fade' | 'flash'; image_asset_id: string | null; image_generation_id: string | null; footage_asset_id: string | null; footage_offset_ms: number; overlay: string; look: Look | null; image_status?: string | null }
interface TakeSpec { startMs: number; endMs: number; leadMs: number; hd: boolean; feedback: string[]; imageId: string | null; videoId: string | null; videoOffsetMs: number; prompt: string }
interface Take { id: string; scene_id: string | null; artist_id: string; mode: Mode; spec: TakeSpec; provider: string; model: string; seconds: number; status: string; asset_id: string | null; offset_ms: number; duration_ms: number | null; calls: number; state: any }

const busy = ['queued', 'generating'];
/** Margen de voz antes y después de cada toma: permite corregir desfases y retocar cortes sin volver a pagar. */
const HANDLE = 400, PAD = 450;
const POLL_MS = 8000, GIVE_UP_MS = 40 * 60_000, SLOW_MS = 120 * 60_000, LIP_FPS = 25;

export async function clipById(id: string) { const c = await one('SELECT * FROM videoclips WHERE id=$1', [id]); if (!c) throw new UserError('Videoclip no encontrado', 404); return c; }
const scenesOf = (clipId: string, c?: import('pg').PoolClient) => rows<Scene>(`SELECT s.*, g.status AS image_status FROM video_scenes s LEFT JOIN image_generations g ON g.id=s.image_generation_id WHERE s.clip_id=$1 ORDER BY s.start_ms`, [clipId], c);
const takesOf = (clipId: string) => rows<Take>(`SELECT t.*, a.duration_ms FROM video_takes t JOIN video_scenes s ON s.id=t.scene_id LEFT JOIN assets a ON a.id=t.asset_id WHERE s.clip_id=$1 ORDER BY t.updated_at DESC`, [clipId]);
const touch = (id: string) => db().query('UPDATE videoclips SET updated_at=now() WHERE id=$1', [id]);
function editable(c: any) { if (c.status === 'preparing') throw new UserError('El guion se está preparando. Espera a que termine.', 409); }

// ---------- Guion

export async function createClip(artistId: string, q: { productionId?: string; songId: string; title?: string; concept?: string; format: Frame; settings: Settings }) {
  const artist = await one('SELECT * FROM artists WHERE id=$1', [artistId]);
  if (!artist || artist.status !== 'active') throw new UserError('Elige un artista activo.', 409);
  const song = await songById(q.songId);
  if (song.artist_id !== artistId) throw new UserError('Esa canción no es de este artista.');
  await songAudio(song); await ready(song, q.settings);
  return tx(async (c) => {
    const clip = await one('INSERT INTO videoclips(artist_id,song_id,title,concept,format,settings,production_id) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *', [artistId, song.id, q.title || song.title, q.concept ?? '', q.format, q.settings, q.productionId ?? null], c);
    await enqueue('storyboard', { clipId: clip.id }, { dedupeKey: `storyboard:${clip.id}`, maxAttempts: 3 }, c);
    return clip;
  });
}
async function ready(song: any, s: Settings) {
  if (s.sing && !song.voice) throw new UserError('Para que cante a cámara, prepara primero la voz y la letra de la canción: así se sabe exactamente dónde se canta.', 409);
}
export async function replan(clipId: string, settings?: Partial<Settings>) {
  const clip = await clipById(clipId); editable(clip);
  const next = { ...clip.settings, ...settings }; await ready(await songById(clip.song_id), next);
  await db().query(`UPDATE videoclips SET status='preparing', error_message=NULL, settings=$2, updated_at=now() WHERE id=$1`, [clipId, next]);
  await enqueue('storyboard', { clipId }, { dedupeKey: `storyboard:${clipId}`, maxAttempts: 3 });
}

export async function kitImages(artistId: string, format: Frame): Promise<KitImage[]> {
  return (await rows(`SELECT a.id, a.shot, a.title, a.format, a.face, a.video_ready, a.width, a.height, g.spec FROM assets a LEFT JOIN image_generations g ON g.id=a.generation_id
    WHERE a.artist_id=$1 AND a.mime='image/jpeg' AND a.review='approved' AND a.derived_from IS NULL AND a.kind<>'logo' AND least(a.width,a.height)>=600 ORDER BY a.video_ready DESC, a.created_at DESC LIMIT 200`, [artistId]))
    .map((a) => ({ id: a.id, shot: a.shot, title: a.title, scene: a.spec?.brief ?? '', face: !!a.face?.box, ready: a.video_ready && a.format === format }));
}

export const storyboardHandler: Handler = {
  async run(job) {
    const clip = await one(`SELECT * FROM videoclips WHERE id=$1 AND status='preparing'`, [job.payload.clipId]); if (!clip) return;
    const s: Settings = clip.settings, a = await analysis(clip.song_id), song = await songById(clip.song_id), artist = await one('SELECT * FROM artists WHERE id=$1', [clip.artist_id]);
    const input = { analysis: a, pace: s.pace, lines: (song.lyric_lines ?? []) as Line[], ranges: (song.voice as Voice | null)?.ranges ?? [], images: await kitImages(clip.artist_id, clip.format), concept: clip.concept, sing: s.sing, animate: s.animate };
    let scenes: SceneDraft[], concept = clip.concept;
    if (s.director === 'ai') ({ scenes, concept } = await direct({ ...input, artist: artist.name, traits: (await activeIdentity(clip.artist_id))?.traits ?? null, song: { title: song.title, notes: song.notes } }));
    else scenes = template(input);
    await tx(async (c) => {
      await c.query('DELETE FROM video_scenes WHERE clip_id=$1', [clip.id]);
      for (const x of scenes) await c.query('INSERT INTO video_scenes(clip_id,start_ms,end_ms,mode,shot,description,motion,transition,image_asset_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)', [clip.id, x.start_ms, x.end_ms, x.mode, x.shot, x.description, x.motion, x.transition, x.image_asset_id]);
      await c.query(`UPDATE videoclips SET status='editing', concept=$2, updated_at=now() WHERE id=$1`, [clip.id, concept]);
    });
    await notify('info', `Guion listo: ${clip.title}`, `${scenes.length} escenas. Revísalo antes de generar nada.`);
  },
  async onDead(job, e) {
    await db().query(`UPDATE videoclips SET status='failed', error_message=$2 WHERE id=$1`, [job.payload.clipId, e.message.slice(0, 500)]);
    await notify('error', 'No se pudo preparar el guion', e.message.slice(0, 300));
  },
};

// ---------- Qué se ve en cada escena

/** Segundo de la toma que corresponde al principio de la escena, o null si la toma no la cubre. */
export function takeStart(t: Pick<Take, 'mode' | 'spec' | 'offset_ms' | 'duration_ms'>, s: Pick<Scene, 'start_ms' | 'end_ms' | 'mode'>): number | null {
  if (t.mode !== s.mode || !t.duration_ms) return null;
  const from = t.mode === 'lipsync' ? s.start_ms - (t.spec.startMs - t.spec.leadMs) + t.offset_ms : 0, pad = t.mode === 'lipsync' ? PAD : 60;
  return from < (t.mode === 'lipsync' ? -PAD : 0) || from + s.end_ms - s.start_ms > t.duration_ms + pad ? null : from / 1000;
}
const chosenTake = (s: Scene, takes: Take[]) => takes.find((t) => t.scene_id === s.id && t.status === 'approved' && takeStart(t, s) !== null);
function missing(s: Scene, takes: Take[]): 'image' | 'image_open' | 'take' | 'take_open' | 'footage' | null {
  if (s.mode === 'footage') return s.footage_asset_id ? null : 'footage';
  if ((s.mode === 'animate' || s.mode === 'lipsync') && chosenTake(s, takes)) return null;
  if (!s.image_asset_id && !(s.mode === 'lipsync' && s.footage_asset_id)) return s.image_generation_id && !['rejected', 'failed', 'canceled'].includes(s.image_status ?? '') ? 'image_open' : 'image';
  if (s.mode === 'camera') return null;
  return takes.some((t) => t.scene_id === s.id && t.mode === s.mode && [...busy, 'review'].includes(t.status)) ? 'take_open' : 'take';
}
const lookKey = (s: Scene) => `${s.shot}\n${s.description}`;

export async function detail(id: string) {
  const clip = await clipById(id), song = await songById(clip.song_id), [scenes, takes, renders, images] = await Promise.all([scenesOf(id), takesOf(id),
    rows('SELECT r.*, a.width, a.height, a.duration_ms FROM video_renders r LEFT JOIN assets a ON a.id=r.asset_id WHERE r.clip_id=$1 ORDER BY r.created_at DESC LIMIT 20', [id]), kitImages(clip.artist_id, clip.format)]);
  const a = song.analysis, voice: Voice | null = song.voice, lines: Line[] = song.lyric_lines ?? [], tasks = scenes.map((s) => ({ s, m: missing(s, takes) }));
  const toTake = tasks.filter((x) => x.m === 'take'), plans = toTake.flatMap((x) => { try { return [plan(x.s, clip, a?.duration * 1000)]; } catch { return []; } }), seconds = plans.reduce((n, x) => n + x.seconds, 0);
  return { clip, song: { id: song.id, title: song.title, bpm: a?.bpm ?? null, duration: a?.duration ?? null, energy: a?.energy ?? [], voice: !!voice, synced: lines.length > 0 }, images,
    scenes: tasks.map(({ s, m }) => ({ ...s, missing: m, sung: voice ? sung(voice.ranges, s.start_ms / 1000, s.end_ms / 1000) : null, lyric: lines.filter((l) => l.start * 1000 < s.end_ms - 100 && l.end * 1000 > s.start_ms + 100).map((l) => l.text).join(' / '),
      takes: takes.filter((t) => t.scene_id === s.id).map(({ state: _s, ...t }) => ({ ...t, inUse: chosenTake(s, takes)?.id === t.id, covers: takeStart(t, s) !== null })) })),
    todo: { images: new Set(tasks.filter((x) => x.m === 'image').map((x) => lookKey(x.s))).size, takes: toTake.length, seconds, usd: sumUsd(plans.map((x) => x.usd)), open: tasks.filter((x) => x.m?.endsWith('_open')).length, footage: tasks.filter((x) => x.m === 'footage').length },
    teaser: a ? bestWindow(a, 30) : null, renders };
}
export const listClips = (artistId: string) => rows(`SELECT c.*, s.title AS song, (SELECT count(*) FROM video_scenes WHERE clip_id=c.id)::int AS scenes,
    coalesce((SELECT r.asset_id FROM video_renders r WHERE r.clip_id=c.id AND r.asset_id IS NOT NULL ORDER BY (r.status='approved') DESC, r.created_at DESC LIMIT 1), (SELECT image_asset_id FROM video_scenes WHERE clip_id=c.id AND image_asset_id IS NOT NULL ORDER BY start_ms LIMIT 1)) AS thumb_id
  FROM videoclips c JOIN songs s ON s.id=c.song_id WHERE c.artist_id=$1 ORDER BY c.created_at DESC`, [artistId]);

// ---------- Edición

async function sceneById(id: string, c?: import('pg').PoolClient) { const s = await one<Scene>('SELECT * FROM video_scenes WHERE id=$1', [id], c); if (!s) throw new UserError('Escena no encontrada', 404); return s; }
export async function faceOf(a: Asset): Promise<Box | null> {
  if (a.face) return a.face.box ?? null;
  try { const box = (await faces.analyze(a))[0]?.box ?? null; await db().query('UPDATE assets SET face=$2 WHERE id=$1', [a.id, { box }]); return box; } catch { return null; }
}
export interface ScenePatch { mode?: Mode; shot?: string; description?: string; motion?: Motion; transition?: Scene['transition']; image_asset_id?: string | null; footage_asset_id?: string | null; footage_offset_ms?: number; end_ms?: number; overlay?: string; look?: Look | null }
export async function editScene(id: string, b: ScenePatch) {
  const s = await sceneById(id), clip = await clipById(s.clip_id); editable(clip);
  if (b.image_asset_id) {
    const a = await one<Asset>(`SELECT * FROM assets WHERE id=$1 AND artist_id=$2 AND mime='image/jpeg' AND review='approved'`, [b.image_asset_id, clip.artist_id]);
    if (!a) throw new UserError('Esa imagen no es de este artista o no está aprobada.');
    await faceOf(a); if (a.shot && VIDEO_SHOTS.includes(a.shot as any)) b.shot ??= a.shot;
  }
  if (b.footage_asset_id && !(await one(`SELECT 1 FROM assets WHERE id=$1 AND artist_id=$2 AND kind='video' AND review='approved'`, [b.footage_asset_id, clip.artist_id]))) throw new UserError('Ese vídeo no es de este artista.');
  const n = { ...s, ...Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)) } as Scene;
  const newLook = b.shot !== undefined && b.shot !== s.shot || b.description !== undefined && b.description !== s.description;
  // Al describir otro plano, la imagen anterior deja de servir, salvo que se elija una a la vez.
  if (b.image_asset_id === undefined && newLook) n.image_asset_id = null;
  if (b.image_asset_id !== undefined || newLook) n.image_generation_id = null;
  await tx(async (c) => {
    if (b.end_ms !== undefined && b.end_ms !== s.end_ms) {
      const next = await one<Scene>('SELECT * FROM video_scenes WHERE clip_id=$1 AND start_ms=$2 FOR UPDATE', [s.clip_id, s.end_ms], c);
      if (!next) throw new UserError('La última escena termina con la canción.');
      const a = (await songById(clip.song_id)).analysis; n.end_ms = Math.round(snap(a, b.end_ms / 1000) * 1000);
      if (n.end_ms - s.start_ms < 700 || next.end_ms - n.end_ms < 700) throw new UserError('Una escena no puede durar menos de 0,7 segundos.');
      await c.query('UPDATE video_scenes SET start_ms=$2 WHERE id=$1', [next.id, n.end_ms]);
    }
    if (n.mode === 'footage' && n.footage_asset_id) {
      const { duration_ms } = await one('SELECT duration_ms FROM assets WHERE id=$1', [n.footage_asset_id], c);
      if (n.footage_offset_ms + n.end_ms - n.start_ms > duration_ms + 60) throw new UserError('Ese vídeo es más corto que la escena desde el punto elegido.');
    }
    await c.query('UPDATE video_scenes SET end_ms=$2,mode=$3,shot=$4,description=$5,motion=$6,transition=$7,image_asset_id=$8,image_generation_id=$9,footage_asset_id=$10,footage_offset_ms=$11,overlay=$12,look=$13 WHERE id=$1',
      [id, n.end_ms, n.mode, n.shot, n.description, n.motion, n.transition, n.image_asset_id, n.image_generation_id, n.footage_asset_id, n.footage_offset_ms, n.overlay, n.look]);
  });
  await touch(s.clip_id);
}
export async function splitScene(id: string) {
  const s = await sceneById(id), clip = await clipById(s.clip_id); editable(clip);
  const at = Math.round(snap((await songById(clip.song_id)).analysis, (s.start_ms + s.end_ms) / 2000) * 1000);
  if (at - s.start_ms < 700 || s.end_ms - at < 700) throw new UserError('Esta escena es demasiado corta para dividirla.');
  await tx(async (c) => {
    await c.query('UPDATE video_scenes SET end_ms=$2 WHERE id=$1', [id, at]);
    await c.query(`INSERT INTO video_scenes(clip_id,start_ms,end_ms,mode,shot,description,motion,image_asset_id,image_generation_id,footage_asset_id,footage_offset_ms,look) SELECT clip_id,$2,$3,mode,shot,description,motion,image_asset_id,image_generation_id,footage_asset_id,footage_offset_ms+$2-start_ms,look FROM video_scenes WHERE id=$1`, [id, at, s.end_ms]);
  });
  await touch(s.clip_id);
}
export async function mergeScene(id: string) {
  const s = await sceneById(id); editable(await clipById(s.clip_id));
  await tx(async (c) => {
    const next = await one<Scene>('DELETE FROM video_scenes WHERE clip_id=$1 AND start_ms=$2 RETURNING *', [s.clip_id, s.end_ms], c);
    if (!next) throw new UserError('Es la última escena.');
    await c.query('UPDATE video_scenes SET end_ms=$2 WHERE id=$1', [id, next.end_ms]);
  });
  await touch(s.clip_id);
}

/** Pide al estudio las imágenes que faltan. Las escenas con el mismo plano y descripción comparten una. */
export async function createImages(clipId: string, count: number, model?: string, productionId?: string) {
  const clip = await clipById(clipId); editable(clip);
  const [scenes, takes] = await Promise.all([scenesOf(clipId), takesOf(clipId)]), groups = new Map<string, Scene[]>();
  for (const s of scenes) if (missing(s, takes) === 'image') groups.set(lookKey(s), [...groups.get(lookKey(s)) ?? [], s]);
  if (!groups.size) throw new UserError('No falta ninguna imagen.', 409);
  if (groups.size !== count) throw new UserError(`Ahora hacen falta ${groups.size} imágenes. Vuelve a confirmarlo.`, 409);
  if (groups.size > Math.max(MAX_LOOKS, MAX_BATCH)) throw new UserError(`Hay ${groups.size} imágenes distintas. Reutiliza algunas hasta quedarte en ${MAX_BATCH}.`);
  const list = [...groups.values()];
  const r = await createCollection({ artistId: clip.artist_id, shots: list.map((g) => ({ shot: g[0]!.shot, count: 1, brief: g[0]!.description || clip.concept })), name: `Videoclip: ${clip.title}`, songId: clip.song_id, aspect: clip.format, model, productionId });
  for (const [i, g] of list.entries()) await db().query('UPDATE video_scenes SET image_generation_id=$2 WHERE id=ANY($1::uuid[])', [g.map((s) => s.id), r.generations[i]]);
  await touch(clipId);
  return { images: list.length };
}

// ---------- Tomas de vídeo

const usd = (m: { usd?: number }, seconds: number) => m.usd === undefined ? null : Math.ceil(seconds) * m.usd;
/** Un total solo sirve si se conoce el precio de todas las tomas. */
const sumUsd = (all: (number | null)[]) => all.length && all.every((x) => x !== null) ? Math.round(all.reduce<number>((n, x) => n + x!, 0) * 100) / 100 : null;
/** Qué se pedirá al proveedor y cuántos segundos se pagarán. */
function plan(s: Scene, clip: any, songMs: number, choice?: string, videoId?: string | null) {
  const length = s.end_ms - s.start_ms, fromVideo = s.mode === 'lipsync' && !!(videoId ?? s.footage_asset_id);
  const { provider, model } = pickVideoModel(s.mode as 'animate' | 'lipsync', choice, fromVideo);
  if (s.mode === 'lipsync') {
    const lead = fromVideo ? 0 : Math.min(HANDLE, s.start_ms), tail = fromVideo ? 0 : Math.min(HANDLE, Math.max(0, songMs - s.end_ms)), seconds = (length + lead + tail) / 1000;
    // Aurora en fal.ai solo llega a 720p.
    const hd = clip.settings.hd && (provider.id !== 'fal' || !!model.hdSeconds), max = (hd && model.hdSeconds ? model.hdSeconds : model.seconds)[0]!;
    if (seconds > max) throw new UserError(`${model.label} canta como mucho ${max} segundos seguidos: divide la escena.`);
    return { provider, model, seconds, leadMs: lead, tailMs: tail, hd, fromVideo, usd: usd(model, seconds) };
  }
  const hd = clip.settings.hd && !!model.hdSeconds, seconds = (hd ? model.hdSeconds! : model.seconds).find((x) => x * 1000 >= length - 40);
  if (!seconds) throw new UserError(`${model.label} hace como mucho ${model.seconds.at(-1)} segundos: divide la escena.`);
  return { provider, model, seconds, leadMs: 0, tailMs: 0, hd, fromVideo, usd: usd(model, seconds) };
}
async function reserve(seconds: number, c: import('pg').PoolClient) {
  await c.query(`SELECT pg_advisory_xact_lock(hashtext('video_daily_limit'))`);
  const { used } = await one(`SELECT coalesce(sum(seconds*greatest(calls, CASE WHEN status IN ('queued','generating') THEN 1 ELSE 0 END)),0)::real AS used FROM video_takes WHERE created_at>now()-interval '24 hours'`, [], c);
  if (used + seconds > config.videoDailySeconds) throw new UserError(`Límite diario de vídeo: ${Math.round(used)} de ${config.videoDailySeconds} segundos usados en 24 h, y esto pide ${Math.round(seconds)} más. Puedes cambiarlo con VIDEO_DAILY_SECONDS.`, 429);
}

export interface TakeRequest { sceneIds?: string[]; /** Segundos que la persona ha visto y aceptado pagar. Sin ellos solo se calcula. */ seconds?: number; feedback?: string; model?: string; /** Hacer cantar a la toma animada ya aprobada en vez de a la imagen. */ overTake?: string }
export async function createTakes(clipId: string, q: TakeRequest) {
  const clip = await clipById(clipId); editable(clip);
  const song = await songById(clip.song_id), a = await analysis(song.id), voice: Voice | null = song.voice, [scenes, takes] = await Promise.all([scenesOf(clipId), takesOf(clipId)]);
  const list = q.sceneIds ? scenes.filter((s) => q.sceneIds!.includes(s.id)) : scenes.filter((s) => missing(s, takes) === 'take');
  if (!list.length) throw new UserError('No hay tomas que generar.', 409);
  const ready = await Promise.all(list.map(async (s) => {
    const n = scenes.indexOf(s) + 1, fail = (m: string, code = 409): never => { throw new UserError(`Escena ${n}: ${m}`, code); };
    if (s.mode !== 'animate' && s.mode !== 'lipsync') fail('no necesita una toma de pago.');
    if (takes.some((t) => t.scene_id === s.id && busy.includes(t.status))) fail('ya se está generando.');
    const over = q.overTake ? takes.find((t) => t.id === q.overTake && t.scene_id === s.id && t.mode === 'animate' && t.status === 'approved') : undefined;
    if (q.overTake && !over) fail('esa toma animada no está aprobada.');
    const videoId = s.mode === 'lipsync' ? over?.asset_id ?? s.footage_asset_id : null;
    if (!videoId && !s.image_asset_id) fail('le falta la imagen.');
    if (s.mode === 'lipsync') {
      if (!voice) fail('prepara antes la voz y la letra de la canción.');
      if (sung(voice!.ranges, s.start_ms / 1000, s.end_ms / 1000) < 0.15) fail('en ese momento de la canción nadie canta. Usa «Animar» o «Movimiento de cámara».');
      const image = !videoId && await one<Asset>('SELECT * FROM assets WHERE id=$1', [s.image_asset_id]), box = image ? await faceOf(image) : null;
      if (image && !box) fail('en esa imagen no se ve bien el rostro. Elige un primer plano o un plano medio.');
      if (box && box.w < 0.07) fail('el rostro sale demasiado pequeño para que se note cómo canta. Elige un plano más cercano.');
    }
    let p; try { p = plan(s, clip, a.duration * 1000, q.model, videoId); } catch (e: any) { throw e instanceof UserError && e.status === 400 ? new UserError(`Escena ${n}: ${e.message}`, 400) : e; }
    const before = takes.find((t) => t.scene_id === s.id && t.mode === s.mode)?.spec.feedback ?? [], feedback = [...before, ...(q.feedback ? [q.feedback] : [])];
    const spec: TakeSpec = { startMs: s.start_ms, endMs: s.end_ms, leadMs: p.leadMs, hd: p.hd, feedback, imageId: s.image_asset_id, videoId, videoOffsetMs: over ? 0 : s.footage_offset_ms, prompt: videoPrompt({ ...s, feedback }) };
    return { s, p, spec };
  }));
  const total = ready.reduce((n, r) => n + r.p.seconds, 0);
  if (q.seconds === undefined) return { takes: [], seconds: total, usd: sumUsd(ready.map((r) => r.p.usd)) };
  if (Math.abs(total - q.seconds) > 0.6) throw new UserError(`Ahora son ${Math.ceil(total)} segundos de vídeo. Vuelve a confirmarlo.`, 409);
  const ids = await tx(async (c) => {
    await reserve(total, c); const out: string[] = [];
    for (const { s, p, spec } of ready) {
      const { id } = await one(`INSERT INTO video_takes(scene_id,artist_id,mode,spec,prompt,provider,model,seconds) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`, [s.id, clip.artist_id, s.mode, spec, spec.prompt, p.provider.id, p.model.id, p.seconds], c);
      await enqueue('take', { takeId: id }, { dedupeKey: `take:${id}`, maxAttempts: 4 }, c); out.push(id);
    }
    return out;
  });
  await touch(clipId);
  return { takes: ids, seconds: total };
}

const update = (id: string, sql: string, params: unknown[] = []) => db().query(`UPDATE video_takes SET ${sql}, updated_at=now() WHERE id=$1`, [id, ...params]);
export const takeHandler: Handler = {
  async run(job) {
    const t = await one<Take>(`UPDATE video_takes SET status='generating', updated_at=now() WHERE id=$1 AND status IN ('queued','generating') RETURNING *`, [job.payload.takeId]);
    if (!t) return;
    const s = t.spec, scene = t.scene_id ? await one<Scene>('SELECT * FROM video_scenes WHERE id=$1', [t.scene_id]) : null, clip = scene ? await clipById(scene.clip_id) : null;
    if (!clip) throw new UserError('El guion cambió y esta escena ya no existe.');
    const song = await songById(clip.song_id), voice: Voice | null = song.voice, vocals = voice ? await one<Asset>('SELECT * FROM assets WHERE id=$1', [voice.assetId]) : null;
    // Segundo de la pista de voz en el que empieza la toma.
    const voiceFrom = (s.startMs - s.leadMs - (voice?.offsetMs ?? 0)) / 1000;
    let asset = t.asset_id ? await one<Asset>('SELECT * FROM assets WHERE id=$1', [t.asset_id]) : undefined;
    if (!asset) {
      const { provider, model } = pickVideoModel(t.mode as 'animate' | 'lipsync', `${t.provider}:${t.model}`, !!s.videoId);
      const file = await paidCall({
        label: provider.label, state: t.state, cost: { artistId: t.artist_id, kind: 'video', label: `${t.mode === 'lipsync' ? 'Escena cantada' : 'Escena animada'}, ${Math.ceil(t.seconds)} s`, usd: (model.usd ?? config.videoUsd) * t.seconds, estimated: !model.usd }, giveUpMs: provider.id === 'propio' ? SLOW_MS : GIVE_UP_MS, keep: {}, save: (st, calls) => update(t.id, 'state=$2, calls=greatest(calls+$3,0)', [st, calls]), poll: (id) => provider.poll(id),
        start: async () => {
          const image = s.imageId ? await one<Asset>('SELECT * FROM assets WHERE id=$1', [s.imageId]) : null, source = s.videoId ? await one<Asset>('SELECT * FROM assets WHERE id=$1', [s.videoId]) : null;
          if (s.videoId ? !source : !image) throw new UserError('Se ha borrado la imagen o el vídeo de partida.');
          if (t.mode === 'lipsync' && !vocals) throw new UserError('Se ha borrado la pista de voz.');
          const audio = t.mode === 'lipsync' ? await sliceAudio(vocals!, voiceFrom, t.seconds) : undefined, video = source ? await sliceVideo(source, s.videoOffsetMs / 1000, t.seconds) : undefined;
          return provider.start({ model: model.id, prompt: s.prompt, format: clip.format, seconds: t.seconds, hd: s.hd, image: image ? await startFrame(image, await faceOf(image), clip.format, s.hd) : { data: Buffer.alloc(0), mime: 'image/jpeg' }, audio, video });
        },
      });
      if (!file) return { waitMs: POLL_MS };
      asset = await ingest(Readable.from([file]), { artistId: t.artist_id, title: `${clip.title} · ${findShot(scene!.shot)?.label ?? 'toma'}`, aiGenerated: true, review: 'pending', shot: scene!.shot, format: clip.format });
      await update(t.id, 'asset_id=$2', [asset.id]);
    }
    const id = await verifyFace(asset, t.artist_id, scene!.shot), sync = t.mode === 'lipsync' && vocals ? await verifyLips(asset, vocals, voiceFrom) : null;
    await update(t.id, `status='review', identity_check=$2, face_distance=$3, sync_check=$4, sync_score=$5, sync_lag_ms=$6, offset_ms=$7, state='{}'`, [id.check, id.distance, sync?.check ?? null, sync?.score ?? null, sync?.lagMs ?? null, sync?.offsetMs ?? 0]);
    const left = await one(`SELECT count(*)::int AS n FROM video_takes t JOIN video_scenes s ON s.id=t.scene_id WHERE s.clip_id=$1 AND t.status IN ('queued','generating')`, [clip.id]);
    if (!left.n) await notify('info', `${clip.title}: tomas listas`, 'Revísalas en Videoclips.');
  },
  async onDead(job, e) {
    const t = await one(`UPDATE video_takes SET status='failed', error_message=$2, updated_at=now() WHERE id=$1 AND status IN ('queued','generating') RETURNING id`, [job.payload.takeId, e.message.slice(0, 500)]);
    if (t) await notify('error', 'Falló una toma del videoclip', e.message.slice(0, 300));
  },
};

/** El rostro se mira en tres momentos y manda el peor: los modelos de vídeo suelen perder el parecido al final. */
async function verifyFace(a: Asset, artistId: string, shot: string) {
  const identity = await activeIdentity(artistId); if (!identity || !(findShot(shot)?.person ?? true)) return { check: 'not_applicable', distance: null };
  const refs = await rows<Asset>('SELECT * FROM assets WHERE id=ANY($1::uuid[])', [identity.refs.filter((r) => r.role.startsWith('face_')).map((r) => r.asset_id)]), d = (a.duration_ms ?? 1000) / 1000, files = await stills(a, [0.15, 0.5, 0.9].map((x) => x * d));
  try {
    const all = await Promise.all(files.map((file) => checkIdentity({ ...a, file } as Asset, refs))), seen = all.filter((x) => x.distance !== null).sort((x, y) => y.distance! - x.distance!);
    return seen[0] ?? all[0]!;
  } finally { for (const f of files) await fsp.rm(mediaPath(f), { force: true }); }
}
export const SYNC_OK = 0.4, SYNC_BAD = 0.2;
/** Mide si la boca sigue a la voz y, si va adelantada o retrasada con claridad, cuánto hay que corregir. */
async function verifyLips(a: Asset, vocals: Asset, from: number): Promise<{ check: string; score: number | null; lagMs: number | null; offsetMs: number }> {
  try {
    const seconds = (a.duration_ms ?? 0) / 1000, [mouth, env] = await Promise.all([faces.mouth(a.file, LIP_FPS), audioTask<number[][]>({ task: 'envelope', file: mediaPath(vocals.file), from: Math.max(0, from), seconds: seconds + Math.min(0, from), fps: LIP_FPS })]);
    const quiet = Array<number>(Math.round(Math.max(0, -from) * LIP_FPS)).fill(0), r = env.map((v) => compareLips(mouth, [...quiet, ...v], LIP_FPS)).reduce((a, b) => b && (!a || b.score > a.score) ? b : a);
    if (!r) return { check: 'unavailable', score: null, lagMs: null, offsetMs: 0 };
    const fix = Math.abs(r.lagMs) >= 40 && r.score >= SYNC_OK && r.score - r.atZero > 0.05;
    return { check: r.score >= SYNC_OK ? (fix ? 'corrected' : 'ok') : r.score >= SYNC_BAD ? 'doubtful' : 'bad', score: r.score, lagMs: r.lagMs, offsetMs: fix ? r.lagMs : 0 };
  } catch (e: any) { console.error('[labios]', e.message); return { check: 'unavailable', score: null, lagMs: null, offsetMs: 0 }; }
}

export async function reviewTake(id: string, action: 'approve' | 'reject' | 'cancel', offsetMs?: number) {
  const t = await one<Take>('SELECT * FROM video_takes WHERE id=$1', [id]); if (!t) throw new UserError('Toma no encontrada', 404);
  if (action === 'cancel') { if (!(await one(`UPDATE video_takes SET status='canceled', updated_at=now() WHERE id=$1 AND status='queued' RETURNING id`, [id]))) throw new UserError('Ya ha empezado y no se puede cancelar.', 409); return; }
  if (!['review', 'approved', 'rejected'].includes(t.status) || !t.asset_id) throw new UserError('Esta toma no está lista.', 409);
  if (action === 'approve' && t.scene_id) {
    const s = await one<Scene>('SELECT * FROM video_scenes WHERE id=$1', [t.scene_id]), a = await one('SELECT duration_ms FROM assets WHERE id=$1', [t.asset_id]);
    if (s && s.mode === t.mode && takeStart({ ...t, duration_ms: a.duration_ms }, s) === null) throw new UserError('Esta toma no cubre la escena entera. Genera otra o acorta la escena.', 409);
  }
  await tx(async (c) => {
    if (action === 'approve') await c.query(`UPDATE video_takes SET status='review' WHERE scene_id=$1 AND mode=$2 AND status='approved' AND id<>$3`, [t.scene_id, t.mode, id]);
    await c.query(`UPDATE video_takes SET status=$2, offset_ms=coalesce($3,offset_ms), updated_at=now() WHERE id=$1`, [id, action === 'approve' ? 'approved' : 'rejected', offsetMs ?? null]);
    await c.query('UPDATE assets SET review=$2 WHERE id=$1', [t.asset_id, action === 'approve' ? 'approved' : 'rejected']);
  });
}
export async function nudge(id: string, offsetMs: number) {
  if (!(await one(`UPDATE video_takes SET offset_ms=$2 WHERE id=$1 AND mode='lipsync' AND asset_id IS NOT NULL RETURNING id`, [id, offsetMs]))) throw new UserError('Solo se ajustan las tomas en las que canta.', 409);
}

// ---------- Montaje

export async function createRender(clipId: string, q: { kind: 'draft' | 'full' | 'teaser'; format?: Frame; fromMs?: number; toMs?: number }) {
  const clip = await clipById(clipId); editable(clip);
  const a = await analysis(clip.song_id), whole = Math.round(a.duration * 1000), best = bestWindow(a, 30), teaser = q.kind === 'teaser';
  const from = teaser ? q.fromMs ?? Math.round(best.start * 1000) : 0, to = teaser ? Math.min(whole, q.toMs ?? Math.round(best.end * 1000)) : whole;
  if (to - from < 3000) throw new UserError('El fragmento debe durar al menos 3 segundos.');
  if (q.kind !== 'draft') {
    const takes = await takesOf(clipId), bad = (await scenesOf(clipId)).flatMap((s, i) => s.end_ms > from && s.start_ms < to && missing(s, takes) ? [i + 1] : []);
    if (bad.length) throw new UserError(`Faltan imágenes o tomas aprobadas en ${bad.length === 1 ? 'la escena' : 'las escenas'} ${bad.join(', ')}. Mientras tanto puedes ver un borrador.`, 409);
  }
  return tx(async (c) => {
    const r = await one('INSERT INTO video_renders(clip_id,kind,format,from_ms,to_ms) VALUES($1,$2,$3,$4,$5) RETURNING *', [clipId, q.kind, q.format ?? (teaser ? '9:16' : clip.format), from, to], c);
    await enqueue('render', { renderId: r.id }, { dedupeKey: `render:${r.id}`, maxAttempts: 2 }, c);
    return r;
  });
}

/** Convierte el guion en trozos con un número exacto de fotogramas: sin redondeos que desplacen la imagen respecto a la música. */
export async function segments(clipId: string, from: number, to: number, draft: boolean): Promise<Segment[]> {
  const [scenes, takes] = await Promise.all([scenesOf(clipId), takesOf(clipId)]), list = scenes.filter((s) => s.end_ms > from && s.start_ms < to);
  const ids = list.flatMap((s) => [s.image_asset_id, s.footage_asset_id, chosenTake(s, takes)?.asset_id]).filter((x): x is string => !!x), assets = new Map((await rows<Asset>('SELECT * FROM assets WHERE id=ANY($1::uuid[])', [ids])).map((a) => [a.id, a]));
  return Promise.all(list.map(async (s, i) => {
    const a = Math.max(s.start_ms, from), b = Math.min(s.end_ms, to), cut = (a - s.start_ms) / 1000, frames = frame(b - from) - frame(a - from), next = list[i + 1];
    const base = { motion: s.motion, look: s.look ?? undefined, frames, from: 0, fadeIn: s.transition === 'flash' ? 'white' as const : s.transition === 'fade' ? 'black' as const : undefined, fadeOut: next ? next.transition === 'fade' : true };
    const take = s.mode === 'animate' || s.mode === 'lipsync' ? chosenTake(s, takes) : undefined, image = s.image_asset_id ? assets.get(s.image_asset_id) : undefined, face = image ? await faceOf(image) : null;
    const video = take ? assets.get(take.asset_id!) : s.mode === 'footage' && s.footage_asset_id ? assets.get(s.footage_asset_id) : undefined;
    if (video) return { ...base, kind: 'video' as const, file: video.file, face: take ? face : null, from: (take ? takeStart(take, s)! : s.footage_offset_ms / 1000) + cut };
    if (image && (draft || s.mode === 'camera')) return { ...base, kind: 'image' as const, file: image.file, width: image.width!, height: image.height!, face };
    if (draft) return { ...base, kind: 'blank' as const };
    throw new UserError('El guion ha cambiado y falta material en una escena.');
  })).then((x) => x.filter((s) => s.frames > 0));
}

export const renderHandler: Handler = {
  async run(job) {
    const r = await one(`UPDATE video_renders SET status='rendering', updated_at=now() WHERE id=$1 AND status IN ('queued','rendering') RETURNING *`, [job.payload.renderId]); if (!r) return;
    const clip = await clipById(r.clip_id), song = await songById(clip.song_id), audio = await songAudio(song), artist = await one('SELECT name FROM artists WHERE id=$1', [clip.artist_id]), s: Settings = clip.settings, draft = r.kind === 'draft';
    const from = r.from_ms / 1000, to = r.to_ms / 1000, { w, h } = sizeOf(r.format, draft), lines: Line[] = s.lyrics ? song.lyric_lines ?? [] : [], notes = (await scenesOf(clip.id)).filter((x) => x.overlay && x.end_ms > r.from_ms && x.start_ms < r.to_ms).map((x) => ({ start: x.start_ms / 1000, end: x.end_ms / 1000, text: x.overlay }));
    const file = await compose({ segments: await segments(clip.id, r.from_ms, r.to_ms, draft), format: r.format, draft, look: s.look, audio, from, to, excerpt: r.kind === 'teaser',
      ass: lines.length || s.title || notes.length ? subtitles({ w, h, from, to, lines, notes, title: s.title ? { artist: artist.name, song: song.title } : null }) : null,
      onProgress: (p) => db().query('UPDATE video_renders SET progress=$2, updated_at=now() WHERE id=$1', [r.id, p]) });
    try {
      const a = await ingest(fs.createReadStream(file), { artistId: clip.artist_id, title: `${artist.name} - ${song.title} (${{ draft: 'borrador', full: 'videoclip', teaser: 'adelanto' }[r.kind as 'full']} ${r.format})`, aiGenerated: true, review: 'pending', format: r.format });
      await db().query(`UPDATE video_renders SET status='review', progress=1, asset_id=$2, updated_at=now() WHERE id=$1`, [r.id, a.id]);
      await notify('info', `${clip.title}: ${draft ? 'borrador listo' : 'montaje listo para revisar'}`, '');
    } finally { await fsp.rm(file, { force: true }); }
  },
  async onDead(job, e) {
    await db().query(`UPDATE video_renders SET status='failed', error_message=$2, updated_at=now() WHERE id=$1`, [job.payload.renderId, e.message.slice(-500)]);
    await notify('error', 'Falló el montaje del videoclip', e.message.slice(-300));
  },
};
export async function reviewRender(id: string, action: 'approve' | 'reject') {
  await tx(async (c) => {
    const r = await one(`SELECT * FROM video_renders WHERE id=$1 AND status='review' FOR UPDATE`, [id], c);
    if (!r) throw new UserError('Este montaje no está pendiente de revisión.', 409);
    if (r.kind === 'draft' && action === 'approve') throw new UserError('Un borrador no se publica: crea el montaje final.', 409);
    await c.query('UPDATE video_renders SET status=$2, updated_at=now() WHERE id=$1', [id, action === 'approve' ? 'approved' : 'rejected']);
    await c.query('UPDATE assets SET review=$2 WHERE id=$1', [r.asset_id, action === 'approve' ? 'approved' : 'rejected']);
  });
}
