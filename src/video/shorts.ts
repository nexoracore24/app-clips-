import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { zonedTime } from '../artists/time.ts';
import { db, one, rows, tx } from '../core/db.ts';
import { UserError } from '../core/errors.ts';
import { ingest, mediaPath, type Asset } from '../core/media.ts';
import { notify } from '../core/notify.ts';
import { enqueue, type Handler } from '../core/queue.ts';
import { bestHours } from '../social/analytics.ts';
import { createPost } from '../social/posts.ts';
import { connector } from '../social/registry.ts';
import type { Box } from '../visual/faces.ts';
import { compareLips } from './audio.ts';
import { clearOfHook, compose, cover, frame, shortText, sizeOf, type Look, type LyricStyle, type Segment } from './compose.ts';
import { faceOf, takeStart } from './engine.ts';
import { CUTS, HOOK_TOP, planCuts, type Cut } from './cuts.ts';
import type { Pace } from './plan.ts';
import type { Frame } from './providers/types.ts';
import { LENGTHS, moments, planShorts, repeats, type Anchor, type Length, type Material, type Plan, type Shot } from './shorts-plan.ts';
import { analysis, audioTask, songAudio, songById, type Line, type Voice } from './song.ts';

export const MAX_SHORTS = 30;
export interface ShortSettings { pace: Pace; lyrics: LyricStyle | 'mix'; look: Look | 'mix'; videoIds: string[]; /** Una sola imagen por vídeo. */ solo?: boolean; /** Vacío: todas. */ imageIds?: string[]; /** Sale de un vídeo en el que ya canta. */ cut?: Cut }
export interface ShortRequest extends ShortSettings { productionId?: string; songId: string; count: number; length: Length; format: Frame; hooks: string[]; ending: string }
interface Row { id: string; artist_id: string; song_id: string; format: Frame; from_ms: number; to_ms: number; shots: Shot[]; settings: ShortSettings; lyrics: LyricStyle; look: Look; hook: string; ending: string; caption: string; status: string; version: number; asset_id: string | null }

// ---------- Con qué se cuenta

const FPS = 25, voices = new Map<string, Promise<number[][]>>();
/** Fuerza de la voz de toda la canción. Sirve para comprobar que dos estribillos se cantan igual. */
function voiceOf(v: Voice, file: string, seconds: number) {
  const key = `${v.assetId}:${v.offsetMs}`; let p = voices.get(key);
  if (!p) { p = audioTask<number[][]>({ task: 'envelope', file: mediaPath(file), from: 0, seconds, fps: FPS }); p.catch(() => voices.delete(key)); voices.set(key, p); if (voices.size > 8) voices.delete(voices.keys().next().value!); }
  return p;
}
const SAME_VOICE = 0.7;

