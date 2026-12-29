import { PlatformError } from './errors.ts';

/** Punto único de salida a internet; las pruebas lo sustituyen, producción nunca. */
export const transport = { fetch: (url: string, init?: RequestInit): Promise<Response> => fetch(url, init) };

export interface ApiResponse { status: number; ok: boolean; headers: Headers; body: any }

/** Los identificadores de las redes superan 2^53: se conservan como texto en vez de perder dígitos. */
export function parseJson(text: string): any {
  return (JSON.parse as any)(text, (_k: string, v: unknown, ctx: { source?: string }) =>
    typeof v === 'number' && Number.isInteger(v) && !Number.isSafeInteger(v) && ctx?.source ? ctx.source : v);
}

export async function call(url: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<ApiResponse> {
  const { timeoutMs = 60_000, ...rest } = init;
  try {
    const res = await transport.fetch(url, { ...rest, signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    let body: any = text;
    try { body = text ? parseJson(text) : {}; } catch { /* no es JSON */ }
    return { status: res.status, ok: res.ok, headers: res.headers, body };
  } catch (e: any) {
    // Sin la URL en el mensaje: puede llevar tokens.
    throw new PlatformError('transient', 'network', `No hubo respuesta de ${new URL(url).host}: ${e.cause?.code ?? e.name}`);
  }
}

export function form(data: Record<string, string | undefined>): URLSearchParams {
  return new URLSearchParams(Object.entries(data).filter((e): e is [string, string] => e[1] !== undefined));
}

export function retryAfter(h: Headers): number | undefined {
  const s = Number(h.get('retry-after'));
  return Number.isFinite(s) && s > 0 ? s * 1000 : undefined;
}
