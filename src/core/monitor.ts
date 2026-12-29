import fsp from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.ts';
import { db, one, rows } from './db.ts';
import { offsiteConfigured, offsiteLast } from './offsite.ts';
import { notify } from './notify.ts';

/** El proceso que trabaja en segundo plano deja aquí señal de vida. */
export const beat = () => db().query(`INSERT INTO heartbeats(name) VALUES('worker') ON CONFLICT (name) DO UPDATE SET at=now()`);

const PROBLEMS: Record<string, string> = {
  worker: 'El proceso que publica y monta vídeos no responde. Reinicia el servidor.', disk: 'Queda menos del 10 % de disco. Borra vídeos que no uses o amplíalo.',
  queue: 'Hay publicaciones con más de 15 minutos de retraso.', backup: 'Hace más de 36 horas que no hay una copia de seguridad buena.', offsite: 'Hace más de 48 horas que la copia no sale del servidor.',
};
export async function health() {
  const [beatAt, queue, late, jobs, spent, database] = await Promise.all([one(`SELECT at, at>now()-interval '3 minutes' AS alive FROM heartbeats WHERE name='worker'`),
    one(`SELECT count(*) FILTER (WHERE status='queued')::int AS queued, count(*) FILTER (WHERE status='running')::int AS running, count(*) FILTER (WHERE status='dead' AND updated_at>now()-interval '24 hours')::int AS dead_24h FROM jobs`),
    one(`SELECT count(*)::int AS n FROM post_targets WHERE status='scheduled' AND scheduled_at<now()-interval '15 minutes'`),
    rows(`SELECT type, count(*)::int AS n, round(avg(extract(epoch FROM updated_at-created_at)))::int AS avg_seconds FROM jobs WHERE status='done' AND updated_at>now()-interval '7 days' GROUP BY 1 ORDER BY 2 DESC`),
    one(`SELECT coalesce(sum(usd),0)::float AS month FROM expenses WHERE created_at>=date_trunc('month',now())`), one('SELECT pg_database_size(current_database()) AS bytes')]);
  const fs = await fsp.statfs(config.mediaDir).catch(() => null), disk = fs && { free: fs.bavail * fs.bsize, total: fs.blocks * fs.bsize };
  const media = await one('SELECT coalesce(sum(bytes),0)::bigint AS bytes, count(*)::int AS files FROM assets');
  const backupAt = config.backupDir ? await fsp.readFile(path.join(config.backupDir, 'ultima-copia'), 'utf8').then((x) => new Date(x.trim()), () => null) : undefined;
  const awayAt = offsiteConfigured() ? await offsiteLast() : undefined;
  const problems = [!beatAt?.alive && 'worker', disk && disk.free < disk.total * 0.1 && 'disk', late.n > 0 && 'queue', backupAt !== undefined && (!backupAt || Date.now() - +backupAt > 36 * 3600_000) && 'backup', awayAt !== undefined && backupAt && Date.now() - +(awayAt ?? 0) > 48 * 3600_000 && 'offsite'].filter((x): x is string => !!x);
  return { ok: !problems.length, problems, worker: beatAt?.at ?? null, queue, late: late.n, jobs, disk, media, database: database.bytes, backup: backupAt ?? null, watchesBackup: !!config.backupDir, offsite: awayAt ?? null, offsiteOn: awayAt !== undefined, alerts: !!config.alertUrl, spentMonth: spent.month, memory: process.memoryUsage().rss };
}
/** Avisa una vez al día por problema. Si el proceso entero se cae, solo puede avisar un vigilante externo que consulte /api/health. */
export async function watch() {
  for (const p of (await health()).problems) if (p !== 'worker' && !(await one(`SELECT 1 FROM notifications WHERE title=$1 AND created_at>now()-interval '24 hours'`, [`Vigilancia: ${p}`]))) await notify('error', `Vigilancia: ${p}`, PROBLEMS[p]);
}
