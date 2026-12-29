import { platformCredentials } from '../core/config.ts';
import { PlatformError } from '../core/errors.ts';
import { call, form } from '../core/http.ts';
import { signedMediaUrl } from '../core/media.ts';
import { graph, metaError } from './meta.ts';
import { fullCaption, num, type Connector, type PublishContext } from './types.ts';

// Instagram API with Instagram Login: cuentas profesionales, sin necesidad de página de Facebook.
const HOST = 'graph.instagram.com';
const SCOPES = ['instagram_business_basic', 'instagram_business_content_publish', 'instagram_business_manage_insights', 'instagram_business_manage_comments'];
const creds = () => platformCredentials('INSTAGRAM_APP_ID', 'INSTAGRAM_APP_SECRET');
const need = () => creds() ?? (() => { throw new PlatformError('permanent', 'not_configured', 'Falta configurar la app de Instagram'); })();

async function oauthGet(path: string, q: Record<string, string>) {
  const r = await call(`https://${HOST}/${path}?${form(q)}`);
  if (!r.ok) throw metaError(r.status, r.body, r.headers);
  return r.body;
}

async function createContainer(ctx: PublishContext, params: Record<string, unknown>): Promise<string> {
  return String((await graph(HOST, `${ctx.accountId}/media`, ctx.token, { method: 'POST', params })).id);
}
const containerStatus = (ctx: PublishContext, id: string) =>
  graph(HOST, id, ctx.token, { params: { fields: 'status_code,status' } }) as Promise<{ status_code: string; status?: string }>;

function containerFailed(detail?: string): never {
  throw new PlatformError('permanent', 'ig_container_error', detail || 'Instagram no pudo procesar el archivo',
    { resetState: true, hint: 'Revisa formato, duración y proporción, y que PUBLIC_URL sea accesible desde internet.' });
}

