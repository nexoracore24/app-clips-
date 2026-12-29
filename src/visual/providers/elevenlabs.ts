import { PlatformError } from '../../core/errors.ts';
import { call, download } from '../../core/http.ts';
import { blocked, imageError } from './shared.ts';
import type { ImageProvider } from './types.ts';

// POST/GET /v1/flows/image, según https://api.elevenlabs.io/openapi.json
const API = 'https://api.elevenlabs.io/v1/flows/image';
const key = () => process.env.ELEVENLABS_API_KEY;

async function api(url: string, body?: unknown) {
  const r = await call(url, { method: body ? 'POST' : 'GET', headers: { 'xi-api-key': key() ?? '', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, timeoutMs: 120_000 });
  const d = r.body?.detail;
  if (!r.ok) throw imageError('ElevenLabs', 'ELEVENLABS_API_KEY', r, typeof d === 'string' ? d : d?.message ? `${d.code ?? d.status ?? ''} ${d.message}` : JSON.stringify(d ?? ''));
  return r.body;
}

export const elevenlabs: ImageProvider = {
  id: 'elevenlabs', label: 'ElevenLabs', env: 'ELEVENLABS_API_KEY', configured: () => !!key(),
  models: [
    { id: 'gemini-3.1-flash-image', label: 'Nano Banana 2 (rápido)', maxRefs: 14, resolutions: ['1K', '2K', '4K'] },
    { id: 'gemini-3-pro-image', label: 'Nano Banana Pro (más fiel)', maxRefs: 10, resolutions: ['1K', '2K', '4K'] },
    { id: 'gpt-image-2.5-sunburst', label: 'GPT Image 2.5', maxRefs: 10, resolutions: ['1K', '2K', '4K'] },
  ],
  async start(r) {
    const d = await api(API, { model_id: r.model, prompt: r.prompt, aspect_ratio: r.aspect, resolution: r.resolution,
      images: r.references.map((x) => ({ type: 'inline_base64', content_base64: x.data.toString('base64'), mime_type: x.mime })) });
    return { jobId: d.id };
  },
  async poll(id) {
    const d = await api(`${API}/${encodeURIComponent(id)}`);
    if (d.status === 'completed') return download(d.content_url);
    if (d.status !== 'failed') return null;
    if (d.failure_reason === 'moderated') throw blocked(d.error_message);
    const retry = ['timeout', 'model_error', 'internal_error'].includes(d.failure_reason);
    throw new PlatformError(retry ? 'transient' : 'permanent', `eleven_${d.failure_reason}`, `ElevenLabs: ${d.error_message}`, { resetState: true });
  },
};
