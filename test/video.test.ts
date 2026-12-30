import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { account, artist, calls, drain, dropped, json, network, tmp, unexpected, video, type Req } from './helpers.ts';
import { bin, drums, DUR, mixFile, mouthAt, SING, voice, voiceFile, wav, wave, zip } from './song.ts';
const { buildServer } = await import('../src/api/server.ts');
const { closeDb, db, one, rows } = await import('../src/core/db.ts');
const { ingest, mediaPath } = await import('../src/core/media.ts');
const { llm } = await import('../src/artists/ai.ts');
const { analyze, compareLips, locate, RATE, vowels } = await import('../src/video/audio.ts');
const { cuts } = await import('../src/video/plan.ts');
const { parseLrc, toLines, unzip } = await import('../src/video/song.ts');
const { takeStart } = await import('../src/video/engine.ts');
const { cover, shortText, subtitles } = await import('../src/video/compose.ts');
const { alike, LENGTHS, moments, planShorts, repeats, shoot, TOO_ALIKE, random } = await import('../src/video/shorts-plan.ts');
const { cutFrame, HOOK_TOP } = await import('../src/video/cuts.ts');
const { spread } = await import('../src/video/shorts.ts');

const app = await buildServer(), url = await app.listen({ port: 0, host: '127.0.0.1' });
let cookie = '';
const req = async (p: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => {
  const r = await fetch(`${url}/api/${p}`, { method, headers: { cookie, 'x-empire': '1', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, data: await r.json().catch(() => ({})) as any, headers: r.headers };
};
const ok = async (...a: Parameters<typeof req>) => { const r = await req(...a); assert.equal(r.status, 200, `${a[0]}: ${JSON.stringify(r.data)}`); return r.data; };
const use = (...k: string[]) => { for (const x of ['ELEVENLABS_API_KEY', 'GEMINI_API_KEY', 'RUNWAYML_API_SECRET', 'FAL_KEY', 'MOTOR_URL', 'MOTOR_KEY', 'VIDEO_MODEL', 'LIPSYNC_MODEL']) delete process.env[x]; for (const x of k) process.env[x] = 'clave'; };
before(async () => { cookie = (await req('login', { password: 'secreta' })).headers.get('set-cookie')!.split(';')[0]!; });
beforeEach(async () => { use('ELEVENLABS_API_KEY'); network(unexpected); await db().query('DELETE FROM jobs'); await db().query(`UPDATE video_takes SET created_at=now()-interval '2 days'`); });
after(async () => { await app.close(); await closeDb(); });

const LYRICS = '[Verso]\nLuna de papel\nque no se apaga\n\nbaila conmigo hoy';
const spoken = (from: number) => 'Luna de papel que no se apaga baila conmigo hoy'.split(' ').map((text, i) => ({ text, start: from + i, end: from + i + 0.8, loss: 0.1 }));

const fixture = (n: string) => path.join(import.meta.dirname, 'fixtures', n);
async function setup(o: { voice?: boolean } = {}) {
  const a = await artist(), audio = await ingest(fs.createReadStream(mixFile), { artistId: a.id, title: 'mezcla', aiGenerated: true });
  const song = await ok(`artists/${a.id}/songs`, { title: 'Luna de papel', audio_asset_id: audio.id }), img = async (n: string, shot: string, face: unknown = undefined) => {
    const f = path.join(tmp, `${n}-ancha.png`); if (!fs.existsSync(f)) execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', fixture(`${n}.jpg`), '-vf', 'crop=iw:iw*9/16:0:ih*0.12,scale=1376:774', '-frames:v', '1', f]);
    return ingest(fs.createReadStream(f), { artistId: a.id, title: shot, aiGenerated: true, kind: 'scene', shot, format: '16:9', videoReady: true, face });
  };
  const close = await img('persona1', 'video_closeup'), stage = await img('persona1-escenario', 'video_medium');
  await ok(`artists/${a.id}/visual/identity`, { traits: {}, refs: [{ asset_id: close.id, role: 'face_front' }], rightsConfirmed: true });
  if (o.voice !== false) {
    const v = await ingest(fs.createReadStream(voiceFile), { artistId: a.id, title: 'voz', aiGenerated: true });
    await ok(`songs/${song.id}`, { vocals_asset_id: v.id }, 'PATCH');
  }
  return { a, song, close, stage };
}
const clipOf = (id: string) => ok(`videoclips/${id}`);
async function clip(s: Awaited<ReturnType<typeof setup>>, settings: object = {}) { const c = await ok(`artists/${s.a.id}/videoclips`, { songId: s.song.id, concept: 'azotea de noche', settings: { sing: 2, ...settings } }); await drain(); return clipOf(c.id); }
const probe = (file: string) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-show_entries', 'stream=codec_type,nb_read_frames,width,height,duration', '-of', 'json', file]).toString()).streams;
/** Proveedor simulado: devuelve la boca que corresponde al audio pedido, adelantada `early` segundos. */
function singer(startMs: () => number, early = 0, still = false) {
  network((r) => {
    if (r.url.pathname === '/v1/flows/video' && r.method === 'POST') return json({ id: 'gen1', status: 'pending' });
    if (r.url.pathname === '/v1/flows/video/gen1') return json({ id: 'gen1', status: 'completed', content_url: 'https://cdn.test/v.mp4' });
    if (r.url.host !== 'cdn.test') return unexpected(r);
    const f = path.join(tmp, 'toma.mp4'), at = startMs() / 1000 - SING + early;
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', String(Math.max(0, at)), '-i', fixture('persona1-canta.mp4'), '-t', '5.5', '-vf', `${still ? 'trim=end_frame=1,' : ''}tpad=start_mode=clone:start_duration=${Math.max(0, -at)}:stop_mode=clone:stop_duration=${still ? 5 : 0},pad=796:448:(ow-iw)/2`, '-r', '25', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', f]);
    return bin(fs.readFileSync(f));
  });
}

test('El ritmo se detecta con precisión y los cortes caen en el pulso sin partir palabras', () => {
  const a = analyze(drums.map((v, i) => v + voice[i]!));
  assert.ok(Math.abs(a.bpm! - 120) < 1.5, `${a.bpm}`);
  for (const b of a.beats) assert.ok(Math.abs(b * 2 - Math.round(b * 2)) < 0.06, `pulso en ${b}`);
  const lines = toLines(LYRICS, spoken(8)), c = cuts(a, 'medium', lines);
  assert.equal(c[0], 0); assert.equal(c.at(-1), a.duration);
  c.slice(1).forEach((t, i) => assert.ok(t - c[i]! >= 1));
  for (const t of c.slice(1, -1)) assert.ok(a.beats.some((b) => Math.abs(b - t) < 0.01) || a.sections.some((s) => s.end === t), `corte en ${t}`);
  assert.ok(cuts(a, 'medium', lines, [[8.2, 19]]).some((t) => t > 7.4 && t <= 8.2), 'corta donde entra la voz');
  assert.equal(analyze(new Float32Array(RATE * 10)).bpm, null, 'un silencio no tiene pulso');
});

test('La medida de labios encuentra el retraso y no se deja engañar por una boca quieta', () => {
  const v = Array.from({ length: 150 }, (_, i) => mouthAt(i / 25)), m = Array.from({ length: 150 }, (_, i) => 0.05 + 0.2 * mouthAt(i / 25 - 0.2));
  const r = compareLips(m, v, 25)!; assert.ok(r.score > 0.9 && Math.abs(r.lagMs - 200) <= 20, JSON.stringify(r));
  assert.equal(compareLips(m.map(() => 0.05), v, 25)!.score, 0);
  // Mismo volumen todo el rato: «a» (energía en 800 Hz) e «i» (en 300 Hz) alternas.
  const open = Float32Array.from({ length: RATE * 4 }, (_, i) => 0.3 * Math.sin(2 * Math.PI * (Math.floor(i / RATE * 2) % 2 ? 800 : 300) * i / RATE)), w = vowels(open, 25);
  assert.ok(w[18]! > 5 * w[6]!); assert.ok(compareLips(w.map((x) => x > 1 ? 0.6 : 0.2), w, 25)!.score > 0.9);
  assert.equal(compareLips(m.map(() => null), v, 25), null);
});

test('Letra: LRC, alineación palabra por palabra y subtítulos', () => {
  const l = parseLrc('[ti:x]\n[00:08.50]Luna de papel\n[00:12.00]\n[01:00.00]fuera', 24)!;
  assert.equal(l.length, 1); assert.equal(l[0]!.start, 8.5); assert.equal(l[0]!.end, 10.5); assert.equal(l[0]!.words.length, 3);
  assert.equal(parseLrc(LYRICS, 24), null);
  const t = toLines(LYRICS, spoken(8)); assert.deepEqual(t.map((x) => [x.text, x.start, x.end]), [['Luna de papel', 8, 10.8], ['que no se apaga', 11, 14.8], ['baila conmigo hoy', 15, 17.8]]);
  const s = subtitles({ w: 1920, h: 1080, from: 0, to: 24, lines: [{ ...t[0]!, words: [{ text: '{\\b1}Luna', start: 8, end: 9 }] }], title: null });
  assert.match(s, /\{\\k25\}\{\\kf100\}b1Luna/); assert.match(s, /0:00:07\.75/);
  const near = [[1, 3], [3.3, 5], [5.05, 7]].map(([start, end]) => ({ start: start!, end: end!, words: [{ text: 'la', start: start!, end: end! }] }));
  const at = (x: string) => x.split(':').reduce((s, v) => s * 60 + Number(v), 0), shown = subtitles({ w: 1080, h: 1920, from: 0, to: 8, lines: near as any }).split('\n').filter((l) => l.startsWith('Dialogue')).map((l) => l.split(',').slice(1, 3).map(at));
  assert.equal(shown.length, 3); shown.slice(1).forEach((l, i) => assert.ok(l[0]! >= shown[i]![1]!, 'dos frases no se pisan'));
  const u = subtitles({ w: 1080, h: 1920, from: 8, to: 13, lines: t, title: { artist: 'Ayra', song: 'Luna' } });
  assert.match(u, /an7\\pos\(86,173\)\}Luna/); assert.ok(u.includes(',Letra,'), 'el rótulo no tapa la letra');
  assert.deepEqual(unzip(zip({ 'vocals.mp3': Buffer.from('hola') })).map((f) => [f.name, f.data.toString()]), [['vocals.mp3', 'hola']]);
});

