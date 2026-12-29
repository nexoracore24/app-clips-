import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { account, artist, calls, drain, dropped, json, network, tmp, unexpected, type Req } from './helpers.ts';
const { buildServer } = await import('../src/api/server.ts');
const { closeDb, db, one, rows } = await import('../src/core/db.ts');
const { ingest } = await import('../src/core/media.ts');
const { claim, enqueue } = await import('../src/core/queue.ts');
const { llm } = await import('../src/artists/ai.ts');
const { cropFor } = await import('../src/visual/exports.ts');
const { checkIdentity } = await import('../src/visual/faces.ts');
const { imageProviders } = await import('../src/visual/providers/registry.ts');
const S = await import('../src/visual/studio.ts');

const app = await buildServer();
const url = await app.listen({ port: 0, host: '127.0.0.1' });
let cookie = '';
const req = async (p: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => {
  const r = await fetch(`${url}/api/${p}`, { method, headers: { cookie, 'x-empire': '1', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, data: await r.json().catch(() => ({})) as any, headers: r.headers };
};
const KEYS = ['ELEVENLABS_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'BFL_API_KEY', 'IMAGE_MODEL'];
const use = (k?: string) => { for (const x of KEYS) delete process.env[x]; if (k) process.env[k] = 'clave'; };
before(async () => { cookie = (await req('login', { password: 'secreta' })).headers.get('set-cookie')!.split(';')[0]!; });
beforeEach(async () => { use('GEMINI_API_KEY'); network(unexpected); await db().query('DELETE FROM jobs'); await db().query(`UPDATE image_generations SET created_at=now()-interval '2 days'`); });
after(async () => { await app.close(); await closeDb(); });

// Las personas de test/fixtures son ficticias, generadas para estas pruebas.
const fixture = (n: string) => path.join(import.meta.dirname, 'fixtures', `${n}.jpg`);
const upload = (artistId: string, n: string) => ingest(fs.createReadStream(fixture(n)), { artistId, title: n, aiGenerated: false, kind: 'reference' });
const png = path.join(tmp, 'cuadro.png'); execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=1376x768', '-frames:v', '1', png]);
const google = (file: string) => json({ candidates: [{ content: { parts: [{ text: 'ok' }, { inlineData: { mimeType: 'image/png', data: fs.readFileSync(file).toString('base64') } }] } }] });
const traits = { face: 'oval face, green eyes', hair: 'wavy copper hair', body: 'slim', marks: 'mole by the mouth', wardrobe: 'black knitwear', style: '35mm film', avoid: 'hats' };
async function withIdentity() {
  const a = await artist(), front = await upload(a.id, 'persona1');
  const r = await req(`artists/${a.id}/visual/identity`, { traits, refs: [{ asset_id: front.id, role: 'face_front' }], rightsConfirmed: true });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return { a, front };
}
const gen = (id: string) => one('SELECT * FROM image_generations WHERE id=$1', [id]);
const single = async (artistId: string, shot = 'portrait', o = {}) => (await S.createCollection({ artistId, shots: [{ shot, count: 1 }], ...o })).generations[0]!;
const promptOf = (r: Req) => r.body.contents[0].parts.at(-1).text as string;

test('El verificador distingue a la misma persona de otra y reconoce cuando no hay rostro', async () => {
  const a = await artist(), [p1, scene, p2, p4] = await Promise.all(['persona1', 'persona1-escenario', 'persona2', 'persona4'].map((n) => upload(a.id, n)));
  const same = await checkIdentity(scene!, [p1!]);
  assert.equal(same.check, 'match'); assert.ok(same.distance! < 0.5 && same.face!.w > 0.1);
  assert.equal((await checkIdentity(p2!, [p1!])).check, 'mismatch');
  assert.equal((await checkIdentity(p4!, [p1!])).check, 'mismatch');
  const empty = await ingest(fs.createReadStream(png), { artistId: a.id, title: 'x', aiGenerated: false });
  assert.equal((await checkIdentity(empty, [p1!])).check, 'no_face');
});

test('Identidad: exige derechos y rostro de frente, rechaza otra persona y conserva versiones', async () => {
  const { a, front } = await withIdentity(), other = await upload(a.id, 'persona2'), stage = await upload(a.id, 'persona1-escenario');
  const p = `artists/${a.id}/visual/identity`, ref = (asset_id: string, role: string) => ({ asset_id, role });
  assert.match((await req(p, { traits, refs: [ref(front.id, 'face_front')], rightsConfirmed: false })).data.error, /derecho/);
  assert.match((await req(p, { traits, refs: [ref(front.id, 'body')], rightsConfirmed: true })).data.error, /frente/);
  assert.match((await req(p, { traits, refs: [ref(front.id, 'face_front'), ref(other.id, 'face_three_quarter')], rightsConfirmed: true })).data.error, /personas distintas/);
  const stranger = await upload((await artist()).id, 'persona1');
  assert.equal((await req(p, { traits, refs: [ref(stranger.id, 'face_front')], rightsConfirmed: true })).status, 400, 'foto de otro artista');
  assert.equal((await req(p, { traits, refs: [ref(front.id, 'face_front'), ref(stage.id, 'face_three_quarter')], rightsConfirmed: true })).data.version, 2);
  assert.equal((await req(`${p}/1`, {})).data.version, 1);
  const v = (await req(`artists/${a.id}/visual`)).data;
  assert.equal(v.identity.version, 1); assert.equal(v.versions.length, 2);
  assert.equal((await req(`assets/${front.id}`, undefined, 'DELETE')).status, 409, 'no se borra una referencia');
});

test('Sin identidad o sin proveedor no se genera nada', async () => {
  const a = await artist();
  assert.match((await req(`artists/${a.id}/visual/generate`, { shots: [{ shot: 'portrait' }] })).data.error, /fija la identidad/);
  use(); const r = await req(`artists/${a.id}/visual/generate`, { shots: [{ shot: 'scene_empty' }] });
  assert.equal(r.status, 503); assert.match(r.data.error, /ELEVENLABS_API_KEY/);
  assert.equal((await req('status')).data.images.configured, false);
  assert.equal((await one('SELECT count(*)::int n FROM image_generations WHERE artist_id=$1', [a.id])).n, 0);
});

test('Generar, revisar, aprobar: referencias y rasgos en cada petición, formatos por red y publicación solo si está aprobada', async () => {
  const { a } = await withIdentity(); network(() => google(fixture('persona1-escenario')));
  const id = await single(a.id, 'live', { brief: 'club pequeño', outfit: 'chaqueta verde' });
  await drain();
  let g = await gen(id);
  assert.equal(g.status, 'review'); assert.equal(g.identity_check, 'match'); assert.equal(calls.length, 1);
  assert.equal(calls[0]!.headers.get('x-goog-api-key'), 'clave');
  assert.equal(calls[0]!.body.contents[0].parts.filter((p: any) => p.inlineData).length, 1);
  assert.equal(calls[0]!.body.generationConfig.imageConfig.aspectRatio, '4:5');
  for (const s of ['green eyes', 'wavy copper hair', 'mole by the mouth', 'chaqueta verde', 'club pequeño', 'identity must not change', 'Avoid: hats']) assert.ok(promptOf(calls[0]!).includes(s), s);
  assert.ok(!promptOf(calls[0]!).includes('black knitwear'), 'el vestuario pedido sustituye al habitual');
  const acc = await account(a.id, 'facebook'), post = { artistId: a.id, assetIds: [g.asset_id], action: 'draft', targets: [{ accountId: acc.id, format: 'post', caption: 'x' }] };
  assert.equal((await req('posts', post)).status, 400, 'sin aprobar no se publica');
  assert.ok(!(await req(`artists/${a.id}/assets`)).data.some((x: any) => x.id === g.asset_id));
  assert.equal((await req(`images/${id}/approve`, {})).status, 200);
  assert.equal((await req(`images/${id}/approve`, {})).status, 409);
  await drain();
  const made = await rows('SELECT format,width,height FROM assets WHERE derived_from=$1 ORDER BY format', [g.asset_id]);
  assert.deepEqual(made.map((m) => `${m.format} ${m.width}x${m.height}`), ['feed 1080x1350', 'square 1080x1080']);
  assert.equal((await req('posts', post)).status, 200);
  assert.equal((await req(`images/${id}/reject`, {})).status, 409, 'ya se usa en una publicación');
  g = await gen(id); assert.ok(g.prompt && g.provider === 'gemini');
});

test('Si sale otra persona se descarta y se repite una vez; si insiste, se muestra con el aviso', async () => {
  const { a } = await withIdentity(); let n = 0;
  network(() => google(fixture(n++ ? 'persona1-escenario' : 'persona2')));
  const id = await single(a.id); await drain();
  let g = await gen(id);
  assert.equal(g.identity_check, 'match'); assert.equal(g.calls, 2);
  assert.match(promptOf(calls[1]!), /previous attempt changed the face/);
  assert.deepEqual((await rows('SELECT review FROM assets WHERE generation_id=$1 ORDER BY created_at', [id])).map((x) => x.review), ['rejected', 'pending']);
  network(() => google(fixture('persona2')));
  const bad = await single(a.id); await drain(); g = await gen(bad);
  assert.equal(g.status, 'review'); assert.equal(g.identity_check, 'mismatch'); assert.equal(calls.length, 2, 'no insiste sin fin');
});

test('Una petición de pago nunca se repite a ciegas', async () => {
  const { a } = await withIdentity();
  network(dropped); const lost = await single(a.id); await drain();
  assert.equal(calls.length, 1); assert.equal((await gen(lost)).status, 'failed'); assert.match((await gen(lost)).error_message, /puede que se haya cobrado/);
  const crashed = await single(a.id); await db().query(`UPDATE image_generations SET state='{"starting":true}' WHERE id=$1`, [crashed]);
  network(unexpected); await drain(); assert.equal(calls.length, 0); assert.equal((await gen(crashed)).status, 'failed');
  let n = 0; network(() => n++ ? google(fixture('persona1')) : json({}, 503));
  const retry = await single(a.id); await drain();
  assert.equal((await gen(retry)).status, 'review', 'un 503 sí se reintenta'); assert.equal((await gen(retry)).calls, 1);
  network(() => json({ error: { message: 'API key not valid' } }, 403));
  const key = await single(a.id); await drain(); assert.equal(calls.length, 1); assert.match((await gen(key)).error_message, /GEMINI_API_KEY/);
});

test('Rechazar y regenerar con correcciones acumuladas', async () => {
  const { a } = await withIdentity(); network(() => google(fixture('persona1')));
  const id = await single(a.id); await drain();
  const second = (await req(`images/${id}/regenerate`, { feedback: 'más luz' })).data.id; await drain();
  assert.equal((await gen(id)).status, 'rejected'); assert.equal((await gen(second)).parent_id, id);
  const third = (await req(`images/${second}/regenerate`, { feedback: 'sin sonrisa' })).data.id; await drain();
  assert.match(promptOf(calls.at(-1)!), /más luz \/ sin sonrisa/);
  assert.equal((await req(`images/${third}/reject`, { note: 'no' })).status, 200);
  assert.equal((await one('SELECT review FROM assets WHERE id=$1', [(await gen(third)).asset_id])).review, 'rejected');
  const q = await single(a.id); assert.equal((await req(`images/${q}/cancel`, {})).status, 200); const before = calls.length; await drain(); assert.equal(calls.length, before);
});

test('Colección de lanzamiento: portada con título, canción y partida desde la biblioteca', async () => {
  const { a } = await withIdentity(), base = await upload(a.id, 'persona1-escenario'); network(() => google(fixture('persona1')));
  const song = (await req(`artists/${a.id}/songs`, { title: 'Marea', notes: 'el mar de noche' })).data;
  const c = (await req(`artists/${a.id}/visual/generate`, { template: 'release', title: 'MAREA', songId: song.id, baseAssetId: base.id, baseUse: 'scene' })).data;
  assert.equal(c.generations.length, 4); await drain();
  const g = await rows('SELECT * FROM image_generations WHERE collection_id=$1', [c.id]);
  assert.ok(g.every((x) => x.status === 'review' && x.state.refs.length === 2));
  assert.deepEqual(new Set(calls.map((r) => r.body.generationConfig.imageConfig.aspectRatio)), new Set(['1:1', '4:5', '9:16', '16:9']));
  assert.ok(calls.every((r) => /spelled exactly.*"MAREA"/.test(promptOf(r)) && /Reference image 2 shows the location/.test(promptOf(r)) && /el mar de noche/.test(promptOf(r))));
  const cover = g.find((x) => x.shot === 'cover_portrait'); await S.approve(cover.id);
  assert.equal((await one('SELECT cover_asset_id FROM songs WHERE id=$1', [song.id])).cover_asset_id, cover.asset_id);
  assert.equal((await one(`SELECT count(*)::int n FROM notifications WHERE title LIKE '%Lanzamiento de canción'`)).n, 1, 'un aviso por colección');
});

test('Límite diario de gasto', async () => {
  const { a } = await withIdentity();
  for (let i = 0; i < 5; i++) await S.createCollection({ artistId: a.id, shots: [{ shot: 'scene_empty', count: 12 }] });
  assert.equal((await req(`artists/${a.id}/visual/generate`, { shots: [{ shot: 'scene_empty' }] })).status, 429);
});

test('Artista inventado por la IA: propuestas de rostro automáticas, elección y ficha de identidad', async () => {
  const real = llm.ask, identity = { ...Object.fromEntries(['genre', 'personality', 'biography', 'language', 'voice', 'sound', 'appearance', 'visual_style', 'tone', 'themes', 'avoid'].map((k) => [k, 'v'])), wardrobe: 'traje rojo', visual_prompt: 'adult woman, copper hair' };
  llm.ask = (async () => ({ name: 'Nova', identity })) as any;
  const a = (await req('artists/invent', { brief: '', faces: 3 })).data; llm.ask = real;
  network(() => google(fixture('persona1'))); await drain();
  assert.equal(calls.length, 3); assert.match(promptOf(calls[0]!), /fictional adult.*does not exist/); assert.match(promptOf(calls[0]!), /copper hair/);
  const g = await rows('SELECT * FROM image_generations WHERE artist_id=$1', [a.id]);
  assert.deepEqual((await req(`images/${g[0].id}/approve`, { sheet: true })).data, {});
  assert.deepEqual((await rows('SELECT status, count(*)::int n FROM image_generations WHERE collection_id=$1 GROUP BY 1 ORDER BY 1', [g[0].collection_id])), [{ status: 'approved', n: 1 }, { status: 'rejected', n: 2 }]);
  network(() => google(fixture('persona1-escenario'))); await drain();
  const three = await one(`SELECT * FROM image_generations WHERE artist_id=$1 AND shot='sheet_three_quarter'`, [a.id]);
  await S.approve(three.id);
  const v = (await req(`artists/${a.id}/visual`)).data;
  assert.equal(v.identity.version, 2); assert.deepEqual(v.identity.refs.map((r: any) => r.role), ['face_front', 'face_three_quarter']);
  assert.equal((await req('artists')).data.find((x: any) => x.id === a.id).photo_id, g[0].asset_id);
});

test('Recortes: centrados en el rostro, sin cortarlo ni estirar de más', () => {
  const f = (id: string, w: number, h: number) => ({ id, w, h }), left = { x: 0.05, y: 0.2, w: 0.1, h: 0.2 };
  const c = cropFor({ w: 2752, h: 1536 }, left, f('square', 1080, 1080))!; assert.equal(c.x, 0); assert.equal(c.w, 1536);
  assert.equal(cropFor({ w: 2752, h: 1536 }, null, f('vertical', 1080, 1920)), null, 'perdería demasiado');
  assert.equal(cropFor({ w: 640, h: 360 }, null, f('youtube_thumb', 1280, 720)), null, 'poca resolución');
  assert.equal(cropFor({ w: 1500, h: 1500 }, { x: 0.1, y: 0.05, w: 0.8, h: 0.9 }, f('youtube_thumb', 1280, 720)), null, 'cortaría el rostro');
  assert.equal(cropFor({ w: 2000, h: 2000 }, null, f('avatar', 800, 800)), null);
});

test('Formatos de una foto subida y material para el motor de videoclips', async () => {
  const { a } = await withIdentity(); network(() => google(png));
  const id = await single(a.id, 'scene_empty', { brief: 'azotea' }); await drain(); await S.approve(id); await drain();
  const g = await gen(id), ex = await rows('SELECT format,width,height,kind FROM assets WHERE derived_from=$1 ORDER BY format DESC', [g.asset_id]);
  assert.deepEqual(ex, [{ format: 'youtube_thumb', width: 1280, height: 720, kind: 'scene' }, { format: 'square', width: 1080, height: 1080, kind: 'scene' }]);
  const kit = (await req(`artists/${a.id}/video-kit`)).data;
  assert.equal(kit.identity.references.length, 1); assert.equal(kit.shots.length, 1);
  assert.deepEqual([kit.shots[0].aspect, kit.shots[0].hasArtist, kit.shots[0].scene, kit.shots[0].motion], ['16:9', false, 'azotea', 'slow push in']);
  assert.equal((await req(`assets/${g.asset_id}`, { tags: ['azotea'] }, 'PATCH')).data.tags[0], 'azotea');
});

test('Cambiar de proveedor sin tocar nada más: cada uno recibe su petición oficial', async () => {
  const img = () => new Response(fs.readFileSync(fixture('persona1'))), b64 = fs.readFileSync(fixture('persona1')).toString('base64');
  for (const [key, id, route, check] of [
    ['ELEVENLABS_API_KEY', 'elevenlabs', (r: Req) => r.url.pathname === '/v1/flows/image' ? json({ id: 'g1', status: 'pending' }) : r.url.pathname === '/v1/flows/image/g1' ? json(calls.length < 3 ? { id: 'g1', status: 'generating' } : { id: 'g1', status: 'completed', content_url: 'https://cdn.test/a.png' }) : r.url.host === 'cdn.test' ? img() : unexpected(r),
      () => { assert.equal(calls[0]!.headers.get('xi-api-key'), 'clave'); assert.equal(calls[0]!.body.images[0].type, 'inline_base64'); assert.equal(calls[0]!.body.aspect_ratio, '4:5'); assert.equal(calls.length, 4); assert.equal(calls[3]!.headers.get('xi-api-key'), null); }],
    ['OPENAI_API_KEY', 'openai', (r: Req) => r.url.pathname === '/v1/images/edits' ? json({ data: [{ b64_json: b64 }] }) : unexpected(r),
      () => { const f = calls[0]!.body as FormData; assert.equal(f.getAll('image[]').length, 1); const [w, h] = String(f.get('size')).split('x').map(Number) as [number, number]; assert.ok(w % 16 === 0 && h % 16 === 0 && Math.abs(w / h - 0.8) < 0.02); }],
    ['BFL_API_KEY', 'bfl', (r: Req) => r.method === 'POST' ? json({ id: '1', polling_url: 'https://api.eu.bfl.ai/v1/get_result?id=1' }) : r.url.host === 'api.eu.bfl.ai' ? json({ status: 'Ready', result: { sample: 'https://delivery.test/x.png' } }) : img(),
      () => { assert.ok(calls[0]!.body.input_image); assert.equal(calls[0]!.headers.get('x-key'), 'clave'); }],
  ] as const) {
    use(key); const { a } = await withIdentity(); network(route);
    const g = await single(a.id); await drain();
    const x = await gen(g); assert.equal(x.status, 'review', `${id}: ${x.error_message}`); assert.equal(x.provider, id); check();
  }
  use('GEMINI_API_KEY'); process.env.BFL_API_KEY = 'clave';
  const { a } = await withIdentity(); await req(`artists/${a.id}`, { image_model: 'bfl:flux-2-max' }, 'PATCH');
  assert.equal((await gen(await single(a.id))).model, 'flux-2-max', 'modelo propio del artista');
  assert.equal((await gen(await single(a.id, 'portrait', { model: 'gemini' }))).provider, 'gemini', 'o para una sola petición');
  assert.equal(new Set(imageProviders.map((p) => p.id)).size, imageProviders.length);
});

test('Generar imágenes no frena las publicaciones', async () => {
  await enqueue('image', {}); await enqueue('publish', {});
  assert.equal((await claim('light'))!.type, 'publish'); assert.equal(await claim('light'), undefined); assert.equal((await claim('heavy'))!.type, 'image');
});