async function anchorsOf(song: any, format: Frame, duration: number): Promise<Anchor[]> {
  const scenes = await rows(`SELECT s.*, c.format, a.duration_ms, t.spec, t.offset_ms, t.asset_id AS take_asset FROM video_scenes s JOIN videoclips c ON c.id=s.clip_id
      LEFT JOIN LATERAL (SELECT * FROM video_takes t WHERE t.scene_id=s.id AND t.mode='lipsync' AND t.status='approved' ORDER BY t.updated_at DESC LIMIT 1) t ON s.mode='lipsync'
      JOIN assets a ON a.id=coalesce(t.asset_id, CASE WHEN s.mode='footage' THEN s.footage_asset_id END) AND a.review='approved'
    WHERE c.song_id=$1 ORDER BY (c.format=$2) DESC, s.start_ms`, [song.id, format]);
  const out: Anchor[] = [];
  for (const s of scenes) {
    const at = s.mode === 'footage' ? s.footage_offset_ms / 1000 : takeStart({ mode: 'lipsync', spec: s.spec, offset_ms: s.offset_ms, duration_ms: s.duration_ms }, s); if (at === null) continue;
    const from = s.start_ms / 1000, to = Math.min(s.end_ms / 1000, from + s.duration_ms / 1000 - at), assetId = s.take_asset ?? s.footage_asset_id;
    if (!out.some((x) => x.assetId === assetId && Math.abs(x.from - from) < 0.05)) out.push({ assetId, from, to, at });
  }
  // El mismo estribillo más adelante: vale la misma toma si las palabras y la voz coinciden de verdad.
  const v: Voice | null = song.voice, lines: Line[] = song.lyric_lines ?? [], file = v && (await one('SELECT file FROM assets WHERE id=$1', [v.assetId]))?.file;
  if (v && file && out.length) for (const x of [...out]) {
    // Si la toma empieza con el final de otra frase, se prueba también desde su primera frase entera.
    const entry = lines.find((l) => l.start > x.from + 0.05 && l.start < x.to - 1.4)?.start, tries = [x.from, ...(entry ? [entry - 0.15] : [])].map((from) => ({ ...x, from, at: x.at + from - x.from }));
    const part = tries.map((t) => ({ t, shifts: repeats(lines, t.from, t.to) })).find((y) => y.shifts.length); if (!part) continue;
    const { t } = part, env = await voiceOf(v, file, duration), len = Math.round((t.to - t.from) * FPS), cut = (e: number[], y: number) => { const i = Math.max(0, Math.round((y - v.offsetMs / 1000) * FPS)); return e.slice(i, i + len); };
    for (const shift of part.shifts) {
      const r = env.map((e) => compareLips(cut(e, t.from), cut(e, t.from + shift), FPS, 0.2)).reduce((p, q) => (q?.score ?? -1) > (p?.score ?? -1) ? q : p, null);
      // Aquí la «boca» es la voz original: si llega tarde respecto a la nueva vuelta, la toma debe adelantarse lo mismo.
      if (r && r.score >= SAME_VOICE) { const at = t.at + r.lagMs / 1000; if (at >= 0 && t.from + shift >= 0 && t.to + shift <= duration) out.push({ assetId: t.assetId, from: t.from + shift, to: t.to + shift, at }); }
    }
  }
  return out;
}

/** Encuadres que la imagen aguanta sin verse borrosa, y si la boca cerrada llamaría la atención mientras se canta. */
const framings = (a: Asset, format: Frame, face: Box | null, solo = false) => { const { w, h } = sizeOf(format); return (solo ? [1, 1.3, 1.6] : [1, 1.35, 1.75]).flatMap((zoom) => { const c = cover(a.width!, a.height!, w / h, face, zoom); return zoom === 1 || c.w * a.width! >= w * (solo ? 0.45 : 0.62) ? [{ zoom, mouth: !solo && !!face && face.h / c.h > 0.22 }] : []; }); };

async function material(song: any, format: Frame, s: Pick<ShortSettings, 'pace' | 'videoIds' | 'solo' | 'imageIds'>): Promise<Material> {
  const a = await analysis(song.id), images = await rows<Asset>(`SELECT * FROM assets WHERE artist_id=$1 AND mime='image/jpeg' AND review='approved' AND derived_from IS NULL AND kind NOT IN ('logo','cover') AND shot IS DISTINCT FROM 'casting' AND least(width,height)>=600 AND ($3::uuid[] IS NULL OR id=ANY($3::uuid[]))
      ORDER BY (format=$2) IS TRUE DESC, video_ready DESC, created_at DESC LIMIT 40`, [song.artist_id, format, s.imageIds?.length ? s.imageIds : null]);
  const stills = []; for (const x of images) { const face = await faceOf(x); stills.push({ id: x.id, framings: framings(x, format, face, s.solo) }); }
  // Las tomas animadas llevan la boca cerrada: sirven en cualquier parte. Los vídeos sueltos, solo si se eligen.
  const loose = await rows(`SELECT a.id, a.duration_ms FROM assets a WHERE a.artist_id=$1 AND a.kind='video' AND a.review='approved' AND (a.id=ANY($2::uuid[]) OR EXISTS(SELECT 1 FROM video_takes t WHERE t.asset_id=a.id AND t.mode='animate' AND t.status='approved')) LIMIT 60`, [song.artist_id, s.videoIds]);
  const anchors = await anchorsOf(song, format, a.duration), tied = new Set(anchors.map((x) => x.assetId));
  return { analysis: a, lines: song.lyric_lines ?? [], ranges: (song.voice as Voice | null)?.ranges ?? [], title: song.title, stills, anchors, loose: loose.filter((x) => !tied.has(x.id) && x.duration_ms > 1500).map((x) => ({ id: x.id, seconds: x.duration_ms / 1000 })), pace: s.pace };
}
const past = async (songId: string, except?: string): Promise<Plan[]> => (await rows<Row>(`SELECT * FROM shorts WHERE song_id=$1 AND id IS DISTINCT FROM $2 AND status NOT IN ('failed') ORDER BY created_at DESC LIMIT 400`, [songId, except ?? null])).map((r) => ({ from: r.from_ms / 1000, to: r.to_ms / 1000, shots: r.shots }));