test('El encuadre mantiene el rostro al pasar a vertical', () => {
  const c = cover(1920, 1080, 9 / 16, { x: 0.75, y: 0.2, w: 0.1, h: 0.2 });
  assert.ok(c.x < 0.75 && c.x + c.w > 0.85); assert.ok(Math.abs(c.w * 1920 / (c.h * 1080) - 9 / 16) < 0.01);
  assert.equal(cover(1920, 1080, 9 / 16, { x: 0.95, y: 0, w: 0.05, h: 0.1 }).x + c.w, 1, 'nunca se sale');
});

test('Voz y letra: separa, cuadra la pista, coloca las palabras y no vuelve a pagar lo hecho', async () => {
  const s = await setup({ voice: false });
  assert.match((await req(`artists/${s.a.id}/videoclips`, { songId: s.song.id, settings: { sing: 2 } })).data.error, /prepara primero la voz/);
  await ok(`songs/${s.song.id}`, { lyrics: LYRICS }, 'PATCH');
  // La pista separada llega 120 ms adelantada: hay que cuadrarla con la mezcla.
  const early = fs.readFileSync(wav(voice.slice(Math.round(RATE * 0.12)), 'voz-adelantada.wav')); let align = 0;
  network((r) => {
    assert.equal(r.headers.get('xi-api-key'), 'clave');
    if (r.url.pathname === '/v1/music/stem-separation') { assert.equal(r.body.get('stem_variation_id'), 'two_stems_v1'); return bin(zip({ 'instrumental.wav': early, 'vocals.wav': early })); }
    assert.equal(r.url.pathname, '/v1/forced-alignment'); assert.ok(!r.body.get('text').includes('[Verso]'));
    return ++align === 1 ? json({ detail: 'mantenimiento' }, 503) : json({ words: spoken(7.88), characters: [], loss: 0.1 });
  });
  await ok(`songs/${s.song.id}/voice`, {}); await drain();
  const x = await one('SELECT * FROM songs WHERE id=$1', [s.song.id]);
  assert.equal(x.voice_status, 'ready', x.voice_error); assert.ok(Math.abs(x.voice.offsetMs - 120) <= 10, `${x.voice.offsetMs}`);
  assert.ok(x.voice.ranges[0][0] > 7.8 && x.voice.ranges.at(-1)[1] < 20.3); assert.ok(Math.abs(x.lyric_lines[0].start - 8) < 0.01);
  assert.equal(calls.filter((c) => c.url.pathname.includes('stem')).length, 1, 'el fallo de la letra no repite la separación');
  await ok(`songs/${s.song.id}`, { lyrics: 'otra' }, 'PATCH');
  const y = await one('SELECT * FROM songs WHERE id=$1', [s.song.id]); assert.equal(y.lyric_lines, null); assert.ok(y.voice, 'cambiar la letra no tira la voz separada');
});

test('Si se corta la separación de voz no se repite sola: pudo cobrarse', async () => {
  const s = await setup({ voice: false }); network(dropped); await ok(`songs/${s.song.id}/voice`, {}); await drain();
  const x = await one('SELECT voice_status, voice_error FROM songs WHERE id=$1', [s.song.id]);
  assert.equal(x.voice_status, 'failed'); assert.match(x.voice_error, /cobrado/); assert.equal(calls.length, 1);
});

