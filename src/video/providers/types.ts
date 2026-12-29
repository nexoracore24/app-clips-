export type Frame = '16:9' | '9:16';
export interface Media { data: Buffer; mime: string }
export interface VideoRequest { model: string; prompt: string; format: Frame; seconds: number; hd: boolean; image: Media; audio?: Media; video?: Media }
export interface VideoModel {
  id: string; label: string;
  /** animate = da vida a una imagen · lipsync = la hace cantar con un audio. */
  mode: 'animate' | 'lipsync';
  /** lipsync a partir de un vídeo ya existente en vez de una imagen. */
  fromVideo?: boolean;
  /** Duraciones que acepta, en segundos. En lipsync, solo el máximo: dura lo que el audio. */
  seconds: number[]; hdSeconds?: number[];
  /** Precio orientativo por segundo empezado, en dólares. Sin él solo se muestran los segundos. */
  usd?: number;
}
/** Igual que con las imágenes: cambiar de proveedor es escribir uno de estos y ponerlo en registry.ts. */
export interface VideoProvider {
  id: string; label: string; env: string; configured(): boolean; models: VideoModel[];
  start(r: VideoRequest): Promise<{ jobId: string }>;
  /** null = todavía no está. */
  poll(jobId: string): Promise<Buffer | null>;
}
export const MAX_VIDEO = 500 * 1024 * 1024;
