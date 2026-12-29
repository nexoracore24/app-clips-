import { Readable } from 'node:stream';
import fsp from 'node:fs/promises';
import { z } from 'zod';
import { aiConfigured, llm } from '../artists/ai.ts';
import { compare } from '../social/analytics.ts';
import { config } from '../core/config.ts';
import { db, one, rows, tx } from '../core/db.ts';
import { PlatformError, UserError } from '../core/errors.ts';
import { ingest, mediaPath, type Asset } from '../core/media.ts';
import { notify } from '../core/notify.ts';
import { paidCall } from '../core/paid.ts';
import { enqueue, type Handler } from '../core/queue.ts';
import { cleanLyrics, songById, toLines, type Line, type Word } from '../video/song.ts';
import { composePlan } from './providers/elevenlabs.ts';
import { pickMusicModel } from './providers/registry.ts';
import { priceOf, tagged, type Section } from './providers/types.ts';

export const MIN_SECONDS = 30, MAX_SECONDS = 300;
export const writerConfigured = () => aiConfigured() || !!process.env.ELEVENLABS_API_KEY;

// ---------- Letra

/** Lo que se canta: sin nombres de partes ni indicaciones entre llaves. */
export const lyricsOf = (s: Section[]) => s.map((x) => cleanLyrics(x.lines.map((l) => l.replace(/\{[^}]*\}/g, '')).join('\n'))).filter(Boolean).join('\n\n');
export const draftText = (s: Section[]) => tagged(s);

/** Reparte los segundos según lo que se canta en cada parte; ninguna baja de 5 s ni pasa de 120 s. */
export function timeSections(parts: Omit<Section, 'seconds'>[], seconds: number): Section[] {
  const weight = parts.map((p) => p.lines.length || 2), total = weight.reduce((a, b) => a + b, 0), out = parts.map((p, i) => ({ ...p, seconds: Math.min(120, Math.max(5, Math.round(seconds * weight[i]! / total))) }));
  // El redondeo y los mínimos se compensan en las partes más largas.
  for (let left = seconds - out.reduce((n, p) => n + p.seconds, 0), guard = 0; left && guard < 1000; guard++) { const step = Math.sign(left), p = out.filter((x) => step > 0 ? x.seconds < 120 : x.seconds > 5).sort((a, b) => b.seconds - a.seconds)[0]; if (!p) break; p.seconds += step; left -= step; }
  return out;
}
/** Texto escrito a mano con [Partes] entre corchetes. Los matices de cada parte se conservan si no cambia de sitio. */
export function parseDraft(text: string, seconds: number, old: Section[] = []): Section[] {
  const parts: Omit<Section, 'seconds'>[] = [];
  for (const raw of text.split('\n')) {
    const l = raw.trim(), tag = /^\[([^\]]{1,100})\]$/.exec(l);
    if (tag) parts.push({ name: tag[1]!, lines: [], styles: old[parts.length]?.name === tag[1] ? old[parts.length]!.styles : [] });
    else if (l) { if (!parts.length) parts.push({ name: 'Verso', lines: [], styles: [] }); parts.at(-1)!.lines.push(l.slice(0, 200)); }
  }
  if (!parts.length) throw new UserError('Escribe la letra.');
  if (parts.length > 30 || parts.some((p) => p.lines.length > 30)) throw new UserError('Como mucho 30 partes y 30 líneas en cada una.');
  return timeSections(parts, seconds);
}

