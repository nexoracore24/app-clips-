import { PlatformError } from '../../core/errors.ts';
import { retryAfter, type ApiResponse } from '../../core/http.ts';

export const blocked = (detail = '') => new PlatformError('permanent', 'image_blocked', `El proveedor ha bloqueado esta petición por sus normas de contenido. ${detail}`.trim(), { hint: 'Cambia la descripción o la referencia.' });

/** `text` = lo que explica el proveedor; con ello se distinguen los errores que no se arreglan reintentando. */
export function imageError(name: string, env: string, r: ApiResponse, text: string): PlatformError {
  const low = text.toLowerCase();
  if (/paid_plan_required/.test(low)) return new PlatformError('permanent', 'image_plan', `${name}: tu plan no incluye esto por API y no se ha cobrado nada. ${text}`);
  if (r.status === 402 || /quota_exceeded|insufficient|billing|credits|exhausted balance/.test(low)) return new PlatformError('permanent', 'image_credit', `${name}: sin saldo o sin plan de pago. ${text}`);
  if (r.status === 401 || r.status === 403) return new PlatformError('permanent', 'image_auth', `${name} no acepta la clave (${env}). ${text}`);
  if (r.status === 429) return new PlatformError('rate_limited', 'image_limit', `${name} está al límite de peticiones`, { retryAfterMs: retryAfter(r.headers) ?? 60_000 });
  if (r.status >= 500) return new PlatformError('transient', 'image_server', `${name} no responde (${r.status})`);
  if (/moderat|safety|policy/.test(low)) return blocked(text);
  return new PlatformError('permanent', 'image_request', `${name} rechazó la petición: ${text || r.status}`);
}
export const TIMEOUT = 5 * 60_000;
