import { z } from 'zod';
import { aiConfigured, writeCopy } from '../artists/ai.ts';
import { zonedTime } from '../artists/time.ts';
import { config } from '../core/config.ts';
import { db, one, rows, tx } from '../core/db.ts';
import { UserError } from '../core/errors.ts';
import type { Asset } from '../core/media.ts';
import { notify } from '../core/notify.ts';
import { enqueue, type Handler } from '../core/queue.ts';
import { nextIdea } from './agents.ts';
import { pickMusicModel } from '../music/providers/registry.ts';
import { priceOf } from '../music/providers/types.ts';
import { recordSong, reviewTake as reviewSongTake, rewriteSong, writeSong } from '../music/studio.ts';
import { MIN_POSTS_FOR_INSIGHTS, postResults } from '../social/analytics.ts';
import { createPost } from '../social/posts.ts';
import { connector } from '../social/registry.ts';
import { createClip, createImages, createRender, createTakes, detail, editScene, reviewRender, reviewTake } from '../video/engine.ts';
import { createPerformance, MOVES, type Move } from '../video/perform.ts';
import { pickVideoModel } from '../video/providers/registry.ts';
import { createShorts, reviewShorts, scheduleShorts, SHORT_FORMATS, type Written } from '../video/shorts.ts';
import { prepareVoice, songById } from '../video/song.ts';
import { faceOf } from '../video/engine.ts';
import { activeIdentity } from '../visual/identity.ts';
import { pickModel } from '../visual/providers/registry.ts';
import { approve, createCollection, regenerate, reject } from '../visual/studio.ts';

// Una producción es una lista de pasos. Cada paso mira en la base de datos qué existe ya con su `production_id` y decide lo siguiente:
// repetirlo tras una caída no duplica nada ni vuelve a pagar. Ninguna compra se hace sin caber en el presupuesto aceptado.

export const ReleaseConfig = z.object({
  songId: z.uuid().optional(), brief: z.string().max(4000).default(''), seconds: z.number().int().min(30).max(300).default(150), instrumental: z.boolean().default(false),
  /** true = se detiene para que una persona apruebe cada pieza. Publicar depende, además, del modo de aprobación del artista. */
  review: z.boolean().default(true),
  clip: z.boolean().default(true), format: z.enum(['16:9', '9:16']).default('16:9'), sing: z.number().int().min(0).max(12).default(3), animate: z.number().int().min(0).max(12).default(0),
  shorts: z.number().int().min(0).max(12).default(6), publish: z.boolean().default(true),
});
export const PhotoConfig = z.object({
  songId: z.uuid(), photoId: z.uuid(), seconds: z.number().int().min(5).max(120).default(15), fromMs: z.number().int().min(0).optional(), format: z.enum(['16:9', '9:16']).default('9:16'),
  move: z.enum(Object.keys(MOVES) as [Move, ...Move[]]).default('groove'), hd: z.boolean().default(false), lyrics: z.boolean().default(true), model: z.string().max(100).regex(/^[\w-]+:[\w./-]+$/).optional(),
});
export type Config = z.infer<typeof ReleaseConfig> & Partial<z.infer<typeof PhotoConfig>>;
export const STEPS = { release: ['idea', 'lyrics', 'record', 'voice', 'face', 'cover', 'clip', 'render', 'shorts', 'posts', 'results'], photo: ['voice', 'clip', 'render'] } as const;
type Step = typeof STEPS.release[number];

interface AskInfo { code: string; text: string; /** Página donde se resuelve. */ link?: string; /** Se puede seguir sin esto. */ skip?: boolean; /** Se comprueba solo cada minuto por si ya está resuelto. */ watch?: boolean; /** Dinero que falta. */ usd?: number; /** Texto del botón principal. */ go?: string }
class Ask extends Error { info: AskInfo; constructor(info: AskInfo) { super(info.text); this.info = info; } }
export interface Production { id: string; artist_id: string; kind: 'release' | 'photo'; status: string; step: Step; config: Config; data: { ok: Record<string, boolean>; paid: Record<string, number>; clip?: string; asked?: string }; ask: AskInfo | null; budget_usd: number; spent_usd: number }
type Out = 'next' | { wait: number } | 'idle';
const WAIT: Out = { wait: 6000 };

// ---------- Dinero

/** ElevenLabs: separar la voz y colocar la letra de 4:54 gastó unos 6.500 créditos del plan Creator. */
export const VOICE_USD_MINUTE = 0.24;
const cents = (n: number) => Math.round(n * 100) / 100, money = (n: number) => `${n.toFixed(2).replace('.', ',')} $`;
const event = (p: Production, text: string, usd: number | null = null) => db().query('INSERT INTO production_events(production_id,step,text,usd) VALUES($1,$2,$3,$4)', [p.id, p.step, text, usd]);

