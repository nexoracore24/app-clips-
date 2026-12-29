import type { Word } from '../../video/song.ts';

/** Una parte de la canción. `lines` vacío = instrumental. `styles`, en inglés, matiza solo esa parte. */
export interface Section { name: string; seconds: number; lines: string[]; styles: string[] }
export interface SongRequest { model: string; title: string; style: string; sections: Section[]; seconds: number; instrumental: boolean; language: string }
/** `words`: tiempos de cada palabra, si el proveedor los da; así no hay que pagar para sincronizar la letra. */
export type SongResult = { file: Buffer; words?: Word[] } | { jobId: string };
export interface MusicModel { id: string; label: string; maxSeconds: number; /** Precio orientativo: por minuto o por canción, en dólares. */ usdMinute?: number; usdSong?: number; /** Respeta la duración pedida. */ exact: boolean }
/** Igual que con imágenes y vídeo: cambiar de proveedor es escribir uno de estos y ponerlo en registry.ts. */
export interface MusicProvider {
  id: string; label: string; env: string; configured(): boolean; models: MusicModel[];
  start(r: SongRequest): Promise<SongResult>;
  poll?(jobId: string): Promise<Buffer | null>;
}
export const priceOf = (m: MusicModel, seconds: number) => Math.round((m.usdSong ?? (m.usdMinute ?? 0) * seconds / 60) * 100) / 100;
/** Letra con marcas de estructura, como la piden los modelos que reciben un solo texto. */
export const tagged = (s: Section[]) => s.map((x) => `[${x.name}]\n${x.lines.join('\n')}`.trim()).join('\n\n');