test('Una pista de voz de otra canción se rechaza', async () => {
  const s = await setup({ voice: false }), other = await ingest(fs.createReadStream(wav(wave((t) => 0.4 * Math.sin(2 * Math.PI * 311 * t * (1 + 0.02 * Math.sin(t * 9)))), 'otra.wav')), { artistId: s.a.id, title: 'otra', aiGenerated: true });
  const r = await req(`songs/${s.song.id}`, { vocals_asset_id: other.id }, 'PATCH'); assert.equal(r.status, 400); assert.match(r.data.error, /no coincide/);
  assert.equal((await one('SELECT vocals_asset_id FROM songs WHERE id=$1', [s.song.id])).vocals_asset_id, null);
});

test('Guion: cubre la canción sin huecos y solo canta donde se canta', async () => {
  const s = await setup(), d = await clip(s);
  assert.equal(d.clip.status, 'editing', d.clip.error_message); assert.equal(d.scenes[0].start_ms, 0); assert.equal(d.scenes.at(-1).end_ms, DUR * 1000);
  d.scenes.slice(1).forEach((x: any, i: number) => assert.equal(x.start_ms, d.scenes[i].end_ms));
  const sing = d.scenes.filter((x: any) => x.mode === 'lipsync'); assert.ok(sing.length >= 1 && sing.length <= 2);
  for (const x of sing) { assert.ok(x.sung >= 0.5); assert.ok(['video_closeup', 'video_medium'].includes(x.shot)); }
  assert.equal(calls.length, 0, 'preparar el guion no gasta nada'); assert.ok(d.todo.seconds > 0);
  const first = d.scenes[0]; await ok(`scenes/${first.id}`, { mode: 'lipsync', image_asset_id: s.close.id }, 'PATCH');
  assert.match((await req(`videoclips/${d.clip.id}/takes`, { sceneIds: [first.id], seconds: 99 })).data.error, /nadie canta/);
});

test('El director de IA no puede saltarse los límites de canto ni de gasto', async () => {
  process.env.ANTHROPIC_API_KEY = 'x'; const real = llm.ask, s = await setup(); let seen: any;
  llm.ask = (async (_s: any, _p: any, c: any) => { seen = JSON.parse(c[0].text); return { concept: 'Una noche', looks: [{ key: 'A', shot: 'video_medium', brief: 'azotea' }], scenes: seen.escenas.map((e: any) => ({ index: e.index, image: e.index % 2 ? 'A' : s.close.id, mode: 'lipsync', motion: 'still', transition: 'cut' })) }; }) as any;
  try {
    const d = await clip(s, { director: 'ai', sing: 1 }); assert.equal(d.clip.concept, 'Una noche');
    const sing = d.scenes.filter((x: any) => x.mode === 'lipsync'); assert.equal(sing.length, 1); assert.ok(sing[0].sung >= 0.5);
    assert.equal(d.todo.images, 1, 'las escenas con el mismo plano comparten imagen'); assert.ok(seen.escenas.some((e: any) => e.se_canta_pct > 50));
  } finally { llm.ask = real; delete process.env.ANTHROPIC_API_KEY; }
});

test('Cantar: pide confirmación exacta, envía la voz sola, mide los labios y corrige el desfase al montar', async () => {
  const s = await setup(), d = await clip(s, { sing: 1 }), id = d.clip.id, scene = d.scenes.find((x: any) => x.mode === 'lipsync');
  await ok(`scenes/${scene.id}`, { image_asset_id: s.close.id }, 'PATCH'); d.todo = (await clipOf(d.clip.id)).todo;
  assert.equal((await req(`videoclips/${id}/takes`, { seconds: 1 })).status, 409, 'sin aceptar los segundos reales no se genera');
  singer(() => scene.start_ms - 400, 0.16);
  assert.equal((await ok(`videoclips/${id}/estimate`, { sceneIds: [scene.id] })).seconds, d.todo.seconds); assert.equal((await rows('SELECT 1 FROM video_takes WHERE scene_id=$1', [scene.id])).length, 0);
  const r = await ok(`videoclips/${id}/takes`, { seconds: d.todo.seconds }); assert.ok(Math.abs(r.seconds - (scene.end_ms - scene.start_ms) / 1000 - 0.8) < 0.01);
  await drain();
  const sent = calls[0]!.body; assert.equal(sent.model_id, 'creatify-aurora-2'); assert.equal(sent.audio.mime_type, 'audio/wav');
  const f = path.join(tmp, 'enviado.wav'); fs.writeFileSync(f, Buffer.from(sent.audio.content_base64, 'base64')); assert.ok(Math.abs(Number(probe(f)[0].duration) - r.seconds) < 0.02);
  let t = (await clipOf(id)).scenes.find((x: any) => x.id === scene.id).takes[0];
  assert.equal(t.status, 'review', t.error_message); assert.equal(t.identity_check, 'match'); assert.equal(t.sync_check, 'corrected'); assert.ok(Math.abs(t.sync_lag_ms + 160) <= 30, `${t.sync_lag_ms}`);
  assert.equal((await req(`videoclips/${id}/renders`, { kind: 'full' })).status, 409, 'sin aprobar no hay montaje final');
  await ok(`takes/${t.id}/approve`, {}); assert.equal(calls.length, 3);
  for (const x of (await clipOf(id)).scenes) if (x.missing === 'image') await ok(`scenes/${x.id}`, { image_asset_id: s.stage.id }, 'PATCH');
  t = (await clipOf(id)).scenes.find((x: any) => x.id === scene.id).takes[0]; assert.ok(t.inUse);

  await ok(`videoclips/${id}/renders`, { kind: 'teaser', format: '16:9', fromMs: scene.start_ms, toMs: Math.max(scene.end_ms, scene.start_ms + 3500) }); await drain();
  const out = (await clipOf(id)).renders[0]; assert.equal(out.status, 'review', out.error_message);
  // Prueba final: en el archivo montado, la boca y la canción van a la vez.
  const { faces } = await import('../src/visual/faces.ts'), a = await one('SELECT * FROM assets WHERE id=$1', [out.asset_id]), lips = (await faces.mouth(a.file, 25)).slice(0, Math.floor((scene.end_ms - scene.start_ms) / 40)), from = scene.start_ms / 1000 - SING;
  const c = compareLips(lips, Array.from({ length: Math.round((scene.end_ms - scene.start_ms) / 40) }, (_, i) => mouthAt(from + (i + 0.5) / 25)), 25)!;
  assert.ok(c.score > 0.7 && Math.abs(c.lagMs) <= 40, JSON.stringify(c));
});

