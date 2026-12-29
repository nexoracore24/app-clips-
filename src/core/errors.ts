export type ErrorKind =
  | 'transient'     // fallo de red o de la plataforma: se reintenta solo
  | 'rate_limited'  // límite alcanzado: se espera y se reintenta
  | 'auth'          // hay que volver a conectar la cuenta
  | 'permanent'     // reintentar igual no sirve: hay que corregir algo
  | 'uncertain';    // pudo publicarse: NO se reintenta solo para no duplicar

export class PlatformError extends Error {
  kind: ErrorKind; code: string; hint: string; retryAfterMs?: number;
  /** true = lo que quedó a medias no sirve; el siguiente intento empieza de cero. */
  resetState: boolean;
  constructor(kind: ErrorKind, code: string, message: string,
    o: { hint?: string; retryAfterMs?: number; resetState?: boolean } = {}) {
    super(message);
    this.kind = kind; this.code = code; this.hint = o.hint ?? '';
    this.retryAfterMs = o.retryAfterMs; this.resetState = o.resetState ?? false;
  }
}

/** Error que se muestra tal cual al usuario. */
export class UserError extends Error {
  status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}
