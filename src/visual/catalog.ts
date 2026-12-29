import type { Aspect, Resolution } from './providers/types.ts';

export type RefRole = 'face_front' | 'face_three_quarter' | 'face_profile' | 'body' | 'hair' | 'outfit';
export const ROLES: Record<RefRole, { label: string; en: string }> = {
  face_front: { label: 'Rostro de frente', en: 'the face from the front. This is the main identity reference' },
  face_three_quarter: { label: 'Rostro a tres cuartos', en: 'the same face at a three-quarter angle' },
  face_profile: { label: 'Rostro de perfil', en: 'the same face in profile' },
  body: { label: 'Cuerpo entero', en: 'body build and proportions' },
  hair: { label: 'Cabello', en: 'the exact hair: colour, cut, length and texture' },
  outfit: { label: 'Vestuario', en: 'the signature wardrobe' },
};

export interface Shot {
  id: string; label: string; kind: 'photo' | 'reference' | 'cover' | 'promo' | 'scene' | 'logo'; aspect: Aspect; en: string;
  /** Sale el artista: se exige identidad y se comprueba el rostro. */
  person: boolean;
  /** El rostro debe verse: si no aparece, se repite. */
  face?: boolean;
  resolution?: Resolution;
  /** Al aprobarla se añade a la identidad con este papel. */
  role?: RefRole;
  /** Movimiento sugerido al motor de videoclips. */
  motion?: string;
}
const shot = (id: string, label: string, kind: Shot['kind'], aspect: Aspect, en: string, o: Partial<Shot> = {}): Shot => ({ id, label, kind, aspect, en, person: true, ...o });

export const SHOTS: Shot[] = [
  shot('casting', 'Propuesta de rostro', 'reference', '4:5', 'Casting headshot: head and shoulders, facing the camera, neutral relaxed expression, plain light grey background, soft even studio light, 85mm lens.', { person: false, face: true }),
  shot('sheet_three_quarter', 'Rostro a tres cuartos', 'reference', '4:5', 'Identity sheet: head and shoulders at a three-quarter angle, neutral expression, plain light grey background, soft even studio light.', { face: true, role: 'face_three_quarter' }),
  shot('sheet_profile', 'Rostro de perfil', 'reference', '4:5', 'Identity sheet: head and shoulders in full side profile, neutral expression, plain light grey background, soft even studio light.', { role: 'face_profile' }),
  shot('sheet_body', 'Cuerpo entero', 'reference', '2:3', 'Identity sheet: full body from head to shoes, standing relaxed facing the camera, plain light grey background, soft even studio light.', { role: 'body', resolution: '2K' }),
  shot('portrait', 'Retrato de estudio', 'photo', '4:5', 'Professional press portrait, head and shoulders, 85mm lens, controlled studio light with soft shadows, natural skin texture.', { face: true }),
  shot('editorial', 'Editorial de moda', 'photo', '4:5', 'Magazine editorial photograph, waist up, confident pose, considered set and light.', { face: true }),
  shot('full_body', 'Cuerpo entero', 'photo', '2:3', 'Full body fashion photograph, head to shoes in frame, 50mm lens.', { resolution: '2K' }),
  shot('live', 'En concierto', 'photo', '4:5', 'Live concert photograph on stage, waist up, microphone below the chin so the whole face is visible, stage lights and haze.', { face: true }),
  shot('lifestyle', 'Cotidiana', 'photo', '4:5', 'Candid lifestyle photograph in a real location, natural light, unposed.', { face: true }),
  shot('cover_portrait', 'Portada con el artista', 'cover', '1:1', 'Music cover art built around the artist, one strong idea, bold composition that still reads at thumbnail size.', { face: true, resolution: '2K' }),
  shot('cover_concept', 'Portada conceptual', 'cover', '1:1', 'Conceptual music cover art without people: one symbolic object or place that represents the song, bold composition that still reads at thumbnail size.', { person: false, resolution: '2K' }),
  shot('logo', 'Logotipo', 'logo', '1:1', 'Flat vector-style logo for a music artist, centred on a plain solid white background with wide margins, one or two solid colours, crisp edges, no gradients, no mock-up, no photograph; still recognisable at 32 pixels.', { person: false }),
  shot('promo_feed', 'Promoción para el muro', 'promo', '4:5', 'Promotional image for a music release, artist waist up, clean area at the top for a headline added later.', { face: true }),
  shot('promo_vertical', 'Promoción vertical', 'promo', '9:16', 'Vertical promotional image for a music release, artist centred, top 15% and bottom 25% of the frame kept simple because the app covers them.', { face: true }),
  shot('promo_wide', 'Miniatura de YouTube', 'promo', '16:9', 'YouTube thumbnail photograph: artist close and expressive on one side of the frame, simple contrasting background on the other, nothing important in the bottom right corner.', { face: true }),
  shot('promo_banner', 'Cabecera de canal', 'promo', '16:9', 'Channel header image: artist small in the exact centre of the frame, all important content inside the central third of the height, extended atmospheric background to every edge.', { resolution: '2K' }),
  shot('scene_empty', 'Escenario vacío', 'scene', '16:9', 'Cinematic establishing view of the location, empty, ready for a performer to be placed in it, clear depth and light direction.', { person: false, resolution: '2K', motion: 'slow push in' }),
  shot('scene_artist', 'Artista en el escenario', 'scene', '16:9', 'Cinematic wide view of the location with the artist in it at mid distance, face turned to the camera and in focus.', { resolution: '2K', motion: 'slow dolly in' }),
  shot('video_closeup', 'Videoclip: primer plano', 'scene', '16:9', 'Film still, close-up of the artist, mouth and jaw unobstructed for lip sync, eyes open, cinematic light.', { face: true, resolution: '2K', motion: 'subtle handheld, lip sync' }),
  shot('video_medium', 'Videoclip: plano medio', 'scene', '16:9', 'Film still, medium shot from the waist up while performing, mouth unobstructed, cinematic light.', { face: true, resolution: '2K', motion: 'slow lateral tracking' }),
  shot('video_wide', 'Videoclip: plano general', 'scene', '16:9', 'Film still, wide shot, full body of the artist performing in the location, cinematic light.', { resolution: '2K', motion: 'slow crane or push in' }),
];
export const findShot = (id: string) => SHOTS.find((s) => s.id === id);

