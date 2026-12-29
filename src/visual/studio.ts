import { Readable } from 'node:stream';
import { config } from '../core/config.ts';
import { db, one, rows, tx } from '../core/db.ts';
import { PlatformError, UserError } from '../core/errors.ts';
import { ingest, referenceImage, type Asset } from '../core/media.ts';
import { notify } from '../core/notify.ts';
import { enqueue, type Handler } from '../core/queue.ts';
import { findShot, TEMPLATES, type RefRole } from './catalog.ts';
import { checkIdentity } from './faces.ts';
import { activeIdentity, addReference, identityById, saveIdentity, traitsFromArtist, type Ref } from './identity.ts';
import { buildPrompt, type BaseUse, type Spec } from './prompt.ts';
import { pickModel } from './providers/registry.ts';
import type { Aspect, Resolution } from './providers/types.ts';

export interface StudioRequest {
  artistId: string; template?: string; shots?: { shot: string; count: number }[]; name?: string; brief?: string; outfit?: string; title?: string; songId?: string | null;
  aspect?: Aspect; resolution?: Resolution; model?: string; baseAssetId?: string | null; baseUse?: BaseUse;
}
export const MAX_BATCH = 12;

/** Cuenta las llamadas de pago hechas y las pendientes. Se llama con el bloqueo tomado. */
async function reserve(n: number, c: import('pg').PoolClient) {
  await c.query(`SELECT pg_advisory_xact_lock(hashtext('image_daily_limit'))`);
  const { used } = await one(`SELECT coalesce(sum(greatest(calls, CASE WHEN status IN ('queued','generating') THEN 1 ELSE 0 END)),0)::int AS used FROM image_generations WHERE created_at>now()-interval '24 hours'`, [], c);
  if (used + n > config.imageDailyLimit) throw new UserError(`Límite diario de imágenes: ${used} de ${config.imageDailyLimit} usadas en 24 h. Puedes cambiarlo con IMAGE_DAILY_LIMIT.`, 429);
}

export async function createCollection(q: StudioRequest, by: 'user' | 'ai' = 'user'): Promise<{ id: string; generations: string[] }> {
  const artist = await one('SELECT * FROM artists WHERE id=$1', [q.artistId]);
  if (!artist) throw new UserError('Artista no encontrado', 404);
  if (artist.status === 'archived') throw new UserError('Este artista está archivado.', 409);
  const tpl = TEMPLATES.find((t) => t.id === q.template);
  if (q.template && !tpl) throw new UserError('Colección desconocida');
  const list = (tpl ? tpl.shots.map((shot) => ({ shot, count: 1 })) : q.shots ?? []).flatMap((s) => {
    const shot = findShot(s.shot); if (!shot) throw new UserError(`Tipo de imagen desconocido: ${s.shot}`);
    return Array.from({ length: s.count }, () => shot);
  });
  if (!list.length || list.length > MAX_BATCH) throw new UserError(`Elige entre 1 y ${MAX_BATCH} imágenes.`);
  const { provider, model } = pickModel(q.model, artist.image_model);
  const identity = await activeIdentity(q.artistId);
  if (!identity && list.some((s) => s.person)) throw new UserError('Primero fija la identidad visual del artista: sin una foto de referencia, cada imagen saldría con un rostro distinto.', 409);
  if (q.baseAssetId && !(await one(`SELECT 1 FROM assets WHERE id=$1 AND artist_id=$2 AND mime='image/jpeg' AND review='approved'`, [q.baseAssetId, q.artistId]))) throw new UserError('La imagen de partida no es de este artista o no está aprobada.');
  if (q.songId && !(await one('SELECT 1 FROM songs WHERE id=$1 AND artist_id=$2', [q.songId, q.artistId]))) throw new UserError('Esa canción no es de este artista.');
  return tx(async (c) => {
    await reserve(list.length, c);
    const col = await one('INSERT INTO image_collections(artist_id,name,template,brief,created_by) VALUES($1,$2,$3,$4,$5) RETURNING id',
      [q.artistId, q.name || tpl?.label || (list.length === 1 ? list[0]!.label : 'Colección'), tpl?.id ?? 'custom', q.brief ?? '', by], c);
    const ids: string[] = [];
    for (const s of list) {
      const wanted = q.resolution ?? s.resolution ?? '1K';
      const spec: Spec = { aspect: tpl ? s.aspect : q.aspect ?? s.aspect, resolution: model.resolutions.includes(wanted) ? wanted : model.resolutions.at(-1)!, brief: q.brief ?? '', outfit: q.outfit ?? '',
        title: ['cover', 'promo'].includes(s.kind) ? q.title ?? '' : '', songId: q.songId ?? null, baseAssetId: q.baseAssetId ?? null, baseUse: q.baseUse, feedback: [] };
      ids.push(await insert({ artistId: q.artistId, collectionId: col.id, identityId: s.person ? identity!.id : null, shot: s.id, spec, provider: provider.id, model: model.id }, c));
    }
    return { id: col.id, generations: ids };
  });
}