test('Una toma con la boca quieta se marca; mover el corte después no la descoloca', async () => {
  const s = await setup(), d = await clip(s, { sing: 1 }), scene = d.scenes.find((x: any) => x.mode === 'lipsync'); await ok(`scenes/${scene.id}`, { image_asset_id: s.close.id }, 'PATCH'); d.todo = (await clipOf(d.clip.id)).todo;
  singer(() => scene.start_ms - 400, 0, true); await ok(`videoclips/${d.clip.id}/takes`, { seconds: d.todo.seconds }); await drain();
  const t = (await clipOf(d.clip.id)).scenes.find((x: any) => x.id === scene.id).takes[0]; assert.equal(t.sync_check, 'bad'); assert.equal(t.offset_ms, 0);
  await db().query('UPDATE assets SET duration_ms=1000 WHERE id=$1', [t.asset_id]); assert.equal((await req(`takes/${t.id}/approve`, {})).status, 409, 'una toma más corta que la escena no se aprueba');
  const take = { mode: 'lipsync' as const, spec: { startMs: 8000, endMs: 12000, leadMs: 400 } as any, offset_ms: 80, duration_ms: 4800 };
  assert.equal(takeStart(take, { mode: 'lipsync', start_ms: 8000, end_ms: 12000 }), 0.48);
  assert.equal(takeStart(take, { mode: 'lipsync', start_ms: 9000, end_ms: 12000 }), 1.48, 'recortar por delante conserva la sincronía');
  assert.equal(takeStart(take, { mode: 'lipsync', start_ms: 8000, end_ms: 14000 }), null, 'alargar exige otra toma');
});

test('Animar: elige la duración que cubre la escena, sin audio y con la boca cerrada; límite diario', async () => {
  use('GEMINI_API_KEY'); const s = await setup(), d = await clip(s, { sing: 0, animate: 1 }), scene = d.scenes.find((x: any) => x.mode === 'animate'); await ok(`scenes/${scene.id}`, { image_asset_id: s.stage.id }, 'PATCH'); d.todo = (await clipOf(d.clip.id)).todo;
  const len = (scene.end_ms - scene.start_ms) / 1000, secs = [4, 6, 8].find((x) => x >= len - 0.04)!; assert.equal(d.todo.seconds, secs);
  const file = path.join(tmp, 'v.mp4'); execFileSync('ffmpeg', ['-v', 'error', '-y', '-loop', '1', '-i', mediaPath(s.stage.file), '-t', String(secs), '-r', '24', '-vf', 'scale=1280:720', '-pix_fmt', 'yuv420p', file]);
  network((r) => r.method === 'POST' ? json({ name: 'models/veo/operations/op1' }) : r.url.pathname.endsWith('op1') ? json({ done: true, response: { generateVideoResponse: { generatedSamples: [{ video: { uri: 'https://generativelanguage.googleapis.com/v1beta/files/a:download?alt=media' } }] } } }) : bin(fs.readFileSync(file)));
  const { config } = await import('../src/core/config.ts'), max = config.videoDailySeconds; config.videoDailySeconds = 3;
  assert.equal((await req(`videoclips/${d.clip.id}/takes`, { seconds: secs })).status, 429); config.videoDailySeconds = max; assert.equal(calls.length, 0);
  await ok(`videoclips/${d.clip.id}/takes`, { seconds: secs }); await drain();
  const p = calls[0]!.body; assert.equal(p.parameters.durationSeconds, secs); assert.match(p.instances[0].prompt, /Mouth closed the whole time/); assert.ok(p.instances[0].image.bytesBase64Encoded);
  assert.equal(calls.at(-1)!.headers.get('x-goog-api-key'), 'clave');
  const t = (await clipOf(d.clip.id)).scenes.find((x: any) => x.id === scene.id).takes[0]; assert.equal(t.status, 'review', t.error_message); assert.equal(t.identity_check, 'match');
});

test('Si se pierde la respuesta de una toma no se repite sola; un bloqueo se explica', async () => {
  const s = await setup(), d = await clip(s, { sing: 1 }), scene = d.scenes.find((x: any) => x.mode === 'lipsync'); await ok(`scenes/${scene.id}`, { image_asset_id: s.close.id }, 'PATCH'); d.todo = (await clipOf(d.clip.id)).todo;
  const last = async () => (await clipOf(d.clip.id)).scenes.find((x: any) => x.id === scene.id).takes[0];
  network(dropped); await ok(`videoclips/${d.clip.id}/takes`, { seconds: d.todo.seconds }); await drain(); assert.equal(calls.length, 1); assert.match((await last()).error_message, /cobrado/);
  network((r) => r.method === 'POST' ? json({ id: 'g' }) : json({ status: 'failed', failure_reason: 'moderated', error_message: 'no' }));
  await ok(`videoclips/${d.clip.id}/takes`, { sceneIds: [scene.id], seconds: d.todo.seconds, feedback: 'más cerca' }); await drain(); assert.match((await last()).error_message, /bloqueado/); assert.deepEqual((await last()).spec.feedback, ['más cerca']);
});

test('Motor propio: manda foto y voz, espera, recoge el vídeo y respeta su tope', async () => {
  use('ELEVENLABS_API_KEY', 'FAL_KEY', 'MOTOR_KEY'); process.env.MOTOR_URL = 'https://x--motor.modal.run/'; const s = await setup(), d = await clip(s, { sing: 1 }), scene = d.scenes.find((x: any) => x.mode === 'lipsync'); await ok(`scenes/${scene.id}`, { image_asset_id: s.close.id }, 'PATCH');
  const e = await ok(`videoclips/${d.clip.id}/estimate`, { sceneIds: [scene.id] }), last = async () => (await clipOf(d.clip.id)).scenes.find((x: any) => x.id === scene.id).takes[0]; let n = 0, sent: any;
  network((r) => r.method === 'POST' ? (sent = r, json({ id: 'fc-1' })) : r.url.pathname.endsWith('/archivo') ? bin(fs.readFileSync(fixture('persona1-canta.mp4'))) : json({ estado: n++ ? 'listo' : 'haciendo' }));
  await ok(`videoclips/${d.clip.id}/takes`, { seconds: e.seconds }); await drain(); const t = await last(); assert.equal(t.status, 'review', t.error_message); assert.equal(t.provider, 'propio');
  assert.equal(sent.url.href, 'https://x--motor.modal.run/videos'); assert.equal(sent.headers.get('authorization'), 'Bearer clave'); assert.ok(calls.every((c) => c.url.host === 'x--motor.modal.run'), 'la clave no sale a otro sitio');
  network(() => json({ detail: 'Tu motor ha llegado al tope de 10 horas de este mes. No se ha gastado nada.' }, 429)); await ok(`videoclips/${d.clip.id}/takes`, { sceneIds: [scene.id], seconds: e.seconds }); await drain(); assert.match((await last()).error_message, /tope de 10 horas/); assert.equal(calls.length, 1, 'no insiste');
});

