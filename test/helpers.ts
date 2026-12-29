import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'empire-'));
Object.assign(process.env, {
  DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/empire_test',
  APP_PASSWORD: 'secreta', ENCRYPTION_KEY: randomBytes(32).toString('base64'), PUBLIC_URL: 'https://empire.test', MEDIA_DIR: path.join(tmp, 'media'),
  INSTAGRAM_APP_ID: 'ig', INSTAGRAM_APP_SECRET: 's', META_APP_ID: 'fb', META_APP_SECRET: 's', TIKTOK_CLIENT_KEY: 'tt', TIKTOK_CLIENT_SECRET: 's', GOOGLE_CLIENT_ID: 'yt', GOOGLE_CLIENT_SECRET: 's',
});
if (!/test/.test(new URL(process.env.DATABASE_URL!).pathname)) throw new Error('Las pruebas borran datos: usa una base cuyo nombre contenga «test»');

const { db, migrate, one } = await import('../src/core/db.ts');
const { transport } = await import('../src/core/http.ts');
const { claim, execute } = await import('../src/core/queue.ts');
const { handlers } = await import('../src/core/loop.ts');
const { encrypt } = await import('../src/core/crypto.ts');
const { ingest } = await import('../src/core/media.ts');

await db().query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
await migrate();

export interface Req { method: string; url: URL; headers: Headers; body: any; size: number }
export type Route = (r: Req) => Response | Promise<Response>;
export const json = (b: unknown, status = 200, headers: Record<string, string> = {}) => new Response(status === 308 ? null : JSON.stringify(b), { status, headers });
export let calls: Req[] = [];

/** Sustituye internet por un servidor de mentira. Lo que no esté previsto hace fallar la prueba. */
export function network(route: Route) {
  calls = [];
  transport.fetch = async (url, init = {}) => {
    const b = init.body as any;
    const r: Req = { method: init.method ?? 'GET', url: new URL(url), headers: new Headers(init.headers), size: b instanceof Blob ? b.size : 0,
      body: typeof b === 'string' ? JSON.parse(b) : b instanceof URLSearchParams ? Object.fromEntries(b) : b };
    calls.push(r);
    return route(r);
  };
}
export const unexpected = (r: Req): never => { throw new Error(`Llamada no prevista: ${r.method} ${r.url.href}`); };
export const dropped = (): never => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }); };

export async function artist(mode = 'manual') { return one(`INSERT INTO artists(origin,name,approval_mode) VALUES('manual','Luna',$1) RETURNING *`, [mode]); }
let n = 0;
export async function account(artistId: string, platform: string, o: { expiresIn?: string; refresh?: string } = {}) {
  const ext = `ext${++n}`;
  return one(`INSERT INTO social_accounts(artist_id,platform,external_id,username,access_token_enc,refresh_token_enc,access_expires_at) VALUES($1,$2,$3,'luna',$4,$5,now()+$6::interval) RETURNING *`,
    [artistId, platform, ext, encrypt('TOKEN', `${platform}:${ext}:access`), o.refresh ? encrypt(o.refresh, `${platform}:${ext}:refresh`) : null, o.expiresIn ?? '50 days']);
}
const files: Record<string, string> = {};
export function sample(size = '360x640', sec = 4) {
  return files[size + sec] ??= (() => { const f = path.join(tmp, `${size}-${sec}.mp4`); execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc=s=${size}:d=${sec}:r=10`, '-f', 'lavfi', '-i', `sine=d=${sec}`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', f]); return f; })();
}
export const video = (artistId: string, size?: string) => ingest(fs.createReadStream(sample(size)), { artistId, title: 'clip', aiGenerated: true });
export async function photo(artistId: string) {
  const f = path.join(tmp, 'foto.png'); if (!fs.existsSync(f)) execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=600x600', '-frames:v', '1', f]);
  return ingest(fs.createReadStream(f), { artistId, title: 'foto', aiGenerated: true });
}
/** Ejecuta la cola adelantando las esperas, hasta vaciarla o llegar a `max` pasos. */
export async function drain(max = 60) {
  for (let i = 0; i < max; i++) {
    await db().query(`UPDATE jobs SET run_at=now() WHERE status='queued'`);
    const j = await claim(); if (!j) return;
    await execute(j, handlers);
  }
}
export const target = (id: string) => one('SELECT * FROM post_targets WHERE id=$1', [id]);
