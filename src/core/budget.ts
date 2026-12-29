import { config } from './config.ts';
import { db, one, rows, tx } from './db.ts';
import { PlatformError, UserError } from './errors.ts';

export type ExpenseKind = 'text' | 'song' | 'voice' | 'image' | 'video' | 'other';
export interface Cost { artistId: string | null; kind: ExpenseKind; label: string; usd: number; estimated?: boolean }
const money = (n: number) => `${n.toFixed(2).replace('.', ',')} $`;
const MONTH = `created_at>=date_trunc('month',now())`;
export const spentMonth = async () => (await one(`SELECT coalesce(sum(usd),0)::float AS n FROM expenses WHERE ${MONTH}`)).n as number;

/** Aparta el dinero antes de pedir nada. Con el cerrojo, dos encargos a la vez no pueden pasarse juntos del límite. */
export async function charge(c: Cost): Promise<number> {
  return tx(async (t) => {
    await t.query('SELECT pg_advisory_xact_lock(727002)');
    const { n } = await one(`SELECT coalesce(sum(usd),0)::float AS n FROM expenses WHERE ${MONTH}`, [], t);
    if (n + c.usd > config.monthlyLimitUsd + 0.005) throw new PlatformError('permanent', 'monthly_limit', `No se ha pedido: cuesta unos ${money(c.usd)} y este mes van ${money(n)} de un límite de ${money(config.monthlyLimitUsd)}.`, { hint: 'Puedes subir el límite en Gastos.' });
    return (await one('INSERT INTO expenses(artist_id,kind,label,usd,estimated) VALUES($1,$2,$3,$4,$5) RETURNING id', [c.artistId, c.kind, c.label.slice(0, 200), c.usd, !!c.estimated], t)).id;
  });
}
/** La petición no llegó a hacerse. */
export const refund = (id: number) => db().query('DELETE FROM expenses WHERE id=$1', [id]);
/** Apunta algo ya gastado, como los textos, cuyo precio solo se conoce al terminar. Que falle no puede perder el trabajo hecho. */
export const record = (c: Cost) => db().query('INSERT INTO expenses(artist_id,kind,label,usd,estimated) VALUES($1,$2,$3,$4,$5)', [c.artistId, c.kind, c.label.slice(0, 200), c.usd, !!c.estimated]).then(() => {}, (e) => console.error('[gasto]', e.message));
export async function assertRoom() { const n = await spentMonth(); if (n >= config.monthlyLimitUsd) throw new UserError(`Este mes ya van ${money(n)}, el límite que pusiste. Puedes subirlo en Gastos.`, 429); }

export async function expenseReport() {
  const [kinds, artists, months, last, spent] = await Promise.all([rows(`SELECT kind, count(*)::int AS n, sum(usd)::float AS usd FROM expenses WHERE ${MONTH} GROUP BY 1 ORDER BY 3 DESC`),
    rows(`SELECT coalesce(a.name,'General') AS name, count(*)::int AS n, sum(e.usd)::float AS usd FROM expenses e LEFT JOIN artists a ON a.id=e.artist_id WHERE e.${MONTH} GROUP BY 1 ORDER BY 3 DESC`),
    rows(`SELECT to_char(created_at,'YYYY-MM') AS month, sum(usd)::float AS usd FROM expenses WHERE created_at>now()-interval '12 months' GROUP BY 1 ORDER BY 1 DESC`),
    rows(`SELECT e.id, e.kind, e.label, e.usd, e.estimated, e.created_at, a.name AS artist FROM expenses e LEFT JOIN artists a ON a.id=e.artist_id ORDER BY e.id DESC LIMIT 60`), spentMonth()]);
  return { limit: config.monthlyLimitUsd, spent, kinds, artists, months, last };
}