test('fal.ai: enseña el precio, sube foto y voz, canta y no cobra dos veces', async () => {
  use('ELEVENLABS_API_KEY', 'FAL_KEY'); const s = await setup(), d = await clip(s, { sing: 1, hd: true }), scene = d.scenes.find((x: any) => x.mode === 'lipsync'); await ok(`scenes/${scene.id}`, { image_asset_id: s.close.id }, 'PATCH');
  const todo = (await clipOf(d.clip.id)).todo, e = await ok(`videoclips/${d.clip.id}/estimate`, { sceneIds: [scene.id] }), last = async () => (await clipOf(d.clip.id)).scenes.find((x: any) => x.id === scene.id).takes[0];
  assert.equal(e.usd, Math.round(Math.ceil(e.seconds) * 14) / 100); assert.equal(todo.usd, e.usd); assert.equal(calls.length, 0);
  let n = 0; const files = (r: Req) => r.url.host === 'rest.fal.ai' ? json({ upload_url: 'https://up.test/f', file_url: `https://cdn.test/${r.body.file_name}` }) : r.url.host === 'up.test' ? new Response('') : null;
  network((r) => files(r) ?? (r.url.host === 'cdn.test' ? bin(fs.readFileSync(fixture('persona1-canta.mp4'))) : r.method === 'POST' ? json({ request_id: 'R1', status: 'IN_QUEUE' }) : r.url.pathname.endsWith('/status') ? json({ status: n++ ? 'COMPLETED' : 'IN_PROGRESS' }) : json({ video: { url: 'https://cdn.test/v.mp4' } })));
  await ok(`videoclips/${d.clip.id}/takes`, { seconds: e.seconds }); await drain();
  const ask = calls.filter((c) => c.url.host === 'queue.fal.run'); assert.equal(ask[0]!.url.pathname, '/fal-ai/creatify/aurora'); assert.equal(ask[0]!.headers.get('authorization'), 'Key clave');
  assert.equal(ask[0]!.body.image_url, 'https://cdn.test/imagen.jpg'); assert.equal(ask[0]!.body.audio_url, 'https://cdn.test/voz.wav'); assert.equal(ask[0]!.body.resolution, '720p', 'Aurora no llega a 1080p'); assert.match(ask[0]!.body.prompt, /performs the song/);
  assert.equal(ask[1]!.url.pathname, '/fal-ai/creatify/requests/R1/status'); assert.equal(ask.at(-1)!.url.pathname, '/fal-ai/creatify/requests/R1'); assert.equal(calls.filter((c) => c.method === 'PUT').length, 2);
  const t = await last(); assert.equal(t.status, 'review', t.error_message); assert.equal(t.provider, 'fal');

  const again = async (answer: () => Response) => { network((r) => files(r) ?? answer()); await ok(`videoclips/${d.clip.id}/takes`, { sceneIds: [scene.id], seconds: e.seconds }); await drain(); return (await last()).error_message; };
  assert.match(await again(() => json({ detail: 'User is locked. Reason: Exhausted balance.' }, 403)), /saldo/);
  assert.match(await again(dropped), /cobrado/); assert.equal(calls.filter((c) => c.url.host === 'queue.fal.run').length, 1);
});

test('Vídeo propio que canta: usa la sincronía sobre vídeo de ElevenLabs', async () => {
  const s = await setup(), d = await clip(s, { sing: 1 }), scene = d.scenes.find((x: any) => x.mode === 'lipsync'), own = await ingest(fs.createReadStream(fixture('persona1-canta.mp4')), { artistId: s.a.id, title: 'mío', aiGenerated: false });
  await ok(`scenes/${scene.id}`, { footage_asset_id: own.id, footage_offset_ms: 1000 }, 'PATCH'); const n = await clipOf(d.clip.id);
  network((r) => r.url.pathname === '/v1/lipsync' ? json({ lipsync_id: 'L1', status: 'preparing' }, 202) : r.url.host === 'cdn.test' ? bin(fs.readFileSync(fixture('persona1-canta.mp4'))) : json({ status: 'completed', outputs: { synced_video: 'https://cdn.test/x' } }));
  await ok(`videoclips/${d.clip.id}/takes`, { seconds: n.todo.seconds }); await drain();
  assert.equal(calls[0]!.body.get('model_id'), 'eleven_lipsync_v1'); assert.ok(calls[0]!.body.get('video_file').size > 1000 && calls[0]!.body.get('audio_file').size > 1000); assert.equal(calls[1]!.url.pathname, '/v1/lipsync/L1');
  assert.equal((await clipOf(d.clip.id)).scenes.find((x: any) => x.id === scene.id).takes[0].status, 'review');
});

test('Montaje sin gastar: fotogramas exactos, borrador, final, aprobación y publicación', async () => {
  const s = await setup(), d = await clip(s, { sing: 0, look: 'film', lyrics: true }), id = d.clip.id;
  await db().query('UPDATE songs SET lyric_lines=$2 WHERE id=$1', [s.song.id, JSON.stringify(toLines(LYRICS, spoken(8)))]);
  await ok(`videoclips/${id}/renders`, { kind: 'draft' }); await drain();
  let r = (await clipOf(id)).renders[0]; assert.equal(r.status, 'review', r.error_message); assert.equal((await req(`renders/${r.id}/approve`, {})).status, 409, 'un borrador no se publica');
  for (const x of d.scenes) await ok(`scenes/${x.id}`, { mode: 'camera', image_asset_id: x.start_ms % 2000 ? s.close.id : s.stage.id }, 'PATCH');
  await ok(`videoclips/${id}/renders`, { kind: 'teaser', format: '9:16', fromMs: 7000, toMs: 11000 }); await drain();
  r = (await clipOf(id)).renders[0]; const a = await one('SELECT * FROM assets WHERE id=$1', [r.asset_id]), [v, au] = probe(mediaPath(a.file));
  assert.deepEqual([v.width, v.height, Number(v.nb_read_frames)], [1080, 1920, 120]); assert.ok(Math.abs(Number(au.duration) - 4) < 0.05);
  const acc = await account(s.a.id, 'facebook'), post = { artistId: s.a.id, assetIds: [a.id], action: 'draft', targets: [{ accountId: acc.id, format: 'reel', caption: 'x' }] };
  assert.equal((await req('posts', post)).status, 400); await ok(`renders/${r.id}/approve`, {}); await ok('posts', post);
  assert.equal(calls.length, 0);
});

