import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { aiConfigured, NO_AI } from '../artists/ai.ts';
import { config } from '../core/config.ts';
import { db } from '../core/db.ts';
import { UserError } from '../core/errors.ts';
import { LOOKS, LYRIC_STYLES } from './compose.ts';
import { CUTS, type Cut } from './cuts.ts';
import { clipById, createClip, createImages, createRender, createTakes, detail, editScene, listClips, mergeScene, nudge, replan, reviewRender, reviewTake, splitScene } from './engine.ts';
import { MOTIONS, SINGABLE, VIDEO_SHOTS, type Motion } from './plan.ts';
import { pickVideoModel, videoProviders } from './providers/registry.ts';
import { createShorts, cutVideo, editShort, listShorts, MAX_SHORTS, reviewShorts, scheduleShorts, SHORT_FORMATS, shortsMaterial } from './shorts.ts';
import { attachVoice, editSong, prepareVoice, voiceToolsConfigured } from './song.ts';

const id = z.uuid(), Id = z.object({ id });
const Model = z.string().max(100).regex(/^[\w-]+:[\w./-]+$/), Format = z.enum(['16:9', '9:16']), ms = z.number().int().min(0).max(3600_000);
const settings = { pace: z.enum(['slow', 'medium', 'fast']), sing: z.number().int().min(0).max(40), animate: z.number().int().min(0).max(40), director: z.enum(['ai', 'template']),
  look: z.enum(Object.keys(LOOKS) as [keyof typeof LOOKS]), lyrics: z.boolean(), title: z.boolean(), hd: z.boolean() };
const Settings = z.object({ pace: settings.pace.default('medium'), sing: settings.sing.default(0), animate: settings.animate.default(0), director: settings.director.default('template'), look: settings.look.default('none'), lyrics: settings.lyrics.default(false), title: settings.title.default(true), hd: settings.hd.default(false) });

export function videoStatus() {
  const current = (mode: 'animate' | 'lipsync') => { try { const m = pickVideoModel(mode); return `${m.provider.label} · ${m.model.label}`; } catch { return null; } };
  return { animate: current('animate'), lipsync: current('lipsync'), voiceTools: voiceToolsConfigured(), dailySeconds: config.videoDailySeconds, singable: SINGABLE, shots: VIDEO_SHOTS,
    providers: videoProviders.map((p) => ({ id: p.id, label: p.label, env: p.env, configured: p.configured(), models: p.models })),
    motions: Object.entries(MOTIONS).map(([k, v]) => ({ id: k, label: v.label })), maxShorts: MAX_SHORTS, shortFormats: SHORT_FORMATS, lyricStyles: Object.entries(LYRIC_STYLES).map(([id, label]) => ({ id, label })), looks: Object.entries(LOOKS).map(([k, v]) => ({ id: k, label: v.label })) };
}
const director = (d?: string) => { if (d === 'ai' && !aiConfigured()) throw new UserError(`${NO_AI} O usa el guion automático.`, 503); };

