import { db, one, rows, tx, type Db } from '../core/db.ts';
import { UserError } from '../core/errors.ts';
import type { Asset } from '../core/media.ts';
import { connector, validateContent } from './registry.ts';
import type { TargetContent } from './types.ts';

export interface TargetInput {
  accountId: string; format: string; title?: string; caption?: string; hashtags?: string[]; options?: Record<string, unknown>; scheduledAt?: string | null;
}
export interface PostInput {
  artistId: string; campaignId?: string | null; songId?: string | null; brief?: string; aiLabel?: boolean; assetIds: string[]; targets: TargetInput[];
}

export const logEvent = (targetId: string, level: string, event: string, detail = '', c: Db = db()) =>
  c.query('INSERT INTO target_events(target_id,level,event,detail) VALUES($1,$2,$3,$4)', [targetId, level, event, detail]);

export const postAssets = (postId: string, c: Db = db()) => rows<Asset>(
  'SELECT a.* FROM post_assets p JOIN assets a ON a.id=p.asset_id WHERE p.post_id=$1 ORDER BY p.position', [postId], c);

/**
 * action 'schedule' = lo ha decidido una persona (cuenta como aprobación).
 * action 'propose'  = lo propone la IA: pasa por el modo de aprobación del artista.
 */
export async function createPost(p: PostInput, by: 'user' | 'ai', action: 'draft' | 'schedule' | 'propose'): Promise<{ id: string; targets: string[] }> {
  if (!p.targets.length) throw new UserError('Elige al menos una cuenta.');
  return tx(async (c) => {
    const artist = await one('SELECT * FROM artists WHERE id=$1', [p.artistId], c);
    if (!artist) throw new UserError('Artista no encontrado', 404);
    if (artist.status !== 'active') throw new UserError('Primero aprueba este artista.', 409);
    const own = await one(`SELECT count(*)::int AS n FROM assets WHERE artist_id=$1 AND id=ANY($2::uuid[]) AND review='approved'`, [p.artistId, p.assetIds], c);
    if (own.n !== new Set(p.assetIds).size) throw new UserError('Algún archivo no pertenece a este artista o no está aprobado.');
    for (const [table, id] of [['campaigns', p.campaignId], ['songs', p.songId]] as const)
      if (id && !(await one(`SELECT 1 FROM ${table} WHERE id=$1 AND artist_id=$2`, [id, p.artistId], c))) throw new UserError('La campaña o canción no pertenece a este artista.');
    const post = await one('INSERT INTO posts(artist_id,campaign_id,song_id,brief,created_by,ai_label) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',
      [p.artistId, p.campaignId ?? null, p.songId ?? null, p.brief ?? '', by, p.aiLabel ?? true], c);
    for (const [i, a] of p.assetIds.entries()) await c.query('INSERT INTO post_assets(post_id,asset_id,position) VALUES($1,$2,$3)', [post.id, a, i]);
    const ids: string[] = [];
    for (const t of p.targets) {
      const acc = await one(`SELECT * FROM social_accounts WHERE id=$1 AND artist_id=$2 AND status<>'disconnected'`, [t.accountId, p.artistId], c);
      if (!acc) throw new UserError('Esa cuenta no pertenece a este artista.');
      const r = await one(`INSERT INTO post_targets(post_id,account_id,format,title,caption,hashtags,options,scheduled_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [post.id, t.accountId, t.format, t.title ?? '', t.caption ?? '', t.hashtags ?? [], t.options ?? {}, t.scheduledAt ?? null], c);
      ids.push(r.id);
      await logEvent(r.id, 'info', 'creada', by === 'ai' ? 'Propuesta por la IA' : 'Creada por ti', c);
      if (action === 'schedule') await schedule(r.id, t.scheduledAt ?? new Date().toISOString(), c);
      if (action === 'propose') {
        // La publicación directa en TikTok exige consentimiento humano en cada vídeo: nunca se automatiza.
        const human = artist.approval_mode === 'manual' || (acc.platform === 'tiktok' && t.format === 'direct');
        if (human) await c.query(`UPDATE post_targets SET status='pending_approval' WHERE id=$1`, [r.id]);
        else await schedule(r.id, t.scheduledAt ?? new Date().toISOString(), c, 'Aprobada por el modo automático del artista');
      }
    }
    return { id: post.id, targets: ids };
  });
}

export async function loadTarget(id: string, c: Db = db(), lock = false) {
  const t = await one(
    `SELECT t.*, p.artist_id, p.ai_label, p.created_by, s.platform, s.username, s.external_id AS account_external_id, s.status AS account_status, a.status AS artist_status
     FROM post_targets t JOIN posts p ON p.id=t.post_id JOIN social_accounts s ON s.id=t.account_id JOIN artists a ON a.id=p.artist_id
     WHERE t.id=$1 ${lock ? 'FOR UPDATE OF t' : ''}`, [id], c);
  if (!t) throw new UserError('Publicación no encontrada', 404);
  return t;
}
export const contentOf = (t: any): TargetContent => ({ format: t.format, title: t.title, caption: t.caption, hashtags: t.hashtags, options: t.options, aiLabel: t.ai_label });

/** Valida, aprueba y programa. Es la única puerta hacia el motor de publicación. */
export async function schedule(id: string, when: string | null, c?: Db, note = 'Programada'): Promise<void> {
  if (!c) return tx((x) => schedule(id, when, x, note));
  const t = await loadTarget(id, c, true);
  if (!['draft', 'pending_approval', 'scheduled', 'failed', 'canceled'].includes(t.status)) throw new UserError('Esta publicación ya está en curso o terminada.', 409);
  if (t.account_status !== 'connected') throw new UserError(`Primero reconecta la cuenta ${t.username}.`, 409);
  if (t.artist_status !== 'active') throw new UserError('El artista no está activo.', 409);
  const errors = validateContent(t.platform, contentOf(t), await postAssets(t.post_id, c));
  if (errors.length) throw new UserError(`${connector(t.platform).label}: ${errors.join(' ')}`, 422);
  const at = new Date(when ?? t.scheduled_at ?? Date.now());
  if (Number.isNaN(at.getTime())) throw new UserError('Fecha no válida');
  const run = new Date(Math.max(at.getTime(), Date.now()));
  await c.query(`UPDATE post_targets SET status='scheduled', scheduled_at=$2, approved_at=now(), error_code=NULL, error_message=NULL, error_hint=NULL, updated_at=now() WHERE id=$1`, [id, run]);
  await logEvent(id, 'info', 'programada', `${note} · ${run.toISOString()}`, c);
}

export async function editTarget(id: string, e: Partial<TargetInput>) {
  await tx(async (c) => {
    const t = await loadTarget(id, c, true);
    if (!['draft', 'pending_approval', 'scheduled', 'failed', 'canceled'].includes(t.status)) throw new UserError('Ya no se puede editar.', 409);
    const contentChanged = ['format', 'title', 'caption', 'hashtags', 'options'].some((k) => (e as any)[k] !== undefined);
    await c.query(
      `UPDATE post_targets SET format=coalesce($2,format), title=coalesce($3,title), caption=coalesce($4,caption), hashtags=coalesce($5,hashtags),
         options=coalesce($6,options), scheduled_at=coalesce($7,scheduled_at), state=CASE WHEN $8 THEN '{}'::jsonb ELSE state END, updated_at=now() WHERE id=$1`,
      [id, e.format ?? null, e.title ?? null, e.caption ?? null, e.hashtags ?? null, e.options ?? null, e.scheduledAt ?? null, contentChanged]);
    if (t.status === 'scheduled') await schedule(id, null, c, 'Editada');
  });
}

export async function cancel(id: string) {
  const r = await db().query(`UPDATE post_targets SET status='canceled', updated_at=now() WHERE id=$1 AND status IN ('draft','pending_approval','scheduled','failed','awaiting_user')`, [id]);
  if (!r.rowCount) throw new UserError('Ya no se puede cancelar.', 409);
  await logEvent(id, 'info', 'cancelada');
}

/** Resultado dudoso: decide la persona que ha mirado la red. */
export async function resolveUncertain(id: string, published: boolean, url?: string) {
  await tx(async (c) => {
    const t = await loadTarget(id, c, true);
    if (t.status !== 'uncertain') throw new UserError('Esta publicación no está pendiente de comprobar.', 409);
    if (published) {
      await c.query(`UPDATE post_targets SET status='published', published_at=now(), external_url=$2, updated_at=now() WHERE id=$1`, [id, url || null]);
      await logEvent(id, 'info', 'confirmada', 'Marcada como publicada por ti', c);
    } else {
      await c.query(`UPDATE post_targets SET status='failed', state='{}', updated_at=now() WHERE id=$1`, [id]);
      await schedule(id, new Date().toISOString(), c, 'Reintento: confirmaste que no se publicó');
    }
  });
}