/** Lo que hay para montar, antes de pedir nada. */
export async function shortsMaterial(artistId: string, songId: string, format: Frame) {
  const song = await songById(songId); if (song.artist_id !== artistId) throw new UserError('Esa canción no es de este artista.');
  const m = await material(song, format, { pace: 'medium', videoIds: [] });
  const loose = await rows(`SELECT id, title, duration_ms FROM assets a WHERE artist_id=$1 AND kind='video' AND review='approved' AND duration_ms>1500 AND NOT EXISTS(SELECT 1 FROM video_renders r WHERE r.asset_id=a.id) AND NOT EXISTS(SELECT 1 FROM shorts s WHERE s.asset_id=a.id)
      AND NOT EXISTS(SELECT 1 FROM video_takes t WHERE t.asset_id=a.id) AND NOT (id=ANY($2::uuid[])) ORDER BY created_at DESC LIMIT 40`, [artistId, m.anchors.map((x) => x.assetId)]);
  const photos = await rows('SELECT id, title FROM assets WHERE id=ANY($1::uuid[]) ORDER BY created_at DESC', [m.stills.map((x) => x.id)]);
  const singers = await rows(`SELECT id, title, duration_ms, created_at FROM assets a WHERE artist_id=$1 AND kind='video' AND review='approved' AND duration_ms BETWEEN 5000 AND 180000 AND NOT EXISTS(SELECT 1 FROM video_renders r WHERE r.asset_id=a.id) AND NOT EXISTS(SELECT 1 FROM shorts s WHERE s.asset_id=a.id)
      AND NOT EXISTS(SELECT 1 FROM video_takes t WHERE t.asset_id=a.id AND t.mode='animate') ORDER BY created_at DESC LIMIT 40`, [artistId]);
  return { images: m.stills.length, photos, singers, animated: m.loose.length, singing: m.anchors.length, singingSeconds: Math.round(m.anchors.reduce((n, x) => n + x.to - x.from, 0)), synced: m.lines.length > 0, voice: m.ranges.length > 0, videos: loose };
}

// ---------- Crear

const MIXED: { lyrics: LyricStyle[]; look: Look[] } = { lyrics: ['karaoke', 'words', 'box'], look: ['none', 'film', 'warm'] };
function captionOf(song: any, artist: any, p: Plan) {
  const line = (song.lyric_lines as Line[] | null)?.find((l) => l.start >= p.from - 0.3 && l.end <= p.to + 0.3)?.text.trim();
  return `${line ? `«${line.replace(/[<>]/g, '')}»\n\n` : ''}${song.title} · ${artist.name}`;
}
const save = (c: import('pg').PoolClient, r: { artistId: string; songId: string; format: Frame; plan: Plan; settings: ShortSettings; lyrics: LyricStyle; look: Look; hook: string; ending: string; caption: string; productionId?: string }) =>
  one<Row>('INSERT INTO shorts(artist_id,song_id,format,from_ms,to_ms,shots,settings,lyrics,look,hook,ending,caption,production_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *',
    [r.artistId, r.songId, r.format, Math.round(r.plan.from * 1000), Math.round(r.plan.to * 1000), JSON.stringify(r.plan.shots), r.settings, r.lyrics, r.look, r.hook, r.ending, r.caption, r.productionId ?? null], c);
