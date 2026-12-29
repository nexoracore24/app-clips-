import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { config } from './config.ts';
import { safeEqual, sign } from './crypto.ts';
import { one } from './db.ts';
import { UserError } from './errors.ts';

const run = promisify(execFile);
export interface Asset {
  id: string; artist_id: string; kind: string; title: string; file: string; mime: string; bytes: number;
  width: number | null; height: number | null; duration_ms: number | null; poster: string | null; ai_generated: boolean;
  review: 'pending' | 'approved' | 'rejected'; shot: string | null; format: string | null; tags: string[]; face: any; video_ready: boolean; generation_id: string | null;
}

export interface IngestOptions {
  artistId: string; kind?: string; title: string; aiGenerated: boolean; derivedFrom?: string;
  review?: 'pending' | 'approved'; shot?: string; format?: string; face?: unknown; videoReady?: boolean; generationId?: string;
}
export const mediaPath = (file: string) => path.join(config.mediaDir, path.basename(file));

/** El tipo se decide leyendo el archivo, no por la extensión ni por lo que diga el navegador. */
async function probe(file: string) {
  try {
    const { stdout } = await run('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file', '-show_streams', '-show_format', '-of', 'json', file]);
    const info = JSON.parse(stdout);
    const fmt: string = info.format?.format_name ?? '';
    const v = info.streams?.find((s: any) => s.codec_type === 'video' && !s.disposition?.attached_pic);
    const a = info.streams?.find((s: any) => s.codec_type === 'audio');
    const rotated = Math.abs(v?.side_data_list?.find((s: any) => s.rotation !== undefined)?.rotation ?? 0) % 180 === 90;
    const [width, height] = rotated ? [v.height, v.width] : [v?.width ?? null, v?.height ?? null];
    const image = v && /(image2|_pipe)/.test(fmt);
    const duration_ms = image ? null : Math.round(Number(info.format?.duration ?? 0) * 1000) || null;
    return { type: image ? 'image' : v ? 'video' : a ? 'audio' : null, codec: v?.codec_name as string, acodec: a?.codec_name as string, fmt, width, height, duration_ms };
  } catch { return null; }
}

export async function ingest(stream: Readable, o: IngestOptions): Promise<Asset> {
  await fsp.mkdir(config.mediaDir, { recursive: true });
  const base = randomUUID();
  const tmp = mediaPath(`${base}.upload`);
  try {
    await pipeline(stream, fs.createWriteStream(tmp));
    if ((stream as any).truncated) throw new UserError(`El archivo supera el máximo de ${config.maxUploadBytes / 1048576} MB`, 413);
    return await register(tmp, base, o);
  } finally { await fsp.rm(tmp, { force: true }); }
}

async function register(tmp: string, base: string, o: IngestOptions): Promise<Asset> {
  const p = await probe(tmp);
  if (!p?.type) throw new UserError('El archivo no es una imagen, un vídeo o un audio válido');
  let file: string, mime: string, poster: string | null = null;
  if (p.type === 'image') {
    // Instagram solo acepta JPEG: se guarda todo en JPEG de alta calidad desde el principio.
    file = `${base}.jpg`; mime = 'image/jpeg';
    await run('ffmpeg', ['-v', 'error', '-y', '-i', tmp, '-frames:v', '1', '-pix_fmt', 'yuvj420p', '-q:v', '2', mediaPath(file)]);
  } else if (p.type === 'video') {
    file = `${base}.mp4`; mime = 'video/mp4';
    const compatible = p.codec === 'h264' && (!p.acodec || p.acodec === 'aac');
    const codec = compatible ? ['-c', 'copy'] : ['-c:v', 'libx264', '-crf', '18', '-preset', 'medium', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '256k'];
    await run('ffmpeg', ['-v', 'error', '-y', '-i', tmp, '-map', '0:v:0', '-map', '0:a:0?', ...codec, '-movflags', '+faststart', mediaPath(file)], { timeout: 30 * 60_000 });
    poster = `${base}.poster.jpg`;
    const at = String(Math.min(1, (p.duration_ms ?? 0) / 2000));
    await run('ffmpeg', ['-v', 'error', '-y', '-ss', at, '-i', mediaPath(file), '-frames:v', '1', '-vf', 'scale=720:-2', '-q:v', '3', mediaPath(poster)]);
  } else {
    const wav = p.fmt.includes('wav'), mp3 = p.fmt.includes('mp3');
    file = `${base}.${wav ? 'wav' : mp3 ? 'mp3' : 'm4a'}`; mime = wav ? 'audio/wav' : mp3 ? 'audio/mpeg' : 'audio/mp4';
    if (wav || mp3) await fsp.copyFile(tmp, mediaPath(file));
    else await run('ffmpeg', ['-v', 'error', '-y', '-i', tmp, '-vn', '-c:a', 'aac', '-b:a', '256k', mediaPath(file)]);
  }
  const { size } = await fsp.stat(mediaPath(file));
  const allowed = p.type === 'image' ? ['photo', 'reference', 'logo', 'cover', 'promo', 'scene'] : [p.type];
  const kind = o.kind && allowed.includes(o.kind) ? o.kind : allowed[0];
  return (await one<Asset>(
    `INSERT INTO assets(artist_id,kind,title,file,mime,bytes,width,height,duration_ms,poster,ai_generated,derived_from,review,shot,format,face,video_ready,generation_id)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING *`,
    [o.artistId, kind, o.title, file, mime, size, p.width, p.height, p.duration_ms, poster, o.aiGenerated, o.derivedFrom ?? null,
      o.review ?? 'approved', o.shot ?? null, o.format ?? null, o.face ? JSON.stringify(o.face) : null, o.videoReady ?? false, o.generationId ?? null]))!;
}

