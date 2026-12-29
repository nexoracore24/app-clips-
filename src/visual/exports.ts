import { one, rows } from '../core/db.ts';
import { UserError } from '../core/errors.ts';
import { cropImage, type Asset } from '../core/media.ts';
import { notify } from '../core/notify.ts';
import type { Handler } from '../core/queue.ts';
import { FORMATS } from './catalog.ts';
import { faces, type Box } from './faces.ts';

const MAX_UPSCALE = 1.6, MIN_KEPT = 0.55;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** Mayor recorte posible con la forma pedida, centrado en el rostro. null = saldría mal: poca resolución, demasiado recorte o rostro cortado. */
export function cropFor(img: { w: number; h: number }, face: Box | null, out: { id: string; w: number; h: number }, minKept = MIN_KEPT) {
  const r = out.w / out.h, f = face && { x: face.x * img.w, y: face.y * img.h, w: face.w * img.w, h: face.h * img.h };
  let w = Math.min(img.w, img.h * r), h = w / r;
  if (out.id === 'avatar') { if (!f) return null; w = h = Math.min(w, f.h * 2.6); }
  else if ((w * h) / (img.w * img.h) < minKept) return null;
  if (out.w / w > MAX_UPSCALE) return null;
  const cx = f ? f.x + f.w / 2 : img.w / 2, cy = f ? f.y + f.h / 2 : img.h / 2;
  const x = clamp(cx - w / 2, 0, img.w - w), y = clamp(cy - h * (out.id === 'avatar' ? 0.5 : 0.4), 0, img.h - h);
  if (f && (f.x < x - 1 || f.y < y - 1 || f.x + f.w > x + w + 1 || f.y + f.h > y + h + 1)) return null;
  return { x: Math.floor(x), y: Math.floor(y), w: Math.floor(w), h: Math.floor(h) };
}

export async function makeExports(assetId: string): Promise<{ made: string[]; skipped: string[] }> {
  const a = await one<Asset>('SELECT * FROM assets WHERE id=$1', [assetId]);
  if (!a || a.mime !== 'image/jpeg') throw new UserError('Solo se pueden adaptar imágenes.');
  if (a.review !== 'approved') throw new UserError('Aprueba la imagen antes de adaptarla.');
  const box: Box | null = a.face?.box ?? await faces.analyze(a).then((f) => f[0]?.box ?? null, () => null);
  const g = a.generation_id ? await one('SELECT spec FROM image_generations WHERE id=$1', [a.generation_id]) : null;
  const done = new Set((await rows('SELECT format FROM assets WHERE derived_from=$1', [a.id])).map((x) => x.format));
  const made: string[] = [], skipped: string[] = [];
  for (const f of FORMATS) {
    if (done.has(f.id)) continue;
    // Una imagen con texto no se recorta: se cortarían las letras.
    const crop = cropFor({ w: a.width!, h: a.height! }, box, f, g?.spec.title ? 0.97 : undefined);
    if (!crop || (f.id === 'avatar' && g?.spec.title)) { skipped.push(f.label); continue; }
    await cropImage(a, crop, f, { artistId: a.artist_id, kind: a.kind, title: `${a.title} · ${f.label}`, aiGenerated: a.ai_generated, derivedFrom: a.id, shot: a.shot ?? undefined, format: f.id });
    made.push(f.label);
  }
  return { made, skipped };
}

export const exportsHandler: Handler = {
  async run(job) {
    const r = await makeExports(job.payload.assetId);
    if (job.payload.asked) await notify('info', r.made.length ? `Formatos listos: ${r.made.join(', ')}` : 'No hay formatos nuevos', r.skipped.length ? `Con esta imagen no salen bien: ${r.skipped.join(', ')}. Genera una con esa forma o más resolución.` : '');
  },
  async onDead(_j, e) { await notify('error', 'No se pudieron crear los formatos', e.message.slice(0, 300)); },
};