test('Editar: mover un corte arrastra a la escena vecina; dividir y unir conservan el total', async () => {
  const s = await setup(), d = await clip(s, { sing: 0 }), [x, y] = d.scenes, id = d.clip.id;
  await ok(`scenes/${x.id}`, { end_ms: x.end_ms - 950 }, 'PATCH'); let n = await clipOf(id); assert.equal(n.scenes[1].start_ms, n.scenes[0].end_ms); assert.ok(Math.abs(n.scenes[0].end_ms / 500 - Math.round(n.scenes[0].end_ms / 500)) < 0.1, 'se ajusta al pulso');
  assert.equal((await req(`scenes/${d.scenes.at(-1).id}`, { end_ms: 1000 }, 'PATCH')).status, 400);
  await ok(`scenes/${y.id}/split`, {}); n = await clipOf(id); assert.equal(n.scenes.length, d.scenes.length + 1);
  await ok(`scenes/${y.id}/merge`, {}); n = await clipOf(id); assert.equal(n.scenes.length, d.scenes.length); assert.equal(n.scenes.at(-1).end_ms, DUR * 1000);
  const stranger = await setup({ voice: false }); assert.equal((await req(`scenes/${x.id}`, { image_asset_id: stranger.close.id }, 'PATCH')).status, 400, 'imagen de otro artista');
  assert.equal((await rows('SELECT 1 FROM video_scenes WHERE clip_id=$1 AND end_ms<=start_ms', [id])).length, 0);
});

// ---------- Vídeos para redes

const beats = (n: number, s = 0.5) => Array.from({ length: n }, (_, i) => i * s);
const SONG = { analysis: { duration: 120, bpm: 120, beats: beats(240), downbeats: beats(60, 2), energy: Array.from({ length: 120 }, (_, i) => i >= 60 && i < 90 ? 1 : 0.4), sections: [{ start: 0, end: 60, energy: 'low' as const }, { start: 60, end: 90, energy: 'high' as const }, { start: 90, end: 120, energy: 'medium' as const }] },
  lines: Array.from({ length: 24 }, (_, i) => toLines(i >= 13 && i < 15 ? 'luna de papel' : `frase numero ${i} distinta`, (i >= 13 && i < 15 ? 'luna de papel' : `frase numero ${i} distinta`).split(' ').map((text, k) => ({ text, start: 4 + i * 4.6 + k * 0.7, end: 4 + i * 4.6 + k * 0.7 + 0.6 })))[0]!), title: 'Luna de papel', pace: 'medium' as const, loose: [] };
const material = { ...SONG, ranges: SONG.lines.map((l) => [l.start, l.end] as [number, number]), anchors: [{ assetId: 'canta', from: 64, to: 67, at: 0.4 }], stills: ['a', 'b', 'c', 'd'].map((id) => ({ id, framings: [1, 1.35].map((zoom) => ({ zoom, mouth: zoom > 1 })) })) };

test('Vídeos para redes: fragmentos sin partir frases, sin huecos, con la toma en su sitio y distintos entre sí', () => {
  for (const w of moments(material, LENGTHS.mix)) { assert.ok(w.to - w.from >= 7.9 && w.to - w.from <= 30.1); for (const l of material.lines) assert.ok(!(l.start < w.from - 0.05 && l.end > w.from + 0.05) && !(l.start < w.to - 0.05 && l.end > w.to + 0.05), `${w.from}-${w.to} parte «${l.text}»`); }
  assert.ok(moments(material, LENGTHS.medium).reduce((a, b) => b.score > a.score ? b : a).from >= 55, 'el mejor está en la parte con más fuerza');
  const plans = planShorts(material, { count: 12, length: 'mix', seed: 3 }); assert.equal(plans.length, 12);
  for (const [i, p] of plans.entries()) {
    assert.equal(p.shots[0]!.startMs, Math.round(p.from * 1000)); assert.equal(p.shots.at(-1)!.endMs, Math.round(p.to * 1000));
    p.shots.forEach((s, k) => { const n = p.shots[k + 1]; assert.ok(s.endMs - s.startMs >= 690, `plano de ${s.endMs - s.startMs} ms`); if (n) { assert.equal(n.startMs, s.endMs); assert.ok(n.assetId !== s.assetId, 'misma imagen seguida'); } if (s.assetId === 'canta') assert.equal(s.atMs - 400, s.startMs - 64000, 'la toma va con su frase'); });
    for (const o of plans.slice(i + 1)) assert.ok(alike(p, o) <= TOO_ALIKE);
  }
  assert.ok(plans.some((p) => p.shots.some((s) => s.assetId === 'canta')));
  for (let s = 0; s < 40; s++) for (const from of [63.5, 64.3, 58, 66.4]) { const x = shoot(material, { from, to: from + 9.3 }, random(s)); assert.ok(x.every((y, k) => y.endMs - y.startMs >= 690 && (!k || x[k - 1]!.endMs === y.startMs))); }
});

test('Vídeos para redes: con poco material hace menos y no copias; recuerda los anteriores', () => {
  const poor = { ...material, anchors: [], stills: [{ id: 'a', framings: [{ zoom: 1, mouth: false }] }] }, one = planShorts(poor, { count: 30, length: 'long', seed: 1 });
  assert.ok(one.length > 0 && one.length < 30, `${one.length}`); assert.equal(planShorts(poor, { count: 30, length: 'long', seed: 2, before: one }).length, 0);
});

test('Vídeos para redes: una sola foto en cada vídeo, repartidas por igual y sin copias', () => {
  const plans = planShorts(material, { count: 8, length: 'mix', seed: 5, solo: true }), n = new Map<string, number>(); assert.equal(plans.length, 8);
  for (const [i, p] of plans.entries()) { const ids = new Set(p.shots.map((s) => s.assetId)); assert.equal(ids.size, 1); const id = [...ids][0]!; assert.ok(material.stills.some((s) => s.id === id), 'solo fotos'); n.set(id, (n.get(id) ?? 0) + 1); for (const o of plans.slice(i + 1)) assert.ok(alike(p, o) <= TOO_ALIKE); }
  assert.ok(Math.max(...n.values()) - Math.min(...n.values()) <= 1); assert.equal(n.size, Math.min(8, material.stills.length));
});

test('Vídeos para redes: también de 45 a 60 segundos', () => {
  const plans = planShorts(material, { count: 2, length: 'minute', seed: 4, solo: true }); assert.ok(plans.length); for (const p of plans) assert.ok(p.to - p.from >= 44.9 && p.to - p.from <= 60.1);
});

test('La frase del principio no cae sobre la cara', async () => {
  const { clearOfHook, faceTop } = await import('../src/video/compose.ts'), a = { width: 864, height: 1152, face: { x: 0.42, y: 0.19, w: 0.15, h: 0.15 }, zoom: 1 }, r = 9 / 16;
  assert.ok(faceTop(a, r, 'tilt_up') < 0.1, 'subir la cámara lleva la cara al borde'); assert.ok(faceTop(a, r, clearOfHook(a, r, 'tilt_up')) >= 0.215); assert.equal(clearOfHook(a, r, 'pan_left'), 'pan_left');
});

test('El mismo estribillo más adelante se reconoce por sus palabras y sus tiempos', () => {
  const at = (from: number, text: string, gap = 0.5) => toLines(text, text.split(' ').map((t, i) => ({ text: t, start: from + i * gap, end: from + i * gap + 0.4 })))[0]!;
  const chorus = 'Baila conmigo esta noche', L = [at(10, chorus), at(20, 'otra cosa muy distinta'), at(40, '¡baila conmigo esta noche!'), at(60, chorus, 0.8)];
  assert.deepEqual(repeats(L, 9.8, 12).map(Math.round), [30], 'la tercera vuelta es más lenta y no vale'); assert.deepEqual(repeats(L, 20, 22), []);
});

