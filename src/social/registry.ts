import { UserError } from '../core/errors.ts';
import type { Asset } from '../core/media.ts';
import { facebook } from './facebook.ts';
import { instagram } from './instagram.ts';
import { tiktok } from './tiktok.ts';
import { fullCaption, type Connector, type Platform, type TargetContent } from './types.ts';
import { youtube } from './youtube.ts';

/** Añadir una red = escribir un Connector y ponerlo aquí. */
export const connectors: Record<Platform, Connector> = { instagram, tiktok, youtube, facebook };

export function connector(p: string): Connector {
  if (!Object.hasOwn(connectors, p)) throw new UserError('Red social no compatible');
  return connectors[p as Platform];
}

/** Comprueba el contenido antes de programarlo, para no descubrir el fallo a la hora de publicar. */
export function validateContent(platform: string, c: TargetContent, assets: Asset[]): string[] {
  const k = connector(platform), f = k.formats.find((f) => f.id === c.format);
  if (!f) return [`${k.label} no admite el formato «${c.format}».`];
  const e: string[] = [];
  if (assets.length < f.min || assets.length > f.max) e.push(f.min === f.max ? `${f.label} necesita ${f.min} archivo.` : `${f.label} admite de ${f.min} a ${f.max} archivos.`);
  for (const a of assets) {
    const video = a.kind === 'video';
    if (a.kind === 'audio') { e.push('El audio no se publica solo: necesita ir dentro de un vídeo.'); continue; }
    if (f.media === 'video' && !video) e.push(`${f.label} necesita un vídeo.`);
    if (f.media === 'image' && video) e.push(`${f.label} necesita imágenes.`);
    if (video && f.vertical && a.width && a.height && a.width > a.height) e.push(`«${a.title}» es horizontal. Usa «Crear versión vertical» en Medios.`);
    const sec = (a.duration_ms ?? 0) / 1000;
    if (video && f.minSec && sec < f.minSec) e.push(`${f.label} necesita al menos ${f.minSec} s.`);
    if (video && f.maxSec && sec > f.maxSec) e.push(`${f.label} admite hasta ${f.maxSec} s y el vídeo dura ${Math.round(sec)} s.`);
  }
  const text = fullCaption(c);
  if (text.length > k.captionMax) e.push(`El texto tiene ${text.length} caracteres y ${k.label} admite ${k.captionMax}.`);
  if (k.titleMax && c.title.length > k.titleMax) e.push(`El título supera ${k.titleMax} caracteres.`);
  if ((text.match(/#[\p{L}\p{N}_]+/gu) ?? []).length > k.hashtagMax) e.push(`${k.label} admite hasta ${k.hashtagMax} hashtags.`);
  if (!assets.length && !text) e.push('La publicación está vacía.');
  return [...new Set([...e, ...(k.validate?.(c, assets) ?? [])])];
}