export async function spentThisMonth(artistId: string) { return (await one(`SELECT coalesce(sum(e.usd),0)::float AS n FROM production_events e JOIN productions p ON p.id=e.production_id WHERE p.artist_id=$1 AND p.kind='release' AND e.created_at>=date_trunc('month',now())`, [artistId])).n as number; }
/** Aparta el dinero antes de encargar. La misma clave no se cuenta dos veces, y si el encargo no llega a hacerse se devuelve. */
async function buy<T>(p: Production, key: string, usd: number, text: string, fn: () => Promise<T>): Promise<T> {
  usd = cents(usd);
  if (p.data.paid[key] === undefined) {
    if (p.spent_usd + usd > p.budget_usd + 0.005) throw new Ask({ code: 'budget', text: `${text} cuesta unos ${money(usd)} y quedan ${money(Math.max(0, p.budget_usd - p.spent_usd))} del presupuesto.`, usd: cents(p.spent_usd + usd - p.budget_usd), go: 'Autorizar y seguir' });
    const pilot = p.kind === 'release' && await one('SELECT monthly_usd FROM autopilots WHERE artist_id=$1 AND enabled', [p.artist_id]);
    if (pilot && await spentThisMonth(p.artist_id) + usd > pilot.monthly_usd + 0.005) throw new Ask({ code: 'monthly', text: `Se ha llegado al tope mensual de ${money(pilot.monthly_usd)} de este artista. Súbelo o espera al mes que viene.`, link: '#piloto', watch: true });
    p.data.paid[key] = usd; p.spent_usd += usd;
    await tx(async (c) => { await c.query('UPDATE productions SET data=$2, spent_usd=$3, updated_at=now() WHERE id=$1', [p.id, p.data, p.spent_usd]); await c.query('INSERT INTO production_events(production_id,step,text,usd) VALUES($1,$2,$3,$4)', [p.id, p.step, text, usd]); });
  }
  try { const r = await fn(); await spendGrants(p); return r; } catch (e) {
    if (e instanceof UserError) { delete p.data.paid[key]; p.spent_usd = Math.max(0, p.spent_usd - usd); await db().query('UPDATE productions SET data=$2, spent_usd=$3 WHERE id=$1', [p.id, p.data, p.spent_usd]); await event(p, `${text}: no se hizo`, -usd); }
    throw e;
  }
}
/** Permisos para repetir algo: valen una vez y se gastan cuando el encargo se hace, no antes. */
const ONCE = ['rewrite', 'song_again', 'voice', 'image_again', 'take_again', 'no_price', 'render'];
async function spendGrants(p: Production) { if (!ONCE.some((k) => p.data.ok[k])) return; for (const k of ONCE) delete p.data.ok[k]; await db().query('UPDATE productions SET data=$2 WHERE id=$1', [p.id, p.data]); }

/** Coste orientativo, desglosado, con los motores que haya configurados. Lo que no tenga motor sale con precio nulo. */
export async function estimate(artistId: string, kind: 'release' | 'photo', c: Config) {
  const lines: { what: string; usd: number | null; note?: string }[] = [], tryPrice = (f: () => number) => { try { return cents(f()); } catch { return null; } };
  const song = c.songId ? await songById(c.songId) : null, audio = song?.audio_asset_id ? await one('SELECT duration_ms FROM assets WHERE id=$1', [song.audio_asset_id]) : null, minutes = audio ? audio.duration_ms / 60_000 : c.seconds / 60;
  const perSecond = (mode: 'lipsync' | 'animate') => { const { model } = pickVideoModel(mode, kind === 'photo' ? c.model : undefined); if (!model.usd) throw new Error(); return model.usd; };
  if (kind === 'photo') {
    if (!song?.voice) lines.push({ what: 'Separar la voz y colocar la letra (una vez por canción)', usd: process.env.ELEVENLABS_API_KEY ? cents(VOICE_USD_MINUTE * minutes) : null });
    lines.push({ what: `${c.seconds} segundos cantando`, usd: tryPrice(() => perSecond('lipsync') * (c.seconds + 1.5 * Math.ceil(c.seconds / 20))) });
  } else {
    if (!song?.audio_asset_id) lines.push({ what: 'Grabar la canción', usd: tryPrice(() => priceOf(pickMusicModel().model, c.seconds)) });
    if (!c.instrumental && !song?.voice && ((c.clip && c.sing) || song?.audio_asset_id)) lines.push({ what: 'Separar la voz', usd: process.env.ELEVENLABS_API_KEY ? cents(VOICE_USD_MINUTE * minutes) : null });
    const face = !(await activeIdentity(artistId)), n = (song?.cover_asset_id ? 0 : 1) + (c.clip ? 9 : 0) + (face ? 6 : 0);
    if (n) lines.push({ what: `Unas ${n} imágenes (${[!song?.cover_asset_id && 'portada', face && 'rostro', c.clip && 'escenas'].filter(Boolean).join(', ')})`, usd: tryPrice(() => { pickModel(); return n * config.imageUsd; }) });
    if (c.clip && c.sing) lines.push({ what: `${c.sing} escenas cantando a cámara`, usd: tryPrice(() => perSecond('lipsync') * c.sing * 7) });
    if (c.clip && c.animate) lines.push({ what: `${c.animate} escenas animadas`, usd: tryPrice(() => perSecond('animate') * c.animate * 6) });
    lines.push({ what: 'Montar, crear los clips y publicar', usd: 0, note: 'Lo hace la app' });
  }
  const usd = cents(lines.reduce((n, l) => n + (l.usd ?? 0), 0));
  return { lines, usd, budget: Math.max(0.5, Math.ceil(usd * 1.3 * 10) / 10), missing: lines.filter((l) => l.usd === null).map((l) => l.what) };
}

// ---------- Pasos

const songOf = (p: Production) => p.config.songId ? songById(p.config.songId) : one('SELECT * FROM songs WHERE production_id=$1', [p.id]);
const clipOf = (p: Production) => one('SELECT * FROM videoclips WHERE production_id=$1', [p.id]);
const auto = (p: Production) => p.kind === 'photo' || !p.config.review;

