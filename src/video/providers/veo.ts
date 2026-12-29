import { PlatformError } from '../../core/errors.ts';
import { call, download } from '../../core/http.ts';
import { blocked, imageError } from '../../visual/providers/shared.ts';
import { MAX_VIDEO, type VideoProvider } from './types.ts';

const API = 'https://generativelanguage.googleapis.com/v1beta';
const key = () => process.env.GEMINI_API_KEY;
const headers = () => ({ 'x-goog-api-key': key() ?? '', 'content-type': 'application/json' });

export const veo: VideoProvider = {
  id: 'veo', label: 'Google Veo', env: 'GEMINI_API_KEY', configured: () => !!key(),
  models: [
    { id: 'veo-3.1-fast-generate-preview', label: 'Veo 3.1 Fast', mode: 'animate', seconds: [4, 6, 8], hdSeconds: [8] },
    { id: 'veo-3.1-generate-preview', label: 'Veo 3.1', mode: 'animate', seconds: [4, 6, 8], hdSeconds: [8] },
  ],
  async start(q) {
    const r = await call(`${API}/models/${encodeURIComponent(q.model)}:predictLongRunning`, { method: 'POST', headers: headers(), timeoutMs: 180_000, body: JSON.stringify({
      instances: [{ prompt: q.prompt, image: { bytesBase64Encoded: q.image.data.toString('base64'), mimeType: q.image.mime } }],
      parameters: { aspectRatio: q.format, resolution: q.hd ? '1080p' : '720p', durationSeconds: q.seconds, personGeneration: 'allow_adult' },
    }) });
    if (!r.ok) throw imageError('Google', 'GEMINI_API_KEY', r, r.body?.error?.message ?? '');
    return { jobId: r.body.name };
  },
  async poll(name) {
    if (!/^[\w./-]+$/.test(name)) throw new PlatformError('permanent', 'veo_name', 'Respuesta inesperada de Google');
    const r = await call(`${API}/${name}`, { headers: headers() });
    if (!r.ok) throw imageError('Google', 'GEMINI_API_KEY', r, r.body?.error?.message ?? '');
    if (!r.body.done) return null;
    if (r.body.error) throw /safety|policy|blocked/i.test(r.body.error.message) ? blocked(r.body.error.message) : new PlatformError('permanent', 'veo_error', `Google: ${r.body.error.message}`);
    const out = r.body.response?.generateVideoResponse, uri = out?.generatedSamples?.[0]?.video?.uri;
    if (!uri) throw blocked((out?.raiMediaFilteredReasons ?? []).join(' '));
    if (!new URL(uri).hostname.endsWith('.googleapis.com')) throw new PlatformError('permanent', 'veo_host', 'Dirección de descarga inesperada');
    return download(uri, { maxBytes: MAX_VIDEO, headers: { 'x-goog-api-key': key() ?? '' } });
  },
};
