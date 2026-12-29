import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import path from 'node:path';
import fs from 'node:fs/promises';
import { z } from 'zod';
import { aiConfigured, aiLabel, NO_AI, applyRecommendation, inventArtist, recommend, writeCopy } from '../artists/ai.ts';
import { IdentityInput } from '../artists/identity.ts';
import { config } from '../core/config.ts';
import { safeEqual, sign } from '../core/crypto.ts';
import { db, one, rows, tx } from '../core/db.ts';
import { PlatformError, UserError } from '../core/errors.ts';
import { ingest, mediaPath, verifyMedia } from '../core/media.ts';
import { expenseReport } from '../core/budget.ts';
import { health } from '../core/monitor.ts';
import { checkKey, deleteKeys, listKeys, saveKeys, setPlain } from '../core/vault.ts';
import { musicRoutes, musicStatus } from '../music/routes.ts';
import { pilotRoutes, pilotStatus } from '../autopilot/routes.ts';
import { enqueue } from '../core/queue.ts';
import { accessToken, beginConnect, candidates, chooseCandidate, disconnect, finishConnect, listAccounts, redirectUri } from '../social/accounts.ts';
import { dismissComment, listComments, sendReply, suggestReply } from '../social/comments.ts';
import { campaignReport, checkAccount, compare, followerHistory, overview, postResults } from '../social/analytics.ts';
import { cancel, createPost, editTarget, resolveUncertain, schedule } from '../social/posts.ts';
import { connector, connectors } from '../social/registry.ts';
import { creatorInfo } from '../social/tiktok.ts';
import { imagesConfigured } from '../visual/providers/registry.ts';
import { visualRoutes, visualStatus } from '../visual/routes.ts';
import { createCollection } from '../visual/studio.ts';
import { videoRoutes, videoStatus } from '../video/routes.ts';

const id = z.uuid();
const Params = z.object({ id });
const tz = z.string().refine((v) => { try { new Intl.DateTimeFormat('es', { timeZone: v }); return true; } catch { return false; } }, 'Zona horaria no válida');
const day = z.iso.date();
const when = z.iso.datetime({ offset: true });
const TargetFields = {
  format: z.string().max(20), title: z.string().max(500).optional(), caption: z.string().max(70000).optional(),
  hashtags: z.array(z.string().max(100)).max(60).optional(), options: z.record(z.string(), z.union([z.string().max(100), z.boolean()])).optional(), scheduledAt: when.nullish(),
};
const TargetRef = z.object({ platform: z.string(), format: z.string() });
const ArtistQuery = z.object({ artistId: id.optional(), days: z.coerce.number().int().min(1).max(365).default(90), by: z.string().default('artist') });

const SESSION_MS = 30 * 86400_000;
const session = (exp: number) => `${exp}.${sign(`${exp}:${sign(config.password, 'password')}`, 'session')}`; // cambiar la contraseña cierra todas las sesiones
function validSession(cookie = ''): boolean {
  const v = /(?:^|;\s*)empire=([^;]+)/.exec(cookie)?.[1], exp = Number(v?.split('.')[0]);
  return !!v && exp > Date.now() && safeEqual(v, session(exp));
}

const TARGET_VIEW = `SELECT t.id, t.post_id, t.account_id, t.format, t.title, t.caption, t.hashtags, t.options, t.scheduled_at, t.status, t.external_url, t.published_at,
    t.error_message, t.error_hint, p.artist_id, p.created_by, p.ai_label, p.brief, a.name AS artist, s.platform, s.username, so.title AS song, c.name AS campaign,
    (SELECT json_agg(json_build_object('id',x.id,'kind',x.kind,'title',x.title) ORDER BY pa.position) FROM post_assets pa JOIN assets x ON x.id=pa.asset_id WHERE pa.post_id=p.id) AS assets
  FROM post_targets t JOIN posts p ON p.id=t.post_id JOIN artists a ON a.id=p.artist_id JOIN social_accounts s ON s.id=t.account_id
  LEFT JOIN songs so ON so.id=p.song_id LEFT JOIN campaigns c ON c.id=p.campaign_id`;

