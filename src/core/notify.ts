import { db, type Db } from './db.ts';

export async function notify(level: 'info' | 'warn' | 'error', title: string, body = '', ref: { targetId?: string; accountId?: string } = {}, c: Db = db()) {
  await c.query('INSERT INTO notifications(level,title,body,target_id,account_id) VALUES($1,$2,$3,$4,$5)', [level, title, body, ref.targetId ?? null, ref.accountId ?? null]);
}