const queue = (s: { id: string; version: number }, c?: import('pg').PoolClient) => enqueue('short', { shortId: s.id, version: s.version }, { dedupeKey: `short:${s.id}:${s.version}`, maxAttempts: 2 }, c);

export async function createShorts(artistId: string, q: ShortRequest) {
  const artist = await one('SELECT * FROM artists WHERE id=$1', [artistId]); if (artist?.status !== 'active') throw new UserError('Elige un artista activo.', 409);
  const song = await songById(q.songId); if (song.artist_id !== artistId) throw new UserError('Esa canción no es de este artista.');
  await songAudio(song); const m = await material(song, q.format, q), synced = m.lines.length > 0;
  if (!m.stills.length && (q.solo || !m.loose.length)) throw new UserError('Este artista no tiene imágenes aprobadas para montar vídeos. Súbelas en su ficha o créalas en Imagen.', 409);
  if (!moments(m, LENGTHS[q.length]).length) throw new UserError('La canción no tiene fragmentos de esa duración. Prueba con otra.', 409);
  return tx(async (c) => {
    // Dos peticiones a la vez no pueden elegir los mismos momentos.
    await c.query('SELECT 1 FROM songs WHERE id=$1 FOR UPDATE', [song.id]);
    const before = await past(song.id), plans = planShorts(m, { count: q.count, length: q.length, seed: before.length * 7919 + 17, before, solo: q.solo }), settings: ShortSettings = { pace: q.pace, lyrics: q.lyrics, look: q.look, videoIds: q.videoIds, solo: q.solo, imageIds: q.imageIds }, ids: string[] = [];
    for (const [i, plan] of plans.entries()) {
      const n = before.length + i, s = await save(c, { productionId: q.productionId, artistId, songId: song.id, format: q.format, plan, settings, ending: q.ending, hook: q.hooks.length ? q.hooks[i % q.hooks.length]! : '', caption: captionOf(song, artist, plan),
        lyrics: !synced ? 'none' : q.lyrics === 'mix' ? MIXED.lyrics[n % MIXED.lyrics.length]! : q.lyrics, look: q.look === 'mix' ? MIXED.look[n % MIXED.look.length]! : q.look });
      await queue(s!, c); ids.push(s!.id);
    }
    return { ids, asked: q.count, made: ids.length, why: ids.length < q.count ? `Con ${m.stills.length} ${m.stills.length === 1 ? 'imagen' : 'imágenes'} y ${m.anchors.length} ${m.anchors.length === 1 ? 'toma cantada' : 'tomas cantadas'} no salen más vídeos sin repetirse. Añade imágenes o tomas y pide más.` : null };
  });
}

