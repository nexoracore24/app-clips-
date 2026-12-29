import fs from 'node:fs';
import { platformCredentials } from '../core/config.ts';
import { PlatformError } from '../core/errors.ts';
import { call, form, retryAfter, type ApiResponse } from '../core/http.ts';
import { mediaPath } from '../core/media.ts';
import { fullCaption, num, type Connector, type PublishContext, type Tokens } from './types.ts';

const API = 'https://www.googleapis.com/youtube/v3';
const SCOPES = ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.readonly', 'https://www.googleapis.com/auth/yt-analytics.readonly', 'https://www.googleapis.com/auth/youtube.force-ssl'];
const CHUNK = 32 * 1024 * 1024; // múltiplo de 256 KB, como exige el protocolo
const creds = () => platformCredentials('GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET');
const need = () => creds() ?? (() => { throw new PlatformError('permanent', 'not_configured', 'Falta configurar la app de Google'); })();

function ytError(r: ApiResponse): PlatformError {
  const reason: string = r.body?.error?.errors?.[0]?.reason ?? r.body?.error?.status ?? `http_${r.status}`;
  const msg = r.body?.error?.message ?? `YouTube respondió ${r.status}`;
  if (r.status === 401) return new PlatformError('auth', reason, msg, { hint: 'Vuelve a conectar el canal.' });
  if (['quotaExceeded', 'uploadLimitExceeded', 'dailyLimitExceeded'].includes(reason))
    return new PlatformError('rate_limited', reason, msg, { retryAfterMs: 6 * 3600_000, hint: 'Cupo diario de YouTube agotado: se reintentará solo.' });
  if (['rateLimitExceeded', 'userRateLimitExceeded'].includes(reason) || r.status === 429) return new PlatformError('rate_limited', reason, msg, { retryAfterMs: retryAfter(r.headers) ?? 60_000 });
  if (r.status >= 500) return new PlatformError('transient', reason, msg);
  return new PlatformError('permanent', reason, msg, { resetState: true });
}

async function get(url: string, token: string): Promise<any> {
  const r = await call(url, { headers: { authorization: `Bearer ${token}` } });
  if (!r.ok) throw ytError(r);
  return r.body;
}

async function tokenCall(params: Record<string, string>): Promise<Tokens> {
  const { id, secret } = need();
  const r = await call('https://oauth2.googleapis.com/token', { method: 'POST', body: form({ client_id: id, client_secret: secret, ...params }) });
  if (r.status >= 500) throw new PlatformError('transient', 'oauth', 'Google no responde');
  if (!r.ok) throw new PlatformError('auth', r.body?.error ?? 'oauth', r.body?.error_description ?? 'Google rechazó la conexión',
    { hint: 'Vuelve a conectar el canal. Si ocurre cada 7 días, pasa tu app de Google de «Testing» a «In production».' });
  return { accessToken: r.body.access_token, refreshToken: r.body.refresh_token, accessExpiresAt: new Date(Date.now() + r.body.expires_in * 1000), scopes: String(r.body.scope ?? '').split(' ') };
}

