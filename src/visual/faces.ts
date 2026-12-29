import { Worker } from 'node:worker_threads';
import { mediaPath, type Asset } from '../core/media.ts';

export interface Box { x: number; y: number; w: number; h: number }
export interface Face { box: Box; score: number; descriptor: number[] }
export type Check = 'match' | 'doubtful' | 'mismatch' | 'no_face' | 'unavailable' | 'not_applicable';

/**
 * Distancia entre rostros (modelo de reconocimiento de dlib): 0 es idéntico y a partir de 0,6 se consideran personas distintas.
 * Es un filtro, no una prueba: dos personas muy parecidas pueden pasar y un perfil extremo puede fallar.
 */
export const MATCH = Number(process.env.FACE_MATCH ?? 0.5), DIFFERENT = Number(process.env.FACE_DIFFERENT ?? 0.6);

let worker: Worker | undefined, seq = 0, idle: NodeJS.Timeout | undefined;
const waiting = new Map<number, { ok: (f: any) => void; fail: (e: Error) => void }>();
function drop(e: Error) { worker = undefined; for (const w of waiting.values()) w.fail(e); waiting.clear(); }
function thread(): Worker {
  if (worker) return worker;
  const w = worker = new Worker(new URL('./face-worker.ts', import.meta.url));
  w.unref();
  w.on('message', (m) => { const p = waiting.get(m.id); waiting.delete(m.id); m.error ? p?.fail(new Error(m.error)) : p?.ok(m.faces); if (!waiting.size) w.unref(); });
  w.on('error', (e) => { if (worker === w) drop(e as Error); });
  w.on('exit', () => { if (worker === w) drop(new Error('El verificador facial se cerró')); });
  return w;
}

async function ask(message: object): Promise<any> {
  const w = thread(), id = ++seq; w.ref();
  clearTimeout(idle); idle = setTimeout(() => { if (!waiting.size) { const x = worker; worker = undefined; void x?.terminate(); } }, 5 * 60_000); idle.unref();
  return new Promise((ok, fail) => { waiting.set(id, { ok, fail }); w.postMessage({ id, ...message }); });
}

// Los descriptores faciales solo viven en memoria: no se guardan en la base de datos.
const cache = new Map<string, Face[]>();
export const faces = {
  async analyze(a: Pick<Asset, 'file' | 'width' | 'height'>): Promise<Face[]> {
    const hit = cache.get(a.file); if (hit) return hit;
    const out: Face[] = await ask({ file: mediaPath(a.file), width: a.width, height: a.height });
    out.sort((p, q) => q.box.w * q.box.h - p.box.w * p.box.h);
    if (cache.size > 300) cache.clear();
    cache.set(a.file, out);
    return out;
  },
  /** Apertura de la boca, `fps` valores por segundo, en los primeros 12 segundos. */
  mouth: (file: string, fps: number): Promise<(number | null)[]> => ask({ file: mediaPath(file), fps }),
};

export const distance = (a: number[], b: number[]) => Math.sqrt(a.reduce((s, v, i) => s + (v - b[i]!) ** 2, 0));

/** Compara el rostro principal de la imagen con las referencias fijadas. */
export async function checkIdentity(image: Asset, refs: Asset[]): Promise<{ check: Check; distance: number | null; face: Box | null }> {
  try {
    const main = (await faces.analyze(image))[0];
    if (!main || main.box.w < 0.03) return { check: 'no_face', distance: null, face: main?.box ?? null };
    const known = (await Promise.all(refs.map((r) => faces.analyze(r)))).flatMap((f) => f[0] ? [f[0]] : []);
    if (!known.length) return { check: 'unavailable', distance: null, face: main.box };
    const d = Math.min(...known.map((k) => distance(main.descriptor, k.descriptor)));
    return { check: d <= MATCH ? 'match' : d <= DIFFERENT ? 'doubtful' : 'mismatch', distance: d, face: main.box };
  } catch (e: any) {
    console.error('[rostros]', e.message);
    return { check: 'unavailable', distance: null, face: null };
  }
}