/** Colecciones listas para usar. */
export const TEMPLATES = [
  { id: 'identity_sheet', label: 'Ficha de identidad', help: 'Tres ángulos más del artista. Al aprobarlos refuerzan su identidad.', shots: ['sheet_three_quarter', 'sheet_profile', 'sheet_body'] },
  { id: 'press', label: 'Sesión de fotos', help: 'Fotografías profesionales para prensa y perfiles.', shots: ['portrait', 'editorial', 'full_body', 'live', 'lifestyle'] },
  { id: 'release', label: 'Lanzamiento de canción', help: 'Portada y promoción para todas las redes.', shots: ['cover_portrait', 'promo_feed', 'promo_vertical', 'promo_wide'] },
  { id: 'social', label: 'Material para redes', help: 'Una imagen por forma. Al aprobarlas se recortan solas a las medidas de Instagram, TikTok, YouTube y Facebook.', shots: ['promo_feed', 'promo_vertical', 'promo_wide', 'promo_banner'] },
  { id: 'videoclip', label: 'Planos para videoclip', help: 'Escenario y planos con la misma luz, preparados para el motor de videoclips.', shots: ['scene_empty', 'video_wide', 'video_medium', 'video_closeup'] },
];

/** Medidas de salida. Se obtienen recortando la imagen aprobada, sin volver a pagar. */
export const FORMATS = [
  { id: 'feed', label: 'Muro 4:5', networks: ['Instagram', 'Facebook'], w: 1080, h: 1350 },
  { id: 'square', label: 'Cuadrado 1:1', networks: ['Instagram', 'Facebook'], w: 1080, h: 1080 },
  { id: 'vertical', label: 'Vertical 9:16', networks: ['TikTok', 'Instagram', 'YouTube Shorts', 'Facebook'], w: 1080, h: 1920 },
  { id: 'youtube_thumb', label: 'Miniatura 16:9', networks: ['YouTube'], w: 1280, h: 720 },
  { id: 'youtube_banner', label: 'Cabecera de canal', networks: ['YouTube'], w: 2560, h: 1440 },
  { id: 'avatar', label: 'Foto de perfil', networks: ['Instagram', 'TikTok', 'YouTube', 'Facebook'], w: 800, h: 800 },
] as const;
