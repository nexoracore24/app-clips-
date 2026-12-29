import { db, one, rows } from '../core/db.ts';
import { PlatformError, UserError } from '../core/errors.ts';
import { enqueue, type Handler } from '../core/queue.ts';
import { accessToken, markNeedsReauth } from './accounts.ts';
import { connector } from './registry.ts';

/** Cada hora el primer día, cada 6 h la primera semana y a diario hasta los 90 días. */
export async function enqueueMetrics() {
  const due = await rows(
    `SELECT t.id FROM post_targets t JOIN social_accounts s ON s.id=t.account_id
     WHERE t.status='published' AND t.external_id IS NOT NULL AND s.status='connected' AND t.published_at>now()-interval '90 days'
       AND (t.format<>'story' OR t.published_at>now()-interval '24 hours')
       AND coalesce(t.metrics_synced_at, t.published_at) < now() - CASE WHEN t.published_at>now()-interval '1 day' THEN interval '1 hour'
         WHEN t.published_at>now()-interval '7 days' THEN interval '6 hours' ELSE interval '1 day' END LIMIT 200`);
  for (const t of due) await enqueue('metrics', { targetId: t.id }, { dedupeKey: `metrics:${t.id}`, maxAttempts: 3 });
  const acc = await rows(`SELECT id FROM social_accounts s WHERE status='connected'
    AND NOT EXISTS(SELECT 1 FROM account_snapshots a WHERE a.account_id=s.id AND a.captured_at>now()-interval '12 hours')`);
  for (const a of acc) await enqueue('account_sync', { accountId: a.id }, { dedupeKey: `account:${a.id}`, maxAttempts: 3 });
}

async function guardAuth<T>(accountId: string, fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) {
    if (e instanceof PlatformError && e.kind === 'auth') await markNeedsReauth(accountId, e.message);
    throw e;
  }
}