async function idea(p: Production): Promise<Out> {
  if (p.config.songId || p.config.brief.trim() || await songOf(p)) return 'next';
  const r = await nextIdea(p.artist_id); if (!r) return 'next';
  p.config.brief = r.idea; await db().query('UPDATE productions SET config=$2 WHERE id=$1', [p.id, p.config]);
  await event(p, `Próxima canción: ${r.idea} Motivo: ${r.why}`); return 'next';
}
async function lyrics(p: Production): Promise<Out> {
  const s = await songOf(p); if (s?.audio_asset_id) return 'next';
  if (!s) { await writeSong(p.artist_id, { brief: p.config.brief, seconds: p.config.seconds, instrumental: p.config.instrumental, productionId: p.id }); return WAIT; }
  if (s.writing === 'working') return WAIT;
  if (s.writing === 'failed' || !s.sections.length) { if (p.data.ok.rewrite) { await rewriteSong(s.id); await spendGrants(p); return WAIT; } throw new Ask({ code: 'rewrite', text: s.writing_error || 'Esta canción todavía no tiene letra.', link: '#musica', go: 'Escribirla otra vez' }); }
  if (!auto(p) && !p.data.ok.lyrics) throw new Ask({ code: 'lyrics', text: `Lee la letra de «${s.title}». Puedes cambiarla antes de grabar.`, link: '#musica', go: 'Me gusta, grabar' });
  await event(p, `Letra escrita: «${s.title}»${s.critique ? `. Crítico: ${s.critique}` : ''}`); return 'next';
}
async function record(p: Production): Promise<Out> {
  const s = await songOf(p); if (s.audio_asset_id) return 'next';
  const takes = await rows('SELECT t.*, a.duration_ms FROM song_takes t LEFT JOIN assets a ON a.id=t.asset_id WHERE song_id=$1 ORDER BY t.created_at DESC', [s.id]), ready = takes.find((t) => t.status === 'review');
  if (takes.some((t) => ['queued', 'generating'].includes(t.status))) return WAIT;
  if (ready) {
    if (auto(p) && ready.duration_ms >= ready.seconds * 600) { await reviewSongTake(ready.id, 'approve'); await event(p, `Canción grabada: «${s.title}»`); return 'next'; }
    throw new Ask({ code: 'song', text: auto(p) ? `«${s.title}» ha salido más corta de lo pedido. Escúchala.` : `Escucha «${s.title}» y apruébala o descártala.`, link: '#musica', watch: true });
  }
  if (takes.length && !p.data.ok.song_again) throw new Ask({ code: 'song_again', text: takes[0].status === 'failed' ? `No se pudo grabar: ${takes[0].error_message}` : 'Descartaste esa grabación. Cambia la letra o el estilo si quieres y grabamos otra.', link: '#musica', go: 'Grabar otra vez' });
  const { usd } = await recordSong(s.id);
  await buy(p, `song:${takes.length}`, usd, 'Grabar la canción', () => recordSong(s.id, { usd })); return WAIT;
}
async function voice(p: Production): Promise<Out> {
  const s = await songOf(p), sings = p.kind === 'photo' || (p.config.clip && p.config.sing > 0);
  // Si el motor de música ya dio los tiempos de la letra, separar la voz solo hace falta para que cante a cámara.
  if (s.voice || s.instrumental || (s.lyric_lines && !sings) || p.data.ok.skip_voice) return 'next';
  if (s.voice_status === 'working') return WAIT;
  if (s.voice_status === 'failed' && !p.data.ok.voice) throw new Ask({ code: 'voice', text: `No se pudo preparar la voz: ${s.voice_error}`, link: '#videoclips', go: 'Intentarlo otra vez', skip: p.kind === 'release' });
  const seconds = (await one('SELECT duration_ms FROM assets WHERE id=$1', [s.audio_asset_id])).duration_ms / 1000;
  await buy(p, `voice:${s.id}`, VOICE_USD_MINUTE * seconds / 60, 'Separar la voz', () => prepareVoice(s.id)); return WAIT;
}

const GENS = `SELECT g.*, a.face FROM image_generations g JOIN image_collections c ON c.id=g.collection_id LEFT JOIN assets a ON a.id=g.asset_id WHERE c.artist_id=$1`;
/** Resuelve imágenes encargadas: null cuando no queda ninguna pendiente. */
async function settle(p: Production, list: any[], what: string): Promise<Out | null> {
  if (list.some((g) => ['queued', 'generating'].includes(g.status))) return WAIT;
  const review = list.filter((g) => g.status === 'review'); if (!review.length) return null;
  if (!auto(p)) throw new Ask({ code: 'images', text: `Aprueba ${what}: ${review.length} ${review.length === 1 ? 'imagen' : 'imágenes'} por revisar.`, link: '#imagen', watch: true });
  for (const g of review) {
    if (['match', 'not_applicable'].includes(g.identity_check)) { await approve(g.id); continue; }
    // Un rostro que no se parece se repite una sola vez; si vuelve a fallar, decide una persona.
    if (g.parent_id || g.identity_check === 'unavailable') throw new Ask({ code: 'images', text: `En ${what} no se puede asegurar que sea la misma cara. Mírala y decide.`, link: '#imagen', watch: true });
    await buy(p, `again:${g.id}`, config.imageUsd, 'Repetir una imagen que no se parecía', () => regenerate(g.id));
  }
  return WAIT;
}
const failedImage = async (p: Production, list: any[], what: string) => { const f = list.at(-1); if (f && ['failed', 'rejected', 'canceled'].includes(f.status) && !p.data.ok.image_again) throw new Ask({ code: 'image_again', text: f.status === 'failed' ? `No se pudo crear ${what}: ${f.error_message}` : `Descartaste ${what}.`, link: '#imagen', go: 'Crear otra', skip: true }); };

