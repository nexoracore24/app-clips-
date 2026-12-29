import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, test } from 'node:test';
import { account, calls, drain, json, network, sample, unexpected } from './helpers.ts';
const { buildServer } = await import('../src/api/server.ts');
const { closeDb, db, one, rows } = await import('../src/core/db.ts');
const { llm } = await import('../src/artists/ai.ts');

const app = await buildServer();
const url = await app.listen({ port: 0, host: '127.0.0.1' });
let cookie = '';
const req = async (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', h: Record<string, string> = { 'x-empire': '1' }) => {
  const f = body instanceof FormData;
  const r = await fetch(`${url}/${path}`, { method, redirect: 'manual', headers: { cookie, ...h, ...(body !== undefined && !f ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : f ? body : JSON.stringify(body) });
  const text = await r.text(); let data: any = text; try { data = JSON.parse(text); } catch {}
  return { status: r.status, data, headers: r.headers, text };
};
before(() => network(unexpected));
after(async () => { await app.close(); await closeDb(); });

test('Sin sesión no hay acceso; con contraseña sí', async () => {
  for (const p of ['api/artists', 'api/status', 'api/assets/x/file', 'oauth/tiktok/callback?code=x']) assert.equal((await req(p)).status, 401, p);
  assert.equal((await req('api/login', { password: 'mal' })).status, 401);
  const r = await req('api/login', { password: 'secreta' });
  cookie = r.headers.get('set-cookie')!.split(';')[0]!;
  assert.match(r.headers.get('set-cookie')!, /HttpOnly.*Secure/);
  assert.equal((await req('api/artists')).status, 200);
  assert.equal((await req('api/artists', { name: 'x' }, 'POST', {})).status, 403, 'protección CSRF');
});

test('Artista manual y artista de IA conviven y usan las mismas herramientas', async () => {
  const m = (await req('api/artists', { name: 'Mía', identity: { genre: 'pop' } })).data;
  assert.equal((await req('api/artists/invent', { brief: 'x' })).status, 503, 'sin IA lo dice, no lo simula');
  const real = llm.ask, identity = Object.fromEntries(['genre', 'personality', 'biography', 'language', 'voice', 'sound', 'appearance', 'wardrobe', 'visual_style', 'visual_prompt', 'tone', 'themes', 'avoid'].map((k) => [k, 'v']));
  llm.ask = (async () => ({ name: 'Nova', identity })) as any;
  const i = (await req('api/artists/invent', { brief: 'x' })).data; llm.ask = real;
  assert.equal(i.status, 'proposed');
  const acc = await account(i.id, 'facebook'), post = { artistId: i.id, assetIds: [], action: 'draft', targets: [{ accountId: acc.id, format: 'post', caption: 'hola' }] };
  assert.equal((await req('api/posts', post)).status, 409, 'sin aprobar no publica');
  await req(`api/artists/${i.id}`, { status: 'active' }, 'PATCH');
  assert.equal((await req('api/posts', post)).status, 200);
  await req(`api/artists/${m.id}`, { identity: { voice: 'grave' } }, 'PATCH');
  const all = (await req('api/artists')).data;
  assert.deepEqual(all.map((a: any) => a.origin), ['manual', 'ai']);
  assert.deepEqual(all[0].identity, { genre: 'pop', voice: 'grave' });
  assert.equal((await req(`api/artists/${m.id}/revisions`)).data.length, 1);
});

test('Subida real de vídeo, enlace público firmado y archivo falso rechazado', async () => {
  const { id } = (await req('api/artists')).data[0];
  const f = new FormData(); f.set('file', new Blob([fs.readFileSync(sample())]), 'clip.mov');
  const a = (await req(`api/artists/${id}/assets`, f)).data;
  assert.equal(a.kind, 'video'); assert.equal(a.mime, 'video/mp4'); assert.equal(a.height, 640); assert.equal(a.file, undefined);
  assert.equal((await req(`api/assets/${a.id}/thumb`)).headers.get('content-type'), 'image/jpeg');
  const bad = new FormData(); bad.set('file', new Blob(['<script>']), 'x.jpg');
  assert.equal((await req(`api/artists/${id}/assets`, bad)).status, 400);
  const { signedMediaUrl } = await import('../src/core/media.ts'), { file } = await one('SELECT file FROM assets WHERE id=$1', [a.id]);
  const pub = new URL(signedMediaUrl(file)).pathname.slice(1), keep = cookie; cookie = '';
  assert.equal((await req(pub)).status, 200); assert.equal((await req(pub.replace(/m\/\d/, 'm/9'))).status, 403); cookie = keep;
});

test('OAuth: conecta, elige entre varias páginas y nunca enseña tokens', async () => {
  const { id } = (await req('api/artists')).data[0];
  const start = new URL((await req('api/accounts/connect', { platform: 'facebook', artistId: id })).data.url), state = start.searchParams.get('state')!;
  assert.equal(start.searchParams.get('redirect_uri'), 'https://empire.test/oauth/facebook/callback');
  network((r) => r.url.pathname.endsWith('access_token') ? json({ access_token: 'LARGO' }) : r.url.pathname.endsWith('accounts') ? json({ data: [{ id: '1', name: 'Uno', access_token: 'PAGINA1' }, { id: '2', name: 'Dos', access_token: 'PAGINA2' }] }) : json({ followers_count: 3 }));
  assert.match((await req('oauth/facebook/callback?code=c&state=falso')).headers.get('location')!, /caducado/);
  assert.match((await req(`oauth/facebook/callback?code=c&state=${state}`)).headers.get('location')!, /choose=/);
  const opts = await req(`api/oauth/${state}`); assert.ok(!opts.text.includes('PAGINA')); assert.equal(opts.data.profiles.length, 2);
  await req(`api/oauth/${state}`, { externalId: '2' });
  const list = await req(`api/accounts?artistId=${id}`);
  assert.equal(list.data[0].username, 'Dos'); assert.ok(!/PAGINA|_enc/.test(list.text));
  assert.ok(!JSON.stringify(await rows('SELECT * FROM social_accounts')).includes('PAGINA2'));
  assert.equal((await req(`api/oauth/${state}`)).status, 404, 'un solo uso');
});

test('Plan con IA: queda por aprobar y no se duplica al repetirse', async () => {
  const [a] = (await req('api/artists')).data, [acc] = (await req(`api/accounts?artistId=${a.id}`)).data;
  const [v] = (await req(`api/artists/${a.id}/assets`)).data;
  process.env.ANTHROPIC_API_KEY = 'prueba'; const real = llm.ask; let asked = 0;
  llm.ask = (async (_s: any, _y: any, content: any) => { asked++; assert.equal(content[0].type, 'image'); return { versions: [{ key: 'facebook:reel', title: '', caption: 'Nuevo tema', hashtags: ['pop'] }] }; }) as any;
  const day = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10);
  assert.equal((await req(`api/artists/${a.id}/plan`, { assetIds: [v.id], targets: [{ accountId: acc.id, platform: 'facebook', format: 'reel' }], from: day, hour: 18 })).status, 200);
  await drain(); await db().query(`UPDATE jobs SET status='queued' WHERE type='plan'`); await drain();
  llm.ask = real; delete process.env.ANTHROPIC_API_KEY;
  const t = (await req(`api/targets?artistId=${a.id}&status=pending_approval`)).data;
  assert.equal(t.length, 1); assert.equal(asked, 1); assert.equal(t[0].scheduled_at, `${day}T18:00:00.000Z`);
  assert.equal((await req(`api/targets/${t[0].id}/approve`, {})).status, 200);
  assert.equal((await req(`api/targets?status=scheduled`)).data.length, 1);
});

test('Recomendaciones: sin datos suficientes lo dice', async () => {
  const [a] = (await req('api/artists')).data;
  const r = await req(`api/artists/${a.id}/recommendations`, {});
  assert.equal(r.status, 409); assert.match(r.data.error, /0 de 5/);
  for (const by of ['artist', 'song', 'platform', 'format', 'hour', 'constructor']) assert.equal((await req(`api/analytics?by=${by}`)).status, 200);
  assert.ok(calls);
});

test('ChatGPT: petición oficial con esquema estricto e imagen; sin saldo, rechazo o corte se explican', async () => {
  const { z } = await import('zod'), { aiProvider, llm: real } = await import('../src/artists/ai.ts');
  assert.equal(aiProvider(), null);
  process.env.ANTHROPIC_API_KEY = 'a'; process.env.OPENAI_API_KEY = 'o'; assert.equal(aiProvider(), 'anthropic'); process.env.AI_PROVIDER = 'openai'; assert.equal(aiProvider(), 'openai');
  const Song = z.object({ title: z.string(), lines: z.array(z.string()) }), answer = (content: any[], status = 'completed') => json({ status, output: [{ type: 'reasoning' }, { type: 'message', content }] });
  const ask = () => real.ask(Song, 'Escribe', [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' } }, { type: 'text', text: 'hola' }], 'high');
  try {
    network(() => answer([{ type: 'output_text', text: '{"title":"Luna","lines":["a"]}' }])); assert.deepEqual(await ask(), { title: 'Luna', lines: ['a'] });
    const c = calls[0]!, f = c.body.text.format; assert.equal(c.url.href, 'https://api.openai.com/v1/responses'); assert.equal(c.headers.get('authorization'), 'Bearer o');
    assert.equal(f.strict, true); assert.deepEqual(f.schema.required, ['title', 'lines']); assert.equal(f.schema.additionalProperties, false); assert.equal(c.body.input[0].content[0].image_url, 'data:image/jpeg;base64,QUJD'); assert.equal(c.body.store, false);
    network(() => json({ error: { code: 'credit_balance_exhausted', type: 'insufficient_quota', message: 'x' } }, 429)); await assert.rejects(ask(), /saldo/);
    network(() => answer([{ type: 'refusal', refusal: 'no' }])); await assert.rejects(ask(), /rechazado/);
    network(() => answer([{ type: 'output_text', text: '{"title":"Lu' }], 'incomplete')); await assert.rejects(ask(), /no completó/);
  } finally { delete process.env.ANTHROPIC_API_KEY; delete process.env.OPENAI_API_KEY; delete process.env.AI_PROVIDER; }
});

test('Subir mi canción: queda en la discografía con su letra; el audio de otro artista no vale', async () => {
  const { mixFile } = await import('./song.ts'), [a, b] = (await req('api/artists')).data;
  const f = new FormData(); f.set('file', new Blob([new Uint8Array(fs.readFileSync(mixFile))]), 'mia.wav');
  const up = (await req(`api/artists/${a.id}/assets?kind=photo&ai=0`, f)).data; assert.equal(up.kind, 'audio'); assert.equal(up.ai_generated, false);
  assert.equal((await req(`api/artists/${a.id}/songs`, { title: 'La mía', lyrics: 'Una línea', audio_asset_id: up.id })).status, 200);
  const s = (await req(`api/artists/${a.id}/discography`)).data.songs.find((x: any) => x.title === 'La mía'); assert.equal(s.audio_asset_id, up.id); assert.equal(s.origin, 'upload');
  assert.equal((await one('SELECT lyrics FROM songs WHERE id=$1', [s.id])).lyrics, 'Una línea');
  assert.equal((await req(`api/artists/${b.id}/songs`, { title: 'x', audio_asset_id: up.id })).status, 400);
});