async function insert(g: { artistId: string; collectionId: string; identityId: string | null; shot: string; spec: Spec; provider: string; model: string; parentId?: string }, c: import('pg').PoolClient): Promise<string> {
  const { id } = await one(`INSERT INTO image_generations(artist_id,collection_id,identity_id,parent_id,shot,spec,provider,model) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [g.artistId, g.collectionId, g.identityId, g.parentId ?? null, g.shot, g.spec, g.provider, g.model], c);
  await enqueue('image', { generationId: id }, { dedupeKey: `image:${id}`, maxAttempts: 4 }, c);
  return id;
}

// ---------- Generación

const update = (id: string, sql: string, params: unknown[] = []) => db().query(`UPDATE image_generations SET ${sql}, updated_at=now() WHERE id=$1`, [id, ...params]);
const setState = (id: string, state: object) => update(id, 'state=$2', [state]);
const POLL_MS = 5000, GIVE_UP_MS = 20 * 60_000;
/** La petición no llegó a salir, así que repetirla no puede cobrar dos veces. */
const NOT_SENT = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|CONNECT_TIMEOUT/;

async function finished(collectionId: string) {
  const r = await one(`SELECT c.name, a.name AS artist, count(*) FILTER (WHERE g.status IN ('queued','generating'))::int AS open, count(*) FILTER (WHERE g.status='review')::int AS review, count(*) FILTER (WHERE g.status='failed')::int AS failed
    FROM image_generations g JOIN image_collections c ON c.id=g.collection_id JOIN artists a ON a.id=c.artist_id WHERE c.id=$1 GROUP BY 1,2`, [collectionId]);
  if (r?.open === 0) await notify(r.failed ? 'warn' : 'info', `${r.artist}: ${r.name}`, `${r.review} por revisar${r.failed ? `, ${r.failed} con error` : ''}.`);
}

/**
 * Cada paso se guarda. `starting` marca una petición de pago en curso: si el proceso cae ahí, no se sabe si se cobró
 * y decide la persona, en vez de repetirla a ciegas.
 */
export const imageHandler: Handler = {
  async run(job) {
    const g = await one(`UPDATE image_generations SET status='generating', updated_at=now() WHERE id=$1 AND status IN ('queued','generating') RETURNING *`, [job.payload.generationId]);
    if (!g) return;
    const shot = findShot(g.shot)!, spec: Spec = g.spec, state = g.state, tries = state.tries ?? 0;
    const identity = g.identity_id ? (await identityById(g.identity_id))! : null;
    let asset = await one<Asset>(`SELECT * FROM assets WHERE generation_id=$1 AND review='pending' ORDER BY created_at DESC LIMIT 1`, [g.id]);

    if (!asset) {
      const { provider, model } = pickModel(`${g.provider}:${g.model}`);
      let image: Buffer | null = null;
      if (state.jobId) {
        if (Date.now() - state.since > GIVE_UP_MS) throw new PlatformError('uncertain', 'image_timeout', `${provider.label} no ha entregado la imagen en 20 minutos.`);
        try { image = await provider.poll!(state.jobId); } catch (e) {
          if (e instanceof PlatformError && e.resetState) await setState(g.id, { tries });
          throw e;
        }
        if (!image) return { waitMs: POLL_MS };
      } else {
        if (state.starting) throw new PlatformError('uncertain', 'image_interrupted', 'El proceso se interrumpió mientras se pedía la imagen y puede que se haya cobrado. Míralo en tu proveedor y pulsa «Repetir» si la quieres.');
        const chosen: Ref[] = (identity?.refs ?? []).slice(0, model.maxRefs - (spec.baseAssetId ? 1 : 0));
        const ids = [...chosen.map((r) => r.asset_id), ...(spec.baseAssetId ? [spec.baseAssetId] : [])];
        const files = await rows<Asset>('SELECT * FROM assets WHERE id=ANY($1::uuid[])', [ids]);
        if (files.length !== new Set(ids).size) throw new PlatformError('permanent', 'reference_missing', 'Se ha borrado una de las imágenes de referencia.');
        const references = await Promise.all(ids.map((id) => referenceImage(files.find((f) => f.id === id)!)));
        const artist = await one('SELECT identity FROM artists WHERE id=$1', [g.artist_id]);
        const song = spec.songId ? await one('SELECT title, notes FROM songs WHERE id=$1', [spec.songId]) : null;
        const prompt = buildPrompt({ shot, spec, traits: identity?.traits ?? traitsFromArtist(artist.identity), refs: chosen.map((r) => r.role), song, strict: tries > 0 });
        await update(g.id, `prompt=$2, calls=calls+1, state=$3`, [prompt, { tries, starting: true, refs: ids }]);
        try {
          const r = await provider.start({ prompt, model: model.id, aspect: spec.aspect, resolution: spec.resolution, references });
          if ('jobId' in r) { await setState(g.id, { tries, jobId: r.jobId, since: Date.now(), refs: ids }); return { waitMs: POLL_MS }; }
          image = r.image;
        } catch (e) {
          if (e instanceof PlatformError && e.code === 'network' && !NOT_SENT.test(e.message))
            throw new PlatformError('uncertain', 'image_lost', `Se perdió la respuesta de ${provider.label} y puede que se haya cobrado. Míralo allí y pulsa «Repetir» si la quieres.`);
          if (e instanceof PlatformError) await update(g.id, 'state=$2, calls=greatest(calls-1,0)', [{ tries }]);
          throw e;
        }
      }
      asset = await ingest(Readable.from([image]), { artistId: g.artist_id, kind: shot.kind, title: shot.label, aiGenerated: true, review: 'pending', shot: shot.id, format: spec.aspect, generationId: g.id });
    }

    let check = 'not_applicable', far: number | null = null;
    if (identity || shot.id === 'casting') {
      const ids = identity?.refs.filter((r) => r.role.startsWith('face_')).map((r) => r.asset_id) ?? [];
      const r = await checkIdentity(asset, await rows<Asset>('SELECT * FROM assets WHERE id=ANY($1::uuid[])', [ids]));
      if (r.face) await db().query('UPDATE assets SET face=$2 WHERE id=$1', [asset.id, { box: r.face }]);
      if (identity) { check = r.check; far = r.distance; }
    }
    if ((check === 'mismatch' || (check === 'no_face' && shot.face)) && tries < config.identityRetries) {
      await db().query(`UPDATE assets SET review='rejected' WHERE id=$1`, [asset.id]);
      await setState(g.id, { tries: tries + 1 });
      return { waitMs: 0 };
    }
    await update(g.id, `status='review', asset_id=$2, identity_check=$3, face_distance=$4, state=state-'starting'-'jobId'`, [asset.id, check, far]);
    await finished(g.collection_id);
  },
  async onDead(job, e) {
    const g = await one(`UPDATE image_generations SET status='failed', error_message=$2, updated_at=now() WHERE id=$1 AND status IN ('queued','generating') RETURNING collection_id`, [job.payload.generationId, e.message.slice(0, 500)]);
    if (g) await finished(g.collection_id);
  },
};

// ---------- Revisión

const load = async (id: string) => { const g = await one('SELECT * FROM image_generations WHERE id=$1', [id]); if (!g) throw new UserError('Imagen no encontrada', 404); return g; };

/** Lista para vídeo: forma de pantalla, 720 px de lado menor y rostro comprobado si sale el artista. */
const videoReady = (a: Asset, check: string) => ['16:9', '9:16'].includes(a.format ?? '') && Math.min(a.width!, a.height!) >= 720 && ['match', 'not_applicable'].includes(check);

export async function approve(id: string, o: { sheet?: boolean } = {}) {
  const g = await load(id), shot = findShot(g.shot)!;
  if (g.status !== 'review') throw new UserError('Esta imagen ya no está pendiente de revisión.', 409);
  const asset = (await one<Asset>('SELECT * FROM assets WHERE id=$1', [g.asset_id]))!;
  await tx(async (c) => {
    if (!(await one(`UPDATE image_generations SET status='approved', updated_at=now() WHERE id=$1 AND status='review' RETURNING id`, [id], c))) throw new UserError('Esta imagen ya no está pendiente de revisión.', 409);
    await c.query(`UPDATE assets SET review='approved', video_ready=$2 WHERE id=$1`, [asset.id, videoReady(asset, g.identity_check)]);
    if (g.spec.songId && shot.kind === 'cover') await c.query('UPDATE songs SET cover_asset_id=$2 WHERE id=$1', [g.spec.songId, asset.id]);
    if (shot.kind !== 'reference') await enqueue('image_exports', { assetId: asset.id }, { dedupeKey: `exports:${asset.id}`, maxAttempts: 3 }, c);
  });
  try {
    if (shot.id === 'casting') {
      const artist = await one('SELECT identity FROM artists WHERE id=$1', [g.artist_id]);
      await saveIdentity(g.artist_id, { traits: traitsFromArtist(artist.identity), refs: [{ asset_id: asset.id, role: 'face_front' }], note: 'Rostro elegido entre las propuestas de la IA' });
      for (const x of await rows(`SELECT id FROM image_generations WHERE collection_id=$1 AND status='review'`, [g.collection_id])) await reject(x.id, 'Se eligió otro rostro');
      if (o.sheet) await createCollection({ artistId: g.artist_id, template: 'identity_sheet' }, 'ai');
    } else if (shot.role && g.identity_check !== 'mismatch') await addReference(g.artist_id, asset.id, shot.role as RefRole);
  } catch (e) {
    // La imagen queda aprobada; lo que no se pudo hacer con ella se cuenta.
    if (!(e instanceof UserError)) throw e;
    return { warning: e.message };
  }
  return {};
}

export async function reject(id: string, note = '') {
  await tx(async (c) => {
    const g = await one(`SELECT * FROM image_generations WHERE id=$1 FOR UPDATE`, [id], c);
    if (!g || !['review', 'approved'].includes(g.status)) throw new UserError('Esta imagen no se puede rechazar.', 409);
    const used = await one(`SELECT 1 FROM post_assets WHERE asset_id=$1 OR asset_id IN (SELECT id FROM assets WHERE derived_from=$1) UNION ALL SELECT 1 FROM identity_refs WHERE asset_id=$1 UNION ALL SELECT 1 FROM songs WHERE cover_asset_id=$1`, [g.asset_id], c);
    if (used) throw new UserError('No se puede retirar: se usa en una publicación, una canción o la identidad del artista.', 409);
    await c.query(`UPDATE image_generations SET status='rejected', note=$2, updated_at=now() WHERE id=$1`, [id, note]);
    await c.query(`UPDATE assets SET review='rejected', video_ready=false WHERE id=$1 OR derived_from=$1`, [g.asset_id]);
  });
}

/** Repite con las correcciones acumuladas y la identidad vigente. La anterior, si estaba por revisar, queda rechazada. */
export async function regenerate(id: string, o: { feedback?: string; model?: string } = {}): Promise<string> {
  const g = await load(id);
  if (['queued', 'generating'].includes(g.status)) throw new UserError('Todavía se está generando.', 409);
  const { provider, model } = pickModel(o.model || `${g.provider}:${g.model}`), shot = findShot(g.shot)!, identity = shot.person ? await activeIdentity(g.artist_id) : null;
  if (shot.person && !identity) throw new UserError('Este artista ya no tiene identidad visual.', 409);
  const spec: Spec = { ...g.spec, feedback: [...g.spec.feedback, ...(o.feedback ? [o.feedback] : [])] };
  if (!model.resolutions.includes(spec.resolution)) spec.resolution = model.resolutions.at(-1)!;
  const next = await tx(async (c) => {
    await reserve(1, c);
    return insert({ artistId: g.artist_id, collectionId: g.collection_id, identityId: identity?.id ?? null, shot: g.shot, spec, provider: provider.id, model: model.id, parentId: g.id }, c);
  });
  if (g.status === 'review') await reject(id, o.feedback || 'Regenerada');
  return next;
}

export async function cancelGeneration(id: string) {
  if (!(await one(`UPDATE image_generations SET status='canceled', updated_at=now() WHERE id=$1 AND status='queued' RETURNING id`, [id]))) throw new UserError('Ya ha empezado a generarse y no se puede cancelar.', 409);
}

export const listGenerations = (artistId: string) => rows(`SELECT g.id, g.collection_id, g.parent_id, g.shot, g.spec, g.prompt, g.provider, g.model, g.status, g.asset_id, g.identity_check, g.face_distance, g.calls, g.note, g.error_message, g.created_at,
    c.name AS collection, v.version AS identity_version, a.width, a.height FROM image_generations g JOIN image_collections c ON c.id=g.collection_id LEFT JOIN visual_identities v ON v.id=g.identity_id LEFT JOIN assets a ON a.id=g.asset_id
  WHERE g.artist_id=$1 ORDER BY c.created_at DESC, g.created_at LIMIT 200`, [artistId]);

/** Contrato con el futuro motor de videoclips: identidad vigente y planos aprobados con todo lo necesario para animarlos. */
export async function videoKit(artistId: string) {
  const artist = await one('SELECT id, name FROM artists WHERE id=$1', [artistId]);
  if (!artist) throw new UserError('Artista no encontrado', 404);
  const v = await activeIdentity(artistId);
  const shots = await rows(`SELECT a.id, a.title, a.shot, a.format, a.width, a.height, a.face, a.tags, g.prompt, g.spec, g.collection_id, c.name AS collection, i.version AS identity_version, g.identity_check, g.face_distance
    FROM assets a LEFT JOIN image_generations g ON g.id=a.generation_id LEFT JOIN image_collections c ON c.id=g.collection_id LEFT JOIN visual_identities i ON i.id=g.identity_id
    WHERE a.artist_id=$1 AND a.video_ready AND a.review='approved' ORDER BY c.created_at, a.created_at`, [artistId]);
  const file = (id: string) => `/api/assets/${id}/file`;
  return { version: 1, artist, identity: v && { version: v.version, traits: v.traits, references: v.refs.map((r) => ({ role: r.role, assetId: r.asset_id, file: file(r.asset_id) })) },
    shots: shots.map((s) => ({ assetId: s.id, file: file(s.id), title: s.title, shot: s.shot, aspect: s.format, width: s.width, height: s.height, faceBox: s.face?.box ?? null, motion: findShot(s.shot)?.motion ?? null,
      hasArtist: findShot(s.shot)?.person ?? true, lipSync: ['video_closeup', 'video_medium'].includes(s.shot), scene: s.spec?.brief ?? '', wardrobe: s.spec?.outfit ?? '', songId: s.spec?.songId ?? null, prompt: s.prompt ?? '',
      collection: { id: s.collection_id, name: s.collection }, identityVersion: s.identity_version, identityCheck: s.identity_check, faceDistance: s.face_distance, tags: s.tags })) };
}