async function face(p: Production): Promise<Out> {
  if (!p.config.clip && (await songOf(p)).cover_asset_id) return 'next';
  const artist = await one('SELECT * FROM artists WHERE id=$1', [p.artist_id]);
  if (await activeIdentity(p.artist_id)) {
    const sheet = await rows(`${GENS} AND c.template='identity_sheet' AND g.status IN ('queued','generating','review') ORDER BY g.created_at`, [p.artist_id]);
    if (!sheet.length || !auto(p)) return 'next';
    if (sheet.some((g) => g.status !== 'review')) return WAIT;
    for (const g of sheet) if (g.identity_check === 'match') await approve(g.id); else await reject(g.id, 'No se parecía lo suficiente');
    return 'next';
  }
  if (artist.origin === 'manual') throw new Ask({ code: 'identity', text: `Falta la foto de ${artist.name}. Súbela y fija su identidad para que salga siempre con la misma cara.`, link: '#imagen', watch: true });
  const list = await rows(`${GENS} AND g.shot='casting' ORDER BY g.created_at`, [p.artist_id]), review = list.filter((g) => g.status === 'review');
  if (list.some((g) => ['queued', 'generating'].includes(g.status))) return WAIT;
  if (!review.length) { await failedImage(p, list, 'el rostro'); pickModel(undefined, artist.image_model); await buy(p, `casting:${list.length}`, 3 * config.imageUsd, 'Proponer tres rostros', () => createCollection({ artistId: p.artist_id, shots: [{ shot: 'casting', count: 3 }], name: 'Propuestas de rostro', productionId: p.id }, 'ai')); return WAIT; }
  if (!auto(p)) throw new Ask({ code: 'casting', text: `Elige el rostro de ${artist.name}.`, link: '#imagen', watch: true });
  const best = review.filter((g) => g.face).sort((a, b) => b.face.box.w * b.face.box.h - a.face.box.w * a.face.box.h)[0]; if (!best) throw new Ask({ code: 'casting', text: 'En las propuestas no se ve bien ningún rostro. Elige tú o crea otras.', link: '#imagen', watch: true });
  await buy(p, 'sheet', 3 * config.imageUsd, 'Fijar el rostro desde tres ángulos', () => approve(best.id, { sheet: true })); return WAIT;
}
async function cover(p: Production): Promise<Out> {
  const s = await songOf(p); if (s.cover_asset_id || p.data.ok.skip_image_again) return 'next';
  const list = await rows(`${GENS} AND c.production_id=$2 AND g.shot='cover_portrait' ORDER BY g.created_at`, [p.artist_id, p.id]), open = await settle(p, list, 'la portada'); if (open) return open;
  await failedImage(p, list, 'la portada');
  await buy(p, `cover:${list.length}`, config.imageUsd, 'Crear la portada', () => createCollection({ artistId: p.artist_id, shots: [{ shot: 'cover_portrait', count: 1 }], name: `Portada de ${s.title}`, songId: s.id, title: s.title, brief: s.notes.slice(0, 1000), productionId: p.id }, 'ai')); return WAIT;
}