async function upload(ctx: PublishContext): Promise<void> {
  const { state: s, content: c } = ctx, a = ctx.assets[0]!;
  if (!s.uploadUrl) {
    const r = await call('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.token}`, 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-type': 'video/mp4', 'x-upload-content-length': String(a.bytes) },
      body: JSON.stringify({
        snippet: { title: c.title, description: fullCaption(c), tags: c.hashtags.map((h) => h.replace(/^#/, '')), categoryId: '10' },
        status: { privacyStatus: c.options.privacy ?? 'public', selfDeclaredMadeForKids: false, containsSyntheticMedia: c.aiLabel },
      }),
    });
    const url = r.headers.get('location');
    if (!r.ok || !url) throw ytError(r);
    await ctx.save({ uploadUrl: url, sending: false, finalSent: false });
  }
  let offset = 0;
  const settle = async (r: ApiResponse): Promise<boolean> => {
    if (r.status === 200 || r.status === 201) { await ctx.save({ videoId: r.body.id }); return true; }
    if (r.status === 308) { const m = /-(\d+)$/.exec(r.headers.get('range') ?? ''); offset = m ? Number(m[1]) + 1 : 0; return false; }
    if (r.status === 404 || r.status === 410) {
      if (s.finalSent) throw new PlatformError('uncertain', 'yt_unconfirmed', 'YouTube cerró la subida sin confirmar el resultado', { hint: 'Mira en YouTube Studio si el vídeo está e indícalo aquí.' });
      await ctx.save({ uploadUrl: null });
      throw new PlatformError('transient', 'yt_session', 'La sesión de subida caducó; se empezará de nuevo');
    }
    throw ytError(r);
  };
  // Reanudación: se pregunta a YouTube cuánto recibió en vez de suponerlo.
  if (s.sending && await settle(await call(s.uploadUrl, { method: 'PUT', headers: { 'content-range': `bytes */${a.bytes}` } }))) return;
  await ctx.save({ sending: true });
  const blob = await fs.openAsBlob(mediaPath(a.file));
  for (;;) {
    const from = offset, to = Math.min(from + CHUNK, a.bytes);
    if (to === a.bytes && !s.finalSent) await ctx.save({ finalSent: true });
    if (await settle(await call(s.uploadUrl, { method: 'PUT', body: blob.slice(from, to), timeoutMs: 15 * 60_000,
      headers: { 'content-type': 'video/mp4', 'content-range': `bytes ${from}-${to - 1}/${a.bytes}` } }))) return;
    if (offset <= from) throw new PlatformError('transient', 'yt_stalled', 'YouTube no está recibiendo datos');
  }
}

export const youtube: Connector = {
  platform: 'youtube', label: 'YouTube', env: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
  configured: () => !!creds(),
  formats: [
    { id: 'short', label: 'Short', media: 'video', min: 1, max: 1, maxSec: 180, vertical: true },
    { id: 'video', label: 'Vídeo', media: 'video', min: 1, max: 1 },
  ],
  captionMax: 5000, titleMax: 100, hashtagMax: 60,
  limitations: [
    { limit: 'YouTube decide solo qué es un Short (vertical o cuadrado, hasta 3 min); la API no lo fuerza.', alternative: 'La app exige vertical y máximo 3 min cuando eliges Short.' },
    { limit: 'Cupo por defecto: 100 subidas al día por proyecto de Google.', alternative: 'Se puede solicitar una ampliación a Google.' },
    { limit: 'Con la app de Google en modo «Testing» la conexión caduca a los 7 días.', alternative: 'Pásala a «In production» en Google Cloud.' },
    { limit: 'La API no publica en la pestaña Comunidad.', alternative: 'Hazlo desde YouTube Studio.' },
  ],
  authUrl: (state, redirect) => `https://accounts.google.com/o/oauth2/v2/auth?${form({ client_id: need().id, redirect_uri: redirect, response_type: 'code', scope: SCOPES.join(' '), access_type: 'offline', prompt: 'consent', state })}`,
  comments: {
    scope: 'https://www.googleapis.com/auth/youtube.force-ssl',
    async list(token, me, id) {
      const r = await get(`${API}/commentThreads?part=snippet,replies&videoId=${id}&maxResults=50&order=time&textFormat=plainText`, token).catch((e) => { if (e.code === 'commentsDisabled') return {}; throw e; });
      return (r.items ?? []).map((t: any) => ({ c: t.snippet.topLevelComment, replies: t.replies?.comments ?? [] })).filter(({ c }: any) => c.snippet.authorChannelId?.value !== me.id).map(({ c, replies }: any) => ({ id: c.id, author: c.snippet.authorDisplayName ?? '', text: c.snippet.textDisplay, likes: num(c.snippet.likeCount), at: c.snippet.publishedAt,
        answered: replies.some((x: any) => x.snippet.authorChannelId?.value === me.id) }));
    },
    async reply(token, id, text) {
      const r = await call(`${API}/comments?part=snippet`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ snippet: { parentId: id, textOriginal: text } }) });
      if (!r.ok) throw ytError(r);
    },
  },
  async exchange(code, redirect) {
    const tokens = await tokenCall({ grant_type: 'authorization_code', code, redirect_uri: redirect });
    const ch = await get(`${API}/channels?part=snippet&mine=true`, tokens.accessToken);
    return (ch.items ?? []).map((i: any) => ({ externalId: i.id, username: i.snippet.title, tokens }));
  },
  refreshBeforeMs: 10 * 60_000,
  refresh: ({ refreshToken }) => tokenCall({ grant_type: 'refresh_token', refresh_token: refreshToken ?? '' }),
  validate(c) {
    const e: string[] = [];
    if (!c.title.trim()) e.push('YouTube exige un título.');
    if (/[<>]/.test(c.title + fullCaption(c))) e.push('YouTube no admite los símbolos < y >.');
    if (Buffer.byteLength(fullCaption(c)) > 5000) e.push('La descripción supera 5000 bytes.');
    if (c.options.privacy && !['public', 'unlisted', 'private'].includes(c.options.privacy)) e.push('Privacidad no válida.');
    return e;
  },

  async publish(ctx) {
    const { state: s } = ctx;
    if (!s.videoId) await upload(ctx);
    const v = (await get(`${API}/videos?part=status&id=${s.videoId}`, ctx.token)).items?.[0];
    const up = v?.status?.uploadStatus;
    if (['rejected', 'failed', 'deleted'].includes(up)) {
      const why = v.status.rejectionReason ?? v.status.failureReason ?? up;
      throw new PlatformError('permanent', `yt_${why}`, `YouTube no aceptó el vídeo: ${why}`, { resetState: true });
    }
    if (up !== 'processed' && (s.checks ?? 0) < 60) { await ctx.save({ checks: (s.checks ?? 0) + 1 }); return { status: 'wait', ms: 30_000 }; }
    const want = ctx.content.options.privacy ?? 'public';
    if (v && v.status.privacyStatus !== want) await ctx.warn(`YouTube dejó el vídeo como «${v.status.privacyStatus}» en vez de «${want}». Revísalo en YouTube Studio.`);
    return { status: 'published', externalId: s.videoId, url: ctx.content.format === 'short' ? `https://www.youtube.com/shorts/${s.videoId}` : `https://www.youtube.com/watch?v=${s.videoId}` };
  },

  async metrics(token, _acc, id) {
    const st = (await get(`${API}/videos?part=statistics&id=${id}`, token)).items?.[0]?.statistics;
    if (!st) throw new PlatformError('permanent', 'not_found', 'El vídeo ya no existe en YouTube');
    // Analytics va con uno o dos días de retraso: si aún no hay fila, retención queda sin dato.
    const day = (d: number) => new Date(d).toISOString().slice(0, 10);
    const names = ['averageViewDuration', 'averageViewPercentage', 'shares'];
    const an = await get(`https://youtubeanalytics.googleapis.com/v2/reports?${form({ ids: 'channel==MINE', startDate: '2020-01-01', endDate: day(Date.now()), metrics: names.join(','), filters: `video==${id}` })}`, token)
      .catch((e) => { if (e.kind === 'auth') throw e; return null; });
    const row = an?.rows?.[0], pick = (n: string) => num(row?.[names.indexOf(n)]);
    const dur = pick('averageViewDuration');
    return { views: num(st.viewCount), reach: null, likes: num(st.likeCount), comments: num(st.commentCount), shares: pick('shares'), saves: null,
      avgWatchMs: dur === null ? null : dur * 1000, retentionPct: pick('averageViewPercentage'), raw: { statistics: st, analytics: row ?? null } };
  },
  async followers(token) {
    const raw = (await get(`${API}/channels?part=statistics&mine=true`, token)).items?.[0]?.statistics;
    return { followers: raw?.hiddenSubscriberCount ? null : num(raw?.subscriberCount), raw };
  },
};