/** Versión 9:16 (1080x1920): el vídeo completo centrado sobre su propio fondo desenfocado, sin recortar. */
export async function makeVertical(assetId: string): Promise<Asset> {
  const a = await one<Asset>('SELECT * FROM assets WHERE id=$1', [assetId]);
  if (!a || a.kind !== 'video') throw new UserError('Solo se pueden adaptar vídeos');
  const done = await one<Asset>(`SELECT * FROM assets WHERE derived_from=$1 AND width=1080 AND height=1920`, [assetId]);
  if (done) return done;
  const base = randomUUID(), tmp = mediaPath(`${base}.work.mp4`);
  try {
    await run('ffmpeg', ['-v', 'error', '-y', '-i', mediaPath(a.file), '-filter_complex',
      '[0:v]split[a][b];[a]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,gblur=sigma=30[bg];' +
      '[b]scale=1080:1920:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1[v]',
      '-map', '[v]', '-map', '0:a?', '-c:v', 'libx264', '-crf', '19', '-preset', 'medium', '-pix_fmt', 'yuv420p', '-c:a', 'copy', tmp], { timeout: 60 * 60_000 });
    return await register(tmp, base, { artistId: a.artist_id, title: `${a.title} (vertical 9:16)`, aiGenerated: a.ai_generated, derivedFrom: a.id });
  } finally { await fsp.rm(tmp, { force: true }); }
}

/** Copia reducida en JPEG para enviarla como referencia a un proveedor. */
export async function referenceImage(a: Asset, max = 1536): Promise<{ data: Buffer; mime: string }> {
  const { stdout } = await run('ffmpeg', ['-v', 'error', '-i', mediaPath(a.file), '-vf', `scale='min(${max},iw)':'min(${max},ih)':force_original_aspect_ratio=decrease`, '-frames:v', '1', '-q:v', '2', '-f', 'mjpeg', '-'], { encoding: 'buffer', maxBuffer: 40 * 1024 * 1024 });
  return { data: stdout, mime: 'image/jpeg' };
}

/** Recorte a medidas exactas (en píxeles del original) y escalado. */
export async function cropImage(a: Asset, c: { x: number; y: number; w: number; h: number }, out: { w: number; h: number }, o: IngestOptions): Promise<Asset> {
  const base = randomUUID(), tmp = mediaPath(`${base}.work.png`);
  try {
    await run('ffmpeg', ['-v', 'error', '-y', '-i', mediaPath(a.file), '-vf', `crop=${c.w}:${c.h}:${c.x}:${c.y},scale=${out.w}:${out.h}:flags=lanczos,setsar=1`, '-frames:v', '1', tmp]);
    return await register(tmp, base, o);
  } finally { await fsp.rm(tmp, { force: true }); }
}

/** URL pública firmada y con caducidad, para que Instagram pueda descargar el archivo. */
export function signedMediaUrl(file: string, ttlMs = 24 * 3600_000): string {
  const exp = Date.now() + ttlMs;
  return `${config.publicUrl}/m/${exp}/${sign(`${file}:${exp}`, 'media')}/${file}`;
}
export function verifyMedia(file: string, exp: string, sig: string): boolean {
  return Number(exp) > Date.now() && safeEqual(sig, sign(`${file}:${exp}`, 'media'));
}
