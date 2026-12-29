import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { config } from '../core/config.ts';
import { db, one, tx } from '../core/db.ts';
import { UserError } from '../core/errors.ts';
import { musicProviders, pickMusicModel } from './providers/registry.ts';
import { deleteTake, discography, draftText, editDraft, MAX_SECONDS, MIN_SECONDS, recordSong, reviewTake, rewriteSong, writerConfigured, writeSong } from './studio.ts';

const id = z.uuid(), Id = z.object({ id }), seconds = z.number().int().min(MIN_SECONDS).max(MAX_SECONDS), Model = z.string().max(100).regex(/^[\w-]+:[\w./-]+$/);
export function musicStatus() {
  let current: string | null = null; try { const m = pickMusicModel(); current = `${m.provider.label} · ${m.model.label}`; } catch { /* sin proveedor */ }
  return { current, writer: writerConfigured(), dailyLimit: config.musicDailyLimit, minSeconds: MIN_SECONDS, maxSeconds: MAX_SECONDS, providers: musicProviders.map((p) => ({ id: p.id, label: p.label, env: p.env, configured: p.configured(), models: p.models })) };
}
export function musicRoutes(app: FastifyInstance) {
  app.get('/api/artists/:id/discography', async (req) => { const d = await discography(Id.parse(req.params).id); return { ...d, songs: d.songs.map(({ sections, ...s }) => ({ ...s, draft: draftText(sections) })) }; });
  app.post('/api/artists/:id/songs/write', (req) => writeSong(Id.parse(req.params).id, z.object({ title: z.string().trim().max(200).optional(), brief: z.string().trim().max(4000).default(''), seconds: seconds.default(150), instrumental: z.boolean().default(false) }).parse(req.body)));
  app.patch('/api/songs/:id/draft', async (req) => { await editDraft(Id.parse(req.params).id, z.object({ title: z.string().trim().min(1).max(200).optional(), style: z.string().trim().max(2000).optional(), text: z.string().max(12_000).optional(), seconds: seconds.optional(), brief: z.string().max(4000).optional() }).parse(req.body)); return { ok: true }; });
  app.post('/api/songs/:id/rewrite', async (req) => { await rewriteSong(Id.parse(req.params).id, z.object({ brief: z.string().trim().max(4000).optional() }).parse(req.body ?? {}).brief); return { ok: true }; });
  app.post('/api/songs/:id/record', (req) => recordSong(Id.parse(req.params).id, z.object({ usd: z.number().min(0).optional(), model: Model.optional() }).parse(req.body ?? {})));
  app.post('/api/song-takes/:id/:action', async (req) => { const p = z.object({ id, action: z.enum(['approve', 'reject', 'delete']) }).parse(req.params); await (p.action === 'delete' ? deleteTake(p.id) : reviewTake(p.id, p.action)); return { ok: true }; });

  const Release = z.object({ title: z.string().trim().min(1).max(200), kind: z.enum(['single', 'ep', 'album']).default('single'), status: z.enum(['planned', 'released']).default('planned'), release_date: z.iso.date().nullish(), upc: z.string().trim().regex(/^\d{12,13}$/, 'El UPC tiene 12 o 13 cifras').nullish(),
    links: z.array(z.object({ name: z.string().trim().min(1).max(40), url: z.url({ protocol: /^https$/ }) })).max(20).default([]), songIds: z.array(id).max(60).optional() });
  const save = (artistId: string, r: z.infer<typeof Release>, releaseId?: string) => tx(async (c) => {
    const v = [r.title, r.kind, r.status, r.release_date ?? null, r.upc ?? null, JSON.stringify(r.links)];
    const x = releaseId ? await one('UPDATE releases SET title=$2,kind=$3,status=$4,release_date=$5,upc=$6,links=$7 WHERE id=$1 RETURNING *', [releaseId, ...v], c) : await one('INSERT INTO releases(artist_id,title,kind,status,release_date,upc,links) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *', [artistId, ...v], c);
    if (r.songIds) {
      await c.query('UPDATE songs SET release_id=NULL, track_no=NULL WHERE release_id=$1', [x.id]);
      for (const [i, s] of r.songIds.entries()) if (!(await one('UPDATE songs SET release_id=$2, track_no=$3 WHERE id=$1 AND artist_id=$4 RETURNING id', [s, x.id, i + 1, x.artist_id], c))) throw new UserError('Esa canción no es de este artista.');
    }
    return x;
  });
  app.post('/api/artists/:id/releases', (req) => save(Id.parse(req.params).id, Release.parse(req.body)));
  app.patch('/api/releases/:id', async (req) => { const p = Id.parse(req.params), x = await one('SELECT * FROM releases WHERE id=$1', [p.id]); if (!x) throw new UserError('Lanzamiento no encontrado', 404); return save(x.artist_id, Release.parse({ ...x, ...(req.body as object) }), p.id); });
  app.delete('/api/releases/:id', async (req) => { await db().query('DELETE FROM releases WHERE id=$1', [Id.parse(req.params).id]); return { ok: true }; });
}
