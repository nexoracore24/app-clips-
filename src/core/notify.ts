import { config } from './config.ts';
import { db, type Db } from './db.ts';
import { transport } from './http.ts';

export async function notify(level: 'info' | 'warn' | 'error', title: string, body = '', ref: { targetId?: string; accountId?: string } = {}, c: Db = db()) {
  await c.query('INSERT INTO notifications(level,title,body,target_id,account_id) VALUES($1,$2,$3,$4,$5)', [level, title, body, ref.targetId ?? null, ref.accountId ?? null]);
  // Aviso al móvil, solo si se ha configurado. Que falle no puede estropear lo que se estaba haciendo.
  if (config.alertUrl && level !== 'info') void transport.fetch(config.alertUrl, { method: 'POST', body: `${title}\n${body}`.trim(), signal: AbortSignal.timeout(10_000) }).then((r) => { if (!r.ok) console.error('[aviso]', r.status); }, (e) => console.error('[aviso]', e.message));
}
