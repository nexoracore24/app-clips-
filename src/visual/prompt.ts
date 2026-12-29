import { ROLES, type RefRole, type Shot } from './catalog.ts';
import type { Traits } from './identity.ts';
import type { Aspect, Resolution } from './providers/types.ts';

export type BaseUse = 'vary' | 'scene' | 'outfit';
export interface Spec {
  aspect: Aspect; resolution: Resolution; brief: string; outfit: string; title: string; songId?: string | null;
  baseAssetId?: string | null; baseUse?: BaseUse; feedback: string[];
}
const BASE: Record<BaseUse, string> = {
  vary: 'the image to start from. Keep its place, light and mood, and make a new variation',
  scene: 'the location, light and composition only. Ignore any person in it',
  outfit: 'the clothes only. Ignore the face of whoever wears them',
};
const line = (label: string, v?: string) => v?.trim() ? `${label}: ${v.trim().replace(/\s+/g, ' ')}` : '';

/** Cada referencia se numera y se dice para qué sirve; lo que no debe cambiar se escribe siempre igual. */
export function buildPrompt(p: { shot: Shot; spec: Spec; traits: Traits; refs: RefRole[]; song?: { title: string; notes: string } | null; strict?: boolean }): string {
  const { shot, spec, traits: t, refs } = p, n = refs.length, out: string[] = [];
  const base = spec.baseAssetId ? `Reference image ${n + 1} shows ${BASE[spec.baseUse ?? 'vary']}.` : '';
  if (shot.id === 'casting') {
    out.push('Photograph of one fictional adult music artist, clearly over 21. This person does not exist: do not resemble any real or famous person.',
      line('Face', t.face), line('Hair', t.hair), line('Body', t.body), line('Distinctive marks', t.marks), line('Wardrobe', t.wardrobe));
  } else if (shot.person) {
    out.push(...refs.map((r, i) => `Reference image ${i + 1} shows ${ROLES[r].en}.`), base,
      'Create a new image of exactly this same adult person. The identity must not change: same facial bone structure, eye shape and colour, nose, lips, skin tone, marks, apparent age, hair and body build. Do not beautify, slim or rejuvenate. Do not copy the background, pose or light of the identity references.',
      line('Fixed face traits', t.face), line('Fixed hair', t.hair), line('Fixed body', t.body), line('Fixed marks', t.marks),
      spec.outfit ? line('Wardrobe for this image', spec.outfit) : spec.baseUse === 'outfit' && spec.baseAssetId ? '' : line('Wardrobe', t.wardrobe));
    if (p.strict) out.push('A previous attempt changed the face. Matching the face in reference image 1 matters more than anything else in this request.');
  } else out.push(base);
  out.push(line('Shot', shot.en), line('What the image shows', spec.brief), line('Visual style', t.style), p.song ? line('Song', `${p.song.title}. ${p.song.notes}`) : '');
  if (spec.feedback.length) out.push(`Corrections to apply: ${spec.feedback.join(' / ')}`);
  out.push(line('Avoid', t.avoid),
    shot.person || shot.id === 'casting' ? 'Only one person in focus.' : 'No people.',
    spec.title ? `Write this text once, spelled exactly, large and legible, integrated in the design: "${spec.title.replaceAll('"', "'")}". No other text.` : 'No text, no logos, no watermark.');
  return out.filter(Boolean).join('\n');
}
