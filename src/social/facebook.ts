import fs from 'node:fs';
import { platformCredentials } from '../core/config.ts';
import { PlatformError } from '../core/errors.ts';
import { call, form } from '../core/http.ts';
import { mediaPath } from '../core/media.ts';
import { GRAPH_VERSION, graph, metaError } from './meta.ts';
import { fullCaption, num, type Connector, type PublishContext, type PublishResult } from './types.ts';

const HOST = 'graph.facebook.com';
const SCOPES = ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts', 'read_insights', 'pages_read_user_content', 'pages_manage_engagement'];
const creds = () => platformCredentials('META_APP_ID', 'META_APP_SECRET');
const need = () => creds() ?? (() => { throw new PlatformError('permanent', 'not_configured', 'Falta configurar la app de Facebook'); })();

async function publishReel(ctx: PublishContext): Promise<PublishResult> {
  const { state: s, content: c } = ctx;
  if (!s.videoId) {
    if (ctx.publishedLast24h >= 30) throw new PlatformError('rate_limited', 'fb_reels_limit', 'Límite de 30 reels por API en 24 h', { retryAfterMs: 60 * 60_000 });
    const r = await graph(HOST, `${ctx.accountId}/video_reels`, ctx.token, { method: 'POST', params: { upload_phase: 'start' } });
    await ctx.save({ videoId: String(r.video_id), uploadUrl: r.upload_url });
  }
  if (!s.uploaded) {
    const a = ctx.assets[0]!;
    const r = await call(s.uploadUrl, {
      method: 'POST', body: await fs.openAsBlob(mediaPath(a.file)), timeoutMs: 30 * 60_000,
      headers: { authorization: `OAuth ${ctx.token}`, offset: '0', file_size: String(a.bytes) },
    });
    if (!r.ok || r.body?.success === false) {
      if (r.status >= 500) throw new PlatformError('transient', 'fb_upload', 'Falló la subida a Facebook');
      throw new PlatformError('permanent', 'fb_upload', r.body?.debug_info?.message ?? `Facebook rechazó el archivo (${r.status})`, { resetState: true });
    }
    await ctx.save({ uploaded: true });
  }
  if (!s.commitAt) {
    await ctx.save({ commitAt: Date.now() });
    await graph(HOST, `${ctx.accountId}/video_reels`, ctx.token, {
      method: 'POST', params: { upload_phase: 'finish', video_id: s.videoId, video_state: 'PUBLISHED', description: fullCaption(c), ...(c.title ? { title: c.title } : {}) },
    });
  }
  const { status } = await graph(HOST, s.videoId, ctx.token, { params: { fields: 'status' } });
  const phase = (p: string) => status?.[`${p}_phase`]?.status;
  for (const p of ['uploading', 'processing', 'publishing']) if (phase(p) === 'error')
    throw new PlatformError('permanent', `fb_${p}`, status[`${p}_phase`]?.error?.message ?? 'Facebook no pudo procesar el vídeo', { resetState: true, hint: 'Reels de Facebook: vertical 9:16, de 3 a 90 segundos.' });
  if (phase('publishing') !== 'complete') {
    // La orden de publicar se perdió por el camino. Es el mismo video_id, así que repetirla no crea otro reel.
    if (phase('publishing') === 'not_started' && phase('processing') !== 'in_progress' && Date.now() - s.commitAt > 5 * 60_000) await ctx.save({ commitAt: null });
    return { status: 'wait', ms: 15_000 };
  }
  const link = await graph(HOST, s.videoId, ctx.token, { params: { fields: 'permalink_url' } }).catch(() => null);
  return { status: 'published', externalId: s.videoId, url: link?.permalink_url ? new URL(link.permalink_url, 'https://www.facebook.com').href : null };
}

async function publishFeed(ctx: PublishContext): Promise<PublishResult> {
  const { state: s } = ctx;
  const message = fullCaption(ctx.content);
  const photos: string[] = s.photos ?? [];
  while (!s.commitAt && photos.length < ctx.assets.length) {
    const fd = new FormData();
    fd.set('published', 'false');
    fd.set('source', await fs.openAsBlob(mediaPath(ctx.assets[photos.length]!.file), { type: 'image/jpeg' }), 'foto.jpg');
    const r = await call(`https://${HOST}/${GRAPH_VERSION}/${ctx.accountId}/photos`, { method: 'POST', headers: { authorization: `Bearer ${ctx.token}` }, body: fd, timeoutMs: 5 * 60_000 });
    if (!r.ok) throw metaError(r.status, r.body, r.headers);
    photos.push(String(r.body.id));
    await ctx.save({ photos });
  }
  if (s.commitAt) {
    // Un intento anterior llegó a enviarse y no se supo el resultado: se busca en la página antes de nada.
    const feed = await graph(HOST, `${ctx.accountId}/feed`, ctx.token, { params: { fields: 'id,message,created_time,permalink_url', limit: 25 } });
    const hit = feed.data?.find((p: any) => (p.message ?? '').trim() === message.trim() && Date.parse(p.created_time) >= s.commitAt - 120_000);
    if (hit) return { status: 'published', externalId: hit.id, url: hit.permalink_url ?? null };
    if (!s.rechecked) { await ctx.save({ rechecked: true }); return { status: 'wait', ms: 60_000 }; }
    throw new PlatformError('uncertain', 'fb_unconfirmed', 'Facebook no confirmó si la publicación salió', { hint: 'Míralo en la página e indica aquí si se publicó.' });
  }
  await ctx.save({ commitAt: Date.now() });
  let r;
  try {
    r = await graph(HOST, `${ctx.accountId}/feed`, ctx.token, { method: 'POST', params: { message, ...(photos.length ? { attached_media: photos.map((id) => ({ media_fbid: id })) } : {}) } });
  } catch (e) {
    // Rechazo explícito: seguro que no se publicó.
    if (e instanceof PlatformError && e.kind !== 'transient') await ctx.save({ commitAt: null });
    throw e;
  }
  const link = await graph(HOST, r.id, ctx.token, { params: { fields: 'permalink_url' } }).catch(() => null);
  return { status: 'published', externalId: String(r.id), url: link?.permalink_url ?? null };
}

