import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { account, artist, calls, drain, dropped, json, network, photo, target, unexpected, video, type Req } from './helpers.ts';
const { closeDb, db, one, rows } = await import('../src/core/db.ts');
const { decrypt, encrypt } = await import('../src/core/crypto.ts');
const { parseJson } = await import('../src/core/http.ts');
const { claim, enqueue } = await import('../src/core/queue.ts');
const { createPost, schedule, resolveUncertain, cancel } = await import('../src/social/posts.ts');
const { dispatchDue } = await import('../src/social/publisher.ts');
const { chunkPlan } = await import('../src/social/tiktok.ts');
const { enqueueMetrics, postResults } = await import('../src/social/analytics.ts');
const { zonedTime } = await import('../src/artists/time.ts');
const { makeVertical } = await import('../src/core/media.ts');

after(closeDb);
beforeEach(async () => { await db().query('TRUNCATE artists, jobs, notifications CASCADE'); network(unexpected); });

const count = (m: string, s: string) => calls.filter((c) => c.method === m && c.url.pathname.endsWith(s)).length;
async function publish(platform: string, format: string, o: { photo?: boolean; none?: boolean; options?: object; acc?: object } = {}) {
  const a = await artist(), acc = await account(a.id, platform, o.acc);
  const assets = o.none ? [] : [(o.photo ? await photo(a.id) : await video(a.id)).id];
  const p = await createPost({ artistId: a.id, assetIds: assets, targets: [{ accountId: acc.id, format, title: 'Tema', caption: 'Hola', hashtags: ['luna'], options: o.options as any }] }, 'user', 'schedule');
  await dispatchDue();
  return { id: p.targets[0]!, acc, a };
}

// ---- Instagram
function ig(o: { publish?: (r: Req, n: number) => Response; status?: () => string } = {}) {
  let live = false, n = 0;
  return (r: Req) => {
    const p = r.url.pathname;
    if (p.endsWith('/content_publishing_limit')) return json({ data: [{ quota_usage: 1, config: { quota_total: 50 } }] });
    if (p.endsWith('/media_publish')) { live = true; return o.publish ? o.publish(r, ++n) : json({ id: '999' }); }
    if (p.endsWith('/media') && r.method === 'POST') return json({ id: 'C1' });
    if (p.endsWith('/media')) return json({ data: [{ id: '999', caption: 'Hola\n\n#luna', timestamp: new Date().toISOString() }] });
    if (p.endsWith('/C1')) return json({ status_code: o.status?.() ?? (live ? 'PUBLISHED' : 'FINISHED') });
    if (p.endsWith('/999')) return json({ permalink: 'https://www.instagram.com/reel/x/' });
    return unexpected(r);
  };
}

