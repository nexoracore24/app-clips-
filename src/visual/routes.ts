import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { aiConfigured } from '../artists/ai.ts';
import { config } from '../core/config.ts';
import { one, rows } from '../core/db.ts';
import { UserError } from '../core/errors.ts';
import { enqueue } from '../core/queue.ts';
import { FORMATS, ROLES, SHOTS, TEMPLATES, type RefRole } from './catalog.ts';
import { activateVersion, describeTraits, saveIdentity, traitsFromArtist, TraitsInput, versions } from './identity.ts';
import { imageProviders, pickModel } from './providers/registry.ts';
import { approve, cancelGeneration, createCollection, listGenerations, MAX_BATCH, regenerate, reject, videoKit } from './studio.ts';

const id = z.uuid(), Id = z.object({ id });
const Model = z.string().max(100).regex(/^[\w.-]+(:[\w.-]+)?$/);
const role = z.enum(Object.keys(ROLES) as [RefRole, ...RefRole[]]);

export function visualStatus() {
  let current: string | null = null;
  try { const m = pickModel(); current = `${m.provider.label} · ${m.model.label}`; } catch { /* sin configurar */ }
  return { configured: !!current, current, maxBatch: MAX_BATCH, retries: config.identityRetries,
    providers: imageProviders.map((p) => ({ id: p.id, label: p.label, env: p.env, configured: p.configured(), models: p.models })),
    shots: SHOTS.map(({ en: _e, ...s }) => s), templates: TEMPLATES, formats: FORMATS, roles: Object.entries(ROLES).map(([k, v]) => ({ id: k, label: v.label })) };
}

export function visualRoutes(app: FastifyInstance) {
  app.get('/api/artists/:id/visual', async (req) => {
    const p = Id.parse(req.params), artist = await one('SELECT identity, image_model FROM artists WHERE id=$1', [p.id]);
    if (!artist) throw new UserError('Artista no encontrado', 404);
    const [all, generations, library] = await Promise.all([versions(p.id), listGenerations(p.id),
      rows(`SELECT id,kind,title,width,height,ai_generated,derived_from,review,shot,format,tags,video_ready,generation_id,created_at FROM assets WHERE artist_id=$1 AND mime='image/jpeg' ORDER BY created_at DESC`, [p.id])]);
    return { identity: all.find((v) => v.is_active) ?? null, versions: all, suggested: traitsFromArtist(artist.identity), imageModel: artist.image_model, generations, library };
  });
  app.post('/api/artists/:id/visual/describe', async (req) => {
    if (!aiConfigured()) throw new UserError('Falta conectar la IA: define ANTHROPIC_API_KEY.', 503);
    return describeTraits(Id.parse(req.params).id, z.object({ assetIds: z.array(id).min(1).max(8) }).parse(req.body).assetIds);
  });
  app.post('/api/artists/:id/visual/identity', async (req) => {
    const b = z.object({ traits: TraitsInput, refs: z.array(z.object({ asset_id: id, role })).min(1).max(8), note: z.string().max(300).optional(), rightsConfirmed: z.boolean() }).parse(req.body);
    if (!b.rightsConfirmed) throw new UserError('Confirma que la persona es adulta y que tienes derecho a usar su imagen.');
    return saveIdentity(Id.parse(req.params).id, b);
  });
  app.post('/api/artists/:id/visual/identity/:version', (req) => { const p = z.object({ id, version: z.coerce.number().int() }).parse(req.params); return activateVersion(p.id, p.version); });
  app.post('/api/artists/:id/visual/generate', async (req) => {
    const b = z.object({ template: z.string().max(40).optional(), shots: z.array(z.object({ shot: z.string().max(40), count: z.number().int().min(1).max(MAX_BATCH).default(1) })).max(MAX_BATCH).optional(), name: z.string().trim().max(120).optional(),
      brief: z.string().max(3000).optional(), outfit: z.string().max(1000).optional(), title: z.string().trim().max(120).optional(), songId: id.nullish(), aspect: z.enum(['1:1', '4:5', '2:3', '3:4', '9:16', '16:9', '21:9']).optional(),
      resolution: z.enum(['1K', '2K', '4K']).optional(), model: Model.optional(), baseAssetId: id.nullish(), baseUse: z.enum(['vary', 'scene', 'outfit']).optional() }).parse(req.body);
    return createCollection({ artistId: Id.parse(req.params).id, ...b });
  });
  app.post('/api/images/:id/:action', async (req) => {
    const p = z.object({ id, action: z.enum(['approve', 'reject', 'regenerate', 'cancel']) }).parse(req.params);
    const b = z.object({ note: z.string().max(1000).optional(), feedback: z.string().trim().max(1000).optional(), model: Model.optional(), sheet: z.boolean().optional() }).parse(req.body ?? {});
    if (p.action === 'approve') return approve(p.id, b);
    if (p.action === 'regenerate') return { id: await regenerate(p.id, b) };
    if (p.action === 'reject') await reject(p.id, b.note); else await cancelGeneration(p.id);
    return { ok: true };
  });
  app.post('/api/assets/:id/exports', async (req) => { const p = Id.parse(req.params); await enqueue('image_exports', { assetId: p.id, asked: true }, { dedupeKey: `exports:${p.id}`, maxAttempts: 3 }); return { ok: true }; });
  app.patch('/api/assets/:id', async (req) => {
    const b = z.object({ title: z.string().trim().min(1).max(200).optional(), tags: z.array(z.string().trim().min(1).max(40)).max(20).optional() }).parse(req.body);
    const a = await one('UPDATE assets SET title=coalesce($2,title), tags=coalesce($3,tags) WHERE id=$1 RETURNING id,title,tags', [Id.parse(req.params).id, b.title ?? null, b.tags ?? null]);
    if (!a) throw new UserError('No encontrado', 404);
    return a;
  });
  app.get('/api/artists/:id/video-kit', (req) => videoKit(Id.parse(req.params).id));
}
