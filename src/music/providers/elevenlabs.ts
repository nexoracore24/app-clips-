import { PlatformError } from '../../core/errors.ts';
import { call, transport } from '../../core/http.ts';
import { imageError } from '../../visual/providers/shared.ts';
import type { Word } from '../../video/song.ts';
import type { MusicProvider, Section } from './types.ts';

// POST /v1/music/plan (sin coste) y /v1/music/detailed, según https://api.elevenlabs.io/openapi.json
const API = 'https://api.elevenlabs.io/v1/music', MODEL = 'music_v2_5';
const headers = () => ({ 'xi-api-key': process.env.ELEVENLABS_API_KEY ?? '', 'content-type': 'application/json' });
const explain = (d: any) => /terms of service|bad_prompt|bad_composition_plan/i.test(JSON.stringify(d ?? '')) ? 'no acepta este texto. Quita nombres de cantantes, canciones o marcas y evita temas delicados' : typeof d === 'string' ? d.slice(0, 300) : Array.isArray(d) ? d.map((x) => x?.msg).join('. ') : d?.message ? `${d.code ?? d.status ?? ''} ${d.message}` : JSON.stringify(d ?? '');

/** Separa una respuesta multipart/mixed: primero los datos en JSON y después el audio. */
export function splitMixed(body: Buffer, type: string): { json: any; audio: Buffer } {
  const mark = Buffer.from(`--${/boundary="?([^";]+)"?/i.exec(type)?.[1] ?? body.subarray(2, body.indexOf('\r\n')).toString()}`);
  let json: any, audio: Buffer | undefined, at = body.indexOf(mark);
  while (at >= 0) {
    const next = body.indexOf(mark, at + mark.length); if (next < 0) break;
    const part = body.subarray(at + mark.length + 2, next - 2), cut = part.indexOf('\r\n\r\n'), head = part.subarray(0, cut).toString().toLowerCase(), data = part.subarray(cut + 4);
    if (head.includes('application/json')) json = JSON.parse(data.toString()); else audio = data;
    at = next;
  }
  if (!json || !audio?.length) throw new PlatformError('permanent', 'music_parts', 'ElevenLabs devolvió una respuesta que no se entiende.');
  return { json, audio };
}

/** Escribe letra y estructura. No gasta créditos. */
export async function composePlan(prompt: string, seconds: number): Promise<Section[]> {
  const r = await call(`${API}/plan`, { method: 'POST', headers: headers(), body: JSON.stringify({ model_id: MODEL, prompt: prompt.slice(0, 4100), music_length_ms: seconds * 1000 }), timeoutMs: 120_000 });
  if (!r.ok) throw imageError('ElevenLabs', 'ELEVENLABS_API_KEY', r, explain(r.body?.detail));
  return (r.body.chunks ?? []).map((c: any) => {
    const lines = String(c.text ?? '').split('\n').map((l) => l.trim()).filter(Boolean), tag = /^\[([^\]]+)\]/.exec(lines[0] ?? '');
    return { name: tag?.[1] ?? 'Parte', seconds: Math.round(c.duration_ms / 1000), lines: tag ? [lines[0]!.slice(tag[0].length).trim(), ...lines.slice(1)].filter(Boolean) : lines, styles: c.positive_styles ?? [] };
  });
}

export const elevenlabs: MusicProvider = {
  id: 'elevenlabs', label: 'ElevenLabs Music', env: 'ELEVENLABS_API_KEY', configured: () => !!process.env.ELEVENLABS_API_KEY,
  models: [{ id: MODEL, label: 'Music v2.5', maxSeconds: 300, usdMinute: 0.15, exact: true }],
  async start(r) {
    const style = r.style.split(',').map((s) => s.trim()).filter(Boolean);
    const chunks = r.sections.map((s, i) => ({ text: `[${s.name}]\n${s.lines.join('\n')}`.trim(), duration_ms: s.seconds * 1000, positive_styles: [...new Set([...(i === 0 || !s.styles.length ? style : []), ...s.styles])].slice(0, 50), negative_styles: r.instrumental ? ['vocals', 'singing'] : [] }));
    let res: Response, body: Buffer;
    try {
      res = await transport.fetch(`${API}/detailed?output_format=mp3_48000_192`, { method: 'POST', headers: headers(), body: JSON.stringify({ model_id: r.model, composition_plan: { chunks }, with_timestamps: !r.instrumental }), signal: AbortSignal.timeout(12 * 60_000) });
      body = Buffer.from(await res.arrayBuffer());
    } catch (e: any) { throw new PlatformError('transient', 'network', `No hubo respuesta de api.elevenlabs.io: ${e.cause?.code ?? e.name}`); }
    if (!res.ok) { let d: any = body.toString().slice(0, 300); try { d = JSON.parse(body.toString()).detail; } catch { /* no es JSON */ } throw imageError('ElevenLabs', 'ELEVENLABS_API_KEY', { status: res.status, ok: false, headers: res.headers, body: {} }, explain(d)); }
    const { json, audio } = splitMixed(body, res.headers.get('content-type') ?? '');
    const words: Word[] = (json.words_timestamps ?? []).map((w: any) => ({ text: String(w.word).trim(), start: w.start_ms / 1000, end: w.end_ms / 1000 })).filter((w: Word) => w.text);
    return { file: audio, words };
  },
};
