import fs from 'node:fs';
import { platformCredentials } from '../core/config.ts';
import { PlatformError } from '../core/errors.ts';
import { call, form, retryAfter } from '../core/http.ts';
import { mediaPath } from '../core/media.ts';
import { fullCaption, num, type Connector, type PublishContext, type Tokens } from './types.ts';

const API = 'https://open.tiktokapis.com/v2';
const SCOPES = ['user.info.basic', 'user.info.stats', 'video.list', 'video.upload', 'video.publish'];
const MB = 1024 * 1024;
const creds = () => platformCredentials('TIKTOK_CLIENT_KEY', 'TIKTOK_CLIENT_SECRET');
const need = () => creds() ?? (() => { throw new PlatformError('permanent', 'not_configured', 'Falta configurar la app de TikTok'); })();

async function api(path: string, token: string, body?: unknown): Promise<any> {
  const r = await call(`${API}/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json; charset=UTF-8' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const code: string = r.body?.error?.code ?? (r.ok ? 'ok' : `http_${r.status}`);
  if (r.ok && code === 'ok') return r.body.data;
  const msg = r.body?.error?.message || `TikTok respondió ${code}`;
  if (r.status === 401 || code === 'access_token_invalid') throw new PlatformError('auth', code, msg, { hint: 'Vuelve a conectar la cuenta.' });
  if (code === 'scope_not_authorized') throw new PlatformError('permanent', code, msg, { hint: 'Reconecta aceptando todos los permisos. Tu app de TikTok debe tener ese permiso aprobado.' });
  if (code === 'unaudited_client_can_only_post_to_private_accounts')
    throw new PlatformError('permanent', code, msg, { hint: 'TikTok aún no ha auditado tu app: solo puede publicar en privado y con la cuenta en privado. Usa «Enviar a borradores».' });
  if (code.startsWith('spam_risk') || code === 'reached_active_user_cap')
    throw new PlatformError('rate_limited', code, msg, { retryAfterMs: 6 * 3600_000, hint: 'TikTok ha puesto un tope diario a esta cuenta.' });
  if (code === 'rate_limit_exceeded' || r.status === 429) throw new PlatformError('rate_limited', code, msg, { retryAfterMs: retryAfter(r.headers) ?? 60_000 });
  if (r.status >= 500) throw new PlatformError('transient', code, msg);
  throw new PlatformError('permanent', code, msg, { resetState: true });
}

async function tokenCall(params: Record<string, string>): Promise<Tokens & { openId: string }> {
  const { id, secret } = need();
  const r = await call(`${API}/oauth/token/`, { method: 'POST', body: form({ client_key: id, client_secret: secret, ...params }) });
  if (r.status >= 500) throw new PlatformError('transient', 'oauth', 'TikTok no responde');
  if (!r.ok || r.body.error) throw new PlatformError('auth', 'oauth', r.body.error_description ?? 'TikTok rechazó la conexión', { hint: 'Vuelve a conectar la cuenta.' });
  const at = (s: number) => new Date(Date.now() + s * 1000);
  return { openId: r.body.open_id, accessToken: r.body.access_token, refreshToken: r.body.refresh_token,
    accessExpiresAt: at(r.body.expires_in), refreshExpiresAt: at(r.body.refresh_expires_in), scopes: String(r.body.scope ?? '').split(',') };
}

export const creatorInfo = (token: string) => api('post/publish/creator_info/query/', token, {});

/** Trozos de 5 a 64 MB; el último absorbe el resto. Un archivo de hasta 64 MB va en un solo trozo. */
export function chunkPlan(size: number) {
  const chunk = size <= 64 * MB ? size : 32 * MB;
  return { chunk, count: Math.max(1, Math.floor(size / chunk)) };
}

async function start(ctx: PublishContext) {
  const { content: c, assets } = ctx, a = assets[0]!, o = c.options;
  const { chunk, count } = chunkPlan(a.bytes);
  const source_info = { source: 'FILE_UPLOAD', video_size: a.bytes, chunk_size: chunk, total_chunk_count: count };
  let r;
  if (c.format === 'draft') r = await api('post/publish/inbox/video/init/', ctx.token, { source_info });
  else {
    const info = await creatorInfo(ctx.token);
    if (!info.privacy_level_options?.includes(o.privacy))
      throw new PlatformError('permanent', 'privacy_level_option_mismatch', 'La privacidad elegida ya no está disponible en esta cuenta de TikTok', { hint: `Opciones actuales: ${info.privacy_level_options?.join(', ')}` });
    if (info.max_video_post_duration_sec && (a.duration_ms ?? 0) / 1000 > info.max_video_post_duration_sec)
      throw new PlatformError('permanent', 'duration', `Esta cuenta admite vídeos de hasta ${info.max_video_post_duration_sec} s`);
    r = await api('post/publish/video/init/', ctx.token, {
      post_info: {
        title: fullCaption(c), privacy_level: o.privacy, is_aigc: c.aiLabel,
        disable_comment: !!info.comment_disabled || !o.allowComment, disable_duet: !!info.duet_disabled || !o.allowDuet, disable_stitch: !!info.stitch_disabled || !o.allowStitch,
        brand_organic_toggle: !!o.promotesOwnBrand, brand_content_toggle: !!o.paidPartnership,
      },
      source_info,
    });
  }
  await ctx.save({ publishId: r.publish_id, uploadUrl: r.upload_url, chunk, count, finalSent: false, uploaded: false });
}

async function upload(ctx: PublishContext) {
  const { state: s } = ctx, a = ctx.assets[0]!;
  const blob = await fs.openAsBlob(mediaPath(a.file));
  for (let i = 0; i < s.count; i++) {
    const from = i * s.chunk, last = i === s.count - 1, to = last ? a.bytes : from + s.chunk;
    if (last) await ctx.save({ finalSent: true });
    const r = await call(s.uploadUrl, {
      method: 'PUT', body: blob.slice(from, to), timeoutMs: 15 * 60_000,
      headers: { 'content-type': 'video/mp4', 'content-range': `bytes ${from}-${to - 1}/${a.bytes}` },
    });
    if (![200, 201, 206].includes(r.status)) throw new PlatformError('transient', `tt_upload_${r.status}`, `TikTok rechazó un trozo del vídeo (${r.status})`);
  }
  await ctx.save({ uploaded: true, uploadedAt: Date.now() });
}

const RETRYABLE_FAILS = ['internal', 'video_pull_failed', 'publish_cancelled'];

export const tiktok: Connector = {
  platform: 'tiktok', label: 'TikTok', env: ['TIKTOK_CLIENT_KEY', 'TIKTOK_CLIENT_SECRET'],
  configured: () => !!creds(),
  formats: [
    { id: 'draft', label: 'Enviar a borradores (terminas en TikTok)', media: 'video', min: 1, max: 1, vertical: true },
    { id: 'direct', label: 'Publicación directa', media: 'video', min: 1, max: 1, vertical: true },
  ],
  captionMax: 2200, titleMax: 0, hashtagMax: 30,
  limitations: [
    { limit: 'Sin auditoría de TikTok, la publicación directa solo funciona en privado, con la cuenta en privado y con 5 usuarios al día.', alternative: '«Enviar a borradores»: el vídeo llega a la app de TikTok y lo publicas tú con un toque.' },
    { limit: 'TikTok declara no aceptable una herramienta que solo sube contenido a cuentas propias o de tu equipo, así que la auditoría puede ser rechazada.', alternative: 'Mantén el modo borradores, o pide la auditoría si abres AI MUSIC EMPIRE a otros usuarios.' },
    { limit: 'La publicación directa exige que una persona elija la privacidad y dé su consentimiento en cada vídeo.', alternative: 'Por eso siempre pide aprobación, incluso con el artista en modo automático.' },
    { limit: 'La API no deja leer ni contestar comentarios.', alternative: 'Contéstalos en la app de TikTok.' },
    { limit: 'Un borrador no puede llevar el texto: la API no lo admite.', alternative: 'La app te muestra el texto listo para copiar.' },
  ],
  authUrl: (state, redirect) => `https://www.tiktok.com/v2/auth/authorize/?${form({ client_key: need().id, scope: SCOPES.join(','), response_type: 'code', redirect_uri: redirect, state })}`,
  async exchange(code, redirect) {
    const t = await tokenCall({ grant_type: 'authorization_code', code, redirect_uri: redirect });
    const { user } = await api('user/info/?fields=open_id,display_name', t.accessToken);
    return [{ externalId: t.openId, username: user.display_name, tokens: t }];
  },
  refreshBeforeMs: 2 * 3600_000,
  refresh: ({ refreshToken }) => tokenCall({ grant_type: 'refresh_token', refresh_token: refreshToken ?? '' }),
  validate(c) {
    if (c.format !== 'direct') return [];
    const e: string[] = [];
    if (!c.options.privacy) e.push('Elige quién puede ver el vídeo.');
    if (!c.options.musicConsent) e.push('Debes aceptar la confirmación de uso de música de TikTok.');
    if (c.options.paidPartnership && c.options.privacy === 'SELF_ONLY') e.push('El contenido de marca no puede ser privado.');
    return e;
  },

  async publish(ctx) {
    const { state: s, content: c } = ctx;
    if (!s.publishId) await start(ctx);
    else if (!s.uploaded && !s.finalSent) await start(ctx); // subida cortada a medias: sin el último trozo no se publica nada
    if (!s.uploaded && !s.finalSent) await upload(ctx);
    const st = await api('post/publish/status/fetch/', ctx.token, { publish_id: s.publishId });
    if (st.status === 'PUBLISH_COMPLETE') {
      const id = st.publicaly_available_post_id?.[0] ?? st.publicly_available_post_id?.[0];
      // El identificador llega cuando TikTok termina la moderación; en vídeos privados no llega nunca.
      if (!id && c.options.privacy !== 'SELF_ONLY' && (s.idChecks ?? 0) < 10) { await ctx.save({ idChecks: (s.idChecks ?? 0) + 1 }); return { status: 'wait', ms: 60_000 }; }
      if (!id) await ctx.warn('TikTok no ha facilitado el identificador del vídeo: no habrá estadísticas de esta publicación.');
      return { status: 'published', externalId: id ? String(id) : null, url: null };
    }
    if (st.status === 'FAILED') {
      const reason = st.fail_reason ?? 'desconocido';
      throw new PlatformError(RETRYABLE_FAILS.includes(reason) ? 'transient' : 'permanent', `tt_${reason}`, `TikTok no pudo publicar: ${reason}`, { resetState: true });
    }
    if (st.status === 'SEND_TO_USER_INBOX') {
      if (Date.now() - (s.uploadedAt ?? Date.now()) > 7 * 86400_000)
        throw new PlatformError('permanent', 'tt_draft_expired', 'El borrador lleva 7 días sin publicarse en TikTok', { resetState: true });
      return { status: 'awaiting_user', ms: 15 * 60_000 };
    }
    // Se perdió la respuesta del último trozo: manda lo que TikTok dice haber recibido.
    if (!s.uploaded && st.status === 'PROCESSING_UPLOAD') {
      await ctx.save({ stuck: (s.stuck ?? 0) + 1 });
      if (s.stuck > 20) {
        if (st.uploaded_bytes !== undefined && Number(st.uploaded_bytes) < ctx.assets[0]!.bytes)
          throw new PlatformError('transient', 'tt_incomplete', 'TikTok no recibió el vídeo completo; se volverá a subir', { resetState: true });
        throw new PlatformError('uncertain', 'tt_unconfirmed', 'TikTok no confirma si recibió el vídeo', { hint: 'Compruébalo en TikTok e indica aquí si se publicó.' });
      }
    }
    return { status: 'wait', ms: 15_000 };
  },

  async metrics(token, _acc, id) {
    const d = await api('video/query/?fields=id,share_url,view_count,like_count,comment_count,share_count', token, { filters: { video_ids: [id] } });
    const v = d.videos?.[0];
    if (!v) throw new PlatformError('permanent', 'not_found', 'TikTok ya no devuelve este vídeo (borrado o privado)');
    return { views: num(v.view_count), reach: null, likes: num(v.like_count), comments: num(v.comment_count), shares: num(v.share_count), saves: null, avgWatchMs: null, retentionPct: null, raw: v };
  },
  async followers(token) {
    const { user } = await api('user/info/?fields=follower_count,likes_count,video_count', token);
    return { followers: num(user.follower_count), raw: user };
  },
};
