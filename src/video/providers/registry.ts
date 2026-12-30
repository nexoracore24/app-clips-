import { UserError } from '../../core/errors.ts';
import { elevenlabs } from './elevenlabs.ts';
import { fal } from './fal.ts';
import { runway } from './runway.ts';
import { propio } from './propio.ts';
import type { VideoModel, VideoProvider } from './types.ts';
import { veo } from './veo.ts';

export const videoProviders: VideoProvider[] = [propio, fal, elevenlabs, veo, runway];

/** `choice` = "proveedor:modelo". Sin elección: VIDEO_MODEL o LIPSYNC_MODEL, o el primero configurado que sepa hacerlo. */
export function pickVideoModel(mode: VideoModel['mode'], choice?: string | null, fromVideo = false): { provider: VideoProvider; model: VideoModel } {
  const want = choice || (mode === 'animate' ? process.env.VIDEO_MODEL : fromVideo ? undefined : process.env.LIPSYNC_MODEL);
  const all = videoProviders.flatMap((provider) => provider.models.filter((m) => m.mode === mode && !!m.fromVideo === fromVideo).map((model) => ({ provider, model })));
  if (want) {
    const hit = all.find((x) => `${x.provider.id}:${x.model.id}` === want);
    if (!hit) throw new UserError(`Modelo de vídeo desconocido para esta escena: ${want}`);
    if (!hit.provider.configured()) throw new UserError(`${hit.provider.label} no está configurado: define ${hit.provider.env}.`, 503);
    return hit;
  }
  const hit = all.find((x) => x.provider.configured());
  if (!hit) throw new UserError(`${mode === 'animate' ? 'Para animar imágenes' : 'Para que el artista cante a cámara'} define ${[...new Set(all.map((x) => x.provider.env))].join(' o ')}. Mientras tanto usa «Movimiento de cámara», que no cuesta nada.`, 503);
  return hit;
}