/** Varios cortes de un vídeo en el que el artista ya canta: mismo momento, distinto encuadre y letra. No genera nada nuevo. */
export async function cutVideo(artistId: string, q: { songId: string; videoId: string; format: Frame; cuts: Cut[]; hooks: string[]; ending: string; startAt?: number }) {
  const artist = await one('SELECT * FROM artists WHERE id=$1', [artistId]); if (artist?.status !== 'active') throw new UserError('Elige un artista activo.', 409);
  const song = await songById(q.songId); if (song.artist_id !== artistId) throw new UserError('Esa canción no es de este artista.');
  const video = await one<Asset>(`SELECT * FROM assets a WHERE id=$1 AND artist_id=$2 AND kind='video' AND review='approved' AND NOT EXISTS(SELECT 1 FROM shorts s WHERE s.asset_id=a.id)`, [q.videoId, artistId]);
  if (!video) throw new UserError('Ese vídeo no es de este artista o no está aprobado.'); if ((video.duration_ms ?? 0) < 5000 || video.duration_ms! > 180_000) throw new UserError('El vídeo tiene que durar entre 5 segundos y 3 minutos.');
  const audio = await songAudio(song), voice = (song.voice as Voice | null) && (await one('SELECT file FROM assets WHERE id=$1', [song.voice.assetId]))?.file, { plans, noFace } = await planCuts(song, audio, voice, video, q.format, [...new Set(q.cuts)], q.startAt);
  return tx(async (c) => {
    await c.query('SELECT 1 FROM songs WHERE id=$1 FOR UPDATE', [song.id]);
    if (await one(`SELECT 1 FROM shorts WHERE song_id=$1 AND status IN ('queued','rendering') AND settings->>'cut' IS NOT NULL AND shots->0->>'assetId'=$2`, [song.id, video.id], c)) throw new UserError('Los cortes de ese vídeo ya se están montando.', 409);
    const ids: string[] = [];
    for (const [i, p] of plans.entries()) {
      const startMs = Math.round(p.from * 1000), endMs = Math.round(p.to * 1000), plan: Plan = { from: p.from, to: p.to, shots: [{ startMs, endMs, assetId: video.id, kind: 'video', atMs: Math.round(p.at * 1000), motion: 'still', zoom: 1, transition: 'cut', crop: p.crop }] }, lyrics = song.lyric_lines?.length ? CUTS[p.cut].lyrics : 'none';
      const s = await save(c, { artistId, songId: song.id, format: q.format, plan, settings: { pace: 'medium', lyrics, look: 'none', videoIds: [video.id], cut: p.cut }, lyrics, look: 'none', hook: q.hooks.length ? q.hooks[i % q.hooks.length]! : '', ending: q.ending, caption: captionOf(song, artist, plan) });
      await queue(s!, c); ids.push(s!.id);
    }
    return { ids, made: ids.length, fromMs: Math.round(plans[0]!.from * 1000), why: noFace && ids.length < q.cuts.length ? 'No se ve bien el rostro, así que solo sale la versión entera.' : null };
  });
}

export async function shortById(id: string, c?: import('pg').PoolClient) { const s = await one<Row>(`SELECT * FROM shorts WHERE id=$1${c ? ' FOR UPDATE' : ''}`, [id], c); if (!s) throw new UserError('Vídeo no encontrado', 404); return s; }
/** El vídeo anterior solo se borra si no se ha usado en ninguna publicación. */
async function drop(assetId: string | null) {
  if (!assetId) return;
  const a = await one('DELETE FROM assets a WHERE id=$1 AND NOT EXISTS(SELECT 1 FROM post_assets p WHERE p.asset_id=a.id) RETURNING file, poster', [assetId]);
  for (const f of [a?.file, a?.poster]) if (f) await fsp.rm(mediaPath(f), { force: true });
}
const usedIn = (assetId: string | null, c?: import('pg').PoolClient) => one(`SELECT 1 FROM post_assets p JOIN post_targets t ON t.post_id=p.post_id WHERE p.asset_id=$1 AND t.status<>'canceled'`, [assetId], c);