test('Textos de los vídeos cortos: gancho, cierre y palabra resaltada; nada fuera del vídeo', () => {
  const ass = shortText({ w: 1080, h: 1920, from: 8, to: 17, lines: toLines(LYRICS, spoken(8)), style: 'words', hook: '¿Quién {eres}?', credit: 'Luna · Papel', ending: 'Ya disponible' }), d = ass.split('\n').filter((x) => x.startsWith('Dialogue'));
  assert.ok(d[0]!.includes('¿Quién eres?')); assert.ok(!ass.includes('Luna · Papel')); assert.ok(ass.includes('Ya disponible')); assert.equal(d.filter((x) => x.includes(',Grande,')).length, 9, 'una por palabra cantada dentro del vídeo');
  for (const x of d) assert.ok(x.split(',')[2]! <= '0:00:09.00', x);
});

test('Más cortes: encuentra en qué segundo de la canción empieza un trozo, y no se lo inventa', () => {
  const mix = drums.map((v, i) => v + voice[i]!), at = Math.round(9.3 * RATE), part = voice.slice(at, at + 8 * RATE), hit = locate(mix, part)!;
  assert.ok(hit.sure, JSON.stringify(hit)); assert.ok(Math.abs(hit.from - 9.3) < 0.005, `${hit.from}`);
  const lead = new Float32Array(8 * RATE); lead.set(mix.slice(0, 6 * RATE), 2 * RATE); assert.ok(Math.abs(locate(mix, lead)!.from + 2) < 0.005, 'el vídeo puede empezar antes que la canción');
  let n = 5; const noise = Float32Array.from({ length: 8 * RATE }, () => { n = n * 16807 % 2147483647; return n / 1073741823 - 1; }); assert.equal(locate(mix, noise)!.sure, false); assert.equal(locate(mix, new Float32Array(8 * RATE)), null);
});

test('Más cortes: cada versión acerca más, deja sitio a la frase del principio y no se sale del vídeo', () => {
  const head = { x: 0.36, y: 0.2, w: 0.2, h: 0.13 }, f = cutFrame(1080, 1920, 9 / 16, head, 'full'), m = cutFrame(1080, 1920, 9 / 16, head, 'medium'), c = cutFrame(1080, 1920, 9 / 16, head, 'close');
  assert.deepEqual([f.w, f.h], [1, 1]); assert.ok(c.w < m.w && m.w < f.w);
  for (const x of [m, c]) { assert.ok(Math.abs(x.w - x.h) < 1e-9, 'sin deformar'); assert.ok((head.y - head.h * 0.3 - x.y) / x.h > HOOK_TOP + 0.045, 'el texto no toca la cara'); }
  for (const h of [{ x: 0, y: 0, w: 0.1, h: 0.05 }, { x: 0.9, y: 0.9, w: 0.1, h: 0.1 }]) for (const cut of ['full', 'medium', 'close'] as const) for (const [w, hh] of [[1080, 1920], [1920, 1080], [864, 1152]] as const) { const x = cutFrame(w, hh, 9 / 16, h, cut); assert.ok(x.x >= 0 && x.y >= 0 && x.x + x.w <= 1 + 1e-9 && x.y + x.h <= 1 + 1e-9); assert.ok(Math.abs(x.w * w / (x.h * hh) - 9 / 16) < 1e-6); }
});

test('Más cortes, de principio a fin: tres versiones de un vídeo que ya canta, en su sitio y sin gastar', async () => {
  const s = await setup(); await db().query('UPDATE songs SET lyric_lines=$2 WHERE id=$1', [s.song.id, JSON.stringify(toLines(LYRICS, spoken(8)))]);
  const f = path.join(tmp, 'canta-entero.mp4'); execFileSync('ffmpeg', ['-v', 'error', '-y', '-loop', '1', '-framerate', '25', '-i', fixture('persona1.jpg'), '-ss', '8.5', '-t', '9', '-i', voiceFile, '-vf', 'scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-t', '9', f]);
  const v = await ingest(fs.createReadStream(f), { artistId: s.a.id, title: 'canta', aiGenerated: true }); assert.ok((await ok(`artists/${s.a.id}/shorts/material?songId=${s.song.id}`)).singers.some((x: any) => x.id === v.id));
  const body = { songId: s.song.id, videoId: v.id, hooks: ['Uno', 'Dos'] }, made = await ok(`artists/${s.a.id}/shorts/cuts`, body); assert.equal(made.made, 3, made.why); assert.ok(Math.abs(made.fromMs - 8500) < 60, `${made.fromMs}`);
  assert.equal((await req(`artists/${s.a.id}/shorts/cuts`, body)).status, 409, 'un doble toque no duplica'); await drain();
  const l = await rows('SELECT * FROM shorts WHERE song_id=$1', [s.song.id]); assert.deepEqual(l.map((x) => x.status), ['review', 'review', 'review'], l.map((x) => x.error_message).join()); assert.deepEqual(l.map((x) => x.lyrics).sort(), ['box', 'karaoke', 'words']); assert.deepEqual(l.map((x) => x.hook).sort(), ['Dos', 'Uno', 'Uno']);
  for (const x of l) { const [vid, au] = probe(mediaPath((await one('SELECT file FROM assets WHERE id=$1', [x.asset_id])).file)); assert.deepEqual([vid.width, vid.height], [1080, 1920]); assert.ok(Math.abs(Number(au.duration) - (x.to_ms - x.from_ms) / 1000) < 0.08); }
  assert.equal((await req(`shorts/${l[0]!.id}/again`, {})).status, 409); await ok(`shorts/${l[0]!.id}`, { hook: 'Tres' }, 'PATCH'); await drain(); assert.equal((await one('SELECT status FROM shorts WHERE id=$1', [l[0]!.id])).status, 'review');
  const mute = await video(s.a.id); await db().query('UPDATE assets SET duration_ms=9000 WHERE id=$1', [mute.id]); const r = await req(`artists/${s.a.id}/shorts/cuts`, { songId: s.song.id, videoId: l[1]!.asset_id }); assert.equal(r.status, 400, 'un corte ya montado no vale de origen');
  assert.equal(calls.length, 0, 'ninguna llamada de pago');
});

test('Los vídeos programados alternan momentos y canciones', () => {
  const v = (song_id: string, from_ms: number) => ({ song_id, from_ms, to_ms: from_ms + 10000 }); assert.deepEqual(spread([v('x', 0), v('x', 5000), v('x', 30000), v('y', 0)]).map((s) => s.song_id + s.from_ms), ['x0', 'y0', 'x5000', 'x30000']);
});

