import type { Asset } from '../core/media.ts';

export type Platform = 'instagram' | 'facebook' | 'tiktok' | 'youtube';

export interface Tokens {
  accessToken: string; refreshToken?: string; accessExpiresAt?: Date; refreshExpiresAt?: Date; scopes: string[];
}
export interface ConnectedProfile { externalId: string; username: string; tokens: Tokens }

export interface TargetContent {
  format: string; title: string; caption: string; hashtags: string[]; options: Record<string, any>; aiLabel: boolean;
}

export interface PublishContext {
  token: string; accountId: string; content: TargetContent; assets: Asset[];
  /** Progreso guardado en base de datos entre llamadas; permite reanudar sin duplicar. */
  state: Record<string, any>;
  save(patch: Record<string, any>): Promise<void>;
  warn(message: string): Promise<void>;
  /** Publicaciones hechas por esta app en esta cuenta en las últimas 24 h. */
  publishedLast24h: number;
}

export type PublishResult =
  | { status: 'published'; externalId: string | null; url: string | null }
  | { status: 'wait'; ms: number }
  | { status: 'awaiting_user'; ms: number };

/** null = la red no ofrece el dato. */
export interface Metrics {
  views: number | null; reach: number | null; likes: number | null; comments: number | null;
  shares: number | null; saves: number | null; avgWatchMs: number | null; retentionPct: number | null; raw: unknown;
}

export interface FormatSpec {
  id: string; label: string; media: 'video' | 'image' | 'any' | 'none'; min: number; max: number;
  minSec?: number; maxSec?: number; vertical?: boolean;
}

export interface Connector {
  platform: Platform; label: string; configured(): boolean; env: [string, string];
  formats: FormatSpec[]; captionMax: number; titleMax: number; hashtagMax: number;
  /** Lo que la API oficial no permite y qué alternativa autorizada hay. Se muestra en la app. */
  limitations: { limit: string; alternative: string }[];
  authUrl(state: string, redirectUri: string): string;
  exchange(code: string, redirectUri: string): Promise<ConnectedProfile[]>;
  /** null = este token no se renueva: caduca o es permanente. */
  refresh(t: { accessToken: string; refreshToken?: string }): Promise<Tokens | null>;
  refreshBeforeMs: number;
  publish(ctx: PublishContext): Promise<PublishResult>;
  metrics(token: string, accountId: string, externalId: string, format: string): Promise<Metrics>;
  followers(token: string, accountId: string): Promise<{ followers: number | null; raw: unknown }>;
  /** Leer y contestar comentarios. Sin esto, la API de la red no lo permite. */
  comments?: { scope: string; list(token: string, me: { id: string; username: string }, externalId: string): Promise<RemoteComment[]>; reply(token: string, commentId: string, text: string): Promise<void> };
  /** Reglas propias de la red, además de las comunes. */
  validate?(c: TargetContent, assets: Asset[]): string[];
}

/** `answered`: la propia cuenta ya contestó. */
export interface RemoteComment { id: string; author: string; text: string; likes: number | null; at: string; answered: boolean }

export const num = (v: unknown): number | null => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

/** Texto final: descripción + hashtags que no estén ya escritos en ella. */
export function fullCaption(c: Pick<TargetContent, 'caption' | 'hashtags'>): string {
  const present = new Set((c.caption.match(/#[\p{L}\p{N}_]+/gu) ?? []).map((t) => t.toLowerCase()));
  const extra = c.hashtags.map((h) => `#${h.replace(/^#+/, '').replace(/[^\p{L}\p{N}_]/gu, '')}`)
    .filter((h) => h.length > 1 && !present.has(h.toLowerCase()));
  return [c.caption.trim(), [...new Set(extra)].join(' ')].filter(Boolean).join('\n\n');
}
