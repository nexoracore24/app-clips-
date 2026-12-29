import { charge, refund, type Cost } from './budget.ts';
import { PlatformError, UserError } from './errors.ts';

export interface PaidState { jobId?: string; since?: number; starting?: boolean; [k: string]: unknown }
/** La petición no llegó a salir, así que repetirla no puede cobrar dos veces. */
const NOT_SENT = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|CONNECT_TIMEOUT/;

/**
 * Una llamada de pago, resistente a caídas. Cada paso se guarda; `starting` marca la petición en curso: si el proceso
 * cae ahí o se pierde la respuesta, no se sabe si se cobró y decide la persona en vez de repetirla a ciegas.
 * Devuelve null mientras el proveedor sigue trabajando.
 */
export async function paidCall<T extends { file: Buffer } | { jobId: string }>(p: {
  label: string; state: PaidState; /** Se apunta y se comprueba el límite antes de pedir nada. */ cost: Cost; giveUpMs: number; keep: Record<string, unknown>;
  /** `calls` = llamadas que hay que sumar o restar a la cuenta. */
  save(state: PaidState, calls: number): Promise<unknown>; start(): Promise<T>; poll(jobId: string): Promise<Buffer | null>;
}): Promise<Buffer | null> {
  const ask = 'puede que se haya cobrado. Míralo en tu cuenta del proveedor y pulsa «Repetir» si la quieres.';
  if (p.state.jobId) {
    if (Date.now() - p.state.since! > p.giveUpMs) throw new PlatformError('uncertain', 'paid_timeout', `${p.label} no ha entregado el resultado en ${Math.round(p.giveUpMs / 60_000)} minutos.`);
    try { return await p.poll(p.state.jobId); } catch (e) {
      if (e instanceof PlatformError && e.resetState) await p.save(p.keep, 0);
      throw e;
    }
  }
  if (p.state.starting) throw new PlatformError('uncertain', 'paid_interrupted', `El proceso se interrumpió durante la petición y ${ask}`);
  const paid = await charge(p.cost);
  try { await p.save({ ...p.keep, starting: true }, 1); } catch (e) { await refund(paid); throw e; }
  try {
    const r = await p.start();
    if ('file' in r) return r.file;
    await p.save({ ...p.keep, jobId: r.jobId, since: Date.now() }, 0);
    return null;
  } catch (e) {
    if (e instanceof PlatformError && e.code === 'network' && !NOT_SENT.test(e.message)) throw new PlatformError('uncertain', 'paid_lost', `Se perdió la respuesta de ${p.label} y ${ask}`);
    if (e instanceof PlatformError || e instanceof UserError) await refund(paid);
    if (e instanceof PlatformError) await p.save(p.keep, -1);
    throw e;
  }
}