export function videoRoutes(app: FastifyInstance) {
  app.patch('/api/songs/:id', async (req) => {
    const b = z.object({ title: z.string().trim().min(1).max(200).optional(), notes: z.string().max(8000).optional(), lyrics: z.string().max(20_000).optional(), audio_asset_id: id.nullable().optional(), vocals_asset_id: id.nullable().optional(), cover_asset_id: id.nullable().optional() }).parse(req.body), p = Id.parse(req.params);
    const s = await editSong(p.id, b);
    if (b.vocals_asset_id) try { await attachVoice(p.id, b.vocals_asset_id); } catch (e) { await editSong(p.id, { vocals_asset_id: null }); throw e; }
    return { id: s.id };
  });
  app.post('/api/songs/:id/voice', async (req) => { await prepareVoice(Id.parse(req.params).id); return { ok: true }; });

  app.get('/api/artists/:id/videoclips', (req) => listClips(Id.parse(req.params).id));
  app.post('/api/artists/:id/videoclips', (req) => {
    const b = z.object({ songId: id, title: z.string().trim().max(200).optional(), concept: z.string().max(4000).optional(), format: Format.default('16:9'), settings: Settings }).parse(req.body);
    director(b.settings.director); return createClip(Id.parse(req.params).id, b);
  });
  app.get('/api/videoclips/:id', (req) => detail(Id.parse(req.params).id));
  app.patch('/api/videoclips/:id', async (req) => {
    const p = Id.parse(req.params), b = z.object({ title: z.string().trim().min(1).max(200).optional(), concept: z.string().max(4000).optional(), settings: z.object(settings).partial().optional() }).parse(req.body);
    await clipById(p.id); await db().query('UPDATE videoclips SET title=coalesce($2,title), concept=coalesce($3,concept), settings=settings||coalesce($4,\'{}\'::jsonb), updated_at=now() WHERE id=$1', [p.id, b.title ?? null, b.concept ?? null, b.settings ?? null]);
    return { ok: true };
  });
  app.delete('/api/videoclips/:id', async (req) => { await db().query('DELETE FROM videoclips WHERE id=$1', [Id.parse(req.params).id]); return { ok: true }; });
  app.post('/api/videoclips/:id/plan', async (req) => { const b = z.object(settings).partial().parse(req.body ?? {}); director(b.director); await replan(Id.parse(req.params).id, b); return { ok: true }; });
  app.post('/api/videoclips/:id/images', (req) => { const b = z.object({ count: z.number().int().min(1), model: z.string().max(100).regex(/^[\w.-]+(:[\w.-]+)?$/).optional() }).parse(req.body); return createImages(Id.parse(req.params).id, b.count, b.model); });
  const Take = z.object({ sceneIds: z.array(id).min(1).max(100).optional(), feedback: z.string().trim().max(1000).optional(), model: Model.optional(), overTake: id.optional() });
  app.post('/api/videoclips/:id/estimate', (req) => createTakes(Id.parse(req.params).id, Take.parse(req.body)));
  app.post('/api/videoclips/:id/takes', (req) => createTakes(Id.parse(req.params).id, Take.extend({ seconds: z.number().positive() }).parse(req.body)));
  app.post('/api/videoclips/:id/renders', (req) => createRender(Id.parse(req.params).id, z.object({ kind: z.enum(['draft', 'full', 'teaser']), format: Format.optional(), fromMs: ms.optional(), toMs: ms.optional() }).parse(req.body)));

  app.patch('/api/scenes/:id', async (req) => {
    await editScene(Id.parse(req.params).id, z.object({ mode: z.enum(['camera', 'animate', 'lipsync', 'footage']).optional(), shot: z.enum(VIDEO_SHOTS).optional(), description: z.string().max(2000).optional(), motion: z.enum(Object.keys(MOTIONS) as [Motion, ...Motion[]]).optional(),
      transition: z.enum(['cut', 'fade', 'flash']).optional(), image_asset_id: id.nullable().optional(), footage_asset_id: id.nullable().optional(), footage_offset_ms: ms.optional(), end_ms: ms.optional(), overlay: z.string().trim().max(120).optional(), look: z.enum(Object.keys(LOOKS) as [keyof typeof LOOKS]).nullable().optional() }).parse(req.body));
    return { ok: true };
  });
  app.post('/api/scenes/:id/:action', async (req) => { const p = z.object({ id, action: z.enum(['split', 'merge']) }).parse(req.params); await (p.action === 'split' ? splitScene : mergeScene)(p.id); return { ok: true }; });
  app.post('/api/takes/:id/:action', async (req) => {
    const p = z.object({ id, action: z.enum(['approve', 'reject', 'cancel', 'nudge']) }).parse(req.params), b = z.object({ offsetMs: z.number().int().min(-450).max(450).optional() }).parse(req.body ?? {});
    if (p.action === 'nudge') await nudge(p.id, b.offsetMs ?? 0); else await reviewTake(p.id, p.action);
    return { ok: true };
  });
  app.post('/api/renders/:id/:action', async (req) => { const p = z.object({ id, action: z.enum(['approve', 'reject']) }).parse(req.params); await reviewRender(p.id, p.action); return { ok: true }; });

  // ---- Vídeos para redes
  const Look = z.enum(Object.keys(LOOKS) as [keyof typeof LOOKS]), Lyrics = z.enum(Object.keys(LYRIC_STYLES) as [keyof typeof LYRIC_STYLES]), text = z.string().trim().max(90), ids = z.array(id).min(1).max(200);
  app.get('/api/artists/:id/shorts', (req) => listShorts(Id.parse(req.params).id));
  app.get('/api/artists/:id/shorts/material', (req) => { const b = z.object({ songId: id, format: Format.default('9:16') }).parse(req.query); return shortsMaterial(Id.parse(req.params).id, b.songId, b.format); });
  app.post('/api/artists/:id/shorts', (req) => createShorts(Id.parse(req.params).id, z.object({ songId: id, count: z.number().int().min(1).max(MAX_SHORTS), length: z.enum(['short', 'medium', 'long', 'minute', 'mix']).default('mix'), format: Format.default('9:16'), pace: settings.pace.default('medium'),
    lyrics: z.union([Lyrics, z.literal('mix')]).default('mix'), look: z.union([Look, z.literal('mix')]).default('none'), hooks: z.array(text.min(1)).max(MAX_SHORTS).default([]), ending: text.default(''), videoIds: z.array(id).max(20).default([]), solo: z.boolean().default(false), imageIds: z.array(id).max(40).default([]) }).parse(req.body)));
  app.post('/api/artists/:id/shorts/cuts', (req) => cutVideo(Id.parse(req.params).id, z.object({ songId: id, videoId: id, format: Format.default('9:16'), cuts: z.array(z.enum(Object.keys(CUTS) as [Cut])).min(1).max(3).default(['full', 'medium', 'close']), hooks: z.array(text.min(1)).max(3).default([]), ending: text.default(''), startAt: z.number().min(0).max(3600).optional() }).parse(req.body)));
  app.post('/api/artists/:id/shorts/schedule', (req) => scheduleShorts(Id.parse(req.params).id, z.object({ ids, accountIds: z.array(id).min(1).max(20), from: z.iso.date(), perDay: z.number().int().min(1).max(5).default(1), everyDays: z.number().int().min(1).max(30).default(1), hour: z.number().int().min(0).max(23).optional() }).parse(req.body)));
  app.post('/api/shorts/review', (req) => { const b = z.object({ ids, action: z.enum(['approve', 'reject']) }).parse(req.body); return reviewShorts(b.ids, b.action); });
  app.patch('/api/shorts/:id', async (req) => { await editShort(Id.parse(req.params).id, z.object({ hook: text.optional(), ending: text.optional(), caption: z.string().trim().max(2000).optional(), lyrics: Lyrics.optional(), look: Look.optional() }).parse(req.body)); return { ok: true }; });
  app.post('/api/shorts/:id/again', async (req) => { await editShort(Id.parse(req.params).id, {}, true); return { ok: true }; });
}