/** Una escena que no se puede resolver con garantías pasa a movimiento de cámara: el videoclip sale entero y sin labios falsos. */
const fallback = async (p: Production, sceneId: string, why: string) => { await editScene(sceneId, { mode: 'camera' }); await event(p, why); };
async function clip(p: Production): Promise<Out> {
  if (p.kind === 'release' && !p.config.clip) return 'next';
  const s = await songOf(p); let c = await clipOf(p);
  if (!c) {
    if (p.kind === 'photo') { const r = await createPerformance(p.artist_id, { photoId: p.config.photoId!, songId: s.id, seconds: p.config.seconds, fromMs: p.config.fromMs, format: p.config.format, move: p.config.move!, hd: !!p.config.hd, lyrics: p.config.lyrics !== false, productionId: p.id }); await event(p, `Tramo elegido: de ${clock(r.fromMs)} a ${clock(r.toMs)}`); c = await clipOf(p); }
    else {
      let { sing, animate } = p.config; if (!s.voice) sing = 0;
      for (const [mode, n] of [['lipsync', sing], ['animate', animate]] as const) if (n) try { pickVideoModel(mode); } catch (e: any) { if (!p.data.ok.skip_engine) throw new Ask({ code: 'engine', text: e.message, skip: true, watch: true }); if (mode === 'lipsync') sing = 0; else animate = 0; }
      if (p.data.ok.skip_engine) await event(p, 'Sin motor de vídeo: el videoclip se hace con imágenes en movimiento, sin canto a cámara');
      await createClip(p.artist_id, { songId: s.id, title: s.title, concept: p.config.brief, format: p.config.format, productionId: p.id, settings: { pace: 'medium', sing, animate, director: aiConfigured() ? 'ai' : 'template', look: 'none', lyrics: !!s.lyric_lines, title: true, hd: false } }); return WAIT;
    }
  }
  if (c.status === 'preparing') return WAIT;
  if (c.status === 'failed') throw new Ask({ code: 'clip', text: `No se pudo preparar el videoclip: ${c.error_message ?? 'error desconocido'}`, link: `#videoclips?id=${c.id}`, watch: true });
  let d: any = await detail(c.id);
  const images = await rows(`${GENS} AND c.production_id=$2 AND g.shot<>ALL('{casting,cover_portrait}') ORDER BY g.created_at`, [p.artist_id, p.id]), open = await settle(p, images, 'las escenas del videoclip'); if (open) return open;
  if (d.todo.images) { await failedImage(p, images.filter((g) => !images.some((x) => x.parent_id === g.id)), 'una escena'); const n = d.todo.images; await buy(p, `scenes:${images.length}`, n * config.imageUsd, `Crear ${n} ${n === 1 ? 'escena' : 'escenas'}`, () => createImages(c.id, n, undefined, p.id)); return WAIT; }
  const live = d.scenes.filter((x: any) => ['animate', 'lipsync'].includes(x.mode));
  if (live.some((x: any) => x.takes.some((t: any) => ['queued', 'generating'].includes(t.status)))) return WAIT;
  for (const x of live) {
    if (x.missing !== 'take' && x.missing !== 'take_open') continue;
    const t = x.takes.filter((t: any) => t.mode === x.mode).sort((a: any, b: any) => +b.created_at - +a.created_at)[0]; if (!t) continue;
    const n = d.scenes.indexOf(x) + 1, link = `#videoclips?id=${c.id}`;
    if (t.status === 'review') {
      const lips = t.mode !== 'lipsync' || ['ok', 'corrected'].includes(t.sync_check), same = ['match', 'not_applicable'].includes(t.identity_check), unsure = t.sync_check === 'unavailable' || t.identity_check === 'unavailable';
      if (auto(p) && lips && same) { await reviewTake(t.id, 'approve'); continue; }
      if (!auto(p) || p.kind === 'photo' || unsure) throw new Ask({ code: 'take', text: !auto(p) && lips && same ? `Mira la escena ${n} y apruébala.` : `Escena ${n}: ${!lips ? 'los labios no siguen bien la voz' : 'la cara no se parece lo suficiente'}${unsure ? ' o no se pudo comprobar' : ''}. Mírala y decide.`, link, watch: true });
      await reviewTake(t.id, 'reject'); await fallback(p, x.id, `Escena ${n}: descartada porque ${!lips ? 'los labios no seguían la voz' : 'no se parecía al artista'}. Queda con movimiento de cámara`);
    } else if (['failed', 'rejected', 'canceled'].includes(t.status)) {
      if (p.kind === 'release' && auto(p)) await fallback(p, x.id, `Escena ${n}: no salió (${t.error_message ?? 'descartada'}). Queda con movimiento de cámara`);
      else if (!p.data.ok.take_again) throw new Ask({ code: 'take_again', text: t.status === 'failed' ? `No salió la escena ${n}: ${t.error_message}` : `Descartaste la escena ${n}. Se puede generar otra; vuelve a costar.`, link, go: 'Generar otra' });
    }
  }
  d = await detail(c.id);
  if (d.scenes.some((x: any) => x.missing === 'take_open')) return WAIT;
  if (d.todo.takes) {
    const model = p.config.model, e = await createTakes(c.id, { model }), n = d.scenes.reduce((k: number, x: any) => k + x.takes.length, 0);
    if (e.usd === null && !p.data.ok.no_price) throw new Ask({ code: 'no_price', text: `Hacen falta ${Math.ceil(e.seconds)} segundos de vídeo y este motor no informa de su precio por adelantado. Compruébalo en su web.`, go: 'Lo acepto' });
    await buy(p, `takes:${n}`, e.usd ?? 0, `${p.kind === 'photo' ? 'Hacer que cante' : 'Animar escenas'}: ${Math.ceil(e.seconds)} segundos`, () => createTakes(c.id, { seconds: e.seconds, model })); return WAIT;
  }
  return 'next';
}
async function render(p: Production): Promise<Out> {
  const c = await clipOf(p); if (!c) return 'next';
  const kind = p.kind === 'photo' ? 'teaser' : 'full', r = await one('SELECT * FROM video_renders WHERE clip_id=$1 AND kind=$2 ORDER BY created_at DESC LIMIT 1', [c.id, kind]), link = `#videoclips?id=${c.id}`;
  if (!r || (['failed', 'rejected'].includes(r.status) && p.data.ok.render)) { const w = c.settings.window; await createRender(c.id, { kind, format: c.format, ...(w ? { fromMs: w.fromMs, toMs: w.toMs } : {}) }); await spendGrants(p); return WAIT; }
  if (['queued', 'rendering'].includes(r.status)) return WAIT;
  if (['failed', 'rejected'].includes(r.status)) throw new Ask({ code: 'render', text: r.status === 'failed' ? `Falló el montaje: ${r.error_message}` : 'Descartaste el montaje. Cambia lo que quieras en Videoclips.', link, go: 'Montar otra vez' });
  if (r.status === 'review') {
    // En «Animar mi foto» el resultado siempre lo mira la persona.
    if (!auto(p) || p.kind === 'photo') throw new Ask({ code: 'render_ok', text: p.kind === 'photo' ? 'Tu vídeo está listo. Míralo y apruébalo si te gusta.' : 'El videoclip está montado. Míralo y apruébalo.', link, watch: true });
    await reviewRender(r.id, 'approve');
  }
  await event(p, p.kind === 'photo' ? 'Vídeo aprobado' : 'Videoclip terminado'); return 'next';
}
async function shorts(p: Production): Promise<Out> {
  if (!p.config.shorts || p.data.ok.skip_shorts) return 'next';
  const s = await songOf(p), list = await rows('SELECT * FROM shorts WHERE production_id=$1', [p.id]);
  if (!list.length) { const r = await createShorts(p.artist_id, { productionId: p.id, songId: s.id, count: p.config.shorts, length: 'mix', format: '9:16', pace: 'medium', lyrics: s.lyric_lines ? 'mix' : 'none', look: 'none', hooks: [], ending: '', videoIds: [] }); if (r.why) await event(p, r.why); return WAIT; }
  if (list.some((x) => ['queued', 'rendering'].includes(x.status))) return WAIT;
  const review = list.filter((x) => x.status === 'review').map((x) => x.id);
  if (review.length) { if (!auto(p)) throw new Ask({ code: 'shorts', text: `Mira los ${review.length} vídeos para redes y aprueba los que quieras publicar.`, link: '#redes', watch: true }); await reviewShorts(review, 'approve'); }
  const done = await one(`SELECT count(*)::int AS n FROM shorts WHERE production_id=$1 AND status='approved'`, [p.id]);
  if (!done.n) throw new Ask({ code: 'shorts_none', text: 'No quedó ningún vídeo para redes aprobado.', link: '#redes', skip: true, watch: true });
  await event(p, `${done.n} ${done.n === 1 ? 'vídeo' : 'vídeos'} para redes`); return 'next';
}
/** Archivos de esta producción que se pueden publicar. */
const OUTPUT = `SELECT asset_id FROM shorts WHERE production_id=$1 AND status='approved' AND asset_id IS NOT NULL UNION SELECT r.asset_id FROM video_renders r JOIN videoclips c ON c.id=r.clip_id WHERE c.production_id=$1 AND r.status='approved' AND r.kind='full'`;
async function posts(p: Production): Promise<Out> {
  if (!p.config.publish || p.data.ok.skip_accounts || p.data.ok.skip_posts) { await event(p, 'Listo para publicar cuando quieras'); return 'next'; }
  const artist = await one('SELECT * FROM artists WHERE id=$1', [p.artist_id]), accounts = await rows(`SELECT * FROM social_accounts WHERE artist_id=$1 AND status='connected'`, [p.artist_id]), s = await songOf(p);
  if (!accounts.length) throw new Ask({ code: 'accounts', text: `${artist.name} no tiene ninguna red conectada.`, link: '#cuentas', skip: true, watch: true });
  const tomorrow = new Intl.DateTimeFormat('en-CA', { timeZone: artist.timezone }).format(Date.now() + 86400_000), used = (id: string) => one(`SELECT 1 FROM post_assets p JOIN post_targets t ON t.post_id=p.post_id WHERE p.asset_id=$1`, [id]);
  const write = async (assetId: string, targets: { platform: string; format: string }[]): Promise<Record<string, Written | undefined>> => aiConfigured() && targets.length ? Object.fromEntries((await writeCopy({ artistId: p.artist_id, brief: p.config.brief || `Nueva canción: ${s.title}`, songId: s.id, assetIds: [assetId], targets })).map((v) => [v.key.split(':')[0], { title: v.title, caption: v.caption, hashtags: v.hashtags }])) : {};
  const full = await one(`SELECT r.asset_id FROM video_renders r JOIN videoclips c ON c.id=r.clip_id WHERE c.production_id=$1 AND r.status='approved' AND r.kind='full' ORDER BY r.created_at DESC LIMIT 1`, [p.id]), tube = accounts.find((a) => a.platform === 'youtube'), skipped: string[] = [];
  if (full && tube && !(await used(full.asset_id))) {
    const t = (await write(full.asset_id, [{ platform: 'youtube', format: 'video' }])).youtube, title = `${artist.name} - ${s.title} (Videoclip oficial)`.replace(/[<>]/g, '').slice(0, connector('youtube').titleMax);
    try { await createPost({ artistId: p.artist_id, songId: s.id, brief: 'Videoclip', assetIds: [full.asset_id], targets: [{ accountId: tube.id, format: 'video', title, caption: s.title, ...t, scheduledAt: zonedTime(tomorrow, 0, 18, artist.timezone).toISOString() }] }, 'ai', 'propose'); }
    catch (e) { if (!(e instanceof UserError)) throw e; skipped.push(e.message); }
  }
  const ready = []; for (const x of await rows(`SELECT id, asset_id FROM shorts WHERE production_id=$1 AND status='approved' AND asset_id IS NOT NULL ORDER BY created_at, id`, [p.id])) if (!(await used(x.asset_id))) ready.push(x.id);
  if (ready.length) skipped.push(...(await scheduleShorts(p.artist_id, { ids: ready, accountIds: accounts.filter((a) => SHORT_FORMATS[a.platform]).map((a) => a.id), from: tomorrow, perDay: 1, everyDays: 1 }, { write })).skipped);
  const { n } = await one(`SELECT count(*)::int AS n FROM post_targets t JOIN post_assets a ON a.post_id=t.post_id WHERE a.asset_id IN (${OUTPUT}) AND t.status<>'canceled'`, [p.id]);
  await event(p, `${n} publicaciones ${artist.approval_mode === 'manual' ? 'esperan tu aprobación en Publicaciones' : 'programadas'}${skipped.length ? `. Avisos: ${[...new Set(skipped)].join(' ')}` : ''}`);
  return 'next';
}
export const RESULTS_HOURS = 72;
async function results(p: Production): Promise<Out> {
  const list = await rows(`SELECT DISTINCT t.id, t.status, t.published_at FROM post_targets t JOIN post_assets a ON a.post_id=t.post_id WHERE a.asset_id IN (${OUTPUT}) AND t.status<>'canceled'`, [p.id]);
  if (list.some((t) => ['draft', 'pending_approval', 'scheduled', 'publishing'].includes(t.status))) return 'idle';
  const out = list.filter((t) => t.status === 'published'); if (!out.length) return 'next';
  if (Math.max(...out.map((t) => +t.published_at)) > Date.now() - RESULTS_HOURS * 3600_000) return 'idle';
  const all = await postResults(p.artist_id, 365), mine = all.filter((x) => out.some((t) => t.id === x.id)), seen = mine.filter((x) => x.views !== null), best = seen[0];
  await event(p, seen.length ? `Resultados: ${seen.reduce((n, x) => n + x.views, 0)} visualizaciones en ${seen.length} publicaciones. La mejor, ${best.platform} con ${best.views}` : 'Publicado. Las redes todavía no dan estadísticas');
  if (aiConfigured() && all.filter((x) => x.views !== null).length >= MIN_POSTS_FOR_INSIGHTS) await enqueue('recommend', { artistId: p.artist_id }, { dedupeKey: `recommend:${p.artist_id}`, maxAttempts: 3 });
  return 'next';
}
const RUN: Record<Step, (p: Production) => Promise<Out>> = { idea, lyrics, record, voice, face, cover, clip, render, shorts, posts, results };
const clock = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;

