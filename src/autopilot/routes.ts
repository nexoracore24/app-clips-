import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { rows } from '../core/db.ts';
import { MOVES } from '../video/perform.ts';
import { team } from './agents.ts';
import { cancelProduction, continueProduction, estimate, listProductions, PhotoConfig, pilotOf, productionView, ReleaseConfig, setPilot, spentThisMonth, startProduction, type Config } from './engine.ts';

const Id = z.object({ id: z.uuid() }), usd = z.number().min(0).max(1000);
export const pilotStatus = () => ({ moves: Object.entries(MOVES).map(([id, m]) => ({ id, label: m.label })) });
export function pilotRoutes(app: FastifyInstance) {
  const read = (b: any): { kind: 'release' | 'photo'; config: Config } => b?.kind === 'photo' ? { kind: 'photo', config: PhotoConfig.parse(b.config) as Config } : { kind: 'release', config: ReleaseConfig.parse(b?.config ?? {}) };
  app.post('/api/artists/:id/productions/estimate', (req) => { const { kind, config } = read(req.body); return estimate(Id.parse(req.params).id, kind, config); });
  app.post('/api/artists/:id/productions', async (req) => {
    const { kind, config } = read(req.body), b = z.object({ budget: usd, rightsConfirmed: kind === 'photo' ? z.literal(true, 'Confirma que tienes permiso para usar esa foto') : z.unknown().optional() }).parse(req.body);
    return { id: (await startProduction(Id.parse(req.params).id, kind, config, b.budget)).id };
  });
  app.get('/api/productions', (req) => listProductions(z.object({ artistId: z.uuid().optional() }).parse(req.query).artistId ?? null));
  app.get('/api/productions/:id', (req) => productionView(Id.parse(req.params).id));
  app.post('/api/productions/:id/continue', async (req) => { await continueProduction(Id.parse(req.params).id, z.object({ skip: z.boolean().optional(), addUsd: usd.optional() }).parse(req.body ?? {})); return { ok: true }; });
  app.post('/api/productions/:id/cancel', async (req) => { await cancelProduction(Id.parse(req.params).id); return { ok: true }; });
  app.get('/api/agents', (req) => team(z.object({ artistId: z.uuid().optional() }).parse(req.query).artistId ?? null));
  app.get('/api/autopilots', () => rows('SELECT * FROM autopilots'));
  app.get('/api/artists/:id/autopilot', async (req) => { const { id } = Id.parse(req.params); return { pilot: await pilotOf(id) ?? null, spentMonth: await spentThisMonth(id) }; });
  app.put('/api/artists/:id/autopilot', (req) => setPilot(Id.parse(req.params).id, z.object({ enabled: z.boolean(), everyDays: z.number().int().min(1).max(90), config: ReleaseConfig.omit({ songId: true }), budget: usd, monthly: usd }).parse(req.body)));
}