/** Cambia textos o aspecto. El pie de la publicación no obliga a montar de nuevo; el resto sí, y vuelve a necesitar aprobación. */
export async function editShort(id: string, b: { hook?: string; ending?: string; caption?: string; lyrics?: LyricStyle; look?: Look }, again = false) {
  const now = await shortById(id); if (again && now.settings.cut) throw new UserError('Este corte sale de un solo vídeo. Cambia sus textos o saca más cortes de otro vídeo.', 409);
  const song = await songById(now.song_id), m = again ? await material(song, now.format, now.settings.solo ? { ...now.settings, imageIds: [now.shots[0]!.assetId] } : now.settings) : null;
  const old = await tx(async (c) => {
    const s = await shortById(id, c); if (['queued', 'rendering'].includes(s.status)) throw new UserError('Se está montando. Espera a que termine.', 409);
    const visual = again || (['hook', 'ending', 'lyrics', 'look'] as const).some((k) => b[k] !== undefined && b[k] !== s[k]);
    if (visual && await usedIn(s.asset_id, c)) throw new UserError('Este vídeo ya está en una publicación. Cancélala antes de cambiarlo.', 409);
    if (b.lyrics && b.lyrics !== 'none' && !song.lyric_lines) throw new UserError('Primero hay que sincronizar la letra de la canción.', 409);
    let shots = s.shots;
    if (m) {
      const [p] = planShorts(m, { count: 1, length: 'mix', seed: Date.now() % 1e9, solo: s.settings.solo, only: { from: s.from_ms / 1000, to: s.to_ms / 1000 }, before: [{ from: s.from_ms / 1000, to: s.to_ms / 1000, shots: s.shots }, ...await past(s.song_id, id)] });
      if (!p) throw new UserError('No hay material para otra versión de este momento sin repetirse. Añade imágenes o tomas.', 409); shots = p.shots;
    }
    const n = await one<Row>(`UPDATE shorts SET hook=$2, ending=$3, caption=$4, lyrics=$5, look=$6, shots=$7, updated_at=now()${visual ? ", status='queued', progress=0, version=version+1, asset_id=NULL, error_message=NULL" : ''} WHERE id=$1 RETURNING *`,
      [id, b.hook ?? s.hook, b.ending ?? s.ending, b.caption ?? s.caption, b.lyrics ?? s.lyrics, b.look ?? s.look, JSON.stringify(shots)], c);
    if (visual) await queue(n!, c); return visual ? s.asset_id : null;
  });
  await drop(old);
}
export async function reviewShorts(ids: string[], action: 'approve' | 'reject') {
  let done = 0;
  for (const id of ids) done += await tx(async (c) => {
    const s = await shortById(id, c); if (s.status !== 'review' && !(action === 'reject' && ['approved', 'failed'].includes(s.status)) || (action === 'approve' && !s.asset_id)) return 0;
    if (action === 'reject' && s.asset_id && await usedIn(s.asset_id, c)) throw new UserError('Este vídeo ya está en una publicación. Cancélala antes de descartarlo.', 409);
    await c.query('UPDATE shorts SET status=$2, updated_at=now() WHERE id=$1', [id, action === 'approve' ? 'approved' : 'rejected']);
    if (s.asset_id) await c.query('UPDATE assets SET review=$2 WHERE id=$1', [s.asset_id, action === 'approve' ? 'approved' : 'rejected']);
    return 1;
  });
  // Lo descartado se borra del disco, pero se recuerda para no volver a proponerlo.
  if (action === 'reject') for (const r of await rows(`SELECT asset_id FROM shorts WHERE id=ANY($1::uuid[]) AND status='rejected' AND asset_id IS NOT NULL`, [ids])) await drop(r.asset_id);
  if (!done) throw new UserError('Ninguno está pendiente de revisión.', 409);
  return { done };
}

export const listShorts = (artistId: string) => rows(`SELECT s.id, s.song_id, s.format, s.from_ms, s.to_ms, s.lyrics, s.look, s.hook, s.ending, s.caption, s.status, s.settings->>'cut' AS cut, s.progress, s.asset_id, s.error_message, s.created_at, g.title AS song, a.width, a.height,
    coalesce((SELECT json_agg(json_build_object('id', t.id, 'platform', x.platform, 'status', t.status, 'at', coalesce(t.published_at,t.scheduled_at)) ORDER BY t.scheduled_at) FROM post_assets p JOIN post_targets t ON t.post_id=p.post_id JOIN social_accounts x ON x.id=t.account_id WHERE p.asset_id=s.asset_id AND t.status<>'canceled'), '[]') AS posts
  FROM shorts s JOIN songs g ON g.id=s.song_id LEFT JOIN assets a ON a.id=s.asset_id WHERE s.artist_id=$1 AND s.status<>'rejected' ORDER BY s.created_at DESC, s.id LIMIT 200`, [artistId]);

// ---------- Montar

