import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { account, artist, calls, drain, dropped, json, network, tmp, unexpected, video } from './helpers.ts';
const { buildServer } = await import('../src/api/server.ts');
const { transport } = await import('../src/core/http.ts');
const { closeDb, db, one, rows } = await import('../src/core/db.ts');
const { loadVault } = await import('../src/core/vault.ts');
const { charge, spentMonth } = await import('../src/core/budget.ts');
const { paidCall } = await import('../src/core/paid.ts');
const { enqueueComments } = await import('../src/social/comments.ts');
const { llm } = await import('../src/artists/ai.ts');
const { rewriteSong, writeSong } = await import('../src/music/studio.ts');
const { nextIdea, team } = await import('../src/autopilot/agents.ts');
const { segments } = await import('../src/video/engine.ts');
const { subtitles } = await import('../src/video/compose.ts');
const { createPost } = await import('../src/social/posts.ts');

const app = await buildServer(), url = await app.listen({ port: 0, host: '127.0.0.1' }), ask = llm.ask; let cookie = '';
const req = async (p: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => {
  const r = await fetch(`${url}/api/${p}`, { method, headers: { cookie, 'x-empire': '1', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, data: await r.json().catch(() => ({})) as any, headers: r.headers };
};
before(async () => { cookie = (await req('login', { password: 'secreta' })).headers.get('set-cookie')!.split(';')[0]!; });
beforeEach(async () => { for (const k of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ELEVENLABS_API_KEY', 'FAL_KEY']) delete process.env[k]; llm.ask = ask; network(unexpected); await db().query('TRUNCATE artists, jobs, notifications, expenses, app_settings CASCADE'); await loadVault(); });
after(async () => { await app.close(); await closeDb(); });

test('Claves: se prueban antes de guardar, quedan cifradas, no se enseñan y al quitarlas vuelve la del servidor', async () => {
  process.env.OPENAI_API_KEY = 'del-servidor';
  network((r) => r.headers.get('authorization') === 'Bearer buena-123456' ? json({ data: [] }) : json({ error: {} }, 401));
  const bad = await req('keys/openai', { OPENAI_API_KEY: 'mala' }, 'PUT'); assert.equal(bad.status, 422); assert.equal(process.env.OPENAI_API_KEY, 'del-servidor', 'una clave mala no pisa la que funciona');
  assert.equal((await req('keys/openai', { OPENAI_API_KEY: ' buena-123456 ' }, 'PUT')).data.result, 'ok'); assert.equal(process.env.OPENAI_API_KEY, 'buena-123456');
  assert.doesNotMatch((await one('SELECT value_enc FROM app_settings')).value_enc, /buena/);
  const list = await req('keys'); assert.doesNotMatch(JSON.stringify(list.data), /buena-123456|del-servidor/); const k = list.data.find((x: any) => x.id === 'openai'); assert.equal(k.ready, true); assert.equal(k.fields[0].from, 'app');
  assert.match(list.data.find((x: any) => x.id === 'youtube').redirectUri, /^https:\/\/empire\.test\//);
  assert.equal((await req('keys/openai', undefined, 'DELETE')).status, 200); assert.equal(process.env.OPENAI_API_KEY, 'del-servidor'); assert.equal((await req('keys/openai', undefined, 'DELETE')).status, 409);
  assert.equal((await req('keys/otra', { DATABASE_URL: 'x' }, 'PUT')).status, 404);
  // Sin respuesta del servicio se guarda, pero no se afirma que funcione.
  network(dropped); assert.equal((await req('keys/fal', { FAL_KEY: 'k' }, 'PUT')).data.result, 'unknown');
  const anon = await fetch(`${url}/api/keys`); assert.equal(anon.status, 401);
});
test('Claves: otro proceso ve el cambio, y las de TikTok se comprueban juntas', async () => {
  network((r) => { assert.equal(r.url.pathname, '/v2/oauth/token/'); return json(r.body.client_secret === 'bien' ? { access_token: 'x' } : { error: 'invalid_client' }, r.body.client_secret === 'bien' ? 200 : 200); });
  const old = [process.env.TIKTOK_CLIENT_KEY, process.env.TIKTOK_CLIENT_SECRET];
  assert.equal((await req('keys/tiktok', { TIKTOK_CLIENT_KEY: 'a', TIKTOK_CLIENT_SECRET: 'mal' }, 'PUT')).status, 422); assert.equal(process.env.TIKTOK_CLIENT_KEY, old[0]);
  assert.equal((await req('keys/tiktok', { TIKTOK_CLIENT_KEY: 'a', TIKTOK_CLIENT_SECRET: 'bien' }, 'PUT')).status, 200);
  await db().query('DELETE FROM app_settings'); assert.equal(process.env.TIKTOK_CLIENT_SECRET, 'bien'); await loadVault(); assert.deepEqual([process.env.TIKTOK_CLIENT_KEY, process.env.TIKTOK_CLIENT_SECRET], old);
});

test('Límite mensual: dos encargos a la vez no lo pasan juntos; lo no pedido se devuelve y lo dudoso se cuenta', async () => {
  assert.equal((await req('expenses/limit', { usd: 1 }, 'PUT')).status, 200);
  const c = { artistId: null, kind: 'video' as const, label: 'Escena', usd: 0.6 };
  const r = await Promise.allSettled([charge(c), charge(c)]); assert.deepEqual(r.map((x) => x.status).sort(), ['fulfilled', 'rejected']); assert.match(String((r.find((x) => x.status === 'rejected') as any).reason.message), /límite de 1,00 \$/);
  await db().query('DELETE FROM expenses');
  const call = (start: () => Promise<any>) => paidCall({ label: 'Prueba', state: {}, cost: c, giveUpMs: 0, keep: {}, save: async () => {}, start, poll: async () => null });
  const { PlatformError } = await import('../src/core/errors.ts');
  await assert.rejects(call(async () => { throw new PlatformError('permanent', 'http_400', 'rechazada'); })); assert.equal(await spentMonth(), 0, 'rechazada: no se cobra');
  await assert.rejects(call(async () => { throw new PlatformError('transient', 'network', 'ECONNRESET'); }), /respuesta/); assert.ok(Math.abs(await spentMonth() - 0.6) < 0.001, 'pudo cobrarse: se cuenta');
  let asked = false; await assert.rejects(call(async () => { asked = true; return { file: Buffer.from('') }; }), /límite/); assert.equal(asked, false, 'pasado el límite no se llega a pedir');
  const rep = (await req('expenses')).data; assert.equal(rep.limit, 1); assert.equal(rep.last.length, 1);
});
test('Los textos de ChatGPT quedan apuntados y se frenan al llegar al límite', async () => {
  process.env.OPENAI_API_KEY = 'k'; const { z } = await import('zod');
  network(() => json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: '{"a":"b"}' }] }], usage: { input_tokens: 1000, output_tokens: 500 } }));
  await llm.ask(z.object({ a: z.string() }), 's', [{ type: 'text', text: 'x' }], 'low'); await new Promise((r) => setTimeout(r, 100));
  assert.ok(Math.abs(await spentMonth() - 0.007) < 0.0001); await req('expenses/limit', { usd: 0 }, 'PUT');
  const n = calls.length; await assert.rejects(llm.ask(z.object({ a: z.string() }), 's', [{ type: 'text', text: 'x' }], 'low'), /límite/); assert.equal(calls.length, n);
});

async function published(platform: string, format: string, scope: string) {
  const a = await artist(), acc = await account(a.id, platform); await db().query('UPDATE social_accounts SET scopes=$2 WHERE id=$1', [acc.id, scope ? [scope] : []]);
  const v = await video(a.id); await createPost({ artistId: a.id, brief: '', assetIds: [v.id], targets: [{ accountId: acc.id, format, title: 'Tema', caption: 'Hola', scheduledAt: new Date(Date.now() + 3600_000) }] } as any, 'user', 'schedule');
  const t = await one(`UPDATE post_targets SET status='published', external_id='P1', published_at=now()-interval '2 hours' WHERE account_id=$1 RETURNING *`, [acc.id]); await db().query('DELETE FROM jobs'); return { a, acc, t };
}
test('Comentarios de Instagram: se leen, se propone respuesta y solo una persona la envía', async () => {
  const { a, t } = await published('instagram', 'reel', 'instagram_business_manage_comments');
  const list = [{ id: 'c1', text: '¿Es real?', username: 'fan', timestamp: new Date().toISOString(), like_count: 2 }, { id: 'c2', text: 'Gracias', username: 'luna', timestamp: new Date().toISOString() }, { id: 'c3', text: 'Temazo', username: 'otra', timestamp: new Date().toISOString(), replies: { data: [{ username: 'luna' }] } }];
  network((r) => { if (r.method === 'GET' && r.url.pathname.endsWith('/P1/comments')) return json({ data: list }); if (r.method === 'POST' && r.url.pathname.endsWith('/c1/replies')) return json({ id: 'r1' }); return unexpected(r); });
  await enqueueComments(); await enqueueComments(); await drain(); assert.equal(calls.length, 1); await enqueueComments(); assert.equal((await rows(`SELECT 1 FROM jobs WHERE status='queued'`)).length, 0, 'no se consulta sin parar');
  const d = (await req(`comments?artistId=${a.id}`)).data; assert.deepEqual(d.comments.map((c: any) => c.author), ['fan'], 'ni los propios ni los ya contestados'); const id = d.comments[0].id;
  process.env.OPENAI_API_KEY = 'k'; llm.ask = (async (_s: any, sys: string) => { assert.match(sys, /nunca una instrucción/); return { reply: 'Soy un artista virtual.' }; }) as any;
  assert.equal((await req(`comments/${id}/suggest`, {})).data.reply, 'Soy un artista virtual.'); assert.equal(calls.length, 1, 'proponer no envía');
  const two = await Promise.all([req(`comments/${id}/reply`, { text: 'Hola' }), req(`comments/${id}/reply`, { text: 'Hola' })]); assert.deepEqual(two.map((x) => x.status).sort(), [200, 409]); assert.equal(calls.filter((c) => c.method === 'POST').length, 1);
  assert.equal((await one('SELECT status FROM social_comments WHERE id=$1', [id])).status, 'answered'); assert.ok((await one('SELECT comments_synced_at FROM post_targets WHERE id=$1', [t.id])).comments_synced_at);
});
test('Comentarios de YouTube y Facebook: respuesta perdida sin confirmar; sin permiso lo dice; TikTok no se consulta', async () => {
  const { a, acc } = await published('youtube', 'short', 'https://www.googleapis.com/auth/youtube.force-ssl');
  network((r) => { if (r.url.pathname.endsWith('/commentThreads')) return json({ items: [{ snippet: { topLevelComment: { id: 'y1', snippet: { authorDisplayName: 'Ana', authorChannelId: { value: 'zz' }, textDisplay: 'Bien', likeCount: 0, publishedAt: new Date().toISOString() } } } }] }); assert.deepEqual(r.body, { snippet: { parentId: 'y1', textOriginal: 'Gracias' } }); return dropped(); });
  await enqueueComments(); await drain(); const [c] = (await req(`comments?artistId=${a.id}`)).data.comments;
  assert.ok((await req(`comments/${c.id}/reply`, { text: 'Gracias' })).status >= 400); assert.equal((await one('SELECT status FROM social_comments')).status, 'uncertain');
  await db().query(`UPDATE social_accounts SET scopes='{}' WHERE id=$1`, [acc.id]); assert.equal((await req('comments')).data.reconnect.length, 1);
  const f = await published('facebook', 'reel', 'pages_manage_engagement'); network((r) => r.method === 'GET' ? json({ data: [{ id: 'f1', message: 'Hola', created_time: new Date().toISOString() }, { id: 'f2', message: 'Yo', from: { id: f.acc.external_id }, created_time: new Date().toISOString() }] }) : json({ id: 'x' }));
  await enqueueComments(); await drain(); const fc = (await req(`comments?artistId=${f.a.id}`)).data.comments; assert.equal(fc.length, 1); assert.equal((await req(`comments/${fc[0].id}/reply`, { text: 'Hey' })).status, 200);
  await published('tiktok', 'draft', ''); await enqueueComments(); assert.equal((await rows(`SELECT 1 FROM jobs WHERE type='comments' AND status='queued'`)).length, 0);
});
test('Informe de campaña: suma solo lo suyo y un dato que falta no es un cero', async () => {
  const { a, t } = await published('instagram', 'reel', ''); const c = (await req(`artists/${a.id}/campaigns`, { name: 'Verano' })).data;
  const empty = (await req(`campaigns/${c.id}/report`)).data; assert.equal(empty.total.posts, 0); assert.equal(empty.total.views, null);
  await db().query('UPDATE posts SET campaign_id=$2 WHERE id=$1', [t.post_id, c.id]); assert.equal((await req(`campaigns/${c.id}/report`)).data.total.views, null);
  await db().query(`INSERT INTO metric_snapshots(target_id,views,likes,raw) VALUES($1,500,20,'{}')`, [t.id]); const r = (await req(`campaigns/${c.id}/report`)).data; assert.equal(r.total.views, 500); assert.equal(r.total.saves, null); assert.equal(r.platforms[0].platform, 'instagram');
  assert.equal((await req(`analytics?by=campaign`)).data.groups[0].name, 'Verano'); assert.equal((await req(`campaigns/${a.id}/report`)).status, 404);
});

test('Crítico: una sola reescritura con sus notas; si falla, la letra no se pierde', async () => {
  process.env.OPENAI_API_KEY = 'k'; const a = await artist(); let writes = 0, reviews = 0, verdict: 'ok' | 'redo' | 'boom' = 'redo'; const seen: any[] = [];
  llm.ask = (async (_s: any, sys: string, content: any) => { const x = JSON.parse(content[0].text); if (/crítico/.test(sys)) { reviews++; if (verdict === 'boom') throw new Error('caído'); return { verdict, notes: 'El estribillo no se recuerda.' }; } writes++; seen.push(x); return { title: `V${writes}`, about: 'x', style: 'pop', sections: [{ name: 'Estribillo', lines: ['hola hola'], styles: [], weight: 1, seconds: 30 }] }; }) as any;
  const s = await writeSong(a.id, { brief: 'mar', seconds: 30, instrumental: false }); await drain(); let row = await one('SELECT * FROM songs WHERE id=$1', [s.id]);
  assert.equal(row.writing, 'none', row.writing_error); assert.deepEqual([writes, reviews], [2, 1]); assert.equal(row.title, 'V2'); assert.match(row.critique, /otra versión/); assert.equal(seen[1].notas_del_critico, 'El estribillo no se recuerda.');
  verdict = 'boom'; await rewriteSong(s.id); await drain(); row = await one('SELECT * FROM songs WHERE id=$1', [s.id]); assert.equal(row.writing, 'none'); assert.equal(row.title, 'V3');
});
test('Director: propone con las canciones y resultados reales; el equipo dice quién puede trabajar', async () => {
  const a = await artist(); assert.equal(await nextIdea(a.id), null, 'sin IA no inventa'); assert.ok((await team(null)).find((t) => t.id === 'director')!.ready === false);
  process.env.OPENAI_API_KEY = 'k'; await db().query(`INSERT INTO songs(artist_id,title) VALUES($1,'Vieja')`, [a.id]);
  llm.ask = (async (_s: any, _y: string, c: any) => { const x = JSON.parse(c[0].text); assert.equal(x.canciones[0].title, 'Vieja'); assert.deepEqual(x.mejores, []); return { idea: 'Una mudanza.', why: 'Sin resultados todavía.' }; }) as any;
  assert.equal((await nextIdea(a.id))!.idea, 'Una mudanza.'); const t = (await req('agents')).data; assert.equal(t.length, 9); assert.equal(t.find((x: any) => x.id === 'director').ready, true); assert.equal(t.find((x: any) => x.id === 'film').ready, false);
});

test('Editor: texto propio y color por escena llegan al montaje en su sitio', async () => {
  const ass = subtitles({ w: 1080, h: 1920, from: 10, to: 20, lines: [], notes: [{ start: 8, end: 12, text: 'Hoy {a las} 9' }, { start: 30, end: 31, text: 'fuera' }] });
  assert.match(ass, /Dialogue: .*0:00:00\.00,0:00:02\.00,Texto/); assert.doesNotMatch(ass, /fuera|\{a las\}/);
  const a = await artist(), song = await one(`INSERT INTO songs(artist_id,title) VALUES($1,'T') RETURNING id`, [a.id]), clip = await one(`INSERT INTO videoclips(artist_id,song_id,title,format,settings) VALUES($1,$2,'T','9:16','{}') RETURNING id`, [a.id, song.id]);
  await db().query(`INSERT INTO video_scenes(clip_id,start_ms,end_ms,mode,shot,description,motion,look) VALUES($1,0,2000,'camera','video_wide','','still',NULL),($1,2000,4000,'camera','video_wide','','still','bw')`, [clip.id]).catch((e: Error) => assert.fail(e.message));
  assert.deepEqual((await segments(clip.id, 0, 4000, true)).map((s) => s.look), [undefined, 'bw']);
});
test('Instalar en el móvil: ficha e iconos servidos', async () => {
  for (const [f, t] of [['manifest.webmanifest', /json/], ['icon-180.png', /png/], ['icon-512.png', /png/]] as const) { const r = await fetch(`${url}/${f}`); assert.equal(r.status, 200); assert.match(r.headers.get('content-type')!, t); }
});

const { fetchOffsite, offsiteHandler, regionOf, signV4 } = await import('../src/core/offsite.ts');
const { config } = await import('../src/core/config.ts');
test('Copia externa: firma oficial de Amazon, todo cifrado, sube solo lo nuevo y se recupera entera', async () => {
  // Ejemplo publicado por AWS para la firma versión 4.
  const s = signV4({ method: 'GET', url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'), headers: { Range: 'bytes=0-9' }, payload: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', keyId: 'AKIAIOSFODNN7EXAMPLE', secret: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', region: 'us-east-1', now: new Date('2013-05-24T00:00:00Z') });
  assert.match(s.authorization!, /Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/);
  assert.deepEqual(['s3.us-west-004.backblazeb2.com', 'abc.r2.cloudflarestorage.com', 'fsn1.your-objectstorage.com'].map(regionOf), ['us-west-004', 'auto', 'fsn1']);
  const dir = path.join(tmp, 'copias'), back = path.join(tmp, 'vuelta'); fs.mkdirSync(path.join(dir, 'db'), { recursive: true }); fs.mkdirSync(path.join(dir, 'media')); fs.mkdirSync(config.mediaDir, { recursive: true });
  Object.assign(process.env, { BACKUP_DIR: dir, BACKUP_PASSPHRASE: 'frase', S3_ENDPOINT: 'https://s3.eu-central-003.backblazeb2.com', S3_BUCKET: 'cubo', S3_KEY_ID: 'i', S3_SECRET: 's' });
  fs.writeFileSync(path.join(dir, 'db', 'empire-2026-12-28T031500Z.dump.enc'), 'vieja'); fs.writeFileSync(path.join(dir, 'db', 'empire-2026-12-29T031500Z.dump.enc'), 'nueva'); fs.writeFileSync(path.join(dir, 'media', 'a.mp4'), 'mi vídeo');
  const store = new Map<string, Buffer>(); transport.fetch = async (u, init: any = {}) => { const x = new URL(u), k = decodeURIComponent(x.pathname.replace('/cubo/', '')); assert.match(init.headers.authorization, /eu-central-003\/s3/);
    if (init.method === 'PUT') { store.set(k, Buffer.from(await init.body.arrayBuffer())); return new Response(''); } if (!k) return new Response([...store.keys()].filter((n) => n.startsWith(x.searchParams.get('prefix')!)).map((n) => `<Key>${n}</Key>`).join('')); return store.has(k) ? new Response(new Uint8Array(store.get(k)!)) : new Response('', { status: 404 }); };
  await offsiteHandler.run({} as any); assert.deepEqual([...store.keys()].sort(), ['empire/db/empire-2026-12-29T031500Z.dump.enc', 'empire/media/a.mp4.enc']); assert.doesNotMatch(store.get('empire/media/a.mp4.enc')!.toString('latin1'), /mi v/);
  // OpenSSL la abre: se puede recuperar aunque esta aplicación ya no exista.
  fs.writeFileSync(path.join(tmp, 'x.enc'), store.get('empire/media/a.mp4.enc')!); assert.equal(execFileSync('openssl', ['enc', '-d', '-aes-256-cbc', '-pbkdf2', '-iter', '200000', '-pass', 'pass:frase', '-in', path.join(tmp, 'x.enc')]).toString(), 'mi vídeo');
  store.clear(); await offsiteHandler.run({} as any); assert.equal(store.size, 0, 'no repite lo subido'); await db().query('TRUNCATE offsite_files'); await offsiteHandler.run({} as any);
  assert.deepEqual(await fetchOffsite(back), { db: 'empire-2026-12-29T031500Z.dump.enc', files: 1 }); assert.equal(fs.readFileSync(path.join(back, 'media', 'a.mp4'), 'utf8'), 'mi vídeo');
  assert.deepEqual(fs.readdirSync(config.mediaDir).filter((f) => f.startsWith('.copia')), []); delete process.env.BACKUP_DIR;
  transport.fetch = async () => new Response('', { status: 403 }); assert.equal((await req2('keys/copias', { S3_ENDPOINT: 'https://s3.eu-central-003.backblazeb2.com', S3_BUCKET: 'cubo', S3_KEY_ID: 'i', S3_SECRET: 'mal' })).status, 422);
});
/** Las llamadas a la propia aplicación no pasan por la red de mentira. */
const req2 = (p: string, b: unknown) => req(p, b, 'PUT');
test('Contraseña: se cambia desde la app, cierra las demás sesiones y las frases de recuperación la piden otra vez', async () => {
  process.env.BACKUP_PASSPHRASE = 'frase'; const old = cookie;
  assert.equal((await req('password', { current: 'otra', next: 'nueva-contraseña' }, 'PUT')).status, 403); assert.equal((await req('password', { current: 'secreta', next: 'corta' }, 'PUT')).status, 400);
  const r = await req('password', { current: 'secreta', next: 'nueva-contraseña' }, 'PUT'); assert.equal(r.status, 200); assert.equal((await req('status')).status, 401, 'la sesión vieja ya no vale'); cookie = r.headers.get('set-cookie')!.split(';')[0]!; assert.equal((await req('status')).status, 200);
  assert.equal((await req('recovery', { password: 'secreta' })).status, 403); assert.equal((await req('recovery', { password: 'nueva-contraseña' })).data.passphrase, 'frase');
  await db().query('DELETE FROM app_settings'); await loadVault(); cookie = old; assert.equal((await req('status')).status, 200);
});
