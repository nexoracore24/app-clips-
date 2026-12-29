import { createCipheriv, createDecipheriv, createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { config } from './config.ts';
import { db, one, rows } from './db.ts';
import { PlatformError, UserError } from './errors.ts';
import { transport } from './http.ts';
import type { Handler } from './queue.ts';

// Segunda copia, fuera del servidor, en cualquier almacén compatible con S3 (Backblaze B2, Cloudflare R2, Hetzner…).
// Todo sale cifrado con BACKUP_PASSPHRASE, en el formato de «openssl enc -aes-256-cbc -pbkdf2 -iter 200000».

const E = (n: string) => process.env[n] ?? '';
export const offsiteConfigured = () => ['S3_ENDPOINT', 'S3_BUCKET', 'S3_KEY_ID', 'S3_SECRET'].every((n) => E(n));
const sha = (x: string) => createHash('sha256').update(x).digest('hex'), mac = (k: string | Buffer, x: string) => createHmac('sha256', k).update(x).digest();
/** Los almacenes compatibles llevan la región en el nombre del servidor. */
export const regionOf = (host: string) => /^s3[.-]([a-z0-9-]+)\./.exec(host)?.[1] ?? (/^([a-z0-9-]+)\.your-objectstorage\.com$/.exec(host)?.[1] || (host.endsWith('r2.cloudflarestorage.com') ? 'auto' : 'us-east-1'));

/** Firma AWS versión 4. */
export function signV4(o: { method: string; url: URL; headers?: Record<string, string>; payload: string; keyId: string; secret: string; region: string; now: Date }) {
  const at = o.now.toISOString().replace(/[-:]|\.\d{3}/g, ''), day = at.slice(0, 8), h: Record<string, string> = { ...o.headers, host: o.url.host, 'x-amz-content-sha256': o.payload, 'x-amz-date': at };
  const names = Object.keys(h).map((k) => k.toLowerCase()).sort(), low = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v.trim()])), enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const query = [...o.url.searchParams].map(([k, v]) => [enc(k), enc(v)] as const).sort(([a], [b]) => a < b ? -1 : 1).map((x) => x.join('=')).join('&');
  const canonical = [o.method, o.url.pathname, query, ...names.map((n) => `${n}:${low[n]}`), '', names.join(';'), o.payload].join('\n'), scope = `${day}/${o.region}/s3/aws4_request`;
  const key = [o.region, 's3', 'aws4_request'].reduce<Buffer>((k, x) => mac(k, x), mac(`AWS4${o.secret}`, day)), signature = createHmac('sha256', key).update(['AWS4-HMAC-SHA256', at, scope, sha(canonical)].join('\n')).digest('hex');
  const { host, ...rest } = low; return { ...rest, authorization: `AWS4-HMAC-SHA256 Credential=${o.keyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}` } as Record<string, string>;
}
async function s3(method: string, name: string, o: { query?: Record<string, string>; body?: Blob } = {}) {
  const base = new URL(E('S3_ENDPOINT').includes('://') ? E('S3_ENDPOINT') : `https://${E('S3_ENDPOINT')}`); if (base.protocol !== 'https:') throw new UserError('La dirección del almacén tiene que ser https.');
  const url = new URL(`/${E('S3_BUCKET')}/${name.split('/').map(encodeURIComponent).join('/')}`, base); for (const [k, v] of Object.entries(o.query ?? {})) url.searchParams.set(k, v);
  const headers = signV4({ method, url, payload: 'UNSIGNED-PAYLOAD', keyId: E('S3_KEY_ID'), secret: E('S3_SECRET'), region: regionOf(base.host), now: new Date() });
  try { const r = await transport.fetch(url.href, { method, headers, body: o.body, signal: AbortSignal.timeout(60 * 60_000) }); return { status: r.status, ok: r.ok, body: Buffer.from(await r.arrayBuffer()) }; }
  catch (e: any) { throw new PlatformError('transient', 'network', `No hubo respuesta del almacén de copias: ${e.cause?.code ?? e.name}`); }
}
const fail = (r: { status: number }) => new PlatformError(r.status === 401 || r.status === 403 ? 'permanent' : 'transient', 'offsite', `El almacén de copias respondió ${r.status}`, { hint: 'Revisa sus datos en Conexiones.' });