export const shortHandler: Handler = {
  async run(job) {
    const { shortId, version } = job.payload, s = await one<Row>(`UPDATE shorts SET status='rendering', updated_at=now() WHERE id=$1 AND version=$2 AND status IN ('queued','rendering') RETURNING *`, [shortId, version]); if (!s) return;
    const song = await songById(s.song_id), audio = await songAudio(song), artist = await one('SELECT name FROM artists WHERE id=$1', [s.artist_id]), { w, h } = sizeOf(s.format);
    const assets = new Map((await rows<Asset>(`SELECT * FROM assets WHERE id=ANY($1::uuid[]) AND review='approved'`, [s.shots.map((x) => x.assetId)])).map((a) => [a.id, a])), segments: Segment[] = [];
    for (const [i, x] of s.shots.entries()) {
      const a = assets.get(x.assetId); if (!a) throw new UserError('Una de las imágenes o tomas ya no está disponible. Pide otra versión.');
      const frames = frame(x.endMs - s.from_ms) - frame(x.startMs - s.from_ms), base = { motion: x.motion, frames, fadeIn: x.transition === 'flash' ? 'white' as const : undefined, fadeOut: i === s.shots.length - 1 };
      const face = x.kind === 'image' ? await faceOf(a) : null, under = !!face && h > w && x.startMs - s.from_ms < 3400;
      segments.push(x.kind === 'image' ? { ...base, motion: under ? clearOfHook({ width: a.width!, height: a.height!, face: face!, zoom: x.zoom }, w / h, x.motion) : x.motion, from: 0, kind: 'image', file: a.file, width: a.width!, height: a.height!, face, zoom: x.zoom } : { ...base, from: x.atMs / 1000, kind: 'video', file: a.file, face: null, crop: x.crop });
    }
    const from = s.from_ms / 1000, to = s.to_ms / 1000;
    const file = await compose({ segments, format: s.format, draft: false, look: s.look, audio, from, to, excerpt: true, level: !!s.settings.cut, ass: shortText({ w, h, hookTop: s.settings.cut && HOOK_TOP, from, to, lines: song.lyric_lines ?? [], style: s.lyrics, hook: s.hook, credit: `${artist.name} · ${song.title}`, ending: s.ending }),
      onProgress: (p) => db().query('UPDATE shorts SET progress=$2, updated_at=now() WHERE id=$1', [s.id, p]) });
    try {
      const a = await ingest(fs.createReadStream(file), { artistId: s.artist_id, title: `${artist.name} - ${song.title} (${Math.floor(from / 60)}.${String(Math.floor(from % 60)).padStart(2, '0')})`, aiGenerated: true, review: 'pending', format: s.format });
      if (!(await one(`UPDATE shorts SET status='review', progress=1, asset_id=$3, updated_at=now() WHERE id=$1 AND version=$2 AND status='rendering' RETURNING id`, [s.id, version, a.id]))) return void await drop(a.id);
      if (!(await one(`SELECT 1 FROM shorts WHERE artist_id=$1 AND status IN ('queued','rendering')`, [s.artist_id]))) await notify('info', `Vídeos para redes de ${artist.name} listos`, 'Míralos y aprueba los que quieras publicar.');
    } finally { await fsp.rm(file, { force: true }); }
  },
  async onDead(job, e) {
    await db().query(`UPDATE shorts SET status='failed', error_message=$3, updated_at=now() WHERE id=$1 AND version=$2`, [job.payload.shortId, job.payload.version, e.message.slice(-500)]);
    await notify('error', 'Falló un vídeo para redes', e.message.slice(-300));
  },
};

// ---------- Programar

/** Formatos que un vídeo corto puede usar sin más preguntas. TikTok directo exige elegir la privacidad en cada vídeo. */
export const SHORT_FORMATS: Record<string, string> = { instagram: 'reel', facebook: 'reel', tiktok: 'draft', youtube: 'short' };
const HOURS = [[19], [13, 19], [12, 16, 20], [10, 13, 17, 20], [9, 12, 15, 18, 21]];

