import { PlatformError } from '../../core/errors.ts';
import { call } from '../../core/http.ts';
import { blocked, imageError } from '../../visual/providers/shared.ts';
import { tagged, type MusicProvider } from './types.ts';

// Lyria a través de la API de Gemini. No se envía generationConfig: estos modelos ya responden con audio. Contrato sin probar con clave real.
export const lyria: MusicProvider = {
  id: 'lyria', label: 'Google Lyria', env: 'GEMINI_API_KEY', configured: () => !!process.env.GEMINI_API_KEY,
  models: [{ id: 'lyria-4', label: 'Lyria 4', maxSeconds: 180, usdSong: 0.1, exact: false }, { id: 'lyria-3.5', label: 'Lyria 3.5', maxSeconds: 180, usdSong: 0.08, exact: false }],
  async start(r) {
    const text = [`Create a complete song of about ${r.seconds} seconds.`, `Style: ${r.style}`, r.language && `Language of the lyrics: ${r.language}`,
      r.instrumental ? 'Instrumental only, no vocals.' : `Sing exactly these lyrics, keeping their order and structure:\n${tagged(r.sections)}`].filter(Boolean).join('\n\n');
    const d = await call(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(r.model)}:generateContent`, { method: 'POST', timeoutMs: 12 * 60_000,
      headers: { 'x-goog-api-key': process.env.GEMINI_API_KEY ?? '', 'content-type': 'application/json' }, body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text }] }] }) });
    if (!d.ok) throw imageError('Google', 'GEMINI_API_KEY', d, d.body?.error?.message ?? '');
    const c = d.body.candidates?.[0], audio = c?.content?.parts?.find((p: any) => p.inlineData?.mimeType?.startsWith('audio/'));
    if (audio) return { file: Buffer.from(audio.inlineData.data, 'base64') };
    const why = d.body.promptFeedback?.blockReason ?? c?.finishReason ?? '';
    if (/SAFETY|PROHIBITED|BLOCK|RECITATION/.test(why)) throw blocked(why);
    throw new PlatformError('permanent', 'music_empty', `Google no devolvió ninguna canción ${why}`.trim());
  },
};