export async function buildServer(): Promise<FastifyInstance> {
  const app = Fastify({ bodyLimit: 2 * 1024 * 1024, trustProxy: config.trustProxy });
  await app.register(multipart, { limits: { fileSize: config.maxUploadBytes, files: 1 } });
  await app.register(fastifyStatic, { root: path.resolve(import.meta.dirname, '../../public') });

  app.setErrorHandler((e: any, _req, reply) => {
    if (e instanceof z.ZodError) return reply.code(400).send({ error: `Datos no válidos: ${e.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}` });
    if (e instanceof UserError) return reply.code(e.status).send({ error: e.message });
    if (e instanceof PlatformError) return reply.code(e.kind === 'transient' || e.kind === 'rate_limited' ? 503 : 422).send({ error: [e.message, e.hint].filter(Boolean).join(' ') });
    if (e.code === '23503') return reply.code(409).send({ error: 'No se puede borrar: se está usando en una publicación, un videoclip o la identidad visual.' });
    if (e.code === '23505') return reply.code(409).send({ error: 'Ya existe.' });
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: e.message });
    console.error('[api]', e);
    return reply.code(500).send({ error: 'Error interno' });
  });

  app.addHook('onRequest', async (req, reply) => {
    reply.headers({
      'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin', 'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
    });
    const p = req.url.split('?')[0]!;
    const isApi = p.startsWith('/api/'), isOauth = p.startsWith('/oauth/');
    if (!isApi && !isOauth) return;
    // Un formulario de otra web no puede añadir esta cabecera sin permiso CORS, que no se da.
    if (isApi && req.method !== 'GET' && req.headers['x-empire'] !== '1') throw new UserError('Petición no permitida', 403);
    if (['/api/login', '/api/health'].includes(p) || validSession(req.headers.cookie)) return;
    throw new UserError('Inicia sesión', 401);
  });

  // ---- Acceso
  const fails = new Map<string, { n: number; until: number }>();
  const checkPassword = (req: { ip: string }, password: string, status = 401) => {
    const f = fails.get(req.ip);
    if (f && f.n >= 5 && f.until > Date.now()) throw new UserError('Demasiados intentos. Espera 15 minutos.', 429);
    if (!safeEqual(sign(password, 'password'), sign(config.password, 'password'))) {
      if (fails.size > 10_000) fails.clear();
      fails.set(req.ip, { n: (f && f.until > Date.now() ? f.n : 0) + 1, until: Date.now() + 15 * 60_000 });
      throw new UserError('Contraseña incorrecta', status);
    }
    fails.delete(req.ip);
  };
  const Pass = z.string().max(500), enter = (reply: any) => reply.header('set-cookie', `empire=${session(Date.now() + SESSION_MS)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MS / 1000}${config.publicUrl.startsWith('https') ? '; Secure' : ''}`);
  app.post('/api/login', async (req, reply) => { checkPassword(req, z.object({ password: Pass }).parse(req.body).password); enter(reply); return { ok: true }; });
  app.put('/api/password', async (req, reply) => {
    const b = z.object({ current: Pass, next: z.string().min(10, 'usa al menos 10 caracteres').max(500) }).parse(req.body);
    checkPassword(req, b.current, 403); await setPlain('APP_PASSWORD', b.next); enter(reply); return { ok: true };
  });
  // Lo único que enseña secretos, y pide otra vez la contraseña: sin estas dos frases no se puede recuperar una copia en otro servidor.
  app.post('/api/recovery', async (req) => { checkPassword(req, z.object({ password: Pass }).parse(req.body).password, 403); return { encryptionKey: process.env.ENCRYPTION_KEY, passphrase: process.env.BACKUP_PASSPHRASE || null }; });
  app.post('/api/logout', async (_q, reply) => { reply.header('set-cookie', 'empire=; Path=/; HttpOnly; Max-Age=0'); return { ok: true }; });
  // Sin sesión solo se dice si está bien y qué falla, sin cifras: lo consultan Docker y el vigilante externo.
  app.get('/api/health', async (req, reply) => { if (!(req.query as any).full) { await one('SELECT 1'); return { ok: true }; } const h = await health(); return reply.code(h.ok ? 200 : 503).send({ ok: h.ok, problems: h.problems }); });
  app.get('/api/system', () => health());

  // ---- Resumen
  app.get('/api/status', async () => ({
    ai: aiConfigured(), writer: aiLabel(), images: visualStatus(), video: videoStatus(), music: musicStatus(), pilot: pilotStatus(), publicUrl: config.publicUrl, https: config.publicUrl.startsWith('https://'),
    platforms: Object.values(connectors).map((k) => ({ platform: k.platform, label: k.label, configured: k.configured(), env: k.env, redirectUri: redirectUri(k.platform),
      formats: k.formats, captionMax: k.captionMax, titleMax: k.titleMax, hashtagMax: k.hashtagMax, limitations: k.limitations })),
    unread: (await one('SELECT count(*)::int AS n FROM notifications WHERE read_at IS NULL')).n,
    counts: await rows('SELECT status, count(*)::int AS n FROM post_targets GROUP BY status'),
  }));
  app.get('/api/notifications', () => rows('SELECT * FROM notifications ORDER BY id DESC LIMIT 100'));
  app.post('/api/notifications/read', async () => { await db().query('UPDATE notifications SET read_at=now() WHERE read_at IS NULL'); return { ok: true }; });
  app.get('/api/jobs', () => rows('SELECT id,type,status,run_at,attempts,max_attempts,last_error,updated_at FROM jobs ORDER BY updated_at DESC LIMIT 100'));

  // ---- Claves y gastos
  const KeyId = z.object({ id: z.string().max(40) });
  app.get('/api/keys', async () => (await listKeys()).map((g) => ({ ...g, redirectUri: Object.hasOwn(connectors, g.id) ? redirectUri(g.id) : null })));
  app.put('/api/keys/:id', (req) => saveKeys(KeyId.parse(req.params).id, z.record(z.string(), z.string().max(4000)).parse(req.body)));
  app.post('/api/keys/:id/check', (req) => checkKey(KeyId.parse(req.params).id));
  app.delete('/api/keys/:id', (req) => deleteKeys(KeyId.parse(req.params).id));
  app.get('/api/expenses', () => expenseReport());
  app.put('/api/expenses/limit', async (req) => { await setPlain('MONTHLY_LIMIT_USD', String(z.object({ usd: z.number().min(0).max(10_000) }).parse(req.body).usd)); return { ok: true }; });
  app.put('/api/writer', async (req) => { await setPlain('AI_PROVIDER', z.object({ provider: z.enum(['openai', 'anthropic']) }).parse(req.body).provider); return { ok: true, writer: aiLabel() }; });

  // ---- Artistas (manuales y de IA comparten todo lo demás)
  app.get('/api/artists', () => rows(`SELECT a.*, coalesce((SELECT r.asset_id FROM identity_refs r JOIN visual_identities v ON v.id=r.identity_id WHERE v.artist_id=a.id AND v.is_active AND r.role='face_front' LIMIT 1),
        (SELECT id FROM assets WHERE artist_id=a.id AND kind IN ('photo','reference') AND review='approved' ORDER BY kind, created_at LIMIT 1)) AS photo_id,
      (SELECT count(*) FROM image_generations WHERE artist_id=a.id AND status='review')::int AS images_to_review,
      (SELECT count(*) FROM social_accounts WHERE artist_id=a.id AND status='connected')::int AS accounts,
      (SELECT count(*) FROM songs WHERE artist_id=a.id)::int AS songs
    FROM artists a WHERE status<>'archived' ORDER BY created_at`));
  app.post('/api/artists', async (req) => {
    const b = z.object({ name: z.string().trim().min(1).max(120), identity: IdentityInput.default({}), timezone: tz.default('UTC') }).parse(req.body);
    return one(`INSERT INTO artists(origin,name,identity,timezone) VALUES('manual',$1,$2,$3) RETURNING *`, [b.name, b.identity, b.timezone]);
  });
  app.post('/api/artists/invent', async (req) => {
    const b = z.object({ brief: z.string().max(4000).default(''), timezone: tz.default('UTC'), faces: z.number().int().min(0).max(4).default(0) }).parse(req.body);
    const a = await inventArtist(b.brief, b.timezone);
    // Si las imágenes fallan, el artista ya existe y se le pueden crear después.
    if (b.faces && imagesConfigured()) try { await createCollection({ artistId: a.id, shots: [{ shot: 'casting', count: b.faces }], name: 'Propuestas de rostro' }, 'ai'); }
      catch (e) { if (!(e instanceof UserError)) throw e; a.warning = e.message; }
    return a;
  });
  app.patch('/api/artists/:id', async (req) => {
    const p = Params.parse(req.params);
    const b = z.object({ name: z.string().trim().min(1).max(120).optional(), identity: IdentityInput.optional(), timezone: tz.optional(), approval_mode: z.enum(['manual', 'auto']).optional(),
      status: z.enum(['active', 'archived']).optional(), playbook: z.array(z.string().max(1000)).max(15).optional(), image_model: z.string().max(100).regex(/^[\w.-]+(:[\w.-]+)?$/).nullish() }).parse(req.body);
    return tx(async (c) => {
      const a = await one('SELECT * FROM artists WHERE id=$1 FOR UPDATE', [p.id], c);
      if (!a) throw new UserError('Artista no encontrado', 404);
      if (b.name || b.identity) await c.query('INSERT INTO artist_revisions(artist_id,name,identity) VALUES($1,$2,$3)', [a.id, a.name, a.identity]);
      if (b.status === 'archived') await c.query(`UPDATE post_targets SET status='canceled', updated_at=now() WHERE status IN ('scheduled','pending_approval') AND post_id IN (SELECT id FROM posts WHERE artist_id=$1)`, [a.id]);
      return one(`UPDATE artists SET name=coalesce($2,name), identity=identity||coalesce($3,'{}'::jsonb), timezone=coalesce($4,timezone), approval_mode=coalesce($5,approval_mode),
        status=coalesce($6,status), playbook=coalesce($7,playbook), image_model=CASE WHEN $8 THEN $9 ELSE image_model END, updated_at=now() WHERE id=$1 RETURNING *`,
        [a.id, b.name ?? null, b.identity ?? null, b.timezone ?? null, b.approval_mode ?? null, b.status ?? null, b.playbook ? JSON.stringify(b.playbook) : null, b.image_model !== undefined, b.image_model ?? null], c);
    });
  });
  app.get('/api/artists/:id/revisions', (req) => rows('SELECT id,name,identity,created_at FROM artist_revisions WHERE artist_id=$1 ORDER BY id DESC LIMIT 50', [Params.parse(req.params).id]));

  // ---- Medios, canciones y campañas
  app.get('/api/artists/:id/assets', (req) => rows(`SELECT id,kind,title,mime,bytes,width,height,duration_ms,ai_generated,derived_from,shot,format,tags,video_ready,created_at FROM assets WHERE artist_id=$1 AND review='approved' ORDER BY created_at DESC`, [Params.parse(req.params).id]));
  app.post('/api/artists/:id/assets', async (req) => {
    const p = Params.parse(req.params), q = z.object({ kind: z.string().optional(), ai: z.enum(['1', '0']).default('1') }).parse(req.query);
    if (!(await one('SELECT 1 FROM artists WHERE id=$1', [p.id]))) throw new UserError('Artista no encontrado', 404);
    const f = await req.file();
    if (!f) throw new UserError('Falta el archivo');
    const { file: _f, poster: _p, ...a } = await ingest(f.file, { artistId: p.id, kind: q.kind, title: f.filename.slice(0, 200), aiGenerated: q.ai === '1' });
    return a;
  });
  app.post('/api/assets/:id/vertical', async (req) => { const { id } = Params.parse(req.params); await enqueue('vertical', { assetId: id }, { dedupeKey: `vertical:${id}`, maxAttempts: 2 }); return { ok: true }; });
  app.delete('/api/assets/:id', async (req) => {
    const a = await one('DELETE FROM assets WHERE id=$1 RETURNING file, poster', [Params.parse(req.params).id]);
    for (const f of [a?.file, a?.poster]) if (f) await fs.rm(mediaPath(f), { force: true });
    return { ok: true };
  });
  app.get('/api/assets/:id/:which', async (req, reply) => {
    const p = z.object({ id, which: z.enum(['file', 'thumb']) }).parse(req.params);
    const a = await one('SELECT file, poster FROM assets WHERE id=$1', [p.id]);
    if (!a) throw new UserError('No encontrado', 404);
    return reply.header('cache-control', 'private, max-age=86400').sendFile(p.which === 'thumb' ? a.poster ?? a.file : a.file, config.mediaDir);
  });
  app.get('/m/:exp/:sig/:file', async (req, reply) => {
    const p = z.object({ exp: z.string(), sig: z.string(), file: z.string().regex(/^[\w-]+(\.\w+)+$/) }).parse(req.params);
    if (!verifyMedia(p.file, p.exp, p.sig)) throw new UserError('Enlace caducado', 403);
    return reply.sendFile(p.file, config.mediaDir);
  });
  app.get('/robots.txt', async (_q, r) => r.type('text/plain').send('User-agent: *\nAllow: /m/\nDisallow: /\n'));

  for (const [name, schema, cols] of [
    ['songs', z.object({ title: z.string().trim().min(1).max(200), notes: z.string().max(8000).default(''), lyrics: z.string().max(20_000).default(''), release_date: day.nullish(), audio_asset_id: id.nullish(), cover_asset_id: id.nullish() }), ['title', 'notes', 'lyrics', 'release_date', 'audio_asset_id', 'cover_asset_id']],
    ['campaigns', z.object({ name: z.string().trim().min(1).max(200), goal: z.string().max(4000).default(''), starts_on: day.nullish(), ends_on: day.nullish() }), ['name', 'goal', 'starts_on', 'ends_on']],
  ] as const) {
    app.get(`/api/artists/:id/${name}`, (req) => rows(`SELECT * FROM ${name} WHERE artist_id=$1 ORDER BY created_at DESC`, [Params.parse(req.params).id]));
    app.post(`/api/artists/:id/${name}`, async (req) => {
      const b = schema.parse(req.body) as Record<string, unknown>, artist = Params.parse(req.params).id;
      for (const k of ['audio_asset_id', 'cover_asset_id']) if (b[k] && !(await one('SELECT 1 FROM assets WHERE id=$1 AND artist_id=$2', [b[k], artist]))) throw new UserError('Ese archivo no es de este artista.');
      return one(`INSERT INTO ${name}(artist_id,${cols.join(',')}) VALUES($1,${cols.map((_, i) => `$${i + 2}`).join(',')}) RETURNING *`, [artist, ...cols.map((c) => b[c] ?? null)]);
    });
    app.delete(`/api/${name}/:id`, async (req) => { await db().query(`DELETE FROM ${name} WHERE id=$1`, [Params.parse(req.params).id]); return { ok: true }; });
  }

  visualRoutes(app);
  videoRoutes(app);
  musicRoutes(app);
  pilotRoutes(app);

  // ---- Cuentas
  app.get('/api/accounts', (req) => listAccounts(z.object({ artistId: id.optional() }).parse(req.query).artistId));
  app.get('/api/social/overview', () => overview());
  app.post('/api/accounts/:id/check', (req) => checkAccount(Params.parse(req.params).id));
  app.post('/api/accounts/connect', async (req) => { const b = z.object({ platform: z.string(), artistId: id }).parse(req.body); return { url: await beginConnect(b.platform, b.artistId) }; });
  app.delete('/api/accounts/:id', async (req) => { await disconnect(Params.parse(req.params).id); return { ok: true }; });
  app.get('/api/accounts/:id/tiktok', async (req) => {
    const { token, account } = await accessToken(Params.parse(req.params).id);
    if (account.platform !== 'tiktok') throw new UserError('No es una cuenta de TikTok');
    return creatorInfo(token);
  });
  app.get('/oauth/:platform/callback', async (req, reply) => {
    const p = z.object({ platform: z.string() }).parse(req.params), q = z.object({ code: z.string().optional(), state: z.string().default(''), error: z.string().optional() }).parse(req.query);
    const back = (msg: string) => reply.redirect(`/#cuentas?${new URLSearchParams({ msg })}`);
    if (q.error || !q.code) return back('Conexión cancelada: no se concedió el permiso.');
    try {
      const choose = await finishConnect(p.platform, q.state, q.code);
      return choose ? reply.redirect(`/#cuentas?choose=${choose}`) : back(`${connector(p.platform).label} conectado.`);
    } catch (e) {
      if (e instanceof UserError || e instanceof PlatformError) return back(e.message);
      throw e;
    }
  });
  app.get('/api/oauth/:state', async (req) => { const c = await candidates((req.params as any).state); return { platform: c.platform, profiles: c.profiles.map(({ externalId, username }: { externalId: string; username: string }) => ({ externalId, username })) }; });
  app.post('/api/oauth/:state', async (req) => { await chooseCandidate((req.params as any).state, z.object({ externalId: z.string() }).parse(req.body).externalId); return { ok: true }; });

  // ---- Publicaciones
  app.post('/api/copy', async (req) => writeCopy(z.object({ artistId: id, brief: z.string().max(4000).default(''), songId: id.nullish(), assetIds: z.array(id).max(10), targets: z.array(TargetRef).min(1).max(12) }).parse(req.body)));
  app.post('/api/posts', async (req) => {
    const b = z.object({ artistId: id, campaignId: id.nullish(), songId: id.nullish(), brief: z.string().max(4000).optional(), aiLabel: z.boolean().default(true), assetIds: z.array(id).max(10),
      targets: z.array(z.object({ accountId: id, ...TargetFields })).min(1).max(20), action: z.enum(['draft', 'schedule']) }).parse(req.body);
    return createPost(b, 'user', b.action);
  });
  app.post('/api/artists/:id/plan', async (req) => {
    const artistId = Params.parse(req.params).id;
    const b = z.object({ assetIds: z.array(id).min(1).max(30), targets: z.array(TargetRef.extend({ accountId: id })).min(1).max(10), from: day, everyDays: z.number().int().min(1).max(30).default(1),
      hour: z.number().int().min(0).max(23), brief: z.string().max(4000).default(''), songId: id.nullish(), campaignId: id.nullish() }).parse(req.body);
    if (!aiConfigured()) throw new UserError(NO_AI, 503);
    const a = await one(`SELECT status FROM artists WHERE id=$1`, [artistId]);
    if (a?.status !== 'active') throw new UserError('Primero aprueba este artista.', 409);
    await enqueue('plan', { artistId, ...b }, { maxAttempts: 3 });
    return { ok: true };
  });
  app.get('/api/targets', (req) => {
    const q = z.object({ artistId: id.optional(), status: z.string().optional(), from: when.optional(), to: when.optional() }).parse(req.query);
    return rows(`${TARGET_VIEW} WHERE ($1::uuid IS NULL OR p.artist_id=$1) AND ($2::text[] IS NULL OR t.status=ANY($2))
      AND ($3::timestamptz IS NULL OR coalesce(t.published_at,t.scheduled_at)>=$3) AND ($4::timestamptz IS NULL OR coalesce(t.published_at,t.scheduled_at)<$4)
      ORDER BY coalesce(t.published_at,t.scheduled_at,t.created_at) DESC LIMIT 500`, [q.artistId ?? null, q.status?.split(',') ?? null, q.from ?? null, q.to ?? null]);
  });
  app.get('/api/targets/:id/events', (req) => rows('SELECT level,event,detail,created_at FROM target_events WHERE target_id=$1 ORDER BY id DESC LIMIT 200', [Params.parse(req.params).id]));
  app.patch('/api/targets/:id', async (req) => {
    await editTarget(Params.parse(req.params).id, z.object({ ...TargetFields, format: TargetFields.format.optional() }).parse(req.body) as any);
    return { ok: true };
  });
  app.post('/api/targets/:id/:action', async (req) => {
    const p = z.object({ id, action: z.enum(['approve', 'now', 'cancel', 'published', 'not-published']) }).parse(req.params);
    const b = z.object({ url: z.url({ protocol: /^https$/ }).optional() }).parse(req.body ?? {});
    if (p.action === 'cancel') await cancel(p.id);
    else if (p.action === 'now') await schedule(p.id, new Date().toISOString(), undefined, 'Publicar ahora');
    else if (p.action === 'approve') {
      const t = await one('SELECT scheduled_at FROM post_targets WHERE id=$1', [p.id]);
      if (!t?.scheduled_at || t.scheduled_at < new Date()) throw new UserError('La hora prevista ya ha pasado. Elige otra hora o pulsa «Publicar ahora».', 409);
      await schedule(p.id, null, undefined, 'Aprobada por ti');
    } else await resolveUncertain(p.id, p.action === 'published', b.url);
    return { ok: true };
  });

  // ---- Analítica
  app.get('/api/campaigns/:id/report', (req) => campaignReport(Params.parse(req.params).id));
  app.get('/api/comments', (req) => { const b = z.object({ artistId: id.optional(), all: z.literal('1').optional() }).parse(req.query); return listComments(b.artistId ?? null, !!b.all); });
  app.post('/api/comments/:id/suggest', (req) => suggestReply(Params.parse(req.params).id));
  app.post('/api/comments/:id/reply', (req) => sendReply(Params.parse(req.params).id, z.object({ text: z.string().trim().min(1).max(1000) }).parse(req.body).text));
  app.post('/api/comments/:id/dismiss', (req) => dismissComment(Params.parse(req.params).id));
  app.get('/api/analytics', async (req) => {
    const q = ArtistQuery.parse(req.query), a = q.artistId ?? null;
    const [posts, groups, followers] = await Promise.all([postResults(a, q.days), compare(q.by, a, q.days), followerHistory(a, q.days)]);
    return { posts, groups, followers };
  });
  app.get('/api/artists/:id/recommendations', (req) => rows(`SELECT * FROM recommendations WHERE artist_id=$1 AND status<>'dismissed' ORDER BY created_at DESC LIMIT 20`, [Params.parse(req.params).id]));
  app.post('/api/artists/:id/recommendations', (req) => recommend(Params.parse(req.params).id));
  app.post('/api/recommendations/:id/:action', async (req) => {
    const p = z.object({ id, action: z.enum(['apply', 'dismiss']) }).parse(req.params);
    if (p.action === 'apply') await applyRecommendation(p.id);
    else await db().query(`UPDATE recommendations SET status='dismissed' WHERE id=$1 AND status='open'`, [p.id]);
    return { ok: true };
  });
  return app;
}