export interface Written { title: string; caption: string; hashtags: string[] }
/** Reparte los aprobados por el calendario. Pulsar «Programar» es la aprobación de una persona; si lo hace el piloto automático (`ai`), manda el modo de aprobación del artista. Cada red valida el vídeo con sus normas. */
export async function scheduleShorts(artistId: string, q: { ids: string[]; accountIds: string[]; from: string; perDay: number; everyDays: number; hour?: number }, ai?: { write?(assetId: string, targets: { platform: string; format: string }[]): Promise<Record<string, Written | undefined>> }) {
  const artist = await one('SELECT * FROM artists WHERE id=$1', [artistId]); if (artist?.status !== 'active') throw new UserError('Primero aprueba este artista.', 409);
  const accounts = await rows(`SELECT * FROM social_accounts WHERE artist_id=$1 AND id=ANY($2::uuid[]) AND status='connected'`, [artistId, q.accountIds]); if (accounts.length !== new Set(q.accountIds).size) throw new UserError('Alguna cuenta no está conectada.', 409);
  const known = await bestHours(artistId), hours = q.perDay === 1 && q.hour !== undefined ? [q.hour] : (known && known.length >= q.perDay ? known.slice(0, q.perDay) : HOURS[q.perDay - 1]!).toSorted((a, b) => a - b);
  const list = (await rows(`SELECT s.*, g.title AS song FROM shorts s JOIN songs g ON g.id=s.song_id WHERE s.artist_id=$1 AND s.id=ANY($2::uuid[]) AND s.status='approved' AND s.asset_id IS NOT NULL`, [artistId, q.ids])).sort((a, b) => q.ids.indexOf(a.id) - q.ids.indexOf(b.id));
  if (!list.length) throw new UserError('Aprueba primero los vídeos que quieras programar.', 409);
  let slot = 0; const made: { id: string; at: string }[] = [], skipped: string[] = [];
  const next = () => { for (;;) { const at = zonedTime(q.from, Math.floor(slot / hours.length) * q.everyDays, hours[slot % hours.length]!, artist.timezone); slot++; if (at.getTime() > Date.now() + 60_000) return at; if (slot > 5000) throw new UserError('Fecha no válida'); } };
  const lock = await db().connect();
  try {
    // Un doble toque no puede programar dos veces el mismo vídeo.
    await lock.query('SELECT pg_advisory_lock(hashtext($1))', [`shorts:${artistId}`]);
    let at: Date | null = null;
    for (const s of spread(list)) {
      const open = []; for (const x of accounts) if (!(await one(`SELECT 1 FROM post_assets p JOIN post_targets t ON t.post_id=p.post_id WHERE p.asset_id=$1 AND t.account_id=$2 AND t.status<>'canceled'`, [s.asset_id, x.id]))) open.push(x);
      if (!open.length) { skipped.push(`${s.song} ${clock(s.from_ms)}: ya estaba programado.`); continue; }
      at ??= next(); let ok = false; const texts = await ai?.write?.(s.asset_id, open.map((x) => ({ platform: x.platform, format: SHORT_FORMATS[x.platform]! }))) ?? {};
      for (const x of open) try {
        await createPost({ artistId, songId: s.song_id, brief: 'Vídeo para redes', assetIds: [s.asset_id], targets: [{ accountId: x.id, format: SHORT_FORMATS[x.platform]!, title: connector(x.platform).titleMax ? `${s.song} · ${artist.name}`.replace(/[<>]/g, '').slice(0, 100) : '', caption: s.caption, scheduledAt: at.toISOString(), ...texts[x.platform] }] }, ai ? 'ai' : 'user', ai ? 'propose' : 'schedule'); ok = true;
      } catch (e) { if (!(e instanceof UserError)) throw e; skipped.push(e.message); }
      if (ok) { made.push({ id: s.id, at: at.toISOString() }); at = null; }
    }
  } finally { await lock.query('SELECT pg_advisory_unlock_all()').catch(() => {}); lock.release(); }
  if (!made.length) throw new UserError([...new Set(skipped)].join(' '), 409);
  return { made, skipped: [...new Set(skipped)] };
}
const clock = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
/** Evita publicar seguidos dos vídeos del mismo momento o de la misma canción, si hay alternativa. */
export function spread<T extends { song_id: string; from_ms: number; to_ms: number }>(list: T[]): T[] {
  const left = [...list], out: T[] = [];
  while (left.length) { const p = out.at(-1), cost = (x: T) => !p ? 0 : (x.song_id === p.song_id ? 1 : 0) + (x.song_id === p.song_id && Math.min(x.to_ms, p.to_ms) > Math.max(x.from_ms, p.from_ms) ? 2 : 0); let k = 0; left.forEach((x, i) => { if (cost(x) < cost(left[k]!)) k = i; }); out.push(left.splice(k, 1)[0]!); }
  return out;
}