// ---------- Motor

const load = (id: string) => one<Production>('SELECT * FROM productions WHERE id=$1', [id]);
const kick = (id: string) => enqueue('production', { productionId: id }, { dedupeKey: `production:${id}`, maxAttempts: 5 });

export const productionHandler: Handler = {
  async run(job) {
    const p = await load(job.payload.productionId); if (!p || !['running', 'waiting'].includes(p.status)) return;
    if ((await one('SELECT status FROM artists WHERE id=$1', [p.artist_id])).status !== 'active') return void await stop(p, 'El artista no está activo');
    const steps: readonly Step[] = STEPS[p.kind];
    for (;;) {
      let out: Out;
      try { out = await RUN[p.step](p); } catch (e) {
        if (!(e instanceof Ask) && !(e instanceof UserError)) throw e;
        const info: AskInfo = e instanceof Ask ? e.info : { code: 'problem', text: e.message, watch: e.status === 429, skip: ['cover', 'shorts', 'posts'].includes(p.step) };
        return void await pause(p, info);
      }
      const again = await one(`UPDATE productions SET status='running', ask=NULL, updated_at=now(), step=$2 WHERE id=$1 AND status IN ('running','waiting') RETURNING id`, [p.id, out === 'next' ? steps[steps.indexOf(p.step) + 1] ?? p.step : p.step]);
      if (!again) return; // cancelada mientras tanto
      if (out === 'idle') return; // el planificador vuelve a mirar cada pocos minutos
      if (out !== 'next') return { waitMs: out.wait };
      const next = steps[steps.indexOf(p.step) + 1];
      if (!next) { await db().query(`UPDATE productions SET status='done', finished_at=now() WHERE id=$1`, [p.id]); await notify('info', p.kind === 'photo' ? 'Tu vídeo está terminado' : `Producción terminada: «${(await songOf(p)).title}»`); return; }
      p.step = next;
    }
  },
  async onDead(job, e) { const p = await load(job.payload.productionId); if (p) await pause(p, { code: 'problem', text: e.message.slice(0, 500), go: 'Intentarlo otra vez' }); },
};
async function pause(p: Production, info: AskInfo) {
  const same = p.data.asked === `${p.step}:${info.code}:${info.text}`;
  if (!(await one(`UPDATE productions SET status='waiting', ask=$2, data=jsonb_set(data,'{asked}',to_jsonb($3::text)), updated_at=now() WHERE id=$1 AND status IN ('running','waiting') RETURNING id`, [p.id, info, `${p.step}:${info.code}:${info.text}`])) || same) return;
  await notify('warn', `${(await one('SELECT name FROM artists WHERE id=$1', [p.artist_id])).name}: te necesito`, info.text.slice(0, 300));
}
const stop = async (p: Production, why: string) => { await db().query(`UPDATE productions SET status='canceled', ask=NULL, finished_at=now(), updated_at=now() WHERE id=$1 AND status IN ('running','waiting')`, [p.id]); await event(p, `Detenida: ${why}`); };

