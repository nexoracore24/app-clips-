import { PlatformError } from '../../core/errors.ts';
import { call, download } from '../../core/http.ts';
import { blocked, imageError } from '../../visual/providers/shared.ts';
import { MAX_VIDEO, type VideoProvider } from './types.ts';

// Contrato tomado de los tipos del SDK oficial @runwayml/sdk 4.32.
const API = 'https://api.dev.runwayml.com/v1';
const key = () => process.env.RUNWAYML_API_SECRET;
const headers = () => ({ authorization: `Bearer ${key()}`, 'x-runway-version': '2024-11-06', 'content-type': 'application/json' });
const text = (b: any) => typeof b?.error === 'string' ? b.error : JSON.stringify(b?.error ?? b ?? '').slice(0, 300);
const seconds = [2, 3, 4, 5, 6, 7, 8, 9, 10];

export const runway: VideoProvider = {
  id: 'runway', label: 'Runway', env: 'RUNWAYML_API_SECRET', configured: () => !!key(),
  models: [{ id: 'gen4_turbo', label: 'Gen-4 Turbo', mode: 'animate', seconds }, { id: 'gen4.5', label: 'Gen-4.5', mode: 'animate', seconds }],
  async start(q) {
    const r = await call(`${API}/image_to_video`, { method: 'POST', headers: headers(), timeoutMs: 180_000,
      body: JSON.stringify({ model: q.model, promptImage: `data:${q.image.mime};base64,${q.image.data.toString('base64')}`, promptText: q.prompt.slice(0, 1000), ratio: q.format === '16:9' ? '1280:720' : '720:1280', duration: q.seconds }) });
    if (!r.ok) throw imageError('Runway', 'RUNWAYML_API_SECRET', r, text(r.body));
    return { jobId: r.body.id };
  },
  async poll(id) {
    const r = await call(`${API}/tasks/${encodeURIComponent(id)}`, { headers: headers() });
    if (!r.ok) throw imageError('Runway', 'RUNWAYML_API_SECRET', r, text(r.body));
    if (r.body.status === 'SUCCEEDED') return download(r.body.output[0], { maxBytes: MAX_VIDEO });
    if (r.body.status === 'CANCELLED') throw new PlatformError('permanent', 'runway_canceled', 'La tarea se canceló en Runway.');
    if (r.body.status !== 'FAILED') return null;
    if (/^SAFETY/.test(r.body.failureCode ?? '')) throw blocked(r.body.failure);
    throw new PlatformError('permanent', 'runway_failed', `Runway: ${r.body.failure}`);
  },
};