export const metricsHandler: Handler = {
  async run(job) {
    const t = await one(`SELECT t.*, s.platform, s.external_id AS acc FROM post_targets t JOIN social_accounts s ON s.id=t.account_id WHERE t.id=$1`, [job.payload.targetId]);
    if (!t?.external_id || t.status !== 'published') return;
    // Se marca antes de llamar: si la red falla, se espera al siguiente turno en vez de insistir sin parar.
    await db().query('UPDATE post_targets SET metrics_synced_at=now() WHERE id=$1', [t.id]);
    const { token } = await accessToken(t.account_id);
    const m = await guardAuth(t.account_id, () => connector(t.platform).metrics(token, t.acc, t.external_id, t.format));
    await db().query(`INSERT INTO metric_snapshots(target_id,views,reach,likes,comments,shares,saves,avg_watch_ms,retention_pct,raw) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [t.id, m.views, m.reach, m.likes, m.comments, m.shares, m.saves, m.avgWatchMs === null ? null : Math.round(m.avgWatchMs), m.retentionPct, JSON.stringify(m.raw ?? null)]);
  },
};

/** También mantiene viva la conexión: accessToken renueva el token si se acerca su caducidad. */
async function syncAccount(id: string) {
  const { token, account } = await accessToken(id);
  const f = await guardAuth(id, () => connector(account.platform).followers(token, account.external_id));
  await db().query('INSERT INTO account_snapshots(account_id,followers,raw) VALUES($1,$2,$3)', [id, f.followers, JSON.stringify(f.raw ?? null)]);
  return f.followers;
}
export const accountSyncHandler: Handler = { async run(job) { await syncAccount(job.payload.accountId); } };
/** Comprueba de verdad la conexión preguntando a la red, sin publicar nada. */
export async function checkAccount(id: string) { return { ok: true, followers: await syncAccount(id) }; }

/** Todos los artistas y sus redes de un vistazo. */
export const overview = () => rows(`SELECT a.id, a.name, a.origin, a.approval_mode, coalesce(u.enabled,false) AS autopilot,
    coalesce((SELECT json_agg(json_build_object('id',s.id,'platform',s.platform,'username',s.username,'status',s.status,'followers',(SELECT followers FROM account_snapshots WHERE account_id=s.id ORDER BY captured_at DESC LIMIT 1),
      'change',(SELECT followers FROM account_snapshots WHERE account_id=s.id ORDER BY captured_at DESC LIMIT 1)-(SELECT followers FROM account_snapshots WHERE account_id=s.id AND captured_at<now()-interval '7 days' ORDER BY captured_at DESC LIMIT 1)) ORDER BY s.platform) FROM social_accounts s WHERE s.artist_id=a.id AND s.status<>'disconnected'),'[]') AS accounts,
    count(t.id) FILTER (WHERE t.status='pending_approval')::int AS pending, count(t.id) FILTER (WHERE t.status='scheduled')::int AS scheduled, count(t.id) FILTER (WHERE t.status IN ('failed','uncertain'))::int AS problems,
    count(t.id) FILTER (WHERE t.status='published' AND t.published_at>now()-interval '7 days')::int AS published_7d, min(t.scheduled_at) FILTER (WHERE t.status='scheduled') AS next_at,
    (SELECT sum(m.views)::bigint FROM post_targets x JOIN posts y ON y.id=x.post_id JOIN LATERAL (SELECT views FROM metric_snapshots WHERE target_id=x.id ORDER BY captured_at DESC LIMIT 1) m ON true WHERE y.artist_id=a.id AND x.published_at>now()-interval '30 days') AS views_30d
  FROM artists a LEFT JOIN autopilots u ON u.artist_id=a.id LEFT JOIN posts p ON p.artist_id=a.id LEFT JOIN post_targets t ON t.post_id=p.id WHERE a.status='active' GROUP BY a.id, u.enabled ORDER BY a.name`);

const LATEST = `
  SELECT t.id, t.format, t.title, t.caption, t.published_at, t.external_url, s.platform, s.username, p.artist_id, a.name AS artist, a.timezone,
    p.song_id, so.title AS song, p.campaign_id, c.name AS campaign, m.captured_at, m.views, m.reach, m.likes, m.comments, m.shares, m.saves, m.avg_watch_ms, m.retention_pct,
    CASE WHEN m.views>0 THEN round(100.0*(coalesce(m.likes,0)+coalesce(m.comments,0)+coalesce(m.shares,0)+coalesce(m.saves,0))/m.views,2)::float END AS engagement
  FROM post_targets t JOIN posts p ON p.id=t.post_id JOIN social_accounts s ON s.id=t.account_id JOIN artists a ON a.id=p.artist_id
  LEFT JOIN songs so ON so.id=p.song_id LEFT JOIN campaigns c ON c.id=p.campaign_id
  LEFT JOIN LATERAL (SELECT * FROM metric_snapshots WHERE target_id=t.id ORDER BY captured_at DESC LIMIT 1) m ON true
  WHERE t.status='published' AND ($1::uuid IS NULL OR p.artist_id=$1) AND t.published_at>now()-make_interval(days=>$2)`;

export const postResults = (artistId: string | null, days: number) =>
  rows(`SELECT * FROM (${LATEST}) x ORDER BY views DESC NULLS LAST, published_at DESC LIMIT 200`, [artistId, days]);

const GROUPS: Record<string, string> = {
  artist: 'artist', song: `coalesce(song,'(sin canción)')`, campaign: `coalesce(campaign,'(sin campaña)')`, platform: 'platform', format: `platform||' · '||format`,
  hour: `to_char(published_at AT TIME ZONE timezone,'HH24')||':00'`,
};
export async function compare(by: string, artistId: string | null, days: number) {
  const g = Object.hasOwn(GROUPS, by) ? GROUPS[by] : GROUPS.artist;
  return rows(`SELECT ${g} AS name, count(*)::int AS posts, count(views)::int AS with_views, sum(views)::bigint AS views, round(avg(views))::bigint AS avg_views,
      round(avg(engagement)::numeric,2)::float AS engagement, round(avg(retention_pct)::numeric,1)::float AS retention, sum(likes)::bigint AS likes, sum(comments)::bigint AS comments, sum(shares)::bigint AS shares
    FROM (${LATEST}) x GROUP BY 1 ORDER BY avg_views DESC NULLS LAST`, [artistId, days]);
}

/** Todo lo que ha dado una campaña: lo publicado, lo pendiente y los resultados. */
export async function campaignReport(id: string) {
  const campaign = await one('SELECT c.*, a.name AS artist FROM campaigns c JOIN artists a ON a.id=c.artist_id WHERE c.id=$1', [id]); if (!campaign) throw new UserError('Campaña no encontrada', 404);
  const posts = await rows(`SELECT * FROM (${LATEST}) x WHERE campaign_id=$3 ORDER BY views DESC NULLS LAST, published_at DESC`, [campaign.artist_id, 3650, id]), seen = posts.filter((p) => p.views !== null);
  const add = (list: any[], k: string) => { const v = list.map((p) => p[k]).filter((x) => x !== null); return v.length ? v.reduce((a, b) => a + b, 0) : null; };
  const sum = (list: any[]) => ({ posts: list.length, views: add(list, 'views'), likes: add(list, 'likes'), comments: add(list, 'comments'), shares: add(list, 'shares'), saves: add(list, 'saves') });
  return { campaign, total: { ...sum(posts), with_views: seen.length }, platforms: Object.entries(Object.groupBy(posts, (p) => p.platform)).map(([platform, l]) => ({ platform, ...sum(l!) })), status: await rows(`SELECT t.status, count(*)::int AS n FROM post_targets t JOIN posts p ON p.id=t.post_id WHERE p.campaign_id=$1 GROUP BY 1`, [id]), posts };
}

export const followerHistory = (artistId: string | null, days: number) => rows(
  `SELECT DISTINCT ON (s.id, date_trunc('day',x.captured_at)) s.id AS account_id, s.platform, s.username, date_trunc('day',x.captured_at) AS day, x.followers
   FROM account_snapshots x JOIN social_accounts s ON s.id=x.account_id
   WHERE ($1::uuid IS NULL OR s.artist_id=$1) AND x.captured_at>now()-make_interval(days=>$2) AND x.followers IS NOT NULL
   ORDER BY s.id, date_trunc('day',x.captured_at), x.captured_at DESC`, [artistId, days]);

export const MIN_POSTS_FOR_INSIGHTS = 5;

/** Mejores horas según resultados propios; null si aún no hay datos suficientes. */
export async function bestHours(artistId: string): Promise<number[] | null> {
  const r = (await compare('hour', artistId, 90)).filter((x) => x.with_views > 0);
  if (r.reduce((n, x) => n + x.with_views, 0) < MIN_POSTS_FOR_INSIGHTS) return null;
  return r.slice(0, 3).map((x) => Number(x.name.slice(0, 2)));
}
