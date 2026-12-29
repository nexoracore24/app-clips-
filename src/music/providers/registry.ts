import { UserError } from '../../core/errors.ts';
import { elevenlabs } from './elevenlabs.ts';
import { fal } from './fal.ts';
import { lyria } from './lyria.ts';
import type { MusicModel, MusicProvider } from './types.ts';

// Suno no está: su API es una beta cerrada para socios. Cuando la abra, basta con escribir su adaptador y añadirlo aquí.
export const musicProviders: MusicProvider[] = [elevenlabs, lyria, fal];

/** `choice` = "proveedor:modelo". Sin elección: MUSIC_MODEL o el primero configurado. */
export function pickMusicModel(choice?: string | null): { provider: MusicProvider; model: MusicModel } {
  const all = musicProviders.flatMap((provider) => provider.models.map((model) => ({ provider, model }))), want = choice || process.env.MUSIC_MODEL;
  if (want) {
    const hit = all.find((x) => `${x.provider.id}:${x.model.id}` === want);
    if (!hit) throw new UserError(`Modelo de música desconocido: ${want}`);
    if (!hit.provider.configured()) throw new UserError(`${hit.provider.label} no está configurado: define ${hit.provider.env}.`, 503);
    return hit;
  }
  const hit = all.find((x) => x.provider.configured());
  if (!hit) throw new UserError(`Para grabar canciones define ${musicProviders.map((p) => p.env).join(', ')} (basta con una).`, 503);
  return hit;
}