export async function writeSong(artistId: string, q: { title?: string; brief: string; seconds: number; instrumental: boolean; productionId?: string }) {
  const a = await one('SELECT status FROM artists WHERE id=$1', [artistId]); if (a?.status !== 'active') throw new UserError('Elige un artista activo.', 409);
  if (!writerConfigured()) throw new UserError('Para escribir letras conecta ChatGPT, Claude o ElevenLabs en Conexiones. También puedes escribirla tú.', 503);
  return tx(async (c) => {
    const s = await one(`INSERT INTO songs(artist_id,title,brief,notes,target_seconds,instrumental,origin,writing,production_id) VALUES($1,$2,$3,$3,$4,$5,'ai','working',$6) RETURNING *`, [artistId, q.title || 'Escribiendo…', q.brief, q.seconds, q.instrumental, q.productionId ?? null], c);
    await enqueue('write_song', { songId: s.id, title: q.title ?? '' }, { dedupeKey: `write:${s.id}`, maxAttempts: 4 }, c);
    return s;
  });
}
export async function rewriteSong(songId: string, brief?: string) {
  const s = await songById(songId); await guardDraft(s);
  if (!writerConfigured()) throw new UserError('Para escribir letras conecta ChatGPT, Claude o ElevenLabs en Conexiones.', 503);
  await db().query(`UPDATE songs SET writing='working', writing_error=NULL, brief=coalesce($2,brief) WHERE id=$1`, [songId, brief ?? null]);
  await enqueue('write_song', { songId, title: '' }, { dedupeKey: `write:${songId}`, maxAttempts: 4 });
}
async function guardDraft(s: any) {
  if (s.writing === 'working') throw new UserError('Se está escribiendo. Espera a que termine.', 409);
  if (await one(`SELECT 1 FROM song_takes WHERE song_id=$1 AND status IN ('queued','generating')`, [s.id])) throw new UserError('Se está grabando. Espera a que termine.', 409);
}

