import { PlatformError } from '../core/errors.ts';
import { call, retryAfter } from '../core/http.ts';

export const GRAPH_VERSION = process.env.META_GRAPH_VERSION ?? 'v26.0';

/** Llamada a Graph API. El token va en la cabecera para que nunca aparezca en una URL registrada. */
export async function graph(host: 'graph.facebook.com' | 'graph.instagram.com', path: string, token: string,
  o: { method?: 'GET' | 'POST'; params?: Record<string, unknown> } = {}): Promise<any> {
  const url = new URL(`https://${host}/${GRAPH_VERSION}/${path}`);
  const method = o.method ?? 'GET';
  if (method === 'GET') for (const [k, v] of Object.entries(o.params ?? {})) url.searchParams.set(k, String(v));
  const r = await call(url.href, {
    method, headers: { authorization: `Bearer ${token}`, ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
    body: method === 'POST' ? JSON.stringify(o.params ?? {}) : undefined,
  });
  if (r.ok && !r.body?.error) return r.body;
  throw metaError(r.status, r.body, r.headers);
}

export function metaError(status: number, body: any, headers: Headers): PlatformError {
  const e = body?.error ?? {};
  const msg = e.error_user_msg || e.message || `Meta respondió ${status}`;
  const code = `meta_${e.code ?? status}${e.error_subcode ? `_${e.error_subcode}` : ''}`;
  if (e.code === 190 || status === 401) return new PlatformError('auth', code, msg, { hint: 'Vuelve a conectar la cuenta.' });
  if ([4, 9, 17, 32, 613].includes(e.code) || status === 429)
    return new PlatformError('rate_limited', code, msg, { retryAfterMs: retryAfter(headers) ?? 60 * 60_000, hint: 'Límite de la red alcanzado: se reintentará solo.' });
  if (e.code === 10 || (e.code >= 200 && e.code < 300))
    return new PlatformError('permanent', code, msg, { hint: 'Falta un permiso. Reconecta aceptando todos los permisos y comprueba que la app de Meta los tiene aprobados.' });
  if (e.is_transient || [1, 2, 9007].includes(e.code) || status >= 500) return new PlatformError('transient', code, msg);
  return new PlatformError('permanent', code, msg, { hint: 'Corrige el contenido y reintenta.', resetState: true });
}
