import type { PoolClient } from 'pg';
import { z } from 'zod';
import { db, one, rows, tx } from '../core/db.ts';
import { UserError } from '../core/errors.ts';
import { referenceImage, type Asset } from '../core/media.ts';
import { llm } from '../artists/ai.ts';
import { ROLES, type RefRole } from './catalog.ts';
import { DIFFERENT, distance, faces } from './faces.ts';

/** Lo que nunca cambia del artista, más su estilo. */
export const Traits = z.object({ face: z.string(), hair: z.string(), body: z.string(), marks: z.string(), wardrobe: z.string(), style: z.string(), avoid: z.string() });
export type Traits = z.infer<typeof Traits>;
export const TraitsInput = z.object(Object.fromEntries(Object.keys(Traits.shape).map((k) => [k, z.string().max(2000).default('')]))) as unknown as z.ZodType<Traits>;

export interface Ref { asset_id: string; role: RefRole }
export interface VisualIdentity { id: string; version: number; traits: Traits; note: string; created_at: Date; is_active: boolean; refs: Ref[] }

const VIEW = `SELECT v.*, (SELECT coalesce(json_agg(json_build_object('asset_id',r.asset_id,'role',r.role) ORDER BY r.position),'[]') FROM identity_refs r WHERE r.identity_id=v.id) AS refs FROM visual_identities v`;
export const versions = (artistId: string) => rows<VisualIdentity>(`${VIEW} WHERE v.artist_id=$1 ORDER BY v.version DESC`, [artistId]);
export const activeIdentity = (artistId: string, c?: PoolClient) => one<VisualIdentity>(`${VIEW} WHERE v.artist_id=$1 AND v.is_active`, [artistId], c);
export const identityById = (id: string) => one<VisualIdentity>(`${VIEW} WHERE v.id=$1`, [id]);

/** Punto de partida a partir de la ficha del artista. */
export const traitsFromArtist = (i: any): Traits => ({ face: i.visual_prompt ?? i.appearance ?? '', hair: '', body: i.visual_prompt ? '' : i.appearance ?? '', marks: '', wardrobe: i.wardrobe ?? '', style: i.visual_style ?? '', avoid: i.avoid ?? '' });

async function checkRefs(refs: Ref[], assets: Asset[]) {
  const of = (r: Ref) => assets.find((a) => a.id === r.asset_id)!;
  let front: number[] | undefined;
  for (const r of [...refs].sort((a, b) => Number(b.role === 'face_front') - Number(a.role === 'face_front'))) {
    if (!['face_front', 'face_three_quarter'].includes(r.role)) continue;
    let found;
    try { found = await faces.analyze(of(r)); } catch (e: any) { console.error('[rostros]', e.message); return; } // sin verificador, decide la persona
    const [main, second] = found, label = ROLES[r.role].label.toLowerCase();
    if (!main) throw new UserError(`No se ve ningún rostro en la foto de «${label}». Usa una nítida y bien iluminada.`);
    if (second && second.box.w * second.box.h > main.box.w * main.box.h * 0.35) throw new UserError(`En la foto de «${label}» sale más de una persona. Usa una donde esté solo el artista.`);
    if (r.role === 'face_front') front ??= main.descriptor;
    if (front && distance(front, main.descriptor) > DIFFERENT) throw new UserError('Las fotos de rostro parecen de personas distintas. Revisa cuáles has elegido.');
  }
}

export async function saveIdentity(artistId: string, p: { traits: Traits; refs: Ref[]; note?: string }): Promise<VisualIdentity> {
  if (!p.refs.some((r) => r.role === 'face_front')) throw new UserError('Falta una foto del rostro de frente.');
  if (new Set(p.refs.map((r) => r.asset_id)).size !== p.refs.length) throw new UserError('Una misma foto no puede tener dos papeles.');
  const assets = await rows<Asset>(`SELECT * FROM assets WHERE artist_id=$1 AND id=ANY($2::uuid[]) AND mime='image/jpeg' AND review='approved'`, [artistId, p.refs.map((r) => r.asset_id)]);
  if (assets.length !== p.refs.length) throw new UserError('Alguna foto no es de este artista o no está aprobada.');
  await checkRefs(p.refs, assets);
  const order = Object.keys(ROLES);
  const refs = [...p.refs].sort((a, b) => order.indexOf(a.role) - order.indexOf(b.role));
  return tx(async (c) => {
    if (!(await one('SELECT 1 FROM artists WHERE id=$1 FOR UPDATE', [artistId], c))) throw new UserError('Artista no encontrado', 404);
    await c.query('UPDATE visual_identities SET is_active=false WHERE artist_id=$1 AND is_active', [artistId]);
    const v = await one(`INSERT INTO visual_identities(artist_id,version,traits,note) SELECT $1, coalesce(max(version),0)+1, $2, $3 FROM visual_identities WHERE artist_id=$1 RETURNING id`, [artistId, p.traits, p.note ?? ''], c);
    for (const [i, r] of refs.entries()) await c.query('INSERT INTO identity_refs(identity_id,asset_id,role,position) VALUES($1,$2,$3,$4)', [v.id, r.asset_id, r.role, i]);
    return (await activeIdentity(artistId, c))!;
  });
}

export async function activateVersion(artistId: string, version: number) {
  return tx(async (c) => {
    await one('SELECT 1 FROM artists WHERE id=$1 FOR UPDATE', [artistId], c);
    await c.query('UPDATE visual_identities SET is_active=false WHERE artist_id=$1 AND is_active', [artistId]);
    if (!(await one('UPDATE visual_identities SET is_active=true WHERE artist_id=$1 AND version=$2 RETURNING id', [artistId, version], c))) throw new UserError('Esa versión no existe', 404);
    return activeIdentity(artistId, c);
  });
}

/** Añade una foto aprobada a la identidad vigente, como versión nueva. */
export async function addReference(artistId: string, assetId: string, role: RefRole) {
  const v = await activeIdentity(artistId);
  if (!v) return;
  await saveIdentity(artistId, { traits: v.traits, refs: [...v.refs.filter((r) => r.role !== role && r.asset_id !== assetId), { asset_id: assetId, role }], note: `Añadido: ${ROLES[role].label.toLowerCase()}` });
}

/** La IA redacta los rasgos fijos mirando las fotos. La persona los revisa antes de guardar. */
export async function describeTraits(artistId: string, assetIds: string[]): Promise<Traits> {
  const artist = await one('SELECT * FROM artists WHERE id=$1', [artistId]);
  const assets = await rows<Asset>(`SELECT * FROM assets WHERE artist_id=$1 AND id=ANY($2::uuid[]) AND mime='image/jpeg'`, [artistId, assetIds]);
  if (!artist || !assets.length) throw new UserError('Elige al menos una foto de este artista.');
  const images = await Promise.all(assets.slice(0, 5).map(async (a) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/jpeg' as const, data: (await referenceImage(a, 1200)).data.toString('base64') } })));
  return llm.ask(Traits,
    `Redactas la ficha visual de un artista para que un generador de imágenes lo represente siempre igual. Describe en inglés solo lo que se ve, con precisión física: forma de la cara, ojos, nariz, labios, tono de piel, cabello, complexión y marcas visibles.
No identifiques a la persona ni supongas su origen, salud o creencias. No halagues. Si algo no se ve, deja el campo vacío. wardrobe, style y avoid parten de la ficha escrita; complétalos con lo que se vea.`,
    [...images, { type: 'text', text: JSON.stringify({ apariencia: artist.identity.appearance, vestuario: artist.identity.wardrobe, estilo: artist.identity.visual_style, evitar: artist.identity.avoid }) }]);
}
