import { PlatformError } from '../../core/errors.ts';
import { call, download } from '../../core/http.ts';
import { imageError } from '../../visual/providers/shared.ts';
import { MAX_VIDEO, type Media, type VideoProvider } from './types.ts';

// Contrato tomado del SDK oficial @fal-ai/client 1.11 (cola, subida de archivos y tipos de cada modelo). Pago por uso, sin suscripción.
const QUEUE = 'https://queue.fal.run', UPLOAD = 'https://rest.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3';
const key = () => process.env.FAL_KEY;
const headers = () => ({ authorization: `Key ${key()}`, 'content-type': 'application/json' });
const DAY = JSON.stringify({ expiration_duration_seconds: 86_400 }); // la foto, la voz y el resultado se borran de fal en un día
const fail = (r: Parameters<typeof imageError>[2]) => { const d = r.body?.detail ?? r.body?.message; return imageError('fal.ai', 'FAL_KEY', r, typeof d === 'string' ? d : Array.isArray(d) ? d.map((x) => x?.msg).join('. ') : ''); };

/** Todavía no se ha pedido el vídeo: si falla aquí no se ha cobrado nada y se puede repetir. */
async function upload(m: Media, name: string): Promise<string> {
  try {
    const r = await call(UPLOAD, { method: 'POST', headers: { ...headers(), 'x-fal-object-lifecycle': DAY }, body: JSON.stringify({ content_type: m.mime, file_name: name }) });
    if (!r.ok) throw fail(r);
    const put = await call(r.body.upload_url, { method: 'PUT', headers: { 'content-type': m.mime }, body: new Uint8Array(m.data), timeoutMs: 180_000 });
    if (!put.ok) throw new PlatformError('transient', 'fal_upload', `fal.ai no aceptó el archivo (${put.status})`);
    return r.body.file_url;
  } catch (e) {
    if (e instanceof PlatformError && e.code === 'network') throw new PlatformError('transient', 'fal_upload', 'Se cortó la subida a fal.ai. No se ha cobrado nada.');
    throw e;
  }
}

/** Pone un trabajo en la cola de cualquier modelo de fal.ai. */
export async function falStart(model: string, input: object): Promise<{ jobId: string }> {
  const d = await call(`${QUEUE}/${model}`, { method: 'POST', headers: { ...headers(), 'x-fal-object-lifecycle-preference': DAY }, timeoutMs: 180_000, body: JSON.stringify(input) });
  if (!d.ok) throw fail(d);
  // La cola consulta por aplicación (dos primeros tramos), no por el modelo entero.
  return { jobId: `${model.split('/').slice(0, 2).join('/')}/requests/${d.body.request_id}` };
}
/** El resultado del modelo, o null si aún trabaja. */
export async function falPoll(id: string): Promise<any> {
  const s = await call(`${QUEUE}/${id}/status`, { headers: headers() });
  if (!s.ok) throw fail(s);
  if (s.body.status !== 'COMPLETED') return null;
  const r = await call(`${QUEUE}/${id}`, { headers: headers() });
  if (!r.ok) throw fail(r);
  return r.body;
}

export const fal: VideoProvider = {
  id: 'fal', label: 'fal.ai', env: 'FAL_KEY', configured: () => !!key(),
  models: [
    { id: 'fal-ai/creatify/aurora', label: 'Aurora (canta)', mode: 'lipsync', seconds: [59], usd: 0.14 },
    { id: 'fal-ai/bytedance/omnihuman/v1.5', label: 'OmniHuman 1.5 (canta)', mode: 'lipsync', seconds: [59], hdSeconds: [29], usd: 0.16 },
    { id: 'fal-ai/kling-video/ai-avatar/v2/pro', label: 'Kling Avatar 2 Pro (canta)', mode: 'lipsync', seconds: [59], usd: 0.115 },
    { id: 'fal-ai/kling-video/ai-avatar/v2/standard', label: 'Kling Avatar 2 (canta, el más barato)', mode: 'lipsync', seconds: [59], usd: 0.0562 },
  ],
  async start(r) {
    const [image_url, audio_url] = await Promise.all([upload(r.image, r.image.mime === 'image/png' ? 'imagen.png' : 'imagen.jpg'), upload(r.audio!, 'voz.wav')]);
    return falStart(r.model, { image_url, audio_url, prompt: r.prompt, ...(r.model.includes('kling') ? {} : { resolution: r.hd ? '1080p' : '720p' }) });
  },
  async poll(id) {
    const r = await falPoll(id); if (!r) return null;
    if (!r.video?.url) throw new PlatformError('permanent', 'fal_empty', 'fal.ai terminó sin entregar ningún vídeo.');
    return download(r.video.url, { maxBytes: MAX_VIDEO });
  },
};
