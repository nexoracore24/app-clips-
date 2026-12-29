import { z } from 'zod';
import { aiConfigured, aiLabel, llm } from '../artists/ai.ts';
import { one, rows } from '../core/db.ts';
import { musicStatus } from '../music/routes.ts';
import { writerConfigured } from '../music/studio.ts';
import { compare, postResults } from '../social/analytics.ts';
import { imagesConfigured } from '../visual/providers/registry.ts';
import { videoStatus } from '../video/routes.ts';

/** Decide la siguiente canción cuando nadie ha dado una idea. Parte de los resultados reales y de lo ya hecho. */
export async function nextIdea(artistId: string): Promise<{ idea: string; why: string } | null> {
  if (!aiConfigured()) return null;
  const a = await one('SELECT * FROM artists WHERE id=$1', [artistId]), songs = await rows('SELECT title, brief, notes, style, created_at::date AS fecha FROM songs WHERE artist_id=$1 ORDER BY created_at DESC LIMIT 30', [artistId]);
  const r = await llm.ask(z.object({ idea: z.string(), why: z.string() }), `Diriges la carrera de un artista musical virtual y decides su próxima canción.
idea: qué cuenta la canción y con qué enfoque musical, en dos o tres frases concretas, para que un compositor la escriba. Debe encajar con su identidad y no repetir temas, situaciones ni títulos anteriores. No imites a artistas reales.
why: una frase con el motivo. Si hay resultados, cita las cifras exactas en las que te apoyas; con pocas publicaciones es solo un indicio. Si no los hay, dilo y razona por la variedad del catálogo. No inventes tendencias ni datos.`,
    [{ type: 'text', text: JSON.stringify({ hoy: new Date().toISOString().slice(0, 10), artista: { nombre: a.name, ...a.identity }, aprendizajes: a.playbook, canciones: songs, resultados_por_cancion: await compare('song', artistId, 180), mejores: (await postResults(artistId, 90)).filter((p) => p.views > 0).slice(0, 5).map((p) => ({ red: p.platform, formato: p.format, cancion: p.song, vistas: p.views, interaccion_pct: p.engagement, retencion_pct: p.retention_pct })) }) }], 'high');
  return r.idea.trim() ? { idea: r.idea.trim().slice(0, 3000), why: r.why.trim().slice(0, 500) } : null;
}

const V = () => videoStatus(), M = () => musicStatus();
/** Quién hace cada paso. `ready` dice si hoy puede trabajar; no se afirma nada que no esté conectado. */
const TEAM = [
  { id: 'director', name: 'Director', does: 'Decide la próxima canción según los resultados y lo que ya existe.', steps: ['idea'], ready: aiConfigured, needs: 'ChatGPT o Claude', by: () => aiLabel() },
  { id: 'composer', name: 'Compositor', does: 'Escribe la letra y el estilo.', steps: ['lyrics'], ready: writerConfigured, needs: 'ChatGPT, Claude o ElevenLabs', by: () => aiLabel() ?? 'ElevenLabs' },
  { id: 'critic', name: 'Crítico', does: 'Lee cada letra y pide otra versión si no cumple la idea.', steps: [], ready: aiConfigured, needs: 'ChatGPT o Claude', by: () => aiLabel() },
  { id: 'producer', name: 'Productor musical', does: 'Graba la canción, separa la voz y coloca la letra.', steps: ['record', 'voice'], ready: () => M().providers.some((p) => p.configured), needs: 'ElevenLabs', by: () => null },
  { id: 'art', name: 'Director de arte', does: 'Cuida el rostro, crea la portada y las imágenes.', steps: ['face', 'cover'], ready: imagesConfigured, needs: 'un generador de imágenes', by: () => null },
  { id: 'film', name: 'Realizador', does: 'Prepara el guion, pide las escenas y monta el videoclip.', steps: ['clip', 'render'], ready: () => V().providers.some((p) => p.id === 'fal' && p.configured), needs: 'fal.ai para que canten y se muevan; mientras tanto monta con imágenes', by: () => null },
  { id: 'clips', name: 'Editor de clips', does: 'Saca los mejores momentos en vertical.', steps: ['shorts'], ready: () => true, needs: '', by: () => 'Motor propio, sin coste' },
  { id: 'community', name: 'Community manager', does: 'Escribe los textos, programa y propone respuestas a comentarios.', steps: ['posts'], ready: aiConfigured, needs: 'ChatGPT o Claude', by: () => aiLabel() },
  { id: 'analyst', name: 'Analista', does: 'Mide lo publicado y convierte lo que funciona en reglas para los demás.', steps: ['results'], ready: aiConfigured, needs: 'ChatGPT o Claude', by: () => aiLabel() },
];
export async function team(artistId: string | null) {
  const last = await rows(`SELECT DISTINCT ON (e.step) e.step, e.text, e.created_at, a.name AS artist FROM production_events e JOIN productions p ON p.id=e.production_id JOIN artists a ON a.id=p.artist_id WHERE $1::uuid IS NULL OR p.artist_id=$1 ORDER BY e.step, e.id DESC`, [artistId]);
  const critic = await one(`SELECT s.critique AS text, s.created_at, a.name AS artist FROM songs s JOIN artists a ON a.id=s.artist_id WHERE s.critique<>'' AND ($1::uuid IS NULL OR s.artist_id=$1) ORDER BY s.created_at DESC LIMIT 1`, [artistId]);
  return TEAM.map((t) => ({ id: t.id, name: t.name, does: t.does, ready: !!t.ready(), needs: t.needs, by: t.ready() ? t.by() : null, last: t.id === 'critic' ? critic ?? null : last.filter((e) => t.steps.includes(e.step)).sort((a, b) => b.created_at - a.created_at)[0] ?? null }));
}
