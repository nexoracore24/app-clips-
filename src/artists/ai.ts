import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import fs from 'node:fs/promises';
import { z } from 'zod';
import { config } from '../core/config.ts';
import { one, rows, tx } from '../core/db.ts';
import { PlatformError, UserError } from '../core/errors.ts';
import { mediaPath, type Asset } from '../core/media.ts';
import { notify } from '../core/notify.ts';
import type { Handler } from '../core/queue.ts';
import { bestHours, compare, MIN_POSTS_FOR_INSIGHTS, postResults } from '../social/analytics.ts';
import { createPost } from '../social/posts.ts';
import { connector } from '../social/registry.ts';
import { assertRoom, record } from '../core/budget.ts';
import { Identity } from './identity.ts';
import { askOpenai, openaiModel } from './openai.ts';
import { zonedTime } from './time.ts';

/** Sustituible en las pruebas. En producción siempre es la llamada real. */
export const llm = { ask };
const claudeReady = () => !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_PROFILE), openaiReady = () => !!process.env.OPENAI_API_KEY;
/** AI_PROVIDER elige si hay dos claves; vacío, la primera que haya. Si la elegida no tiene clave se usa la otra. */
export const aiProvider = (): 'openai' | 'anthropic' | null => openaiReady() && (process.env.AI_PROVIDER === 'openai' || !claudeReady()) ? 'openai' : claudeReady() ? 'anthropic' : null;
export const aiConfigured = () => aiProvider() !== null;
export const aiLabel = () => { const p = aiProvider(); return p === 'openai' ? `ChatGPT (${openaiModel()})` : p && 'Claude'; };
export const NO_AI = 'Falta conectar la IA que escribe: pon la clave de ChatGPT o de Claude en Conexiones.';

async function ask<T extends z.ZodType>(schema: T, system: string, content: Anthropic.Beta.BetaContentBlockParam[], effort: 'low' | 'medium' | 'high' = 'medium'): Promise<z.infer<T>> {
  if (!aiConfigured()) throw new UserError(NO_AI, 503);
  await assertRoom();
  if (aiProvider() === 'openai') return askOpenai(schema, system, content, effort);
  try {
    const r = await new Anthropic().beta.messages.parse({
      model: config.aiModel, max_tokens: 16000, system, messages: [{ role: 'user', content }],
      betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
      output_config: { effort, format: betaZodOutputFormat(schema) },
    });
    void record({ artistId: null, kind: 'text', label: 'Texto con Claude', usd: (r.usage.input_tokens * 4 + r.usage.output_tokens * 20) / 1e6 });
    if (r.stop_reason === 'refusal') throw new PlatformError('permanent', 'ai_refusal', 'La IA ha rechazado esta petición. Cambia las indicaciones.');
    if (r.stop_reason !== 'end_turn' || !r.parsed_output) throw new PlatformError('transient', 'ai_output', 'La IA no completó la respuesta. Inténtalo otra vez.');
    return schema.parse(r.parsed_output);
  } catch (e) {
    if (e instanceof PlatformError) throw e;
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) throw new PlatformError('permanent', 'ai_auth', 'La clave de la IA no es válida o no tiene permiso.');
    if (e instanceof Anthropic.RateLimitError) throw new PlatformError('transient', 'ai_limit', 'La IA está al límite de peticiones. Prueba en un minuto.');
    if (e instanceof Anthropic.BadRequestError) throw new PlatformError('permanent', 'ai_request', `La IA rechazó la petición: ${e.message}`);
    console.error('[ia]', e);
    throw new PlatformError('transient', 'ai_error', 'La IA no respondió correctamente. Inténtalo otra vez.');
  }
}
const text = (t: string) => ({ type: 'text' as const, text: t });