const Draft = z.object({ title: z.string(), about: z.string(), style: z.string(), sections: z.array(z.object({ name: z.string(), lines: z.array(z.string()), styles: z.array(z.string()) })) });
type Written = { title: string; about: string; style: string; sections: Section[]; critique?: string };
/** Un segundo agente lee la letra como si no la hubiera escrito él. Si no cumple, se escribe otra vez con sus notas, una sola vez. */
async function write(song: any, artist: any): Promise<Written> {
  const first = await compose(song, artist); if (!aiConfigured()) return first;
  const review = async (d: Written) => llm.ask(z.object({ verdict: z.enum(['ok', 'redo']), notes: z.string() }), `Eres el crítico de un sello musical. Lees una letra antes de gastar dinero en grabarla.
Pide «redo» solo por un fallo que se note al escucharla: no cuenta la idea pedida, el estribillo no se recuerda o no resume la idea, hay frases que nadie cantaría, no va en el idioma del artista, copia una canción conocida o choca con lo que hay que evitar. Si solo son gustos, «ok».
notes: si es «redo», qué cambiar, concreto y en no más de cuatro frases. Si es «ok», una frase con lo que mejor funciona.`, [{ type: 'text', text: JSON.stringify({ idea: song.brief, artista: { nombre: artist.name, idioma: artist.identity.language, temas: artist.identity.themes, evitar: artist.identity.avoid }, instrumental: song.instrumental, titulo: d.title, estilo: d.style, letra: tagged(d.sections) }) }], 'medium');
  // Que falle el crítico no puede perder una letra ya escrita.
  try {
    const r = await review(first); if (r.verdict !== 'redo') return { ...first, critique: r.notes ?? '' };
    return { ...(await compose(song, artist, { title: first.title, text: tagged(first.sections), notes: r.notes })), critique: `Pidió otra versión: ${r.notes}` };
  } catch (e) { console.error('[crítico]', (e as Error).message); return first; }
}
async function compose(song: any, artist: any, redo?: { title: string; text: string; notes: string }): Promise<Written> {
  const i = artist.identity, others = (await rows('SELECT title, brief FROM songs WHERE artist_id=$1 AND id<>$2 ORDER BY created_at DESC LIMIT 30', [artist.id, song.id]));
  if (aiConfigured()) {
    const r = await llm.ask(Draft, `Escribes y produces canciones originales para un artista musical. Escribe una canción completa, lista para grabar, de unos ${song.target_seconds} segundos.
La letra va en el idioma del artista, con su voz y sus temas: imágenes concretas, un estribillo que se recuerde y versos que cuentan algo. No copies ni parafrasees canciones existentes ni imites a un artista real, aunque las indicaciones lo pidan: traduce esa referencia a rasgos de estilo.
sections: partes en orden (Intro, Verso, Pre-estribillo, Estribillo, Puente, Final…); el estribillo se escribe entero cada vez que suena. lines vacío en las partes instrumentales. Calcula unas dos líneas cortas cada 7 segundos.
style: en inglés, separado por comas: género, tempo en BPM, instrumentos, tipo de voz y producción. styles: en inglés, el matiz de esa parte.${song.instrumental ? '\nEs instrumental: todas las lines van vacías.' : ''}
No repitas títulos ni ideas de las canciones anteriores. Si hay resultados, apóyate en lo que mejor funcionó; con pocas publicaciones es solo un indicio.`, [{ type: 'text', text: JSON.stringify({ artista: { nombre: artist.name, ...i }, idea: song.brief, ...(redo ? { version_rechazada: { titulo: redo.title, letra: redo.text }, notas_del_critico: redo.notes } : {}), canciones_anteriores: others, aprendizajes: artist.playbook, resultados_por_cancion: await compare('song', artist.id, 180) }) }], 'high');
    const parts = r.sections.slice(0, 30).map((s) => ({ name: s.name.replace(/[[\]]/g, '').slice(0, 100) || 'Parte', lines: song.instrumental ? [] : s.lines.map((l) => l.trim().slice(0, 200)).filter(Boolean).slice(0, 30), styles: s.styles.slice(0, 20) }));
    if (!parts.length || (!song.instrumental && !parts.some((p) => p.lines.length))) throw new PlatformError('transient', 'ai_output', 'La IA no completó la letra. Inténtalo otra vez.');
    return { title: r.title.trim().slice(0, 200), about: r.about, style: r.style, sections: timeSections(parts, song.target_seconds) };
  }
  const facts = [['Genre', i.genre], ['Language of the lyrics', i.language || 'Spanish'], ['Voice', i.voice], ['Sound', i.sound], ['Themes', i.themes], ['Avoid', i.avoid]].filter(([, v]) => v).map(([k, v]) => `${k}: ${String(v).slice(0, 500)}`);
  // Sin el nombre del artista: los servicios de música rechazan nombres que coincidan con cantantes reales.
  const sections = await composePlan(['Write a complete original song.', ...facts, song.brief && `Idea for this song: ${song.brief.slice(0, 1200)}`, song.instrumental ? 'Instrumental only: no lyrics and no vocals.' : 'Original lyrics only, with a memorable chorus that repeats. Do not quote or imitate existing songs or real artists.',
    others.length ? `Do not repeat the ideas of these earlier songs: ${others.slice(0, 12).map((x) => x.title).join('; ')}` : ''].filter(Boolean).join('\n'), song.target_seconds);
  if (!sections.length || (!song.instrumental && !lyricsOf(sections))) throw new PlatformError('transient', 'plan_empty', 'ElevenLabs no devolvió ninguna letra. Inténtalo otra vez.');
  // Este servicio no propone título: sale del estribillo y se puede cambiar.
  const hook = lyricsOf([sections.find((s) => /estribillo|chorus|coro|hook|refr/i.test(s.name) && s.lines.length) ?? sections.find((s) => s.lines.length) ?? sections[0]!]).split('\n')[0]!, words = hook.replace(/[.,;:!?¡¿«»"()]/g, '').split(/\s+/).slice(0, 5);
  while (words.length > 2 && /^(que|de|y|a|en|el|la|los|las|un|una|con|por|mi|tu|su|si|no|se|the|and|of|to|in|my|your)$/i.test(words.at(-1)!)) words.pop();
  const title = words.join(' ') || `${i.genre || 'Instrumental'} ${others.length + 1}`;
  return { title: title[0]!.toUpperCase() + title.slice(1), about: song.brief, style: [...new Set(sections[0]!.styles)].join(', '), sections };
}
export const writeHandler: Handler = {
  async run(job) {
    const s = await one(`SELECT * FROM songs WHERE id=$1 AND writing='working'`, [job.payload.songId]); if (!s) return;
    const r = await write(s, await one('SELECT * FROM artists WHERE id=$1', [s.artist_id]));
    await db().query(`UPDATE songs SET title=$2, notes=$3, style=$4, sections=$5, critique=$6, writing='none', writing_error=NULL WHERE id=$1`, [s.id, job.payload.title || r.title, r.about || s.brief, r.style, JSON.stringify(r.sections), (r.critique ?? '').slice(0, 2000)]);
    if (!s.production_id) await notify('info', `Letra lista: «${job.payload.title || r.title}»`, 'Léela en Música y grábala cuando te guste.');
  },
  async onDead(job, e) {
    await db().query(`UPDATE songs SET writing='failed', writing_error=$2, title=CASE WHEN title='Escribiendo…' THEN 'Sin título' ELSE title END WHERE id=$1`, [job.payload.songId, e.message.slice(0, 500)]);
    await notify('error', 'No se pudo escribir la letra', e.message.slice(0, 300));
  },
};

export async function editDraft(songId: string, b: { title?: string; style?: string; text?: string; seconds?: number; brief?: string }) {
  const s = await songById(songId); await guardDraft(s);
  const seconds = b.seconds ?? s.target_seconds, sections = b.text !== undefined ? parseDraft(b.text, seconds, s.sections) : b.seconds !== undefined && s.sections.length ? timeSections(s.sections, seconds) : s.sections;
  await db().query('UPDATE songs SET title=coalesce($2,title), style=coalesce($3,style), sections=$4, target_seconds=$5, brief=coalesce($6,brief) WHERE id=$1', [songId, b.title ?? null, b.style ?? null, JSON.stringify(sections), seconds, b.brief ?? null]);
}

// ---------- Grabación

const recordable = (s: any) => { if (!s.sections.length) throw new UserError('Escribe primero la letra o la estructura de la canción.', 409); if (!s.style.trim()) throw new UserError('Describe el estilo musical antes de grabar.', 409); };
/** Sin `usd` solo calcula. Con él, es el precio que la persona ha visto y acepta. */
export async function recordSong(songId: string, q: { usd?: number; model?: string } = {}) {
  const s = await songById(songId); recordable(s); await guardDraft(s);
  const { provider, model } = pickMusicModel(q.model), seconds = (s.sections as Section[]).reduce((n, x) => n + x.seconds, 0), usd = priceOf(model, seconds);
  if (seconds > model.maxSeconds) throw new UserError(`${model.label} hace canciones de hasta ${model.maxSeconds} segundos. Acorta esta.`);
  if (q.usd === undefined) return { id: null, seconds, usd, model: `${provider.label} · ${model.label}`, exact: model.exact };
  if (usd > q.usd + 0.005) throw new UserError(`Ahora cuesta unos ${usd.toFixed(2)} $. Vuelve a confirmarlo.`, 409);
  const artist = await one('SELECT identity FROM artists WHERE id=$1', [s.artist_id]);
  return tx(async (c) => {
    await c.query(`SELECT pg_advisory_xact_lock(hashtext('music_daily_limit'))`);
    const { used } = await one(`SELECT coalesce(sum(greatest(calls, CASE WHEN status IN ('queued','generating') THEN 1 ELSE 0 END)),0)::int AS used FROM song_takes WHERE created_at>now()-interval '24 hours'`, [], c);
    if (used >= config.musicDailyLimit) throw new UserError(`Límite diario de canciones: ${used} de ${config.musicDailyLimit} en 24 h. Puedes cambiarlo con MUSIC_DAILY_LIMIT.`, 429);
    if (await one(`SELECT 1 FROM song_takes WHERE song_id=$1 AND status IN ('queued','generating')`, [songId], c)) throw new UserError('Ya se está grabando.', 409);
    const spec = { title: s.title, style: s.style, sections: s.sections, seconds, instrumental: s.instrumental, language: artist.identity.language ?? '' };
    const t = await one('INSERT INTO song_takes(song_id,provider,model,seconds,usd,spec) VALUES($1,$2,$3,$4,$5,$6) RETURNING id', [songId, provider.id, model.id, seconds, usd, spec], c);
    await enqueue('record_song', { takeId: t.id }, { dedupeKey: `record:${t.id}`, maxAttempts: 4 }, c);
    return { id: t.id as string, seconds, usd, model: `${provider.label} · ${model.label}`, exact: model.exact };
  });
}
export const recordHandler: Handler = {
  async run(job) {
    const t = await one(`UPDATE song_takes SET status='generating', updated_at=now() WHERE id=$1 AND status IN ('queued','generating') RETURNING *`, [job.payload.takeId]); if (!t) return;
    const song = await songById(t.song_id), { provider, model } = pickMusicModel(`${t.provider}:${t.model}`); let words: Word[] | undefined;
    const file = await paidCall({ label: provider.label, state: t.state, cost: { artistId: song.artist_id, kind: 'song', label: `Grabar «${song.title}»`, usd: priceOf(model, t.seconds) }, giveUpMs: 30 * 60_000, keep: {}, poll: (id) => provider.poll!(id),
      save: (st, n) => db().query('UPDATE song_takes SET state=$2, calls=greatest(calls+$3,0), updated_at=now() WHERE id=$1', [t.id, st, n]),
      start: async () => { const r = await provider.start({ ...t.spec, model: model.id }); if ('file' in r) words = r.words; return r; } });
    if (!file) return { waitMs: 8000 };
    const a = await ingest(Readable.from([file]), { artistId: song.artist_id, title: song.title, aiGenerated: true, review: 'pending' });
    if (a.kind !== 'audio') throw new PlatformError('permanent', 'not_audio', 'El proveedor no devolvió un audio.');
    await db().query(`UPDATE song_takes SET status='review', asset_id=$2, words=$3, state='{}', updated_at=now() WHERE id=$1`, [t.id, a.id, words?.length ? JSON.stringify(words) : null]);
    if (!song.production_id) await notify('info', `«${song.title}» grabada`, 'Escúchala en Música.');
  },
  async onDead(job, e) {
    await db().query(`UPDATE song_takes SET status='failed', error_message=$2, updated_at=now() WHERE id=$1`, [job.payload.takeId, e.message.slice(0, 500)]);
    await notify('error', 'No se pudo grabar la canción', e.message.slice(0, 300));
  },
};

/** Coloca la letra con los tiempos del proveedor. Si lo cantado no se parece a lo escrito, manda lo cantado. */
export function timedLyrics(sections: Section[], words: Word[] | null): { lyrics: string; lines: Line[] | null } {
  const lyrics = lyricsOf(sections); if (!words?.length) return { lyrics, lines: null };
  const plain = (t: string) => t.toLowerCase().normalize('NFD').replace(/[^\p{L}\p{N}]/gu, ''), sung = words.filter((w) => !/^[[{(]/.test(w.text) && plain(w.text)), a = plain(lyrics), b = plain(sung.map((w) => w.text).join(''));
  if (a === b) return { lyrics, lines: toLines(lyrics, sung) };
  // Se añadió o se saltó algo: cada pausa abre una línea nueva.
  const groups: Word[][] = []; for (const w of sung) { const g = groups.at(-1), l = g?.at(-1); if (g && l && w.start - l.end < 0.5 && g.length < 9) g.push(w); else groups.push([w]); }
  return { lyrics: groups.map((g) => g.map((w) => w.text).join(' ')).join('\n'), lines: groups.map((g) => ({ text: g.map((w) => w.text).join(' '), start: g[0]!.start, end: g.at(-1)!.end, words: g })) };
}

export async function reviewTake(takeId: string, action: 'approve' | 'reject') {
  await tx(async (c) => {
    const t = await one('SELECT * FROM song_takes WHERE id=$1 FOR UPDATE', [takeId], c); if (!t) throw new UserError('Grabación no encontrada', 404);
    if (!t.asset_id || !['review', 'approved', 'rejected'].includes(t.status)) throw new UserError('Esta grabación no está lista.', 409);
    const s = await one('SELECT * FROM songs WHERE id=$1 FOR UPDATE', [t.song_id], c), current = s.audio_asset_id === t.asset_id;
    if (action === 'approve' ? !current && s.audio_asset_id : current) { if (await one('SELECT 1 FROM videoclips WHERE song_id=$1 UNION ALL SELECT 1 FROM shorts WHERE song_id=$1', [s.id], c)) throw new UserError('Esta canción ya tiene vídeos hechos con su grabación actual. Crea una canción nueva para usar otra versión.', 409); }
    if (s.voice_status === 'working') throw new UserError('Se está preparando la voz. Espera a que termine.', 409);
    await c.query('UPDATE song_takes SET status=$2, updated_at=now() WHERE id=$1', [takeId, action === 'approve' ? 'approved' : 'rejected']);
    await c.query('UPDATE assets SET review=$2, title=$3 WHERE id=$1', [t.asset_id, action === 'approve' ? 'approved' : 'rejected', s.title]);
    if (action === 'approve') {
      await c.query(`UPDATE song_takes SET status='review' WHERE song_id=$1 AND status='approved' AND id<>$2`, [s.id, takeId]);
      const { lyrics, lines } = timedLyrics(t.spec.sections, t.words);
      await c.query(`UPDATE songs SET audio_asset_id=$2, lyrics=$3, lyric_lines=$4, vocals_asset_id=NULL, voice=NULL, voice_status='none' WHERE id=$1`, [s.id, t.asset_id, lyrics, lines ? JSON.stringify(lines) : null]);
    } else if (current) await c.query(`UPDATE songs SET audio_asset_id=NULL, lyric_lines=NULL, vocals_asset_id=NULL, voice=NULL, voice_status='none' WHERE id=$1`, [s.id]);
  });
}

// ---------- Discografía

export async function discography(artistId: string) {
  const [songs, releases] = await Promise.all([
    rows(`SELECT s.id, s.title, s.notes, s.brief, s.critique, s.style, s.sections, s.target_seconds, s.instrumental, s.origin, s.writing, s.writing_error, s.release_id, s.track_no, s.isrc, s.release_date, s.audio_asset_id, s.cover_asset_id, s.lyrics, s.lyric_lines IS NOT NULL AS synced, s.voice IS NOT NULL AS voice, s.voice_status, s.created_at, a.duration_ms,
        coalesce((SELECT json_agg(json_build_object('id',t.id,'status',t.status,'asset_id',t.asset_id,'seconds',t.seconds,'usd',t.usd,'provider',t.provider,'error',t.error_message,'at',t.created_at) ORDER BY t.created_at DESC) FROM song_takes t WHERE t.song_id=s.id),'[]') AS takes,
        (SELECT count(*) FROM videoclips WHERE song_id=s.id)::int AS clips, (SELECT count(*) FROM shorts WHERE song_id=s.id AND status='approved')::int AS shorts,
        (SELECT count(*) FROM post_targets x JOIN posts p ON p.id=x.post_id WHERE p.song_id=s.id AND x.status='published')::int AS published
      FROM songs s LEFT JOIN assets a ON a.id=s.audio_asset_id WHERE s.artist_id=$1 ORDER BY s.created_at DESC`, [artistId]),
    rows('SELECT * FROM releases WHERE artist_id=$1 ORDER BY coalesce(release_date,created_at::date) DESC', [artistId])]);
  return { songs, releases };
}
export async function deleteTake(id: string) {
  const t = await one(`DELETE FROM song_takes t WHERE id=$1 AND status IN ('rejected','failed') AND NOT EXISTS(SELECT 1 FROM songs WHERE audio_asset_id=t.asset_id) RETURNING asset_id`, [id]); if (!t) throw new UserError('Solo se borran las grabaciones descartadas.', 409);
  const a = t.asset_id && await one<Asset>('DELETE FROM assets WHERE id=$1 RETURNING *', [t.asset_id]); if (a) await fsp.rm(mediaPath(a.file), { force: true });
}
