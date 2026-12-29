import { PlatformError } from '../../core/errors.ts';
import { call } from '../../core/http.ts';
import { imageError, TIMEOUT } from './shared.ts';
import { pixels, type ImageProvider } from './types.ts';

const key = () => process.env.OPENAI_API_KEY;

export const openai: ImageProvider = {
  id: 'openai', label: 'OpenAI', env: 'OPENAI_API_KEY', configured: () => !!key(),
  models: [
    { id: 'gpt-image-2.5-sunburst', label: 'GPT Image 2.5 Sunburst', maxRefs: 10, resolutions: ['1K', '2K'] },
    { id: 'gpt-image-2.5-flare', label: 'GPT Image 2.5 Flare', maxRefs: 10, resolutions: ['1K', '2K'] },
  ],
  async start(q) {
    const { width, height } = pixels(q.aspect, (q.resolution === '1K' ? 1.5 : 3.6) * 1e6);
    const common = { model: q.model, prompt: q.prompt, size: `${width}x${height}`, quality: 'high', output_format: 'png' };
    let body: FormData | string, headers: Record<string, string> = { authorization: `Bearer ${key()}` };
    if (q.references.length) {
      body = new FormData();
      for (const [k, v] of Object.entries(common)) body.set(k, v);
      for (const [i, x] of q.references.entries()) body.append('image[]', new Blob([new Uint8Array(x.data)], { type: x.mime }), `ref${i + 1}.jpg`);
    } else { body = JSON.stringify(common); headers['content-type'] = 'application/json'; }
    const r = await call(`https://api.openai.com/v1/images/${q.references.length ? 'edits' : 'generations'}`, { method: 'POST', headers, body, timeoutMs: TIMEOUT });
    if (!r.ok) throw imageError('OpenAI', 'OPENAI_API_KEY', r, `${r.body?.error?.code ?? ''} ${r.body?.error?.message ?? ''}`.trim());
    const b64 = r.body.data?.[0]?.b64_json;
    if (!b64) throw new PlatformError('transient', 'image_empty', 'OpenAI no devolvió ninguna imagen');
    return { image: Buffer.from(b64, 'base64') };
  },
};