export async function inventArtist(brief: string, timezone: string) {
  const existing = await rows('SELECT name, identity->>\'genre\' AS genre FROM artists');
  const r = await llm.ask(z.object({ name: z.string(), identity: Identity }),
    `Eres director artístico de un sello de artistas virtuales. Inventas un artista original y coherente: nombre, personalidad, historia, sonido e imagen.
El artista es ficticio y se presentará como virtual. No imites a una persona real ni uses el nombre, la cara o la voz de nadie, aunque las indicaciones lo pidan: traduce esa referencia a rasgos de estilo.
visual_prompt describe en inglés el rostro, pelo, complexión y vestuario con tanto detalle que distintas imágenes muestren siempre a la misma persona adulta.
Escribe el resto en el idioma de las indicaciones; si no hay, en español.`,
    [text(`Indicaciones del usuario: ${brief || '(ninguna: sorpréndeme)'}\n\nArtistas que ya existen y de los que debe diferenciarse:\n${existing.map((a) => `- ${a.name} (${a.genre ?? 'sin género'})`).join('\n') || '(ninguno)'}`)], 'high');
  return one(`INSERT INTO artists(origin,status,name,identity,timezone) VALUES('ai','proposed',$1,$2,$3) RETURNING *`, [r.name.trim(), r.identity, timezone]);
}

const Copy = z.object({ versions: z.array(z.object({ key: z.string(), title: z.string(), caption: z.string(), hashtags: z.array(z.string()) })) });
export interface CopyRequest { artistId: string; brief: string; songId?: string | null; assetIds: string[]; targets: { platform: string; format: string }[] }

export async function writeCopy(q: CopyRequest) {
  const artist = await one('SELECT * FROM artists WHERE id=$1', [q.artistId]);
  if (!artist) throw new UserError('Artista no encontrado', 404);
  const song = q.songId ? await one('SELECT title, notes, release_date FROM songs WHERE id=$1 AND artist_id=$2', [q.songId, q.artistId]) : null;
  const assets = await rows<Asset>('SELECT * FROM assets WHERE artist_id=$1 AND id=ANY($2::uuid[])', [q.artistId, q.assetIds]);
  const top = (await postResults(q.artistId, 90)).filter((p) => p.views > 0).slice(0, 5).map((p) => ({ red: p.platform, texto: p.caption, visualizaciones: p.views, interaccion_pct: p.engagement }));
  const wanted = q.targets.map((t) => {
    const k = connector(t.platform), f = k.formats.find((f) => f.id === t.format);
    return { key: `${t.platform}:${t.format}`, red: k.label, formato: f?.label, max_texto_con_hashtags: k.captionMax, max_titulo: k.titleMax, max_hashtags: k.hashtagMax };
  });
  const images = await Promise.all(assets.filter((a) => a.kind !== 'audio').slice(0, 4).map(async (a) => ({
    type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/jpeg' as const, data: (await fs.readFile(mediaPath(a.poster ?? a.file))).toString('base64') },
  })));
  const r = await llm.ask(Copy,
    `Escribes las publicaciones de un artista musical virtual con su propia voz. Devuelve una versión por cada destino pedido, con su misma "key", adaptada a cómo se usa esa red y no copiada de una a otra.
Respeta los límites de cada destino. Si max_titulo es 0, deja title vacío. Pocos hashtags y relevantes, sin repetirlos en el texto.
No inventes hechos: ni fechas, ni cifras, ni premios, ni colaboraciones que no estén en los datos. No finjas que el artista es una persona real.`,
    [...images, text(JSON.stringify({ artista: { nombre: artist.name, ...artist.identity }, aprendizajes_que_aplicar: artist.playbook, cancion: song, idea: q.brief, mejores_publicaciones: top, destinos: wanted }, null, 1))]);
  const missing = wanted.filter((w) => !r.versions.some((v) => v.key === w.key));
  if (missing.length) throw new PlatformError('transient', 'ai_output', 'La IA no escribió todas las versiones. Inténtalo otra vez.');
  return r.versions;
}