export async function startProduction(artistId: string, kind: 'release' | 'photo', c: Config, budget: number) {
  const a = await one('SELECT status FROM artists WHERE id=$1', [artistId]); if (a?.status !== 'active') throw new UserError('Primero aprueba este artista.', 409);
  if (c.songId && (await songById(c.songId)).artist_id !== artistId) throw new UserError('Esa canción no es de este artista.');
  if (kind === 'photo') {
    if (!(await songById(c.songId!)).audio_asset_id) throw new UserError('Esa canción todavía no tiene audio.', 409);
    const photo = await one<Asset>(`SELECT * FROM assets WHERE id=$1 AND artist_id=$2 AND mime='image/jpeg' AND review='approved'`, [c.photoId, artistId]); if (!photo) throw new UserError('Esa foto no es de este artista.');
    // Se comprueba antes de gastar nada en la voz.
    const box = await faceOf(photo); if (!box) throw new UserError('En esa foto no se ve bien el rostro. Usa una nítida, de frente y con la boca despejada.'); if (box.w < 0.07) throw new UserError('El rostro sale demasiado pequeño. Usa una foto más cercana.');
    pickVideoModel('lipsync', c.model);
  }
  const p = await one<Production>('INSERT INTO productions(artist_id,kind,step,config,data,budget_usd) VALUES($1,$2,$3,$4,$5,$6) RETURNING *', [artistId, kind, STEPS[kind][0], c, { ok: {}, paid: {} }, budget]);
  await event(p!, `Empieza con un presupuesto de ${money(budget)}`); await kick(p!.id); return p!;
}
export async function continueProduction(id: string, o: { skip?: boolean; addUsd?: number } = {}) {
  await tx(async (c) => {
    const p = await one<Production>('SELECT * FROM productions WHERE id=$1 FOR UPDATE', [id], c); if (!p) throw new UserError('Producción no encontrada', 404);
    if (p.status !== 'waiting' || !p.ask) throw new UserError('Esta producción no está esperando nada.', 409);
    if (o.skip && !p.ask.skip) throw new UserError('Este paso no se puede saltar.', 409);
    if (p.ask.code === 'budget' && !((o.addUsd ?? 0) >= p.ask.usd! - 0.005)) throw new UserError('Confirma cuánto autorizas para seguir.', 409);
    p.data.ok[o.skip ? `skip_${p.ask.code === 'problem' ? { cover: 'image_again', shorts: 'shorts', posts: 'posts' }[p.step as string] : p.ask.code === 'shorts_none' ? 'shorts' : p.ask.code}` : p.ask.code] = true; delete p.data.asked;
    await c.query(`UPDATE productions SET status='running', ask=NULL, data=$2, budget_usd=budget_usd+$3, updated_at=now() WHERE id=$1`, [id, p.data, o.addUsd ?? 0]);
  });
  await kick(id);
}
export async function cancelProduction(id: string) { const p = await load(id); if (!p) throw new UserError('Producción no encontrada', 404); await stop(p, 'la paraste tú. Lo ya creado se conserva'); }

