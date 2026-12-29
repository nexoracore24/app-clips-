import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { account, calls, dropped, json, network, tmp, unexpected, type Req } from './helpers.ts';
import { bin, mixFile, SING, voiceFile, zip } from './song.ts';
const { buildServer } = await import('../src/api/server.ts');
const { closeDb, db, one, rows } = await import('../src/core/db.ts');
const { ingest } = await import('../src/core/media.ts');
const { claim, execute } = await import('../src/core/queue.ts');
const { handlers } = await import('../src/core/loop.ts');
const { parseDraft, timedLyrics, timeSections } = await import('../src/music/studio.ts');
const { splitMixed } = await import('../src/music/providers/elevenlabs.ts');
const { pickWindow, splitWindow } = await import('../src/video/perform.ts');
const { autopilotTick } = await import('../src/autopilot/engine.ts');
const { config } = await import('../src/core/config.ts');

const app = await buildServer(), url = await app.listen({ port: 0, host: '127.0.0.1' });
let cookie = ''; process.env.VIDEO_FAST = '1';
const req = async (p: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => {
  const r = await fetch(`${url}/api/${p}`, { method, headers: { cookie, 'x-empire': '1', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, data: await r.json().catch(() => ({})) as any, headers: r.headers };
};
const ok = async (...a: Parameters<typeof req>) => { const r = await req(...a); assert.equal(r.status, 200, `${a[0]}: ${JSON.stringify(r.data)}`); return r.data; };
const KEYS = ['ELEVENLABS_API_KEY', 'GEMINI_API_KEY', 'RUNWAYML_API_SECRET', 'FAL_KEY', 'VIDEO_MODEL', 'LIPSYNC_MODEL', 'MUSIC_MODEL', 'IMAGE_MODEL'], use = (o: Record<string, string>) => { for (const k of KEYS) delete process.env[k]; Object.assign(process.env, o); };
before(async () => { cookie = (await req('login', { password: 'secreta' })).headers.get('set-cookie')!.split(';')[0]!; });
beforeEach(async () => { use({ ELEVENLABS_API_KEY: 'clave' }); network(unexpected); await db().query(`DELETE FROM jobs; UPDATE productions SET status='canceled' WHERE status IN ('running','waiting'); DELETE FROM autopilots; UPDATE song_takes SET created_at=now()-interval '2 days'; UPDATE video_takes SET created_at=now()-interval '2 days'; UPDATE image_generations SET created_at=now()-interval '2 days'`); });
after(async () => { await app.close(); await closeDb(); });
/** Vacía la cola. La producción va la última en cada vuelta: así espera de verdad a los demás trabajos. */
async function work(max = 250) { for (let i = 0; i < max; i++) { await db().query(`UPDATE jobs SET run_at=now()-CASE WHEN type='production' THEN interval '0' ELSE interval '1 hour' END WHERE status='queued'`); const j = await claim(); if (!j) return; await execute(j, handlers); } assert.fail('la cola no termina'); }

// ---------- Proveedores de mentira, con la forma de sus respuestas reales
const CHUNKS = [{ text: '[Verso]\nLuna de papel\nque no se apaga', duration_ms: 15000, positive_styles: ['bachata', '120 BPM', 'warm female voice'] }, { text: '[Estribillo]\nbaila conmigo hoy', duration_ms: 15000, positive_styles: ['bachata', 'full band'] }];
const sungWords = 'Luna de papel que no se apaga baila conmigo hoy'.split(' ').map((word, i) => ({ word, start_ms: (8 + i) * 1000, end_ms: (8.8 + i) * 1000 }));
const mixed = (words: unknown = sungWords) => new Response(new Uint8Array(Buffer.concat([Buffer.from(`--XX\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({ composition_plan: {}, song_metadata: {}, words_timestamps: words })}\r\n--XX\r\nContent-Type: audio/mpeg\r\nContent-Disposition: attachment; filename="a.mp3"\r\n\r\n`), fs.readFileSync(mixFile), Buffer.from('\r\n--XX--\r\n')])), { headers: { 'content-type': 'multipart/mixed; boundary=XX' } });
const fixture = (n: string) => path.join(import.meta.dirname, 'fixtures', n);
const picture = (n: string, aspect: string) => { const f = path.join(tmp, `${n}-${aspect.replace(':', 'x')}.jpg`), size = aspect === '16:9' ? 'crop=iw:iw*9/16:0:ih*0.12,scale=1376:774' : 'scale=1024:1024:force_original_aspect_ratio=increase,crop=1024:1024:0:0'; if (!fs.existsSync(f)) execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', fixture(n), '-vf', size, '-frames:v', '1', f]); return fs.readFileSync(f); };
let face = 'persona1.jpg', sings: (r: Req) => Buffer = () => assert.fail('no tenía que cantar');
const world = (r: Req): Response => {
  const p = r.url.pathname;
  if (p === '/v1/music/plan') return json({ chunks: CHUNKS });
  if (p === '/v1/music/detailed') return mixed();
  if (p === '/v1/music/stem-separation') return bin(zip({ 'instrumental.wav': fs.readFileSync(voiceFile), 'vocals.wav': fs.readFileSync(voiceFile) }));
  if (p.endsWith(':generateContent')) return json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/jpeg', data: picture(face, r.body.generationConfig.imageConfig.aspectRatio).toString('base64') } }] } }] });
  if (r.url.host === 'rest.fal.ai') return json({ upload_url: 'https://up.test/f', file_url: `https://cdn.test/${r.body.file_name}` });
  if (r.url.host === 'up.test') return new Response('');
  if (r.url.host === 'queue.fal.run') return r.method === 'POST' ? json({ request_id: 'R1' }) : p.endsWith('/status') ? json({ status: 'COMPLETED' }) : json({ video: { url: 'https://cdn.test/v.mp4' } });
  if (p === '/v.mp4') return bin(sings(r));
  return unexpected(r);
};
const newArtist = (origin = 'manual', mode = 'manual') => one(`INSERT INTO artists(origin,name,approval_mode,identity) VALUES($1,'Luna',$2,'{"genre":"bachata","language":"español","voice":"cálida"}') RETURNING *`, [origin, mode]);
const count = (path: string) => calls.filter((c) => c.url.pathname.includes(path)).length;

test('Letra: las partes conservan su duración total y lo cantado manda si cambia', () => {
  const s = parseDraft('[Intro]\n\n[Verso]\nuna\ndos\ntres\n[Final]', 60); assert.deepEqual(s.map((x) => x.name), ['Intro', 'Verso', 'Final']); assert.equal(s.reduce((n, x) => n + x.seconds, 0), 60);
  for (const n of [30, 95, 300]) { const t = timeSections(Array.from({ length: 6 }, (_, i) => ({ name: 'x', lines: Array(i).fill('l'), styles: [] })), n); assert.equal(t.reduce((a, x) => a + x.seconds, 0), n); assert.ok(t.every((x) => x.seconds >= 5 && x.seconds <= 120)); }
  const w = (t: string) => t.split(' ').map((text, i) => ({ text, start: i, end: i + 0.8 })), parts = [{ name: 'V', seconds: 10, lines: ['Luna de papel'], styles: [] }, { name: 'E', seconds: 10, lines: ['¡baila! {susurrando}'], styles: [] }];
  const same = timedLyrics(parts, w('Luna de papel baila')); assert.equal(same.lyrics, 'Luna de papel\n\n¡baila!'); assert.deepEqual(same.lines!.map((l) => [l.start, l.end]), [[0, 2.8], [3, 3.8]]);
  assert.equal(timedLyrics(parts, w('Luna de papel oh oh baila')).lyrics, 'Luna de papel oh oh baila'); assert.equal(timedLyrics(parts, null).lines, null);
  assert.throws(() => splitMixed(Buffer.from('nada'), 'multipart/mixed; boundary=XX'), /no se entiende/);
});

test('Canción completa: letra gratis, precio aceptado, grabación, aprobación y discografía', async () => {
  const a = await newArtist(); network(world);
  const s = await ok(`artists/${a.id}/songs/write`, { brief: 'una azotea', seconds: 30 }); await work();
  let d = (await ok(`artists/${a.id}/discography`)).songs[0]; assert.equal(d.title, 'Baila conmigo hoy'); assert.match(d.draft, /^\[Verso\]\nLuna de papel/); assert.match(d.style, /bachata/);
  assert.match(calls[0]!.body.prompt, /una azotea/); assert.equal(calls[0]!.body.music_length_ms, 30000);
  await ok(`songs/${s.id}/draft`, { title: 'Luna de papel' }, 'PATCH');
  const e = await ok(`songs/${s.id}/record`, {}); assert.deepEqual([e.id, e.seconds, e.usd], [null, 30, 0.08]); assert.equal(count('detailed'), 0, 'mirar el precio no gasta');
  assert.equal((await req(`songs/${s.id}/record`, { usd: 0.01 })).status, 409, 'un precio menor que el real no vale');
  await ok(`songs/${s.id}/record`, { usd: e.usd }); assert.equal((await req(`songs/${s.id}/record`, { usd: e.usd })).status, 409, 'doble toque'); await work();
  const sent = calls.find((c) => c.url.pathname.endsWith('detailed'))!; assert.equal(sent.body.model_id, 'music_v2_5'); assert.equal(sent.body.composition_plan.chunks[1].text, '[Estribillo]\nbaila conmigo hoy'); assert.equal(sent.body.composition_plan.chunks[0].duration_ms, 15000); assert.equal(sent.body.with_timestamps, true);
  d = (await ok(`artists/${a.id}/discography`)).songs[0]; assert.equal(d.takes[0].status, 'review', d.takes[0].error); assert.equal(d.audio_asset_id, null, 'nada se usa sin aprobar');
  await ok(`song-takes/${d.takes[0].id}/approve`, {});
  const x = await one('SELECT * FROM songs WHERE id=$1', [s.id]); assert.equal(x.audio_asset_id, d.takes[0].asset_id); assert.equal(x.lyric_lines.length, 3); assert.equal(x.lyric_lines[0].start, 8); assert.ok(!x.lyrics.includes('['));
  const r = await ok(`artists/${a.id}/releases`, { title: 'Noches', kind: 'ep', songIds: [s.id], links: [{ name: 'Spotify', url: 'https://open.spotify.com/x' }] }); d = await ok(`artists/${a.id}/discography`); assert.equal(d.songs[0].release_id, r.id); assert.equal(d.songs[0].track_no, 1);
  assert.equal((await req(`releases/${r.id}`, { upc: '12' }, 'PATCH')).status, 400); await ok(`releases/${r.id}`, { upc: '123456789012' }, 'PATCH'); assert.equal((await ok(`artists/${a.id}/discography`)).songs[0].release_id, r.id, 'editar el lanzamiento no suelta sus canciones');
});

test('Grabar: si se pierde la respuesta no se repite sola, y hay tope diario', async () => {
  const a = await newArtist(), s = await one(`INSERT INTO songs(artist_id,title,style,sections,target_seconds) VALUES($1,'X','pop',$2,30) RETURNING id`, [a.id, JSON.stringify([{ name: 'Verso', seconds: 30, lines: ['hola'], styles: [] }])]);
  network(dropped); await ok(`songs/${s.id}/record`, { usd: 1 }); await work(); assert.equal(calls.length, 1);
  const t = await one('SELECT * FROM song_takes WHERE song_id=$1', [s.id]); assert.equal(t.status, 'failed'); assert.match(t.error_message, /cobrado/);
  const max = config.musicDailyLimit; config.musicDailyLimit = 1; assert.equal((await req(`songs/${s.id}/record`, { usd: 1 })).status, 429); config.musicDailyLimit = max;
});

test('Otros motores: MiniMax por fal.ai y Google Lyria reciben la misma canción', async () => {
  const a = await newArtist(), s = await one(`INSERT INTO songs(artist_id,title,style,sections,target_seconds) VALUES($1,'X','bachata',$2,60) RETURNING id`, [a.id, JSON.stringify([{ name: 'Verso', seconds: 30, lines: ['hola'], styles: [] }, { name: 'Estribillo', seconds: 30, lines: ['baila'], styles: [] }])]);
  use({ FAL_KEY: 'k' }); network((r) => r.url.host === 'cdn.test' ? bin(fs.readFileSync(mixFile)) : r.method === 'POST' ? json({ request_id: 'M1' }) : r.url.pathname.endsWith('status') ? json({ status: 'COMPLETED' }) : json({ audio: { url: 'https://cdn.test/a.mp3' } }));
  const e = await ok(`songs/${s.id}/record`, {}); assert.equal(e.usd, 0.15); assert.equal(e.exact, false); await ok(`songs/${s.id}/record`, { usd: 0.15 }); await work();
  assert.equal(calls[0]!.url.pathname, '/fal-ai/minimax-music/v2.6'); assert.equal(calls[0]!.body.lyrics, '[Verse]\nhola\n\n[Chorus]\nbaila'); assert.equal(calls[1]!.url.pathname, '/fal-ai/minimax-music/requests/M1/status');
  use({ GEMINI_API_KEY: 'k' }); network(() => json({ candidates: [{ content: { parts: [{ text: 'letra' }, { inlineData: { mimeType: 'audio/mpeg', data: fs.readFileSync(mixFile).toString('base64') } }] } }] }));
  await ok(`songs/${s.id}/record`, { usd: 1 }); await work(); assert.match(calls[0]!.url.pathname, /lyria-4:generateContent$/); assert.match(calls[0]!.body.contents[0].parts[0].text, /\[Estribillo\]\nbaila/);
  assert.deepEqual((await rows('SELECT status, error_message FROM song_takes WHERE song_id=$1', [s.id])).map((t) => t.status), ['review', 'review']);
  use({}); assert.equal((await req(`songs/${s.id}/record`, {})).status, 503);
});

test('Animar mi foto: elige un tramo cantado entero y lo corta entre frases', () => {
  const lines = Array.from({ length: 12 }, (_, i) => ({ text: 'x', start: 10 + i * 4, end: 13 + i * 4, words: [] })), v = { assetId: 'v', offsetMs: 0, match: 1, ranges: lines.map((l) => [l.start, l.end] as [number, number]) }, a: any = { duration: 90, bpm: 100, beats: [], downbeats: [], sections: [], energy: Array.from({ length: 90 }, (_, i) => i > 30 ? 1 : 0.2) };
  const w = pickWindow(a, v, lines, 15); assert.ok(w.from >= 30 && w.to - w.from <= 15 && w.to - w.from > 9); for (const l of lines) assert.ok(!(l.start < w.from && l.end > w.from) && !(l.start < w.to && l.end > w.to));
  const cut = splitWindow(10, 56, lines, 19); assert.ok(cut.slice(1).every((t, i) => t - cut[i]! <= 19 && t - cut[i]! >= 2.5)); for (const t of cut.slice(1, -1)) assert.ok(!lines.some((l) => l.start < t && l.end > t));
  assert.throws(() => pickWindow(a, { ...v, ranges: [] }, [], 15), /no hay un tramo/);
});

test('Animar mi foto, de principio a fin: foto y canción, voz, canto a cámara y vídeo vertical', async () => {
  use({ ELEVENLABS_API_KEY: 'k', FAL_KEY: 'k' }); const a = await newArtist(), img = path.join(tmp, 'foto-ancha.jpg'); fs.writeFileSync(img, picture('persona1.jpg', '16:9'));
  const photo = await ingest(fs.createReadStream(img), { artistId: a.id, title: 'yo', aiGenerated: false }), mix = await ingest(fs.createReadStream(mixFile), { artistId: a.id, title: 'mezcla', aiGenerated: true });
  const song = await ok(`artists/${a.id}/songs`, { title: 'Luna', audio_asset_id: mix.id }), cfg = { photoId: photo.id, songId: song.id, seconds: 8, move: 'power' };
  await db().query('UPDATE songs SET lyric_lines=$2, lyrics=$3 WHERE id=$1', [song.id, JSON.stringify(timedLyrics([{ name: 'V', seconds: 9, lines: ['Luna de papel', 'que no se apaga', 'baila conmigo hoy'], styles: [] }], sungWords.map((w) => ({ text: w.word, start: w.start_ms / 1000, end: w.end_ms / 1000 }))).lines), 'Luna de papel\nque no se apaga\nbaila conmigo hoy']);
  const e = await ok(`artists/${a.id}/productions/estimate`, { kind: 'photo', config: cfg }); assert.equal(e.lines.length, 2); assert.deepEqual(e.missing, []); assert.ok(e.usd > 1 && e.usd < 2, `${e.usd}`);
  assert.equal((await req(`artists/${a.id}/productions`, { kind: 'photo', config: cfg, budget: 1 })).status, 400, 'hace falta confirmar el permiso sobre la foto');
  let scene: any; sings = () => { const f = path.join(tmp, 'canta.mp4'), at = (scene.spec.startMs - scene.spec.leadMs) / 1000 - SING; execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', String(Math.max(0, at)), '-i', fixture('persona1-canta.mp4'), '-vf', `tpad=start_mode=clone:start_duration=${Math.max(0, -at)}:stop_mode=clone:stop_duration=1,pad=796:448:(ow-iw)/2`, '-r', '25', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', f]); return fs.readFileSync(f); };
  network(async (r) => { scene ??= await one(`SELECT t.spec FROM video_takes t WHERE artist_id=$1`, [a.id]); return world(r); });
  const { id } = await ok(`artists/${a.id}/productions`, { kind: 'photo', config: cfg, budget: 0.3, rightsConfirmed: true }); await work();
  let p = await ok(`productions/${id}`); assert.equal(p.ask?.code, 'budget', JSON.stringify(p.ask)); assert.equal(count('/creatify'), 0, 'sin presupuesto no se encarga nada');
  assert.equal((await req(`productions/${id}/continue`, {})).status, 409); await ok(`productions/${id}/continue`, { addUsd: p.ask.usd }); await work();
  p = await ok(`productions/${id}`); assert.equal(p.ask?.code, 'render_ok', JSON.stringify(p.ask)); assert.match(calls.find((c) => c.url.pathname === '/fal-ai/creatify/aurora')!.body.prompt, /arm gestures/);
  assert.equal(calls.filter((c) => c.url.pathname === '/fal-ai/creatify/aurora').length, 1); assert.equal(count('stem'), 1); assert.ok(p.spent_usd <= p.budget_usd + 0.005);
  const v = await one('SELECT * FROM assets WHERE id=$1', [p.render.asset_id]); assert.deepEqual([v.width, v.height], [1080, 1920]); assert.ok(v.duration_ms >= 5000 && v.duration_ms <= 8100, `${v.duration_ms}`);
  await ok(`renders/${p.render.id}/approve`, {}); await autopilotTick(); await work(); assert.equal((await ok(`productions/${id}`)).status, 'done');
});

test('Piloto automático con un artista de IA: canción, rostro, portada, videoclip, clips y calendario sin tocar nada', async () => {
  use({ ELEVENLABS_API_KEY: 'k', GEMINI_API_KEY: 'k', IMAGE_MODEL: 'gemini:gemini-3-pro-image' }); face = 'persona1.jpg'; network(world);
  const a = await newArtist('ai', 'auto'); await account(a.id, 'youtube'); await account(a.id, 'instagram');
  const cfg = { seconds: 30, review: false, sing: 0, shorts: 1 };
  assert.equal((await req(`artists/${a.id}/autopilot`, { enabled: true, everyDays: 7, config: cfg, budget: 5, monthly: 1 }, 'PUT')).status, 400);
  await ok(`artists/${a.id}/autopilot`, { enabled: true, everyDays: 7, config: cfg, budget: 5, monthly: 20 }, 'PUT');
  await Promise.all([autopilotTick(), autopilotTick()]); const all = await ok(`productions?artistId=${a.id}`); assert.equal(all.length, 1, 'dos relojes a la vez no crean dos canciones');
  await work(); const p = await ok(`productions/${all[0].id}`);
  assert.equal(p.step, 'results', `${p.step}: ${JSON.stringify(p.ask)} ${JSON.stringify(p.events)}`); assert.equal(p.status, 'running');
  assert.ok(p.song.audio_asset_id && p.song.cover_asset_id); assert.equal(count('detailed'), 1); assert.equal(count('stem'), 0, 'sin canto a cámara no se paga por separar la voz');
  const posts = await rows(`SELECT t.*, s.platform, p.created_by FROM post_targets t JOIN posts p ON p.id=t.post_id JOIN social_accounts s ON s.id=t.account_id WHERE p.artist_id=$1`, [a.id]);
  assert.ok(posts.length === 3, `${posts.length}`); assert.ok(posts.every((t) => t.status === 'scheduled' && t.created_by === 'ai' && t.scheduled_at > new Date())); assert.ok(posts.some((t) => t.format === 'video' && /Videoclip oficial/.test(t.title)));
  const paid = p.events.reduce((n: number, e: any) => n + (e.usd ?? 0), 0); assert.ok(Math.abs(paid - p.spent_usd) < 0.02); assert.equal(count(':generateContent'), await one(`SELECT count(*)::int AS n FROM image_generations WHERE artist_id=$1`, [a.id]).then((r) => r.n));
  // Repetir el último paso no crea nada nuevo.
  await db().query(`UPDATE productions SET step='posts' WHERE id=$1`, [p.id]); const before = calls.length; await db().query(`UPDATE productions SET updated_at=now()-interval '1 hour' WHERE id=$1`, [p.id]); await autopilotTick(); await work();
  assert.equal((await rows('SELECT 1 FROM posts WHERE artist_id=$1', [a.id])).length, new Set(posts.map((t) => t.post_id)).size); assert.equal(calls.length, before);
  // Publicado hace tres días y con datos: termina y lo cuenta.
  await db().query(`UPDATE post_targets SET status='published', published_at=now()-interval '4 days', external_id='x' WHERE id=ANY($1::uuid[])`, [posts.map((t) => t.id)]); await db().query('INSERT INTO metric_snapshots(target_id,views,raw) VALUES($1,1200,\'{}\')', [posts[0].id]);
  await db().query(`UPDATE productions SET updated_at=now()-interval '1 hour' WHERE id=$1`, [p.id]); await autopilotTick(); await work(); const end = await ok(`productions/${p.id}`); assert.equal(end.status, 'done'); assert.match(end.events.map((e: any) => e.text).join('|'), /1200 visualizaciones/);
});

test('Con revisión: se detiene en cada pieza, no publica sin permiso y dice qué falta', async () => {
  use({ ELEVENLABS_API_KEY: 'k', GEMINI_API_KEY: 'k', IMAGE_MODEL: 'gemini:gemini-3-pro-image' }); network(world); const a = await newArtist();
  const { id } = await ok(`artists/${a.id}/productions`, { config: { seconds: 30, sing: 2, clip: true, shorts: 1 }, budget: 0.1 }), now = async () => { await work(); return ok(`productions/${id}`); };
  let p = await now(); assert.equal(p.ask.code, 'lyrics'); assert.equal(count('detailed'), 0);
  await ok(`productions/${id}/continue`, {}); p = await now(); assert.equal(p.ask.code, 'song'); await autopilotTick(); p = await now(); assert.equal(p.ask.code, 'song', 'esperar no aprueba nada');
  assert.equal((await rows(`SELECT 1 FROM notifications WHERE title LIKE '%te necesito%' AND body LIKE 'Escucha%'`)).length, 1, 'no repite el aviso');
  const t = async () => one('SELECT * FROM song_takes WHERE song_id=$1 ORDER BY created_at DESC LIMIT 1', [p.song.id]); await ok(`song-takes/${(await t()).id}/reject`, {}); await autopilotTick(); p = await now(); assert.equal(p.ask.code, 'song_again');
  await ok(`productions/${id}/continue`, {}); p = await now(); assert.equal(p.ask.code, 'budget'); await ok(`productions/${id}/continue`, { addUsd: 5 }); p = await now(); assert.equal(p.ask.code, 'song');
  await ok(`song-takes/${(await t()).id}/approve`, {}); await autopilotTick(); p = await now(); assert.equal(p.ask.code, 'identity', 'el artista propio necesita su foto'); assert.equal(p.ask.link, '#imagen');
  const img = path.join(tmp, 'mia.jpg'); fs.writeFileSync(img, picture('persona1.jpg', '16:9')); const ph = await ingest(fs.createReadStream(img), { artistId: a.id, title: 'yo', aiGenerated: false }); await ok(`artists/${a.id}/visual/identity`, { traits: {}, refs: [{ asset_id: ph.id, role: 'face_front' }], rightsConfirmed: true });
  await autopilotTick(); p = await now(); assert.equal(p.ask.code, 'images'); const approveAll = async () => { for (const g of await rows(`SELECT id FROM image_generations WHERE artist_id=$1 AND status='review'`, [a.id])) await ok(`images/${g.id}/approve`, {}); await autopilotTick(); p = await now(); };
  await approveAll(); assert.equal(p.ask.code, 'images', JSON.stringify(p.ask)); await approveAll(); assert.equal(p.ask.code, 'engine' === p.ask.code ? 'engine' : 'no_price', JSON.stringify(p.ask));
  await ok(`productions/${id}/cancel`, {}); p = await now(); assert.equal(p.status, 'canceled'); assert.ok(p.song.audio_asset_id, 'parar conserva lo creado'); assert.equal((await rows('SELECT 1 FROM posts WHERE artist_id=$1', [a.id])).length, 0);
});

test('El tope mensual frena al piloto y una toma con labios malos nunca llega al vídeo', async () => {
  use({ ELEVENLABS_API_KEY: 'k', GEMINI_API_KEY: 'k', FAL_KEY: 'k', IMAGE_MODEL: 'gemini:gemini-3-pro-image' }); network(world);
  sings = () => { const f = path.join(tmp, 'quieta.mp4'); execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', fixture('persona1-canta.mp4'), '-vf', 'trim=end_frame=1,tpad=stop_mode=clone:stop_duration=9,pad=796:448:(ow-iw)/2', '-r', '25', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', f]); return fs.readFileSync(f); };
  const a = await newArtist('ai', 'auto'); await ok(`artists/${a.id}/autopilot`, { enabled: true, everyDays: 7, config: { seconds: 30, review: false, sing: 1, shorts: 0, publish: false }, budget: 10, monthly: 10 }, 'PUT');
  await db().query('UPDATE autopilots SET monthly_usd=0.01'); await autopilotTick(); await work(); const [{ id }] = await ok(`productions?artistId=${a.id}`); let p = await ok(`productions/${id}`); assert.equal(p.ask.code, 'monthly'); assert.equal(count('detailed'), 0);
  await db().query('UPDATE autopilots SET monthly_usd=10'); await autopilotTick(); await work(); p = await ok(`productions/${id}`); assert.equal(p.status, 'done', JSON.stringify(p.ask));
  assert.match(p.events.map((e: any) => e.text).join('|'), /los labios no seguían la voz/); assert.equal(calls.filter((c) => c.url.pathname === '/fal-ai/creatify/aurora').length, 1, 'no se paga otra toma por su cuenta');
  assert.equal((await rows(`SELECT 1 FROM video_scenes s JOIN videoclips c ON c.id=s.clip_id WHERE c.artist_id=$1 AND s.mode='lipsync'`, [a.id])).length, 0);
});
