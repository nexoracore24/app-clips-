import { randomBytes } from 'node:crypto';
import { config } from '../core/config.ts';
import { decrypt, encrypt } from '../core/crypto.ts';
import { db, one, rows, tx } from '../core/db.ts';
import { PlatformError, UserError } from '../core/errors.ts';
import { notify } from '../core/notify.ts';
import { connector } from './registry.ts';
import type { ConnectedProfile, Tokens } from './types.ts';

export const redirectUri = (platform: string) => `${config.publicUrl}/oauth/${platform}/callback`;
/** Si cambió ENCRYPTION_KEY los tokens guardados no se pueden leer: hay que reconectar, no reintentar. */
function open(token: string, context: string): string {
  try { return decrypt(token, context); } catch { throw new PlatformError('auth', 'unreadable_token', 'No se puede leer la conexión guardada', { hint: 'Vuelve a conectar la cuenta.' }); }
}
const aad = (platform: string, externalId: string, field: string) => `${platform}:${externalId}:${field}`;

export async function beginConnect(platform: string, artistId: string): Promise<string> {
  const k = connector(platform);
  if (!k.configured()) throw new UserError(`Falta configurar ${k.label}: define ${k.env.join(' y ')}.`, 409);
  const state = randomBytes(24).toString('base64url');
  await db().query(`DELETE FROM oauth_states WHERE expires_at < now()`);
  await db().query(`INSERT INTO oauth_states(state,platform,artist_id,expires_at) VALUES($1,$2,$3,now()+interval '15 minutes')`, [state, platform, artistId]);
  return k.authUrl(state, redirectUri(platform));
}

/** Devuelve null si quedó conectada, o el `state` si hay varias páginas o canales entre los que elegir. */
export async function finishConnect(platform: string, state: string, code: string): Promise<string | null> {
  const st = await one(`SELECT * FROM oauth_states WHERE state=$1 AND platform=$2 AND expires_at>now() AND candidates_enc IS NULL`, [state, platform]);
  if (!st) throw new UserError('El enlace de conexión ha caducado. Vuelve a intentarlo.');
  const profiles = await connector(platform).exchange(code, redirectUri(platform));
  if (!profiles.length) throw new UserError(platform === 'facebook' ? 'Esa cuenta no tiene páginas de Facebook autorizadas.' : 'No se encontró ningún canal o cuenta.');
  if (profiles.length === 1) {
    await saveProfile(platform, st.artist_id, profiles[0]!);
    await db().query('DELETE FROM oauth_states WHERE state=$1', [state]);
    return null;
  }
  await db().query('UPDATE oauth_states SET candidates_enc=$2 WHERE state=$1', [state, encrypt(JSON.stringify(profiles), `oauth:${state}`)]);
  return state;
}

export async function candidates(state: string): Promise<{ platform: string; artist_id: string; profiles: ConnectedProfile[] }> {
  const st = await one(`SELECT * FROM oauth_states WHERE state=$1 AND expires_at>now() AND candidates_enc IS NOT NULL`, [state]);
  if (!st) throw new UserError('La selección ha caducado. Vuelve a conectar.', 404);
  return { ...st, profiles: JSON.parse(decrypt(st.candidates_enc, `oauth:${state}`)) as ConnectedProfile[] };
}

export async function chooseCandidate(state: string, externalId: string) {
  const st = await candidates(state);
  const p = st.profiles.find((x) => x.externalId === externalId);
  if (!p) throw new UserError('Opción no válida');
  await saveProfile(st.platform, st.artist_id, p);
  await db().query('DELETE FROM oauth_states WHERE state=$1', [state]);
}

async function saveProfile(platform: string, artistId: string, p: ConnectedProfile) {
  const owner = await one(`SELECT s.artist_id, a.name FROM social_accounts s JOIN artists a ON a.id=s.artist_id WHERE platform=$1 AND external_id=$2 AND s.status<>'disconnected'`, [platform, p.externalId]);
  if (owner && owner.artist_id !== artistId) throw new UserError(`Esa cuenta ya está conectada al artista «${owner.name}». Desconéctala allí primero.`, 409);
  const t = p.tokens, date = (d: Date | string | undefined) => (d ? new Date(d) : null);
  await db().query(
    `INSERT INTO social_accounts(artist_id,platform,external_id,username,access_token_enc,refresh_token_enc,access_expires_at,refresh_expires_at,scopes)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (platform,external_id) DO UPDATE SET artist_id=$1, username=$4, access_token_enc=$5, refresh_token_enc=coalesce($6,social_accounts.refresh_token_enc),
       access_expires_at=$7, refresh_expires_at=$8, scopes=$9, status='connected', status_detail=NULL, updated_at=now()`,
    [artistId, platform, p.externalId, p.username, encrypt(t.accessToken, aad(platform, p.externalId, 'access')),
      t.refreshToken ? encrypt(t.refreshToken, aad(platform, p.externalId, 'refresh')) : null, date(t.accessExpiresAt), date(t.refreshExpiresAt), t.scopes]);
}