/** Crea una publicación por archivo, repartidas en el calendario, según el modo de aprobación del artista. */
export const planHandler: Handler = {
  async run(job) {
    const p = job.payload as { artistId: string; assetIds: string[]; targets: { accountId: string; platform: string; format: string }[]; from: string; everyDays: number; hour: number; brief: string; songId?: string; campaignId?: string };
    const artist = await one('SELECT * FROM artists WHERE id=$1', [p.artistId]);
    const hours = await bestHours(p.artistId) ?? [p.hour];
    let made = 0; const skipped: string[] = [];
    for (const [i, assetId] of p.assetIds.entries()) {
      // Si el trabajo se repite tras una caída, no se duplica lo ya creado.
      if (await one(`SELECT 1 FROM posts p JOIN post_assets a ON a.post_id=p.id WHERE p.created_by='ai' AND a.asset_id=$1 AND p.created_at>=$2`, [assetId, job.created_at])) { made++; continue; }
      const versions = await writeCopy({ artistId: p.artistId, brief: p.brief, songId: p.songId, assetIds: [assetId], targets: p.targets });
      const at = zonedTime(p.from, i * p.everyDays, hours[i % hours.length]!, artist.timezone);
      try {
        await createPost({ artistId: p.artistId, songId: p.songId, campaignId: p.campaignId, brief: p.brief, assetIds: [assetId],
          targets: p.targets.map((t) => { const v = versions.find((v) => v.key === `${t.platform}:${t.format}`)!; return { accountId: t.accountId, format: t.format, title: v.title, caption: v.caption, hashtags: v.hashtags, scheduledAt: at.toISOString() }; }) }, 'ai', 'propose');
        made++;
      } catch (e) { if (!(e instanceof UserError)) throw e; skipped.push(e.message); }
    }
    await notify(skipped.length ? 'warn' : 'info', `Plan de ${artist.name}: ${made} publicaciones ${artist.approval_mode === 'manual' ? 'esperan tu aprobación' : 'programadas'}`, skipped.length ? `No se crearon ${skipped.length}: ${skipped.join(' ')}` : '');
  },
  async onDead(_job, e) { await notify('error', 'No se pudo completar el plan', e.message); },
};

export async function recommend(artistId: string) {
  const artist = await one('SELECT * FROM artists WHERE id=$1', [artistId]);
  if (!artist) throw new UserError('Artista no encontrado', 404);
  const posts = (await postResults(artistId, 90)).filter((p) => p.views !== null);
  if (posts.length < MIN_POSTS_FOR_INSIGHTS)
    throw new UserError(`Aún no hay datos suficientes: ${posts.length} de ${MIN_POSTS_FOR_INSIGHTS} publicaciones con estadísticas reales.`, 409);
  const data = { publicaciones: posts.map(({ id, artist_id, song_id, external_url, timezone, ...p }) => p), por_formato: await compare('format', artistId, 90), por_hora: await compare('hour', artistId, 90), por_cancion: await compare('song', artistId, 90), reglas_activas: artist.playbook };
  const r = await llm.ask(z.object({ recommendations: z.array(z.object({ title: z.string(), evidence: z.string(), rule: z.string() })) }),
    `Analizas resultados reales de un artista en redes. Da entre 1 y 4 recomendaciones que cambien las próximas publicaciones.
evidence cita cifras exactas de los datos y dice cuántas publicaciones las respaldan. rule es una instrucción breve que otro redactor pueda aplicar.
null significa que la red no da el dato, no que valga cero. Con pocas publicaciones di que es un indicio, no una certeza. No repitas reglas activas. Si nada destaca, dilo en una única recomendación que proponga qué probar.`,
    [text(JSON.stringify(data))], 'high');
  return tx(async (c) => {
    await c.query(`UPDATE recommendations SET status='dismissed' WHERE artist_id=$1 AND status='open'`, [artistId]);
    const out = [];
    for (const x of r.recommendations.slice(0, 4)) out.push(await one('INSERT INTO recommendations(artist_id,title,evidence,rule) VALUES($1,$2,$3,$4) RETURNING *', [artistId, x.title, x.evidence, x.rule], c));
    if (artist.approval_mode === 'auto') for (const x of out) await applyRecommendation(x.id, c);
    return out;
  });
}

export async function applyRecommendation(id: string, c?: import('pg').PoolClient): Promise<void> {
  if (!c) return tx((x) => applyRecommendation(id, x));
  const r = await one(`UPDATE recommendations SET status='applied' WHERE id=$1 AND status='open' RETURNING *`, [id], c);
  if (!r) throw new UserError('Esa recomendación ya no está pendiente.', 409);
  await c.query(`UPDATE artists SET playbook=(SELECT coalesce(jsonb_agg(v ORDER BY n),'[]') FROM (SELECT v,n FROM jsonb_array_elements(playbook||to_jsonb($2::text)) WITH ORDINALITY e(v,n) ORDER BY n DESC LIMIT 15) z) WHERE id=$1`, [r.artist_id, r.rule]);
}

export const recommendHandler: Handler = { async run(job) { await recommend(job.payload.artistId); } };
