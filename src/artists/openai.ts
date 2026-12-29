import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { record } from '../core/budget.ts';
import { PlatformError } from '../core/errors.ts';
import { call } from '../core/http.ts';

export const openaiModel = () => process.env.OPENAI_MODEL || 'gpt-6.2-sol';

/** Mismo encargo que a Claude, por la Responses API: https://developers.openai.com/api/reference/resources/responses */
export async function askOpenai<T extends z.ZodType>(schema: T, system: string, content: Anthropic.Beta.BetaContentBlockParam[], effort: 'low' | 'medium' | 'high'): Promise<z.infer<T>> {
  const parts = content.map((c) => {
    if (c.type === 'text') return { type: 'input_text', text: c.text };
    if (c.type === 'image' && c.source.type === 'base64') return { type: 'input_image', detail: 'auto', image_url: `data:${c.source.media_type};base64,${c.source.data}` };
    throw new PlatformError('permanent', 'ai_request', 'Este contenido no se puede enviar a OpenAI.');
  });
  const { $schema, ...json } = z.toJSONSchema(schema) as Record<string, unknown>;
  const r = await call('https://api.openai.com/v1/responses', { method: 'POST', timeoutMs: 10 * 60_000, headers: { authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: openaiModel(), instructions: system, input: [{ role: 'user', content: parts }], reasoning: { effort }, max_output_tokens: 16000, store: false, text: { format: { type: 'json_schema', name: 'respuesta', strict: true, schema: json } } }) });
  if (!r.ok) {
    const code = r.body?.error?.code ?? '', message = String(r.body?.error?.message ?? '').slice(0, 300);
    if (r.status === 401 || r.status === 403) throw new PlatformError('permanent', 'ai_auth', 'OpenAI no acepta la clave (OPENAI_API_KEY) o le falta permiso.');
    if ([code, r.body?.error?.type].includes('insufficient_quota')) throw new PlatformError('permanent', 'ai_quota', 'La cuenta de OpenAI no tiene saldo. La suscripción de ChatGPT no lo incluye: se añade en platform.openai.com.');
    if (r.status === 429) throw new PlatformError('transient', 'ai_limit', 'La IA está al límite de peticiones. Prueba en un minuto.');
    if (r.status < 500) throw new PlatformError('permanent', 'ai_request', `OpenAI rechazó la petición: ${message}`);
    throw new PlatformError('transient', 'ai_error', 'La IA no respondió correctamente. Inténtalo otra vez.');
  }
  // Tarifa del modelo por defecto. Si pones otro con OPENAI_MODEL, el importe apuntado es orientativo.
  if (r.body.usage) void record({ artistId: null, kind: 'text', label: 'Texto con ChatGPT', usd: ((r.body.usage.input_tokens ?? 0) * 2 + (r.body.usage.output_tokens ?? 0) * 10) / 1e6, estimated: !!process.env.OPENAI_MODEL });
  const out = (r.body.output ?? []).filter((x: any) => x.type === 'message').flatMap((x: any) => x.content ?? []);
  if (out.some((x: any) => x.type === 'refusal')) throw new PlatformError('permanent', 'ai_refusal', 'La IA ha rechazado esta petición. Cambia las indicaciones.');
  let data: unknown; try { data = JSON.parse(out.filter((x: any) => x.type === 'output_text').map((x: any) => x.text).join('')); } catch { /* se trata abajo */ }
  const parsed = r.body.status === 'completed' ? schema.safeParse(data) : null;
  if (!parsed?.success) throw new PlatformError('transient', 'ai_output', 'La IA no completó la respuesta. Inténtalo otra vez.');
  return parsed.data;
}
