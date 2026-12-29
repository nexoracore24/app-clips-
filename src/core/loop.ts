import { planHandler, recommendHandler, aiConfigured } from '../artists/ai.ts';
import { accountSyncHandler, enqueueMetrics, metricsHandler, MIN_POSTS_FOR_INSIGHTS } from '../social/analytics.ts';
import { commentsHandler, enqueueComments } from '../social/comments.ts';
import { exportsHandler } from '../visual/exports.ts';
import { imageHandler } from '../visual/studio.ts';
import { renderHandler, storyboardHandler, takeHandler } from '../video/engine.ts';
import { shortHandler } from '../video/shorts.ts';
import { voiceHandler } from '../video/song.ts';
import { autopilotTick, productionHandler } from '../autopilot/engine.ts';
import { recordHandler, writeHandler } from '../music/studio.ts';
import { dispatchDue, publishHandler } from '../social/publisher.ts';
import { config } from './config.ts';
import { db, rows } from './db.ts';
import { makeVertical } from './media.ts';
import { offsiteConfigured, offsiteHandler } from './offsite.ts';
import { beat, watch } from './monitor.ts';
import { notify } from './notify.ts';
import { enqueue, type Handler } from './queue.ts';

export const handlers: Record<string, Handler> = {
  publish: publishHandler, metrics: metricsHandler, comments: commentsHandler, account_sync: accountSyncHandler, plan: planHandler, recommend: recommendHandler,
  voice: voiceHandler, storyboard: storyboardHandler, take: takeHandler, render: renderHandler, short: shortHandler,
  write_song: writeHandler, record_song: recordHandler, production: productionHandler,
  image: imageHandler, image_exports: exportsHandler,
  offsite: offsiteHandler,
  vertical: {
    async run(job) { const a = await makeVertical(job.payload.assetId); await notify('info', 'Versión vertical lista', a.title); },
    async onDead(_j, e) { await notify('error', 'No se pudo crear la versión vertical', e.message.slice(0, 300)); },
  },
};

async function weekly() {
  if (aiConfigured()) for (const a of await rows(
    `SELECT a.id FROM artists a WHERE a.status='active'
       AND NOT EXISTS(SELECT 1 FROM jobs j WHERE j.type='recommend' AND j.payload->>'artistId'=a.id::text AND j.created_at>now()-interval '7 days')
       AND (SELECT count(DISTINCT m.target_id) FROM metric_snapshots m JOIN post_targets t ON t.id=m.target_id JOIN posts p ON p.id=t.post_id
            WHERE p.artist_id=a.id AND m.views IS NOT NULL AND t.published_at>now()-interval '90 days')>=$1`, [MIN_POSTS_FOR_INSIGHTS]))
    await enqueue('recommend', { artistId: a.id }, { dedupeKey: `recommend:${a.id}`, maxAttempts: 3 });
  await db().query(`DELETE FROM jobs WHERE status='done' AND updated_at<now()-CASE WHEN type='production' THEN interval '1 day' ELSE interval '14 days' END`);
}

/** Varias instancias pueden ejecutar este bucle a la vez: los bloqueos y las claves únicas evitan duplicados. */
export async function runScheduler(signal: AbortSignal) {
  let last = 0, checked = 0;
  while (!signal.aborted) {
    try {
      await beat(); await dispatchDue();
      if (Date.now() - last > 60_000) { last = Date.now(); await autopilotTick(); await enqueueMetrics(); await enqueueComments(); await weekly(); }
      if (Date.now() - checked > 15 * 60_000) { checked = Date.now(); if (offsiteConfigured() && config.backupDir) await enqueue('offsite', {}, { dedupeKey: 'offsite', maxAttempts: 4 }); await watch(); }
    } catch (e: any) { console.error('[scheduler]', e.message); }
    await new Promise((r) => { const t = setTimeout(r, 5000); signal.addEventListener('abort', () => { clearTimeout(t); r(null); }, { once: true }); });
  }
}