test('Vídeos para redes, de principio a fin: crear, montar y cambiar textos sin gastar', async () => {
  const s = await setup(); await db().query('UPDATE songs SET lyric_lines=$2 WHERE id=$1', [s.song.id, JSON.stringify(toLines(LYRICS, spoken(8)))]);
  const mat = await ok(`artists/${s.a.id}/shorts/material?songId=${s.song.id}`); assert.deepEqual([mat.images, mat.singing, mat.synced], [2, 0, true]);
  const made = await ok(`artists/${s.a.id}/shorts`, { songId: s.song.id, count: 1, length: 'short', hooks: ['¿Te quedas?'] }); assert.equal(made.made, 1); await drain();
  const get = async () => (await ok(`artists/${s.a.id}/shorts`))[0]; let x = await get(); assert.equal(x.status, 'review', x.error_message); assert.equal(x.hook, '¿Te quedas?'); assert.ok(x.caption.includes('Luna de papel · Luna'));
  const a = await one('SELECT * FROM assets WHERE id=$1', [x.asset_id]), [v, au] = probe(mediaPath(a.file)), len = (x.to_ms - x.from_ms) / 1000; assert.deepEqual([v.width, v.height, a.review], [1080, 1920, 'pending']); assert.ok(Math.abs(Number(v.nb_read_frames) - len * 30) <= 1); assert.ok(Math.abs(Number(au.duration) - len) < 0.06);
  // Cambiar solo el pie no obliga a montar; cambiar el gancho sí, y borra el anterior.
  await ok(`shorts/${x.id}`, { caption: 'Otro pie' }, 'PATCH'); assert.equal((await get()).status, 'review');
  await ok(`shorts/${x.id}`, { hook: 'Otro gancho' }, 'PATCH'); x = await get(); assert.deepEqual([x.status, x.hook, x.caption], ['queued', 'Otro gancho', 'Otro pie']); assert.ok(!fs.existsSync(mediaPath(a.file)));
  assert.equal((await req(`shorts/${x.id}/again`, {})).status, 409, 'mientras se monta no se toca');
  const other = await setup({ voice: false }); assert.equal((await req(`artists/${other.a.id}/shorts`, { songId: s.song.id, count: 1 })).status, 400, 'canción de otro artista');
  assert.equal(calls.length, 0, 'ninguna llamada de pago');
});

test('Vídeos para redes: se programan solo los aprobados, repartidos, y un doble toque no duplica', async () => {
  const s = await setup({ voice: false }), { ids } = await ok(`artists/${s.a.id}/shorts`, { songId: s.song.id, count: 3, length: 'short' }); assert.equal(ids.length, 3); await db().query('DELETE FROM jobs');
  for (const id of ids) { const v = await video(s.a.id); await db().query(`UPDATE assets SET review='pending' WHERE id=$1`, [v.id]); await db().query(`UPDATE shorts SET status='review', asset_id=$2 WHERE id=$1`, [id, v.id]); }
  const acc = await account(s.a.id, 'facebook'), yt = await account(s.a.id, 'youtube'), tk = await account(s.a.id, 'tiktok'), when = { ids, accountIds: [acc.id, yt.id, tk.id], from: new Date(Date.now() + 3 * 864e5).toISOString().slice(0, 10), perDay: 1 };
  assert.equal((await req(`artists/${s.a.id}/shorts/schedule`, when)).status, 409, 'sin aprobar no se programa');
  await ok('shorts/review', { ids: ids.slice(0, 2), action: 'approve' });
  const both = await Promise.all([req(`artists/${s.a.id}/shorts/schedule`, when), req(`artists/${s.a.id}/shorts/schedule`, when)]); assert.deepEqual(both.map((x) => x.status).sort(), [200, 409], 'un doble toque no duplica');
  const t = await rows('SELECT t.*, x.platform FROM post_targets t JOIN social_accounts x ON x.id=t.account_id WHERE x.artist_id=$1', [s.a.id]); assert.equal(t.length, 6); assert.ok(t.every((x) => x.status === 'scheduled')); assert.equal(new Set(t.map((x) => x.scheduled_at.toISOString())).size, 2, 'un vídeo por día');
  assert.ok(t.find((x) => x.platform === 'youtube').title.includes('Luna de papel')); assert.equal(t.find((x) => x.platform === 'tiktok').format, 'draft', 'TikTok directo exige consentimiento en cada vídeo');
  assert.equal((await req(`shorts/${ids[0]}`, { hook: 'x' }, 'PATCH')).status, 409, 'ya programado no se cambia'); assert.equal((await req('shorts/review', { ids: [ids[0]], action: 'reject' })).status, 409);
  assert.equal((await ok(`artists/${s.a.id}/shorts`)).find((x: any) => x.id === ids[0]).posts.length, 3); assert.equal(calls.length, 0);
});

test('Vídeos para redes: la toma cantada aprobada se usa en su frase; otra versión cambia los planos y descartar borra el archivo', async () => {
  const s = await setup(), d = await clip(s, { sing: 0 }), x = d.scenes.find((y: any) => y.start_ms >= 8000)!, f = path.join(tmp, 'toma-propia.mp4');
  if (!fs.existsSync(f)) execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=720x1280:d=9:r=30', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', f]);
  const take = await ingest(fs.createReadStream(f), { artistId: s.a.id, title: 'canta', aiGenerated: true }); await ok(`scenes/${x.id}`, { mode: 'footage', footage_asset_id: take.id, footage_offset_ms: 300 }, 'PATCH');
  assert.equal((await ok(`artists/${s.a.id}/shorts/material?songId=${s.song.id}`)).singing, 1);
  const { ids: [id] } = await ok(`artists/${s.a.id}/shorts`, { songId: s.song.id, count: 1, length: 'short', look: 'mix' }), get = () => one('SELECT * FROM shorts WHERE id=$1', [id]); let v = await get();
  const shot = v.shots.find((y: any) => y.assetId === take.id); assert.ok(shot, 'usa la toma'); assert.equal(shot.atMs - 300, shot.startMs - x.start_ms); assert.equal(v.lyrics, 'none', 'sin letra colocada no hay letra');
  await drain(); const old = (await get()).asset_id; await ok(`shorts/${id}/again`, {}); await drain(); const n = await get(); assert.equal(n.status, 'review', n.error_message); assert.notEqual(n.asset_id, old); assert.equal(n.from_ms, v.from_ms); assert.notDeepEqual(n.shots, v.shots); assert.equal(await one('SELECT 1 FROM assets WHERE id=$1', [old]), undefined);
  const { file } = await one('SELECT file FROM assets WHERE id=$1', [n.asset_id]); await ok('shorts/review', { ids: [id], action: 'reject' }); assert.ok(!fs.existsSync(mediaPath(file))); assert.equal((await ok(`artists/${s.a.id}/shorts`)).length, 0);
});