export const facebook: Connector = {
  platform: 'facebook', label: 'Facebook', env: ['META_APP_ID', 'META_APP_SECRET'],
  configured: () => !!creds(),
  formats: [
    { id: 'reel', label: 'Reel', media: 'video', min: 1, max: 1, minSec: 3, maxSec: 90, vertical: true },
    { id: 'post', label: 'Texto, foto o álbum', media: 'image', min: 0, max: 10 },
  ],
  captionMax: 63206, titleMax: 255, hashtagMax: 30,
  limitations: [
    { limit: 'Solo páginas: la API no publica en perfiles personales.', alternative: 'Crea una página de Facebook para el artista.' },
    { limit: 'Máximo 30 reels por API cada 24 h y página.', alternative: 'La app cuenta los suyos y espera si se llega al límite.' },
    { limit: 'No hemos encontrado un campo oficial para etiquetar contenido de IA en páginas.', alternative: 'Añade la etiqueta desde Facebook o menciónalo en el texto.' },
    { limit: 'Visualizaciones solo en reels; alcance y retención no se consultan (Meta está retirando esas métricas).', alternative: 'Los datos no disponibles aparecen como «—», nunca como cero.' },
  ],
  authUrl: (state, redirect) => `https://www.facebook.com/${GRAPH_VERSION}/dialog/oauth?${form({ client_id: need().id, redirect_uri: redirect, response_type: 'code', scope: SCOPES.join(','), state })}`,
  comments: {
    scope: 'pages_manage_engagement',
    async list(token, me, id) {
      const r = await graph(HOST, `${id}/comments`, token, { params: { fields: 'id,message,created_time,like_count,from{id,name},comments.limit(25){from{id}}', filter: 'toplevel', order: 'reverse_chronological', limit: 50 } });
      return (r.data ?? []).filter((c: any) => c.from?.id !== me.id && c.message).map((c: any) => ({ id: String(c.id), author: c.from?.name ?? '', text: c.message, likes: num(c.like_count), at: c.created_time, answered: (c.comments?.data ?? []).some((x: any) => x.from?.id === me.id) }));
    },
    async reply(token, id, text) { await graph(HOST, `${id}/comments`, token, { method: 'POST', params: { message: text } }); },
  },
  async exchange(code, redirect) {
    const { id, secret } = need();
    const token = async (q: Record<string, string>) => {
      const r = await call(`https://${HOST}/${GRAPH_VERSION}/oauth/access_token?${form({ client_id: id, client_secret: secret, ...q })}`);
      if (!r.ok) throw metaError(r.status, r.body, r.headers);
      return r.body.access_token as string;
    };
    const long = await token({ grant_type: 'fb_exchange_token', fb_exchange_token: await token({ redirect_uri: redirect, code }) });
    const pages = await graph(HOST, 'me/accounts', long, { params: { fields: 'id,name,access_token', limit: 100 } });
    // El token de página obtenido con un token largo no tiene fecha de caducidad.
    return (pages.data ?? []).map((p: any) => ({ externalId: String(p.id), username: p.name, tokens: { accessToken: p.access_token, scopes: SCOPES } }));
  },
  refreshBeforeMs: 0,
  refresh: async () => null,
  publish: (ctx) => ctx.content.format === 'reel' ? publishReel(ctx) : publishFeed(ctx),
  async metrics(token, _acc, id, format) {
    const reel = format === 'reel';
    const raw = await graph(HOST, id, token, { params: { fields: reel ? 'views,likes.summary(true).limit(0),comments.summary(true).limit(0)' : 'reactions.summary(true).limit(0),comments.summary(true).limit(0),shares' } });
    return { views: reel ? num(raw.views) : null, reach: null, likes: num((raw.likes ?? raw.reactions)?.summary?.total_count), comments: num(raw.comments?.summary?.total_count),
      // Facebook omite «shares» cuando nadie ha compartido.
      shares: reel ? null : num(raw.shares?.count ?? 0), saves: null, avgWatchMs: null, retentionPct: null, raw };
  },
  async followers(token, accountId) {
    const raw = await graph(HOST, accountId, token, { params: { fields: 'followers_count' } });
    return { followers: num(raw.followers_count), raw };
  },
};