export async function productionView(id: string) {
  const p = await load(id); if (!p) throw new UserError('Producción no encontrada', 404);
  const s = await songOf(p), c = await clipOf(p), [events, renders, list, targets] = await Promise.all([rows('SELECT step, text, usd, created_at FROM production_events WHERE production_id=$1 ORDER BY id DESC LIMIT 60', [id]),
    c ? rows(`SELECT id, kind, status, progress, asset_id FROM video_renders WHERE clip_id=$1 AND kind<>'draft' ORDER BY created_at DESC LIMIT 1`, [c.id]) : [], rows(`SELECT id, status, asset_id FROM shorts WHERE production_id=$1 AND status<>'rejected' ORDER BY created_at, id`, [id]),
    rows(`SELECT t.status, count(DISTINCT t.id)::int AS n FROM post_targets t JOIN post_assets a ON a.post_id=t.post_id WHERE a.asset_id IN (${OUTPUT}) GROUP BY 1`, [id])]);
  return { ...p, data: undefined, steps: STEPS[p.kind], events, song: s && { id: s.id, title: s.title, audio_asset_id: s.audio_asset_id, cover_asset_id: s.cover_asset_id }, clip: c && { id: c.id, title: c.title }, render: renders[0] ?? null, shorts: list, targets };
}
export const listProductions = (artistId: string | null) => rows(`SELECT p.id, p.artist_id, p.kind, p.status, p.step, p.ask, p.budget_usd, p.spent_usd, p.created_at, p.finished_at, a.name AS artist, s.title AS song, r.asset_id FROM productions p JOIN artists a ON a.id=p.artist_id
  LEFT JOIN songs s ON s.id=coalesce((p.config->>'songId')::uuid,(SELECT id FROM songs WHERE production_id=p.id LIMIT 1)) LEFT JOIN LATERAL (SELECT r.asset_id FROM videoclips c JOIN video_renders r ON r.clip_id=c.id WHERE c.production_id=p.id AND r.kind<>'draft' AND r.asset_id IS NOT NULL ORDER BY r.created_at DESC LIMIT 1) r ON true
  WHERE $1::uuid IS NULL OR p.artist_id=$1 ORDER BY p.created_at DESC LIMIT 50`, [artistId]);

// ---------- Piloto automático

export async function setPilot(artistId: string, b: { enabled: boolean; everyDays: number; config: Config; budget: number; monthly: number }) {
  const a = await one('SELECT status FROM artists WHERE id=$1', [artistId]); if (a?.status !== 'active') throw new UserError('Primero aprueba este artista.', 409);
  if (b.enabled && b.monthly < b.budget) throw new UserError('El tope mensual no puede ser menor que el de cada canción.');
  return one(`INSERT INTO autopilots(artist_id,enabled,every_days,config,budget_usd,monthly_usd,next_run_at) VALUES($1,$2,$3,$4,$5,$6,CASE WHEN $2 THEN now() END)
    ON CONFLICT (artist_id) DO UPDATE SET enabled=$2, every_days=$3, config=$4, budget_usd=$5, monthly_usd=$6, updated_at=now(), next_run_at=CASE WHEN NOT $2 THEN NULL WHEN autopilots.enabled THEN autopilots.next_run_at ELSE now() END RETURNING *`,
    [artistId, b.enabled, b.everyDays, b.config, b.budget, b.monthly]);
}
export const pilotOf = (artistId: string) => one('SELECT * FROM autopilots WHERE artist_id=$1', [artistId]);
/** Se llama cada minuto. Pone en marcha lo que toca y vuelve a mirar lo que esperaba algo. */
export async function autopilotTick() {
  for (const p of await rows(`SELECT id FROM productions WHERE (status='waiting' AND (ask->>'watch')::boolean) OR (status='running' AND updated_at<now()-CASE WHEN step='results' THEN interval '30 minutes' ELSE interval '2 minutes' END)`)) await kick(p.id);
  // Mientras una canción siga en producción no empieza otra; esperar resultados no cuenta.
  for (const a of await rows(`SELECT u.* FROM autopilots u JOIN artists a ON a.id=u.artist_id WHERE u.enabled AND a.status='active' AND u.next_run_at<=now()
      AND NOT EXISTS(SELECT 1 FROM productions p WHERE p.artist_id=u.artist_id AND p.kind='release' AND p.status IN ('running','waiting') AND p.step<>'results')`)) {
    // Quien cambia la fecha es quien arranca: dos procesos a la vez no crean dos canciones.
    if (await one(`UPDATE autopilots SET next_run_at=now()+make_interval(days=>every_days) WHERE artist_id=$1 AND next_run_at<=now() AND enabled RETURNING artist_id`, [a.artist_id])) await startProduction(a.artist_id, 'release', ReleaseConfig.parse(a.config), a.budget_usd);
  }
}