export const instagram: Connector = {
  platform: 'instagram', label: 'Instagram', env: ['INSTAGRAM_APP_ID', 'INSTAGRAM_APP_SECRET'],
  configured: () => !!creds(),
  formats: [
    { id: 'reel', label: 'Reel', media: 'video', min: 1, max: 1, minSec: 3, maxSec: 900, vertical: true },
    { id: 'post', label: 'Foto o carrusel', media: 'any', min: 1, max: 10 },
    { id: 'story', label: 'Historia', media: 'any', min: 1, max: 1, maxSec: 60, vertical: true },
  ],
  captionMax: 2200, titleMax: 0, hashtagMax: 30,
  limitations: [
    { limit: 'Solo cuentas profesionales (creador o empresa).', alternative: 'Cambia la cuenta a profesional en la app de Instagram; es gratis.' },
    { limit: 'Hay un máximo de publicaciones por API cada 24 h.', alternative: 'La app consulta el cupo real de la cuenta y espera si está agotado.' },
    { limit: 'La API no añade música de la biblioteca de Instagram.', alternative: 'La canción debe ir ya dentro del vídeo.' },
    { limit: 'Publicar en cuentas ajenas a tu equipo exige App Review de Meta.', alternative: 'Tus propias cuentas funcionan añadiéndolas como evaluadores de la app.' },
  ],
  authUrl: (state, redirect) => `https://www.instagram.com/oauth/authorize?${form({ client_id: need().id, redirect_uri: redirect, response_type: 'code', scope: SCOPES.join(','), state })}`,
  comments: {
    scope: 'instagram_business_manage_comments',
    async list(token, me, id) {
      const r = await graph(HOST, `${id}/comments`, token, { params: { fields: 'id,text,username,timestamp,like_count,replies{username}', limit: 50 } });
      return (r.data ?? []).filter((c: any) => c.username !== me.username && c.text).map((c: any) => ({ id: String(c.id), author: c.username ?? '', text: c.text, likes: num(c.like_count), at: c.timestamp, answered: (c.replies?.data ?? []).some((x: any) => x.username === me.username) }));
    },
    async reply(token, id, text) { await graph(HOST, `${id}/replies`, token, { method: 'POST', params: { message: text } }); },
  },
  async exchange(code, redirect) {
    const { id, secret } = need();
    const r = await call('https://api.instagram.com/oauth/access_token', {
      method: 'POST', body: form({ client_id: id, client_secret: secret, grant_type: 'authorization_code', redirect_uri: redirect, code: code.replace(/#_$/, '') }),
    });
    if (!r.ok) throw new PlatformError('auth', 'oauth', r.body?.error_message ?? 'Instagram rechazó la conexión');
    const short = r.body.data?.[0] ?? r.body;
    const long = await oauthGet('access_token', { grant_type: 'ig_exchange_token', client_secret: secret, access_token: short.access_token });
    const me = await graph(HOST, 'me', long.access_token, { params: { fields: 'user_id,username' } });
    const granted = short.permissions ?? SCOPES;
    return [{
      externalId: String(me.user_id), username: me.username,
      tokens: { accessToken: long.access_token, accessExpiresAt: new Date(Date.now() + long.expires_in * 1000), scopes: Array.isArray(granted) ? granted : String(granted).split(',') },
    }];
  },
  // Token de 60 días que se renueva con él mismo mientras siga vivo.
  refreshBeforeMs: 20 * 86400_000,
  async refresh({ accessToken }) {
    const r = await oauthGet('refresh_access_token', { grant_type: 'ig_refresh_token', access_token: accessToken });
    return { accessToken: r.access_token, accessExpiresAt: new Date(Date.now() + r.expires_in * 1000), scopes: [] };
  },

  async publish(ctx) {
    const { content: c, assets, state: s } = ctx;
    const caption = fullCaption(c);
    if (!s.container) {
      const quota = await graph(HOST, `${ctx.accountId}/content_publishing_limit`, ctx.token, { params: { fields: 'quota_usage,config' } })
        .catch((e) => { if (e.kind === 'auth') throw e; return null; });
      const q = quota?.data?.[0];
      if (q?.config?.quota_total && q.quota_usage >= q.config.quota_total)
        throw new PlatformError('rate_limited', 'ig_quota', `Cupo de Instagram agotado (${q.quota_usage}/${q.config.quota_total} en 24 h)`, { retryAfterMs: 60 * 60_000 });
      const media = (a: typeof assets[0]) => a.kind === 'video' ? { video_url: signedMediaUrl(a.file) } : { image_url: signedMediaUrl(a.file) };
      const label = c.aiLabel ? { is_ai_generated: true } : {};
      if (c.format === 'post' && assets.length > 1) {
        const kids: string[] = s.children ?? [];
        while (kids.length < assets.length) {
          const a = assets[kids.length]!;
          kids.push(await createContainer(ctx, { ...media(a), ...(a.kind === 'video' ? { media_type: 'VIDEO' } : {}), is_carousel_item: true }));
          await ctx.save({ children: kids });
        }
        for (const id of kids) {
          const st = await containerStatus(ctx, id);
          if (st.status_code === 'IN_PROGRESS') return { status: 'wait', ms: 15_000 };
          if (st.status_code !== 'FINISHED') containerFailed(st.status);
        }
        await ctx.save({ container: await createContainer(ctx, { media_type: 'CAROUSEL', children: kids, caption, ...label }) });
      } else {
        const type = c.format === 'reel' ? { media_type: 'REELS', share_to_feed: true } : c.format === 'story' ? { media_type: 'STORIES' } : {};
        await ctx.save({ container: await createContainer(ctx, { ...media(assets[0]!), ...type, ...(c.format === 'story' ? {} : { caption }), ...label }) });
      }
    }
    const st = await containerStatus(ctx, s.container);
    if (st.status_code === 'IN_PROGRESS') return { status: 'wait', ms: 15_000 };
    if (st.status_code === 'ERROR') containerFailed(st.status);
    if (st.status_code === 'EXPIRED') { await ctx.save({ container: null, children: null, commitAt: null }); return { status: 'wait', ms: 1000 }; }
    let id: string | null = null;
    if (st.status_code !== 'PUBLISHED') {
      // Un contenedor solo se puede publicar una vez, así que reintentar esta llamada no duplica.
      await ctx.save({ commitAt: s.commitAt ?? Date.now() });
      id = String((await graph(HOST, `${ctx.accountId}/media_publish`, ctx.token, { method: 'POST', params: { creation_id: s.container } })).id);
    } else {
      // Se publicó en un intento anterior cuya respuesta se perdió: se localiza la publicación real.
      const recent = await graph(HOST, `${ctx.accountId}/media`, ctx.token, { params: { fields: 'id,caption,timestamp', limit: 10 } }).catch(() => null);
      id = recent?.data?.find((m: any) => (m.caption ?? '').trim() === caption.trim() && Date.parse(m.timestamp) >= (s.commitAt ?? 0) - 120_000)?.id ?? null;
      if (!id) await ctx.warn('Instagram confirma que está publicado, pero no se pudo localizar su identificador: no habrá estadísticas de esta publicación.');
    }
    const link = id ? await graph(HOST, id, ctx.token, { params: { fields: 'permalink' } }).catch(() => null) : null;
    return { status: 'published', externalId: id, url: link?.permalink ?? null };
  },

  async metrics(token, _acc, id, format) {
    const names = format === 'reel' ? ['views', 'reach', 'saved', 'shares', 'ig_reels_avg_watch_time']
      : format === 'story' ? ['views', 'reach', 'shares'] : ['views', 'reach', 'saved', 'shares'];
    const base = await graph(HOST, id, token, { params: { fields: 'like_count,comments_count' } });
    const ins = await graph(HOST, `${id}/insights`, token, { params: { metric: names.join(',') } });
    const get = (n: string) => { const m = ins.data?.find((d: any) => d.name === n); return num(m?.values?.[0]?.value ?? m?.total_value?.value); };
    return { views: get('views'), reach: get('reach'), likes: num(base.like_count), comments: num(base.comments_count),
      shares: get('shares'), saves: get('saved'), avgWatchMs: get('ig_reels_avg_watch_time'), retentionPct: null, raw: { base, insights: ins.data } };
  },
  async followers(token) {
    const raw = await graph(HOST, 'me', token, { params: { fields: 'followers_count,media_count' } });
    return { followers: num(raw.followers_count), raw };
  },
};
