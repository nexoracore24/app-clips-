import { PlatformError } from '../../core/errors.ts';
import { call, download } from '../../core/http.ts';
import { blocked, imageError } from '../../visual/providers/shared.ts';
import { MAX_VIDEO, type VideoProvider } from './types.ts';

// POST/GET /v1/flows/video y /v1/lipsync, según https://api.elevenlabs.io/openapi.json. El vídeo exige el plan Pro.
const ROOT = 'https://api.elevenlabs.io/v1', API = `${ROOT}/flows/video`;
const key = () => process.env.ELEVENLABS_API_KEY;

async function api(url: string, body?: unknown) {
  const multipart = body instanceof FormData;
  const r = await call(url, { method: body ? 'POST' : 'GET', headers: { 'xi-api-key': key() ?? '', ...(body && !multipart ? { 'content-type': 'application/json' } : {}) }, body: multipart ? body : body ? JSON.stringify(body) : undefined, timeoutMs: 180_000 });
  const d = r.body?.detail;
  if (!r.ok) throw imageError('ElevenLabs', 'ELEVENLABS_API_KEY', r, typeof d === 'string' ? d : d?.message ? `${d.code ?? d.status ?? ''} ${d.message}` : JSON.stringify(d ?? ''));
  return r.body;
}
const inline = (x: { data: Buffer; mime: string }) => ({ type: 'inline_base64', content_base64: x.data.toString('base64'), mime_type: x.mime });

export const elevenlabs: VideoProvider = {
  id: 'elevenlabs', label: 'ElevenLabs', env: 'ELEVENLABS_API_KEY', configured: () => !!key(),
  models: [
    { id: 'veo-3.1-fast-generate-001', label: 'Veo 3.1 Fast', mode: 'animate', seconds: [4, 6, 8], hdSeconds: [8] },
    { id: 'veo-3.1-generate-001', label: 'Veo 3.1', mode: 'animate', seconds: [4, 6, 8], hdSeconds: [8] },
    { id: 'creatify-aurora-2', label: 'Aurora 2 (canta)', mode: 'lipsync', seconds: [59] },
    { id: 'eleven_lipsync_v1', label: 'Lipsync (sobre un vídeo)', mode: 'lipsync', fromVideo: true, seconds: [59] },
  ],
  async start(r) {
    if (r.video) {
      const f = new FormData(); f.set('model_id', r.model);
      f.set('video_file', new Blob([new Uint8Array(r.video.data)], { type: r.video.mime }), 'plano.mp4');
      f.set('audio_file', new Blob([new Uint8Array(r.audio!.data)], { type: r.audio!.mime }), 'voz.wav');
      return { jobId: `lipsync/${(await api(`${ROOT}/lipsync`, f)).lipsync_id}` };
    }
    const resolution = r.hd ? '1080p' : '720p';
    const d = await api(API, r.audio ? { model_id: r.model, image: inline(r.image), audio: inline(r.audio), resolution }
      : { model_id: r.model, prompt: r.prompt, duration_secs: r.seconds, aspect_ratio: r.format, resolution, generate_audio: false, start_frame: inline(r.image) });
    return { jobId: d.id };
  },
  async poll(id) {
    if (id.startsWith('lipsync/')) {
      const d = await api(`${ROOT}/lipsync/${encodeURIComponent(id.slice(8))}`);
      if (d.status === 'completed') return download(d.outputs.synced_video, { maxBytes: MAX_VIDEO });
      if (['failed', 'rejected'].includes(d.status)) throw new PlatformError('permanent', `lipsync_${d.status}`, `ElevenLabs no pudo sincronizar los labios: ${d.error?.message ?? d.status}`);
      return null;
    }
    const d = await api(`${API}/${encodeURIComponent(id)}`);
    if (d.status === 'completed') return download(d.content_url, { maxBytes: MAX_VIDEO });
    if (d.status !== 'failed') return null;
    if (d.failure_reason === 'moderated') throw blocked(d.error_message);
    const retry = ['timeout', 'model_error', 'internal_error'].includes(d.failure_reason); // los fallos no se cobran
    throw new PlatformError(retry ? 'transient' : 'permanent', `eleven_${d.failure_reason}`, `ElevenLabs: ${d.error_message}`, { resetState: true });
  },
};