/** Sube un archivo diminuto y lo vuelve a leer: prueba permiso de escritura y de lectura. */
export async function checkOffsite(): Promise<'ok' | 'bad' | 'unknown'> {
  const put = await s3('PUT', 'empire/prueba.txt', { body: new Blob(['ok']) }); if ([400, 401, 403, 404].includes(put.status)) return 'bad'; if (!put.ok) return 'unknown';
  const got = await s3('GET', 'empire/prueba.txt'); return got.ok && got.body.toString() === 'ok' ? 'ok' : 'bad';
}
const pass = () => E('BACKUP_PASSPHRASE') || (() => { throw new PlatformError('permanent', 'no_passphrase', 'Falta BACKUP_PASSPHRASE en el servidor: sin ella la copia externa no se cifra y no se envía.'); })();
const keyIv = (salt: Buffer) => { const k = pbkdf2Sync(pass(), salt, 200_000, 48, 'sha256'); return [k.subarray(0, 32), k.subarray(32)] as const; };
export async function seal(from: string, to: string) { const salt = randomBytes(8), [k, iv] = keyIv(salt), out = fs.createWriteStream(to); out.write(Buffer.concat([Buffer.from('Salted__'), salt])); await pipeline(fs.createReadStream(from), createCipheriv('aes-256-cbc', k, iv), out); }
export async function unseal(data: Buffer, to: string) { if (data.subarray(0, 8).toString() !== 'Salted__') throw new Error('No es una copia cifrada'); const [k, iv] = keyIv(data.subarray(8, 16)); await pipeline(Readable.from([data.subarray(16)]), createDecipheriv('aes-256-cbc', k, iv), fs.createWriteStream(to)); }

const DB = 'empire/db/', MEDIA = 'empire/media/';
/** Lo que falta por subir: la última copia de la base, ya cifrada por la copia nocturna, y los archivos nuevos. */
async function pending() {
  const dir = path.join(config.backupDir!, 'db'), done = new Set((await rows('SELECT name FROM offsite_files')).map((r) => r.name)), last = (await fsp.readdir(dir).catch(() => [])).filter((f) => /^empire-.*\.dump\.enc$/.test(f)).sort().at(-1);
  const out: { name: string; file: string; sealed: boolean }[] = last && !done.has(DB + last) ? [{ name: DB + last, file: path.join(dir, last), sealed: true }] : [];
  const media = path.join(config.backupDir!, 'media');
  for (const f of await fsp.readdir(media).catch(() => [])) if (!f.startsWith('.') && !done.has(`${MEDIA + f}.enc`)) out.push({ name: `${MEDIA + f}.enc`, file: path.join(media, f), sealed: false });
  return out;
}
export const offsiteLast = async (): Promise<Date | null> => (await one(`SELECT max(uploaded_at) AS at FROM offsite_files WHERE name LIKE 'empire/db/%'`)).at;
export const offsiteHandler: Handler = {
  async run() {
    if (!offsiteConfigured() || !config.backupDir) return; const until = Date.now() + 10 * 60_000;
    for (const p of await pending()) {
      const tmp = path.join(config.mediaDir, `.copia-${randomBytes(6).toString('hex')}`);
      try {
        if (!p.sealed) await seal(p.file, tmp); const body = await fs.openAsBlob(p.sealed ? p.file : tmp), r = await s3('PUT', p.name, { body }); if (!r.ok) throw fail(r);
        await db().query('INSERT INTO offsite_files(name,bytes) VALUES($1,$2) ON CONFLICT (name) DO UPDATE SET bytes=$2, uploaded_at=now()', [p.name, body.size]);
      } finally { await fsp.rm(tmp, { force: true }); }
      if (Date.now() > until) return { waitMs: 1000 }; // muchos archivos: sigue en otra vuelta y deja pasar a los demás
    }
  },
};
/** En un servidor nuevo: baja la última base y todos los archivos a la carpeta de copias, para que «restore» los use. */
export async function fetchOffsite(dir: string) {
  if (!offsiteConfigured()) throw new Error('Faltan S3_ENDPOINT, S3_BUCKET, S3_KEY_ID y S3_SECRET');
  const list = async (prefix: string) => { const names: string[] = []; let token = ''; do { const r = await s3('GET', '', { query: { 'list-type': '2', prefix, ...(token ? { 'continuation-token': token } : {}) } }); if (!r.ok) throw fail(r); const x = r.body.toString(); names.push(...[...x.matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1]!)); token = /<NextContinuationToken>([^<]+)</.exec(x)?.[1]?.replaceAll('&amp;', '&') ?? ''; } while (token); return names; };
  const get = async (n: string) => { const r = await s3('GET', n); if (!r.ok) throw fail(r); return r.body; };
  await fsp.mkdir(path.join(dir, 'db'), { recursive: true }); await fsp.mkdir(path.join(dir, 'media'), { recursive: true });
  const last = (await list(DB)).sort().at(-1); if (!last) throw new Error('No hay ninguna copia de la base en el almacén'); await fsp.writeFile(path.join(dir, 'db', path.basename(last)), await get(last)); let n = 0;
  for (const f of await list(MEDIA)) { const to = path.join(dir, 'media', path.basename(f, '.enc')); if (fs.existsSync(to)) continue; await unseal(await get(f), `${to}.tmp`); await fsp.rename(`${to}.tmp`, to); n++; }
  return { db: path.basename(last), files: n };
}
