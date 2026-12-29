import { config } from '../core/config.ts';
import { db, one, tx } from '../core/db.ts';
import { PlatformError } from '../core/errors.ts';
import { notify } from '../core/notify.ts';
import { enqueue, type Handler, type Job } from '../core/queue.ts';
import { accessToken, markNeedsReauth } from './accounts.ts';
import { contentOf, loadTarget, logEvent, postAssets } from './posts.ts';
import { connector } from './registry.ts';

const MAX_IN_FLIGHT_MS = 6 * 3600_000;

/** Pasa a la cola lo que ya toca. Estado y trabajo cambian en la misma transacción: ni se pierde ni se repite. */
export async function dispatchDue(): Promise<number> {
  return tx(async (c) => {
    const { rows: due } = await c.query(
      `SELECT id, scheduled_at < now()-make_interval(mins=>$1) AS missed FROM post_targets
       WHERE status='scheduled' AND scheduled_at<=now() ORDER BY scheduled_at LIMIT 100 FOR UPDATE SKIP LOCKED`, [config.missedWindowMinutes]);
    for (const t of due) {
      if (t.missed) {
        const msg = 'El sistema estaba parado a la hora prevista';
        await c.query(`UPDATE post_targets SET status='failed', error_code='missed_window', error_message=$2, error_hint='No se ha publicado a deshora. Reintenta o elige otra hora.', updated_at=now() WHERE id=$1`, [t.id, msg]);
        await logEvent(t.id, 'error', 'fallida', msg, c);
        await notify('error', 'Publicación no enviada a su hora', msg, { targetId: t.id }, c);
        continue;
      }
      await c.query(`UPDATE post_targets SET status='publishing', updated_at=now() WHERE id=$1`, [t.id]);
      await enqueue('publish', { targetId: t.id }, { dedupeKey: `publish:${t.id}` }, c);
    }
    return due.length;
  });
}

/** Solo escribe quien conserva el trabajo: un worker que perdió el turno no puede tocar el estado. */
async function guarded(job: Job, targetId: string, set: string, params: unknown[] = []) {
  const r = await db().query(
    `UPDATE post_targets SET ${set}, updated_at=now() WHERE id=$1 AND status IN ('publishing','awaiting_user')
     AND EXISTS(SELECT 1 FROM jobs WHERE id=$2 AND locked_by=$3 AND status='running')`, [targetId, job.id, job.locked_by, ...params]);
  if (!r.rowCount) throw new PlatformError('transient', 'lease_lost', 'Otro proceso ha tomado esta publicación');
}

export const publishHandler: Handler = {
  async run(job) {
    const id = job.payload.targetId as string;
    const t = await loadTarget(id);
    if (!['publishing', 'awaiting_user'].includes(t.status)) return;
    const state: Record<string, any> = t.state;
    const save = async (patch: Record<string, any>) => { Object.assign(state, patch); await guarded(job, id, 'state=$4', [state]); };
    if (!state.startedAt) await save({ startedAt: Date.now() });
    if (t.status === 'publishing' && Date.now() - state.startedAt > MAX_IN_FLIGHT_MS)
      throw new PlatformError('uncertain', 'timeout', 'La red lleva horas sin dar un resultado', { hint: 'Comprueba en la red si se publicó e indícalo aquí.' });
    try {
      const { token, account } = await accessToken(t.account_id);
      const day = await one(`SELECT count(*)::int AS n FROM post_targets WHERE account_id=$1 AND format=$2 AND published_at>now()-interval '24 hours'`, [t.account_id, t.format]);
      const r = await connector(t.platform).publish({
        token, accountId: account.external_id, content: contentOf(t), assets: await postAssets(t.post_id), state, save, publishedLast24h: day.n,
        warn: async (m) => { await logEvent(id, 'warn', 'aviso', m); await notify('warn', `Aviso de ${connector(t.platform).label}`, m, { targetId: id }); },
      });
      if (r.status === 'wait') return { waitMs: r.ms };
      if (r.status === 'awaiting_user') {
        if (t.status !== 'awaiting_user') {
          await guarded(job, id, `status='awaiting_user'`);
          await logEvent(id, 'info', 'en_borradores', 'El vídeo está en la app de TikTok, esperando a que lo publiques');
          await notify('info', 'Termina tu publicación en TikTok', 'Abre las notificaciones de TikTok, pega el texto y publica.', { targetId: id });
        }
        return { waitMs: r.ms };
      }
      await guarded(job, id, `status='published', external_id=$4, external_url=$5, published_at=now(), error_code=NULL, error_message=NULL, error_hint=NULL`, [r.externalId, r.url]);
      await logEvent(id, 'info', 'publicada', r.url ?? '');
    } catch (e) {
      if (e instanceof PlatformError && e.kind === 'auth') await markNeedsReauth(t.account_id, e.message);
      if (e instanceof PlatformError && e.resetState) await guarded(job, id, `state=jsonb_build_object('startedAt',$4::bigint)`, [state.startedAt]);
      throw e;
    }
  },
  async onRetry(job, err, delay) {
    await logEvent(job.payload.targetId, 'warn', 'reintento', `${err.message} · nuevo intento en ${Math.ceil(delay / 60_000)} min`);
  },
  async onDead(job, err) {
    const id = job.payload.targetId, p = err instanceof PlatformError ? err : null;
    const status = p?.kind === 'uncertain' ? 'uncertain' : 'failed';
    const hint = p?.hint || 'Puedes reintentarlo ahora.';
    // startedAt fuera: un reintento manual estrena su plazo, conservando lo ya subido.
    await db().query(`UPDATE post_targets SET status=$2, error_code=$3, error_message=$4, error_hint=$5, state=state-'startedAt', updated_at=now() WHERE id=$1 AND status IN ('publishing','awaiting_user')`,
      [id, status, p?.code ?? 'internal', p ? err.message : 'Error interno al publicar', hint]);
    await logEvent(id, 'error', status === 'uncertain' ? 'sin_confirmar' : 'fallida', err.message);
    await notify('error', status === 'uncertain' ? 'Comprueba si esta publicación salió' : 'Una publicación ha fallado', `${p ? err.message : 'Error interno al publicar'}. ${hint}`, { targetId: id });
  },
};