/** Token listo para usar. Lo renueva si está cerca de caducar, con bloqueo para que dos workers no gasten el mismo refresh token. */
export async function accessToken(accountId: string): Promise<{ token: string; account: any }> {
  try {
    return await tx(async (c) => {
      const a = await one('SELECT * FROM social_accounts WHERE id=$1 FOR UPDATE', [accountId], c);
      if (!a || a.status !== 'connected' || !a.access_token_enc)
        throw new PlatformError('auth', 'not_connected', 'La cuenta no está conectada', { hint: 'Vuelve a conectar la cuenta.' });
      const k = connector(a.platform);
      let token = open(a.access_token_enc, aad(a.platform, a.external_id, 'access'));
      const left = a.access_expires_at ? a.access_expires_at.getTime() - Date.now() : Infinity;
      if (left > k.refreshBeforeMs) return { token, account: a };
      let t: Tokens | null = null;
      try {
        t = await k.refresh({ accessToken: token, refreshToken: a.refresh_token_enc ? open(a.refresh_token_enc, aad(a.platform, a.external_id, 'refresh')) : undefined });
      } catch (e) {
        if (left > 120_000 && e instanceof PlatformError && e.kind !== 'auth') return { token, account: a }; // aún sirve; se renovará luego
        throw e;
      }
      if (!t) {
        if (left <= 0) throw new PlatformError('auth', 'expired', 'La conexión ha caducado', { hint: 'Vuelve a conectar la cuenta.' });
        return { token, account: a };
      }
      token = t.accessToken;
      await c.query(
        `UPDATE social_accounts SET access_token_enc=$2, refresh_token_enc=coalesce($3,refresh_token_enc), access_expires_at=$4, refresh_expires_at=coalesce($5,refresh_expires_at), updated_at=now() WHERE id=$1`,
        [a.id, encrypt(token, aad(a.platform, a.external_id, 'access')), t.refreshToken ? encrypt(t.refreshToken, aad(a.platform, a.external_id, 'refresh')) : null, t.accessExpiresAt ?? null, t.refreshExpiresAt ?? null]);
      return { token, account: a };
    });
  } catch (e) {
    if (e instanceof PlatformError && e.kind === 'auth') await markNeedsReauth(accountId, e.message);
    throw e;
  }
}

export async function markNeedsReauth(accountId: string, detail: string) {
  const a = await one(`UPDATE social_accounts SET status='needs_reauth', status_detail=$2, updated_at=now() WHERE id=$1 AND status='connected' RETURNING platform, username`, [accountId, detail]);
  if (a) await notify('error', `Hay que reconectar ${connector(a.platform).label} · ${a.username}`, detail, { accountId });
}

/** Borra los tokens y cancela lo programado; conserva el historial y las estadísticas. */
export async function disconnect(accountId: string) {
  await tx(async (c) => {
    await c.query(`UPDATE social_accounts SET status='disconnected', access_token_enc=NULL, refresh_token_enc=NULL, updated_at=now() WHERE id=$1`, [accountId]);
    await c.query(`UPDATE post_targets SET status='canceled', updated_at=now() WHERE account_id=$1 AND status IN ('draft','scheduled','pending_approval')`, [accountId]);
  });
}

export const listAccounts = (artistId?: string) => rows(
  `SELECT s.id, s.artist_id, a.name AS artist, s.platform, s.username, s.status, s.status_detail, s.access_expires_at,
     f.followers, f.captured_at AS followers_at,
     (SELECT count(*) FROM post_targets t WHERE t.account_id=s.id AND t.published_at>now()-interval '24 hours')::int AS published_24h
   FROM social_accounts s JOIN artists a ON a.id=s.artist_id
   LEFT JOIN LATERAL (SELECT followers, captured_at FROM account_snapshots WHERE account_id=s.id ORDER BY captured_at DESC LIMIT 1) f ON true
   WHERE s.status<>'disconnected' AND ($1::uuid IS NULL OR s.artist_id=$1) ORDER BY a.name, s.platform`, [artistId ?? null]);
