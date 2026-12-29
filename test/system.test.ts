import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { account, artist, json, network, tmp, unexpected } from './helpers.ts';
const { closeDb, db, one, rows } = await import('../src/core/db.ts');
const { transport } = await import('../src/core/http.ts');
const { beat, health, watch } = await import('../src/core/monitor.ts');
const { checkAccount, overview } = await import('../src/social/analytics.ts');
const { buildServer } = await import('../src/api/server.ts');

const app = await buildServer();
after(async () => { await app.close(); await closeDb(); });
beforeEach(async () => { await db().query('TRUNCATE artists, jobs, notifications, heartbeats CASCADE'); network(unexpected); delete process.env.BACKUP_DIR; delete process.env.ALERT_URL; });

test('Comprobar conexión pregunta a la red de verdad y, si el permiso murió, pide reconectar', async () => {
  const a = await artist(), acc = await account(a.id, 'instagram'); await artist();
  network(() => json({ followers_count: 321 }));
  assert.deepEqual(await checkAccount(acc.id), { ok: true, followers: 321 });
  const [x, other] = (await overview()).sort((p, q) => q.accounts.length - p.accounts.length);
  assert.equal(x!.accounts[0].followers, 321); assert.equal(x!.accounts[0].change, null, 'sin datos de hace 7 días no se inventa la diferencia'); assert.equal(x!.views_30d, null); assert.deepEqual(other!.accounts, []);
  network(() => json({ error: { code: 190, message: 'expired' } }, 400));
  await assert.rejects(checkAccount(acc.id));
  assert.equal((await one('SELECT status FROM social_accounts WHERE id=$1', [acc.id])).status, 'needs_reauth');
});

test('Vigilancia: detecta el proceso parado y la copia vieja, avisa una vez al día y no enseña cifras sin sesión', async () => {
  assert.deepEqual((await health()).problems, ['worker']);
  await beat(); assert.equal((await health()).ok, true);
  const dir = path.join(tmp, 'copias'); fs.mkdirSync(dir, { recursive: true }); process.env.BACKUP_DIR = dir;
  assert.deepEqual((await health()).problems, ['backup']);
  const sent: string[] = []; process.env.ALERT_URL = 'https://avisos.test/x'; transport.fetch = async (_u, i = {}) => { sent.push(String(i.body)); return new Response(''); };
  await watch(); await watch(); assert.equal(sent.length, 1); assert.match(sent[0]!, /copia de seguridad/); assert.equal((await rows('SELECT 1 FROM notifications')).length, 1);
  const r = await app.inject('/api/health?full=1'); assert.equal(r.statusCode, 503); assert.deepEqual(r.json(), { ok: false, problems: ['backup'] });
  assert.equal((await app.inject('/api/health')).statusCode, 200); assert.equal((await app.inject('/api/system')).statusCode, 401);
  fs.writeFileSync(path.join(dir, 'ultima-copia'), new Date().toISOString()); assert.equal((await health()).ok, true);
});
