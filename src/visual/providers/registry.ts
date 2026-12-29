import { UserError } from '../../core/errors.ts';
import { bfl } from './bfl.ts';
import { elevenlabs } from './elevenlabs.ts';
import { gemini } from './gemini.ts';
import { openai } from './openai.ts';
import type { ImageModel, ImageProvider } from './types.ts';

export const imageProviders: ImageProvider[] = [elevenlabs, gemini, openai, bfl];
export const imagesConfigured = () => imageProviders.some((p) => p.configured());

/** `choice` = "proveedor" o "proveedor:modelo". Sin elección: IMAGE_MODEL o el primero configurado. */
export function pickModel(...choices: (string | null | undefined)[]): { provider: ImageProvider; model: ImageModel } {
  const first = choices.find(Boolean) ?? process.env.IMAGE_MODEL;
  const [pid, mid] = first ? [first.split(':')[0], first.split(':').slice(1).join(':')] : [imageProviders.find((p) => p.configured())?.id, ''];
  if (!pid) throw new UserError(`Falta conectar un generador de imágenes: define ${imageProviders.map((p) => p.env).join(', ')} (basta con uno).`, 503);
  const provider = imageProviders.find((p) => p.id === pid);
  if (!provider) throw new UserError(`Generador de imágenes desconocido: ${pid}`);
  if (!provider.configured()) throw new UserError(`${provider.label} no está configurado: define ${provider.env}.`, 503);
  // Un modelo más nuevo que esta lista se acepta igual, con los límites del modelo principal.
  const model = mid ? provider.models.find((m) => m.id === mid) ?? { ...provider.models[0]!, id: mid, label: mid } : provider.models[0]!;
  if (!/^[\w.-]+$/.test(model.id)) throw new UserError('Modelo no válido');
  return { provider, model };
}
