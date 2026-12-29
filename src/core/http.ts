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

/** Descarga un archivo generado por un proveedor. */
export async function download(url: string, { maxBytes = 80 * 1024 * 1024, headers = {} }: { maxBytes?: number; headers?: Record<string, string> } = {}): Promise<Buffer> {
  if (!url.startsWith('https://')) throw new PlatformError('permanent', 'download', 'Dirección de descarga no segura');
  try {
    const res = await transport.fetch(url, { headers, signal: AbortSignal.timeout(300_000) });
    if (!res.ok) throw new PlatformError('transient', 'download', `No se pudo descargar el archivo (${res.status})`);
    const chunks: Uint8Array[] = []; let size = 0;
    for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) { if ((size += c.length) > maxBytes) throw new PlatformError('permanent', 'download', 'El archivo es demasiado grande'); chunks.push(c); }
    return Buffer.concat(chunks);
  } catch (e: any) {
    if (e instanceof PlatformError) throw e;
    throw new PlatformError('transient', 'network', `Falló la descarga desde ${new URL(url).host}`);
  }
}

export function form(data: Record<string, string | undefined>): URLSearchParams {
  return new URLSearchParams(Object.entries(data).filter((e): e is [string, string] => e[1] !== undefined));
}

export function retryAfter(h: Headers): number | undefined {
  const s = Number(h.get('retry-after'));
  return Number.isFinite(s) && s > 0 ? s * 1000 : undefined;
}
