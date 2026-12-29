import { PlatformError } from '../../core/errors.ts';
import { call } from '../../core/http.ts';
import { blocked, imageError, TIMEOUT } from './shared.ts';
import type { ImageProvider } from './types.ts';

const key = () => process.env.GEMINI_API_KEY;

export const gemini: ImageProvider = {
  id: 'gemini', label: 'Google Gemini', env: 'GEMINI_API_KEY', configured: () => !!key(),
  // Google documenta hasta 5 imágenes de personajes dentro del máximo de 14 referencias.
  models: [
    { id: 'gemini-3-pro-image', label: 'Nano Banana Pro (más fiel)', maxRefs: 5, resolutions: ['1K', '2K', '4K'] },
    { id: 'gemini-3.1-flash-image', label: 'Nano Banana 2 (rápido)', maxRefs: 5, resolutions: ['1K', '2K', '4K'] },
  ],
  async start(q) {
    const r = await call(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(q.model)}:generateContent`, {
      method: 'POST', timeoutMs: TIMEOUT, headers: { 'x-goog-api-key': key() ?? '', 'content-type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [...q.references.map((x) => ({ inlineData: { mimeType: x.mime, data: x.data.toString('base64') } })), { text: q.prompt }] }],
        generationConfig: { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { aspectRatio: q.aspect, imageSize: q.resolution } },
      }),
    });
    if (!r.ok) throw imageError('Google', 'GEMINI_API_KEY', r, r.body?.error?.message ?? '');
    const c = r.body.candidates?.[0];
    const img = c?.content?.parts?.findLast((p: any) => p.inlineData?.data && !p.thought); // las de «thought» son bocetos internos
    if (img) return { image: Buffer.from(img.inlineData.data, 'base64') };
    const why = r.body.promptFeedback?.blockReason ?? c?.finishReason ?? '';
    if (/SAFETY|PROHIBITED|BLOCK|RECITATION/.test(why)) throw blocked(why);
    throw new PlatformError('transient', 'image_empty', `Google no devolvió ninguna imagen ${why}`.trim());
  },
};
