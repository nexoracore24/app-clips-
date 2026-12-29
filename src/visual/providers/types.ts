export type Aspect = '1:1' | '4:5' | '2:3' | '3:4' | '9:16' | '16:9' | '21:9';
export type Resolution = '1K' | '2K' | '4K';
export interface ImageRequest { prompt: string; model: string; aspect: Aspect; resolution: Resolution; references: { data: Buffer; mime: string }[] }
/** Unos proveedores responden con la imagen y otros con un trabajo que se consulta después. */
export type StartResult = { image: Buffer } | { jobId: string };

export interface ImageModel { id: string; label: string; maxRefs: number; resolutions: Resolution[] }
/** Cambiar de proveedor = escribir uno de estos y ponerlo en registry.ts. El resto de la aplicación no se entera. */
export interface ImageProvider {
  id: string; label: string; env: string; configured(): boolean; models: ImageModel[];
  start(r: ImageRequest): Promise<StartResult>;
  /** null = todavía no está. */
  poll?(jobId: string): Promise<Buffer | null>;
}

const ratio = (a: Aspect) => { const [w, h] = a.split(':').map(Number) as [number, number]; return w / h; };
/** Medidas en píxeles para los proveedores que piden ancho y alto. `area` = píxeles totales. */
export function pixels(aspect: Aspect, area: number, multiple = 16) {
  const r = ratio(aspect), round = (n: number) => Math.floor(n / multiple) * multiple;
  return { width: round(Math.sqrt(area * r)), height: round(Math.sqrt(area / r)) };
}