test('Instagram: publica un reel, espera el procesado y declara que es IA', async () => {
  let polls = 0, live = false;
  const base = ig({ status: () => (++polls < 3 ? 'IN_PROGRESS' : live ? 'PUBLISHED' : 'FINISHED'), publish: () => { live = true; return json({ id: '999' }); } });
  network(base);
  const { id } = await publish('instagram', 'reel'); await drain();
  const t = await target(id);
  assert.equal(t.status, 'published'); assert.equal(t.external_id, '999'); assert.match(t.external_url, /instagram/);
  const c = calls.find((c) => c.method === 'POST' && c.url.pathname.endsWith('/media'))!.body;
  assert.equal(c.is_ai_generated, true); assert.equal(c.media_type, 'REELS'); assert.match(c.video_url, /^https:\/\/empire\.test\/m\//);
  assert.ok(calls.every((c) => !c.url.href.includes('TOKEN')), 'el token no viaja en la URL');
});

test('Instagram: si se pierde la respuesta al publicar, no publica dos veces', async () => {
  network(ig({ publish: () => dropped() }));
  const { id } = await publish('instagram', 'reel'); await drain();
  const t = await target(id);
  assert.equal(t.status, 'published'); assert.equal(t.external_id, '999');
  assert.equal(count('POST', '/media_publish'), 1); assert.equal(count('POST', '/media'), 1);
});

test('Instagram: cupo agotado espera en vez de fallar', async () => {
  network((r) => r.url.pathname.endsWith('/content_publishing_limit') ? json({ data: [{ quota_usage: 50, config: { quota_total: 50 } }] }) : unexpected(r));
  const { id } = await publish('instagram', 'reel'); await drain(8);
  assert.equal((await target(id)).status, 'publishing');
  assert.equal((await one('SELECT attempts FROM jobs')).attempts, 0);
});

test('Token rechazado: la cuenta pide reconexión y se avisa', async () => {
  network(() => json({ error: { code: 190, message: 'expired' } }, 400));
  const { id, acc } = await publish('instagram', 'reel'); await drain();
  assert.equal((await target(id)).status, 'failed');
  assert.equal((await one('SELECT status FROM social_accounts WHERE id=$1', [acc.id])).status, 'needs_reauth');
  assert.equal((await rows('SELECT 1 FROM notifications')).length, 2);
});

test('Fallos de red: reintenta con límite y permite reintentar a mano', async () => {
  network(() => json({ error: { code: 2, message: 'caído' } }, 500));
  const { id } = await publish('instagram', 'reel'); await drain();
  assert.equal((await target(id)).status, 'failed');
  assert.equal((await one('SELECT attempts FROM jobs')).attempts, 6);
  network(ig()); await schedule(id, new Date().toISOString()); await dispatchDue(); await drain();
  assert.equal((await target(id)).status, 'published');
});

// ---- Facebook
test('Facebook: si no se puede confirmar, no reintenta solo y pregunta', async () => {
  network((r) => r.method === 'POST' ? dropped() : r.url.pathname.endsWith('/feed') ? json({ data: [] }) : unexpected(r));
  const { id } = await publish('facebook', 'post', { none: true }); await drain();
  assert.equal((await target(id)).status, 'uncertain'); assert.equal(count('POST', '/feed'), 1);
  await assert.rejects(schedule(id, null), /en curso/);
  await resolveUncertain(id, true, 'https://facebook.com/x');
  assert.equal((await target(id)).status, 'published');
});

test('Facebook: recupera la publicación si salió aunque se cortara la respuesta', async () => {
  network((r) => r.method === 'POST' ? dropped() : json({ data: [{ id: '1_2', message: 'Hola\n\n#luna', created_time: new Date().toISOString(), permalink_url: 'https://facebook.com/1_2' }] }));
  const { id } = await publish('facebook', 'post', { none: true }); await drain();
  const t = await target(id); assert.equal(t.status, 'published'); assert.equal(t.external_id, '1_2');
});

test('Facebook: reel en tres fases', async () => {
  let polls = 0;
  network((r) => {
    if (r.url.host === 'rupload.facebook.com') return json({ success: true });
    if (r.body?.upload_phase === 'start') return json({ video_id: 'V1', upload_url: 'https://rupload.facebook.com/x' });
    if (r.body?.upload_phase === 'finish') return json({ success: true });
    if (r.url.searchParams.get('fields') === 'permalink_url') return json({ permalink_url: '/reel/V1' });
    return json({ status: { processing_phase: { status: polls++ ? 'complete' : 'in_progress' }, publishing_phase: { status: polls > 1 ? 'complete' : 'not_started' } } });
  });
  const { id } = await publish('facebook', 'reel'); await drain();
  const t = await target(id); assert.equal(t.status, 'published'); assert.equal(t.external_url, 'https://www.facebook.com/reel/V1');
});

// ---- YouTube
test('YouTube: reanuda la subida cortada sin crear otro vídeo', async () => {
  let puts = 0;
  network((r) => {
    if (r.url.pathname.startsWith('/upload/')) return json({}, 200, { location: 'https://up.test/s' });
    if (r.url.host === 'up.test') return r.headers.get('content-range')!.startsWith('bytes */') ? json({ id: 'YT1' }, 201) : (puts++, dropped());
    if (r.url.searchParams.get('part') === 'status') return json({ items: [{ status: { uploadStatus: 'processed', privacyStatus: 'private' } }] });
    return unexpected(r);
  });
  const { id } = await publish('youtube', 'short', { options: { privacy: 'public' } }); await drain();
  const t = await target(id);
  assert.equal(t.status, 'published'); assert.equal(t.external_id, 'YT1'); assert.equal(puts, 1);
  assert.equal(calls.filter((c) => c.url.pathname.startsWith('/upload/')).length, 1);
  assert.equal(calls[0]!.body.status.containsSyntheticMedia, true);
  assert.match((await one(`SELECT detail FROM target_events WHERE event='aviso'`)).detail, /private/, 'avisa si YouTube cambió la privacidad');
});

test('Renueva el token caducado y guarda el nuevo cifrado', async () => {
  network((r) => r.url.host === 'oauth2.googleapis.com' ? (assert.equal(r.body.refresh_token, 'R1'), json({ access_token: 'NUEVO', expires_in: 3600 }))
    : (assert.equal(r.headers.get('authorization'), 'Bearer NUEVO'), json({ error: { errors: [{ reason: 'invalidTitle' }], message: 'mal título' } }, 400)));
  const { id, acc } = await publish('youtube', 'short', { acc: { expiresIn: '-1 hour', refresh: 'R1' } }); await drain();
  assert.equal((await target(id)).error_code, 'invalidTitle');
  const s = await one('SELECT * FROM social_accounts WHERE id=$1', [acc.id]);
  assert.ok(!s.access_token_enc.includes('NUEVO')); assert.equal(decrypt(s.access_token_enc, `youtube:${s.external_id}:access`), 'NUEVO');
});

// ---- TikTok
test('TikTok: borrador espera a que la persona termine y luego guarda el id completo', async () => {
  let done = false;
  network((r) => {
    const p = r.url.pathname;
    if (p.endsWith('/inbox/video/init/')) return json({ data: { publish_id: 'P1', upload_url: 'https://up.tt/x' }, error: { code: 'ok' } });
    if (r.url.host === 'up.tt') return new Response(null, { status: 201 });
    if (p.endsWith('/status/fetch/')) return done ? new Response('{"data":{"status":"PUBLISH_COMPLETE","publicaly_available_post_id":[7412345678901234567]},"error":{"code":"ok"}}') : json({ data: { status: 'SEND_TO_USER_INBOX' }, error: { code: 'ok' } });
    return unexpected(r);
  });
  const { id } = await publish('tiktok', 'draft'); await drain(3);
  assert.equal((await target(id)).status, 'awaiting_user');
  assert.equal((await rows('SELECT 1 FROM notifications')).length, 1);
  done = true; await drain();
  const t = await target(id); assert.equal(t.status, 'published'); assert.equal(t.external_id, '7412345678901234567');
});

test('TikTok directo: exige privacidad y consentimiento', async () => {
  await assert.rejects(publish('tiktok', 'direct'), /quién puede ver.*música/);
});

test('TikTok: trozos dentro de los límites oficiales', () => {
  const MB = 1048576;
  for (const size of [1, 5 * MB, 64 * MB, 64 * MB + 1, 100 * MB + 7, 4000 * MB]) {
    const { chunk, count } = chunkPlan(size), last = size - chunk * (count - 1);
    assert.ok(count >= 1 && count <= 1000 && last > 0 && last <= 128 * MB && chunk <= 64 * MB);
    if (count > 1) assert.ok(chunk >= 5 * MB);
  }
});

// ---- Aprobación y calendario
test('La IA respeta el modo de aprobación, y TikTok directo siempre lo pide', async () => {
  for (const [mode, platform, format, expected] of [['manual', 'instagram', 'reel', 'pending_approval'], ['auto', 'instagram', 'reel', 'scheduled'], ['auto', 'tiktok', 'direct', 'pending_approval']] as const) {
    const a = await artist(mode), acc = await account(a.id, platform), v = await video(a.id);
    const p = await createPost({ artistId: a.id, assetIds: [v.id], targets: [{ accountId: acc.id, format, caption: 'x', scheduledAt: new Date(Date.now() + 1e6).toISOString() }] }, 'ai', 'propose');
    assert.equal((await target(p.targets[0]!)).status, expected);
  }
  assert.equal(await dispatchDue(), 0);
});

test('No publica a deshora si el sistema estuvo parado, ni lo cancelado', async () => {
  const { id } = await publish('instagram', 'reel');
  await db().query(`UPDATE post_targets SET status='scheduled', scheduled_at=now()-interval '5 hours'`); await db().query('DELETE FROM jobs');
  await dispatchDue();
  assert.equal((await target(id)).error_code, 'missed_window'); assert.equal((await rows('SELECT 1 FROM jobs')).length, 0);
  await schedule(id, null); await cancel(id); assert.equal(await dispatchDue(), 0);
});

test('Rechaza antes de programar un vídeo horizontal como reel, y la versión vertical sirve', async () => {
  const a = await artist(), acc = await account(a.id, 'instagram'), v = await video(a.id, '640x360');
  const post = (x: string) => createPost({ artistId: a.id, assetIds: [x], targets: [{ accountId: acc.id, format: 'reel', scheduledAt: new Date(Date.now() + 1e6).toISOString() }] }, 'user', 'schedule');
  await assert.rejects(post(v.id), /horizontal/);
  assert.equal((await rows('SELECT 1 FROM posts')).length, 0, 'no deja restos');
  const w = await makeVertical(v.id); assert.deepEqual([w.width, w.height], [1080, 1920]);
  await post(w.id);
});

test('No mezcla archivos ni cuentas de artistas distintos', async () => {
  const a = await artist(), b = await artist(), acc = await account(b.id, 'instagram'), v = await video(a.id);
  await assert.rejects(createPost({ artistId: a.id, assetIds: [v.id], targets: [{ accountId: acc.id, format: 'reel' }] }, 'user', 'draft'), /no pertenece/);
  await assert.rejects(createPost({ artistId: b.id, assetIds: [v.id], targets: [{ accountId: acc.id, format: 'reel' }] }, 'user', 'draft'), /no pertenece/);
});

// ---- Cola
test('Cola: dos workers nunca cogen el mismo trabajo y se recupera el de un worker caído', async () => {
  for (let i = 0; i < 20; i++) await enqueue('x', { i });
  const got = await Promise.all(Array.from({ length: 30 }, claim));
  const ids = got.filter(Boolean).map((j) => j!.id);
  assert.equal(ids.length, 20); assert.equal(new Set(ids).size, 20);
  assert.equal(await claim(), undefined);
  await db().query(`UPDATE jobs SET locked_until=now()-interval '1 second' WHERE id=$1`, [ids[0]]);
  assert.equal((await claim())!.id, ids[0]);
  await enqueue('y', {}, { dedupeKey: 'k' }); assert.equal(await enqueue('y', {}, { dedupeKey: 'k' }), false);
});

// ---- Analítica
test('Un dato que la red no da queda vacío, no en cero', async () => {
  network(ig()); const { id } = await publish('instagram', 'reel'); await drain();
  await db().query(`UPDATE post_targets SET published_at=now()-interval '2 hours' WHERE id=$1`, [id]);
  network((r) => r.url.pathname.endsWith('/insights') ? json({ data: [{ name: 'views', values: [{ value: 1200 }] }, { name: 'shares', values: [{ value: 0 }] }] }) : r.url.pathname.endsWith('/me') ? json({ followers_count: 10 }) : json({ like_count: 30, comments_count: 6 }));
  await enqueueMetrics(); await drain();
  const [p] = await postResults(null, 30);
  assert.equal(p.views, 1200); assert.equal(p.shares, 0); assert.equal(p.saves, null); assert.equal(p.engagement, 3);
  assert.equal((await one('SELECT followers FROM account_snapshots')).followers, 10);
});

test('Piezas básicas', () => {
  const c = encrypt('secreto', 'a'); assert.equal(decrypt(c, 'a'), 'secreto'); assert.throws(() => decrypt(c, 'b'));
  assert.equal(parseJson('{"id":7412345678901234567,"n":5}').id, '7412345678901234567');
  assert.equal(zonedTime('2026-03-28', 0, 18, 'Europe/Madrid').toISOString(), '2026-03-28T17:00:00.000Z');
  assert.equal(zonedTime('2026-03-28', 1, 18, 'Europe/Madrid').toISOString(), '2026-03-29T16:00:00.000Z', 'cambio de hora');
});
