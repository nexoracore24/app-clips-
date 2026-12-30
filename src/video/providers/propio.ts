import { PlatformError } from '../../core/errors.ts';
import { call, download } from '../../core/http.ts';
import { MAX_VIDEO, type VideoProvider } from './types.ts';

// El motor de motor/motor.py, instalado en la cuenta de Modal de quien usa la aplicación. Lleva su propio tope mensual.
export const motorUrl = () => (process.env.MOTOR_URL ?? '').replace(/\/+$/, '');
export const motorHeaders = () => ({ authorization: `Bearer ${process.env.MOTOR_KEY}` });
const text = (b: any) => typeof b?.detail === 'string' ? b.detail : 'respuesta inesperada';
function fail(r: { status: number; body: any }): PlatformError {
  if (r.status === 401) return new PlatformError('auth', 'motor_key', 'Tu motor de vídeo no acepta la clave. Revisa «Motor propio» en Conexiones.');
  if (r.status === 429) return new PlatformError('permanent', 'motor_limit', text(r.body));
  return new PlatformError(r.status >= 500 ? 'transient' : 'permanent', 'motor', `Tu motor de vídeo: ${text(r.body)} (${r.status})`);
}

export const propio: VideoProvider = {
  id: 'propio', label: 'Motor propio', env: 'MOTOR_URL y MOTOR_KEY', configured: () => motorUrl().startsWith('https://') && !!process.env.MOTOR_KEY,
  // Precio estimado a partir de los tiempos publicados del modelo, sin medir. Dentro del saldo mensual gratuito no se paga.
  models: [{ id: 'longcat-1.6', label: 'LongCat 1.6 (canta)', mode: 'lipsync', seconds: [60], usd: 0.0175 }],
  async start(r) {
    const b = new FormData(), file = (m: { data: Buffer; mime: string }) => new Blob([new Uint8Array(m.data)], { type: m.mime });
    b.set('imagen', file(r.image), 'imagen'); b.set('voz', file(r.audio!), 'voz.wav'); b.set('texto', r.prompt); b.set('forma', r.format); b.set('hd', r.hd ? '1' : '0');
    const d = await call(`${motorUrl()}/videos`, { method: 'POST', headers: motorHeaders(), body: b, timeoutMs: 180_000 });
    if (!d.ok) throw fail(d);
    return { jobId: String(d.body.id) };
  },
  async poll(id) {
    const r = await call(`${motorUrl()}/videos/${encodeURIComponent(id)}`, { headers: motorHeaders(), timeoutMs: 90_000 });
    if (!r.ok) throw fail(r);
    if (r.body.estado === 'error') throw new PlatformError('permanent', 'motor_failed', `Tu motor de vídeo falló: ${text(r.body)}`);
    return r.body.estado === 'listo' ? download(`${motorUrl()}/videos/${encodeURIComponent(id)}/archivo`, { maxBytes: MAX_VIDEO, headers: motorHeaders() }) : null;
  },
};
