import { PlatformError } from '../../core/errors.ts';
import { call, download } from '../../core/http.ts';
import { blocked, imageError } from './shared.ts';
import { pixels, type ImageProvider } from './types.ts';

const key = () => process.env.BFL_API_KEY;
const detail = (b: any) => typeof b?.detail === 'string' ? b.detail : JSON.stringify(b?.detail ?? '');

export const bfl: ImageProvider = {
  id: 'bfl', label: 'Black Forest Labs', env: 'BFL_API_KEY', configured: () => !!key(),
  models: [
    { id: 'flux-2-pro', label: 'FLUX.2 pro', maxRefs: 8, resolutions: ['1K', '2K'] },
    { id: 'flux-2-max', label: 'FLUX.2 max', maxRefs: 8, resolutions: ['1K', '2K'] },
  ],
  async start(q) {
    const r = await call(`https://api.bfl.ai/v1/${encodeURIComponent(q.model)}`, {
      method: 'POST', timeoutMs: 120_000, headers: { 'x-key': key() ?? '', 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: q.prompt, ...pixels(q.aspect, (q.resolution === '1K' ? 1 : 4) * 1e6), output_format: 'png',
        ...Object.fromEntries(q.references.map((x, i) => [i ? `input_image_${i + 1}` : 'input_image', x.data.toString('base64')])) }),
    });
    if (!r.ok) throw imageError('Black Forest Labs', 'BFL_API_KEY', r, detail(r.body));
    return { jobId: r.body.polling_url };
  },
  async poll(url) {
    if (!/\.bfl\.(ai|ml)$/.test(new URL(url).hostname)) throw new PlatformError('permanent', 'image_host', 'Dirección de consulta inesperada');
    const r = await call(url, { headers: { 'x-key': key() ?? '' } });
    if (!r.ok) throw imageError('Black Forest Labs', 'BFL_API_KEY', r, detail(r.body));
    const s: string = r.body.status;
    if (s === 'Ready') return download(r.body.result.sample);
    if (/Moderated/.test(s)) throw blocked(s);
    if (s === 'Error' || s === 'Task not found') throw new PlatformError('transient', 'bfl_error', `Black Forest Labs: ${s}`, { resetState: true });
    return null;
  },
};
