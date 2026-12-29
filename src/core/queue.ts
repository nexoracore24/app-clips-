import { randomUUID } from 'node:crypto';
import { db, one, type Db } from './db.ts';
import { PlatformError, UserError } from './errors.ts';

export interface Job { id: number; type: string; payload: any; attempts: number; max_attempts: number; waits: number; locked_by: string; created_at: Date }
/** `waitMs`: aún no ha terminado (p. ej. la red procesa el vídeo); vuelve más tarde sin gastar intentos. */
export type JobResult = void | { waitMs: number };
export interface Handler {
  run(job: Job): Promise<JobResult>;
  onRetry?(job: Job, err: Error, delayMs: number): Promise<void>;
  onDead?(job: Job, err: Error): Promise<void>;
}

const LEASE_SEC = 90;
const MAX_RATE_WAITS = 60;

export async function enqueue(type: string, payload: object,
  o: { runAt?: Date; dedupeKey?: string; maxAttempts?: number } = {}, c: Db = db()): Promise<boolean> {
  const r = await c.query(
    `INSERT INTO jobs(type,payload,run_at,dedupe_key,max_attempts) VALUES($1,$2,coalesce($3,now()),$4,$5)
     ON CONFLICT (dedupe_key) WHERE status IN ('queued','running') DO NOTHING`,
    [type, payload, o.runAt ?? null, o.dedupeKey ?? null, o.maxAttempts ?? 6]);
  return r.rowCount === 1;
}

/** SKIP LOCKED permite varios workers sin que dos cojan el mismo trabajo. Un arriendo vencido (worker caído) se recupera. */
export const HEAVY = ['image', 'image_exports', 'vertical', 'plan', 'recommend', 'voice', 'storyboard', 'take', 'render', 'short', 'write_song', 'record_song', 'production', 'offsite'];
/** Carriles separados: generar imágenes o vídeo nunca retrasa una publicación. Sin carril, coge cualquiera. */
export function claim(lane?: 'light' | 'heavy'): Promise<Job | undefined> {
  return one<Job>(
    `UPDATE jobs SET status='running', locked_by=$1, locked_until=now()+make_interval(secs=>$2),
       attempts=attempts+1, updated_at=now()
     WHERE id=(SELECT id FROM jobs WHERE ((status='queued' AND run_at<=now()) OR (status='running' AND locked_until<now()))
         AND ($3::text IS NULL OR (type=ANY($4)) = ($3='heavy'))
       ORDER BY run_at, id FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`, [randomUUID(), LEASE_SEC, lane ?? null, HEAVY]);
}

export function backoffMs(attempt: number): number {
  const base = Math.min(30_000 * 2 ** (attempt - 1), 60 * 60_000);
  return Math.round(base * (0.75 + Math.random() * 0.5));
}

export async function ownsJob(job: Job): Promise<boolean> {
  return !!(await one(`SELECT 1 FROM jobs WHERE id=$1 AND locked_by=$2 AND status='running'`, [job.id, job.locked_by]));
}

async function release(job: Job, sql: string, params: unknown[] = []): Promise<boolean> {
  const r = await db().query(
    `UPDATE jobs SET ${sql}, locked_by=NULL, locked_until=NULL, updated_at=now()
     WHERE id=$1 AND locked_by=$2 AND status='running'`, [job.id, job.locked_by, ...params]);
  return r.rowCount === 1;
}

export async function execute(job: Job, handlers: Record<string, Handler>): Promise<void> {
  const h = handlers[job.type];
  const beat = setInterval(() => {
    db().query(`UPDATE jobs SET locked_until=now()+make_interval(secs=>$3) WHERE id=$1 AND locked_by=$2 AND status='running'`,
      [job.id, job.locked_by, LEASE_SEC]).catch(() => {});
  }, LEASE_SEC * 1000 / 3);
  try {
    if (!h) throw new PlatformError('permanent', 'unknown_job', `Trabajo desconocido: ${job.type}`);
    if (job.attempts > job.max_attempts) throw new PlatformError('permanent', 'worker_crashed', 'El proceso se interrumpió demasiadas veces');
    const r = await h.run(job);
    if (r?.waitMs !== undefined) {
      await release(job, `status='queued', run_at=now()+make_interval(secs=>$3), attempts=attempts-1, waits=waits+1`, [r.waitMs / 1000]);
    } else await release(job, `status='done', last_error=NULL`);
  } catch (e: any) {
    const p = e instanceof PlatformError ? e : null;
    const final = (p && ['permanent', 'auth', 'uncertain'].includes(p.kind)) || e instanceof UserError;
    const limited = p?.kind === 'rate_limited' && job.waits < MAX_RATE_WAITS;
    if (!final && (limited || job.attempts < job.max_attempts)) {
      const delay = p?.retryAfterMs ?? (limited ? 15 * 60_000 : backoffMs(job.attempts));
      const ok = await release(job,
        `status='queued', run_at=now()+make_interval(secs=>$3), last_error=$4, attempts=attempts-$5::int, waits=waits+$5::int`,
        [delay / 1000, e.message, limited ? 1 : 0]);
      if (ok) await h?.onRetry?.(job, e, delay);
    } else {
      // Primero el estado visible y después el trabajo: si cae en medio, otro worker lo repite.
      if (await ownsJob(job)) await h?.onDead?.(job, e);
      await release(job, `status='dead', last_error=$3`, [e.message]);
    }
    if (!p && !(e instanceof UserError)) console.error(`[job ${job.id} ${job.type}]`, e);
  } finally { clearInterval(beat); }
}

export async function runWorker(handlers: Record<string, Handler>, lanes: { light: number; heavy: number }, signal: AbortSignal) {
  const slots = (['light', 'heavy'] as const).flatMap((l) => Array.from({ length: lanes[l] }, () => l));
  await Promise.all(slots.map(async (lane) => {
    while (!signal.aborted) {
      try {
        const job = await claim(lane);
        if (job) { await execute(job, handlers); continue; }
      } catch (e: any) { console.error('[worker]', e.message); }
      await new Promise((r) => { const t = setTimeout(r, 1000); signal.addEventListener('abort', () => { clearTimeout(t); r(null); }, { once: true }); });
    }
  }));
}
