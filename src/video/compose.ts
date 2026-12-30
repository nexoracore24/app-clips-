import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { config } from '../core/config.ts';
import { mediaPath, type Asset } from '../core/media.ts';
import type { Box } from '../visual/faces.ts';
import type { Motion } from './plan.ts';
import type { Frame } from './providers/types.ts';
import type { Line, Word } from './song.ts';

const run = promisify(execFile);
export const FPS = 30;
export const LOOKS = {
  none: { label: 'Sin tocar', vf: '' },
  film: { label: 'Cine', vf: 'eq=contrast=1.06:saturation=0.92:gamma=0.98,colorbalance=rs=-0.03:bs=0.04:rh=0.04:bh=-0.04' },
  warm: { label: 'Cálido', vf: 'eq=saturation=1.05,colorbalance=rm=0.05:bm=-0.05' },
  cold: { label: 'Frío', vf: 'eq=saturation=0.92,colorbalance=rm=-0.04:bm=0.06' },
  bw: { label: 'Blanco y negro', vf: 'hue=s=0,eq=contrast=1.12' },
} as const;
export type Look = keyof typeof LOOKS;
export const sizeOf = (f: Frame, draft = false) => { const [a, b] = draft ? [960, 540] : [1920, 1080]; return f === '16:9' ? { w: a!, h: b! } : { w: b!, h: a! }; };
export const frame = (ms: number) => Math.round(ms * FPS / 1000);

export interface Segment {
  kind: 'image' | 'video' | 'blank'; file?: string; width?: number; height?: number; face?: Box | null; motion: Motion;
  /** Segundo del vídeo de origen en el que empieza. Negativo: se congela el primer fotograma. */
  from: number; frames: number; /** Encuadre más cerrado sobre la misma imagen. */ zoom?: number; /** Encuadre fijo de un vídeo, de 0 a 1. */ crop?: Box; /** Color propio de la escena, en vez del general. */ look?: Look; fadeIn?: 'black' | 'white'; fadeOut?: boolean;
}
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v)), even = (n: number) => 2 * Math.round(n / 2), n4 = (n: number) => n.toFixed(5);

/** Mayor recorte con la forma pedida, con el rostro dentro y algo por encima del centro. Valores de 0 a 1. */
export function cover(w: number, h: number, ratio: number, face?: Box | null, zoom = 1) {
  const cw = Math.min(w, h * ratio) / w / zoom, ch = Math.min(h, w / ratio) / h / zoom, cx = face ? face.x + face.w / 2 : 0.5, cy = face ? face.y + face.h / 2 : 0.5;
  return { x: clamp(cx - cw / 2, 0, 1 - cw), y: clamp(cy - ch * (face ? 0.42 : 0.5), 0, 1 - ch), w: cw, h: ch };
}
/** Encuadre inicial y final de cada movimiento, dentro del recorte. */
export function moves(m: Motion, focus: { x: number; y: number }) {
  const at = (z: number, x: number, y: number) => ({ x: clamp(x - z / 2, 0, 1 - z), y: clamp(y - z / 2, 0, 1 - z), z }), { x, y } = focus;
  const wide = at(1, .5, .5), near = at(0.82, x, y + 0.04), Z = 0.86;
  return ({ push_in: [wide, near], pull_out: [near, wide], pan_left: [at(Z, 1, y), at(Z, 0, y)], pan_right: [at(Z, 0, y), at(Z, 1, y)], tilt_up: [at(Z, x, 1), at(Z, x, 0)], tilt_down: [at(Z, x, 0), at(Z, x, 1)], still: [wide, at(0.96, x, y)] } as const)[m];
}
/** Altura en pantalla (0 arriba) de lo más alto del rostro durante todo el movimiento. */
export function faceTop(a: { width: number; height: number; face: Box; zoom: number }, ratio: number, m: Motion): number {
  const c = cover(a.width, a.height, ratio, a.face, a.zoom), top = (a.face.y - c.y) / c.h, focus = { x: clamp((a.face.x + a.face.w / 2 - c.x) / c.w, 0, 1), y: clamp((a.face.y + a.face.h / 2 - c.y) / c.h, 0, 1) };
  return Math.min(...moves(m, focus).map((v) => (top - v.y) / v.z));
}
/** Mientras se lee la frase del principio, el movimiento no puede llevar la cara debajo del texto. */
export function clearOfHook(a: Parameters<typeof faceTop>[0], ratio: number, m: Motion): Motion {
  const LOW = 0.215, list: Motion[] = [m, 'push_in', 'pan_left', 'pan_right', 'tilt_down', 'still'], tops = list.map((x) => faceTop(a, ratio, x));
  const i = tops.findIndex((t) => t >= LOW); return list[i >= 0 ? i : tops.indexOf(Math.max(...tops))]!;
}
function filters(s: Segment, W: number, H: number, look: Look): string {
  const out: string[] = [];
  if (s.kind === 'image') {
    const c = cover(s.width!, s.height!, W / H, s.face, s.zoom), SW = even(W * 1.25), SH = even(H * 1.25);
    const focus = s.face ? { x: clamp((s.face.x + s.face.w / 2 - c.x) / c.w, 0, 1), y: clamp((s.face.y + s.face.h / 2 - c.y) / c.h, 0, 1) } : { x: .5, y: .5 };
    const [a, b] = moves(s.motion, focus), p = `min(on/${Math.max(1, s.frames - 1)},1)`, e = (from: number, to: number, D: string) => `'${D}*(${n4(from)}+(${n4(to - from)})*${p})'`;
    const L = [a.x, b.x] as const, R = [a.x + a.z, b.x + b.z] as const, T = [a.y, b.y] as const, B = [a.y + a.z, b.y + b.z] as const;
    out.push(`crop=iw*${n4(c.w)}:ih*${n4(c.h)}:iw*${n4(c.x)}:ih*${n4(c.y)}`, `scale=${SW}:${SH}:flags=lanczos`,
      `perspective=x0=${e(...L, 'W')}:y0=${e(...T, 'H')}:x1=${e(...R, 'W')}:y1=${e(...T, 'H')}:x2=${e(...L, 'W')}:y2=${e(...B, 'H')}:x3=${e(...R, 'W')}:y3=${e(...B, 'H')}:interpolation=cubic:eval=frame`, `scale=${W}:${H}`);
  } else if (s.kind === 'video') {
    const cx = s.face ? s.face.x + s.face.w / 2 : 0.5, cy = s.face ? s.face.y + s.face.h / 2 : 0.5, start = Math.max(0, -s.from);
    if (s.crop) out.push(`crop=iw*${n4(s.crop.w)}:ih*${n4(s.crop.h)}:iw*${n4(s.crop.x)}:ih*${n4(s.crop.y)}`);
    out.push(`fps=${FPS}`, `scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos`, ...(s.crop && s.crop.w < 0.9 ? ['unsharp=5:5:0.5'] : []), `crop=${W}:${H}:'clip(iw*${n4(cx)}-ow/2,0,iw-ow)':'clip(ih*${n4(cy)}-oh*0.42,0,ih-oh)'`, `tpad=start_mode=clone:start_duration=${start.toFixed(3)}:stop_mode=clone:stop_duration=2`);
  }
  if (LOOKS[look].vf && s.kind !== 'blank') out.push(LOOKS[look].vf);
  if (s.fadeIn) out.push(`fade=t=in:s=0:n=${Math.min(s.fadeIn === 'white' ? 7 : 14, s.frames)}:color=${s.fadeIn}`);
  if (s.fadeOut) out.push(`fade=t=out:s=${Math.max(0, s.frames - 10)}:n=${Math.min(10, s.frames)}`);
  return [...out, 'setsar=1', 'format=yuv420p'].join(',');
}

const cacheDir = () => path.join(config.mediaDir, '.montaje');
const X264 = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', String(FPS), '-video_track_timescale', '30000'];
/** Cada escena se guarda ya montada: al repetir el montaje solo se rehace lo que ha cambiado. */
async function segment(s: Segment, W: number, H: number, look: Look, draft: boolean): Promise<string> {
  const vf = filters(s, W, H, s.look ?? look), input = s.kind === 'image' ? ['-loop', '1', '-framerate', String(FPS), '-i', mediaPath(s.file!)] : s.kind === 'video' ? ['-ss', Math.max(0, s.from).toFixed(3), '-i', mediaPath(s.file!)] : ['-f', 'lavfi', '-i', `color=0x1d1a16:s=${W}x${H}:r=${FPS}`];
  const args = [...input, '-an', '-vf', vf, '-frames:v', String(s.frames), ...X264, ...(draft ? ['-preset', 'ultrafast', '-crf', '26'] : ['-preset', config.videoFast ? 'ultrafast' : 'veryfast', '-crf', '16'])];
  const name = `${createHash('sha1').update(JSON.stringify(args)).digest('hex')}.mp4`, file = path.join(cacheDir(), name);
  if (await fsp.stat(file).then(() => fsp.utimes(file, new Date(), new Date()), () => null) !== null) return name;
  const tmp = path.join(cacheDir(), `${randomUUID()}.tmp.mp4`);
  try { await run('ffmpeg', ['-v', 'error', '-y', ...args, tmp], { timeout: 20 * 60_000 }); await fsp.rename(tmp, file); } finally { await fsp.rm(tmp, { force: true }); }
  return name;
}
async function clean() {
  const old = Date.now() - 7 * 86400_000;
  for (const f of await fsp.readdir(cacheDir())) { const p = path.join(cacheDir(), f), s = await fsp.stat(p).catch(() => null); if (s && s.mtimeMs < old) await fsp.rm(p, { force: true }); }
}

const stamp = (s: number) => { const c = Math.max(0, Math.round(s * 100)); return `${Math.floor(c / 360000)}:${String(Math.floor(c / 6000) % 60).padStart(2, '0')}:${String(Math.floor(c / 100) % 60).padStart(2, '0')}.${String(c % 100).padStart(2, '0')}`; };
const plain = (t: string) => t.replace(/[{}\\]/g, '').replace(/\s+/g, ' ').trim();
/** Rótulo inicial y letra que se ilumina palabra por palabra al cantarse. Tiempos relativos al inicio del montaje. */
export function subtitles(p: { w: number; h: number; from: number; to: number; lines: Line[]; title?: { artist: string; song: string } | null; /** Textos propios de una escena, en tiempos de la canción. */ notes?: { start: number; end: number; text: string }[] }): string {
  const u = Math.min(p.w, p.h) / 1080, tall = p.h > p.w, size = (n: number) => Math.round(n * u), low = Math.round(p.h * (tall ? 0.24 : 0.09)), side = Math.round(p.w * 0.08);
  const style = (name: string, px: number, bold: number, align: number, v: number) => `Style: ${name},Inter,${size(px)},&H00FFFFFF,&H70FFFFFF,&H64000000,&H64000000,${bold},0,0,0,100,100,0,0,1,${(2 * u).toFixed(1)},${(1.5 * u).toFixed(1)},${align},${side},${side},${v},1`;
  const out = ['[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${p.w}`, `PlayResY: ${p.h}`, 'WrapStyle: 0', 'ScaledBorderAndShadow: yes', '', '[V4+ Styles]', 'Format: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding',
    style('Letra', 54, -1, 2, low), style('Cancion', 64, -1, 1, low + size(50)), style('Artista', 38, 0, 1, low), style('Texto', 78, -1, 5, 0), '', '[Events]', 'Format: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text'];
  const say = (st: string, a: number, b: number, t: string) => out.push(`Dialogue: 0,${stamp(a)},${stamp(b)},${st},,0,0,0,,${t}`);
  const titleEnd = p.title ? 4.5 : 0;
  // Si ya se canta mientras se ve el rótulo, este sube arriba y la letra conserva su sitio.
  const top = p.lines.some((l) => l.end > p.from && l.start < p.from + titleEnd), y = Math.round(p.h * (tall ? 0.09 : 0.07)), up = (dy: number) => top ? `\\an7\\pos(${side},${y + size(dy)})` : '';
  if (p.title) { say('Cancion', 0.6, titleEnd, `{\\fad(400,400)${up(0)}}${plain(p.title.song)}`); say('Artista', 0.6, titleEnd, `{\\fad(400,400)${up(74)}}${plain(p.title.artist)}`); }
  for (const n of p.notes ?? []) { const a = Math.max(0, n.start - p.from), b = Math.min(p.to - p.from, n.end - p.from); if (b - a >= 0.2) say('Texto', a, b, `{\\fad(150,150)}${plain(n.text)}`); }
  p.lines.forEach((l, i) => {
    const a = Math.max(l.start - 0.25, p.lines[i - 1]?.end ?? 0, p.from), next = p.lines[i + 1], b = Math.min(l.end + 0.35, next ? Math.max(l.end, next.start - 0.25) : Infinity, p.to); // cada frase se va cuando entra la siguiente
    if (b - a < 0.2) return;
    let t = a; const text = l.words.map((w) => { const wait = Math.max(0, Math.round((w.start - t) * 100)), dur = Math.max(1, Math.round((w.end - Math.max(w.start, t)) * 100)); t = Math.max(t, w.start) + dur / 100; return `${wait ? `{\\k${wait}}` : ''}{\\kf${dur}}${plain(w.text)}`; }).join(' ');
    say('Letra', a - p.from, b - p.from, text);
  });
  return out.join('\n');
}

export const LYRIC_STYLES = { karaoke: 'Se ilumina al cantar', words: 'Palabras grandes', box: 'Frase con fondo', none: 'Sin letra' } as const;
export type LyricStyle = keyof typeof LYRIC_STYLES;
/** Textos de un vídeo corto: gancho arriba, letra en la zona que las redes no tapan y cierre opcional. */
export function shortText(p: { w: number; h: number; from: number; to: number; lines: Line[]; style: LyricStyle; hook: string; credit: string; ending: string; /** Altura de la frase del principio, de 0 a 1. */ hookTop?: number }): string {
  const u = Math.min(p.w, p.h) / 1080, tall = p.h > p.w, size = (n: number) => Math.round(n * u), side = Math.round(p.w * 0.1), low = Math.round(p.h * (tall ? 0.26 : 0.1)), top = Math.round(p.h * (p.hookTop ?? (tall ? 0.12 : 0.07))), len = p.to - p.from;
  const style = (name: string, px: number, align: number, v: number, box = false, line = 2) => `Style: ${name},Inter,${size(px)},&H00FFFFFF,&H70FFFFFF,${box ? '&H30000000' : '&H50000000'},&H64000000,-1,0,0,0,100,100,0,0,${box ? 3 : 1},${(box ? 14 : line) * u},${box ? 0 : (2 * u).toFixed(1)},${align},${side},${side},${v},1`;
  const out = ['[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${p.w}`, `PlayResY: ${p.h}`, 'WrapStyle: 0', 'ScaledBorderAndShadow: yes', '', '[V4+ Styles]', 'Format: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding',
    style('Letra', 70, 2, low, false, 3), style('Caja', 62, 2, low, true), style('Grande', 104, 2, low, false, 5), style('Gancho', 72, 8, top, false, 4), style('Credito', 46, 8, top), '', '[Events]', 'Format: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text'];
  const say = (st: string, a: number, b: number, t: string) => { a = Math.max(0, a); b = Math.min(len, b); if (b - a >= 0.12) out.push(`Dialogue: 0,${stamp(a)},${stamp(b)},${st},,0,0,0,,${t}`); };
  const endAt = p.ending ? len - Math.min(2.6, len / 3) : len;
  if (p.hook) say('Gancho', 0.05, Math.min(3.4, endAt), `{\\fad(120,250)}${plain(p.hook)}`); else say('Credito', 0.3, Math.min(3.6, endAt), `{\\fad(250,300)}${plain(p.credit)}`);
  if (p.ending) say('Gancho', endAt, len, `{\\fad(200,0)}${plain(p.ending)}`);
  if (p.style === 'none') return out.join('\n');
  const lines = p.lines.filter((l) => l.end > p.from && l.start < p.to);
  if (p.style !== 'words') {
    const body = subtitles({ ...p, lines }).split('\n').filter((x) => x.startsWith('Dialogue:'));
    // Mismos tiempos que en el videoclip; con fondo, la frase va entera porque el relleno tapa el efecto.
    return [...out, ...body.map((x) => p.style === 'box' ? x.replace(',Letra,', ',Caja,').replace(/\{\\kf?\d+\}/g, '') : x)].join('\n');
  }
  for (const [i, l] of lines.entries()) {
    const groups: Word[][] = [];
    for (const w of l.words) { const g = groups.at(-1); if (g && g.length < 3 && [...g, w].map((x) => x.text).join(' ').length <= 15) g.push(w); else groups.push([w]); }
    groups.forEach((g, k) => g.forEach((w, j) => {
      const until = g[j + 1]?.start ?? groups[k + 1]?.[0]!.start ?? Math.min(l.end + 0.3, lines[i + 1]?.start ?? Infinity), t = g.map((x, n) => n === j ? `{\\1c&H5EE1FF&}${plain(x.text)}{\\1c&HFFFFFF&}` : plain(x.text)).join(' ');
      say('Grande', w.start - p.from, until - p.from, `${j ? '' : '{\\fscx86\\fscy86\\t(0,90,\\fscx100\\fscy100)}'}${t}`);
    }));
  }
  return out.join('\n');
}

/** Lleva un trozo a -14 LUFS sin que sature. */
async function loudness(file: string, from: number, length: number): Promise<string> {
  const { stderr } = await run('ffmpeg', ['-hide_banner', '-nostats', '-ss', from.toFixed(3), '-t', length.toFixed(3), '-i', file, '-map', '0:a:0', '-af', 'ebur128', '-f', 'null', '-'], { maxBuffer: 1 << 26 }), now = Number([...stderr.matchAll(/I:\s+(-?[\d.]+) LUFS/g)].at(-1)?.[1]);
  return `volume=${(Number.isFinite(now) && now > -60 ? clamp(-14 - now, -12, 12) : 0).toFixed(1)}dB,alimiter=limit=0.84:level=false`;
}
export interface Montage { segments: Segment[]; format: Frame; draft: boolean; look: Look; audio: Asset; from: number; to: number; excerpt: boolean; ass: string | null; /** Sube o baja la canción hasta el volumen habitual de las redes. */ level?: boolean; onProgress(p: number): Promise<unknown> }
/** Devuelve la ruta de un archivo temporal que quien llama debe borrar. */
export async function compose(m: Montage): Promise<string> {
  const { w, h } = sizeOf(m.format, m.draft), dir = cacheDir(), id = randomUUID(), parts: string[] = [];
  await fsp.mkdir(dir, { recursive: true }); await clean();
  for (const [i, s] of m.segments.entries()) { parts.push(await segment(s, w, h, m.look, m.draft)); await m.onProgress(0.9 * (i + 1) / m.segments.length); }
  const list = `${id}.txt`, ass = `${id}.ass`, out = `${id}.final.mp4`, length = m.to - m.from;
  try {
    await fsp.writeFile(path.join(dir, list), parts.map((p) => `file '${p}'`).join('\n'));
    if (m.ass) await fsp.writeFile(path.join(dir, ass), m.ass);
    const af = [...(m.level ? [await loudness(mediaPath(m.audio.file), m.from, length)] : []), ...(m.excerpt ? [`afade=t=in:d=0.1,afade=t=out:st=${Math.max(0, length - 0.6).toFixed(2)}:d=0.6`] : [])].join(',');
    // Se ejecuta dentro de la carpeta para usar nombres simples: los filtros interpretan «:» y las comillas de las rutas.
    await run('ffmpeg', ['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-ss', m.from.toFixed(3), '-t', length.toFixed(3), '-i', mediaPath(m.audio.file), '-map', '0:v:0', '-map', '1:a:0',
      ...(m.ass ? ['-vf', `ass=${ass}`, ...X264, ...(m.draft ? ['-preset', 'ultrafast', '-crf', '26'] : ['-preset', config.videoFast ? 'ultrafast' : 'medium', '-crf', '18'])] : ['-c:v', 'copy']),
      ...(af ? ['-af', af] : []), '-c:a', 'aac', '-b:a', m.draft ? '192k' : '320k', '-movflags', '+faststart', out], { cwd: dir, timeout: 60 * 60_000 });
    return path.join(dir, out);
  } catch (e) { await fsp.rm(path.join(dir, out), { force: true }); throw e; } finally { for (const f of [list, ass]) await fsp.rm(path.join(dir, f), { force: true }); }
}

/** Imagen de partida con la forma exacta del vídeo. */
export async function startFrame(a: Asset, face: Box | null, format: Frame, hd: boolean) {
  const { w, h } = format === '16:9' ? { w: hd ? 1920 : 1280, h: hd ? 1080 : 720 } : { w: hd ? 1080 : 720, h: hd ? 1920 : 1280 }, c = cover(a.width!, a.height!, w / h, face);
  const { stdout } = await run('ffmpeg', ['-v', 'error', '-i', mediaPath(a.file), '-vf', `crop=iw*${n4(c.w)}:ih*${n4(c.h)}:iw*${n4(c.x)}:ih*${n4(c.y)},scale=${w}:${h}:flags=lanczos,setsar=1`, '-frames:v', '1', '-q:v', '2', '-f', 'mjpeg', '-'], { encoding: 'buffer', maxBuffer: 40 * 1024 * 1024 });
  return { data: stdout, mime: 'image/jpeg' };
}
/** Trozo de audio en WAV. Si empieza antes de cero, se rellena con silencio para no perder la sincronía. */
export async function sliceAudio(a: Asset, from: number, seconds: number) {
  const { stdout } = await run('ffmpeg', ['-v', 'error', '-ss', Math.max(0, from).toFixed(3), '-i', mediaPath(a.file), '-map', '0:a:0', '-af', `${from < 0 ? `adelay=${Math.round(-from * 1000)}:all=1,` : ''}apad`, '-t', seconds.toFixed(3), '-ac', '1', '-ar', '44100', '-f', 'wav', '-'], { encoding: 'buffer', maxBuffer: 60 * 1024 * 1024 });
  return { data: stdout, mime: 'audio/wav' };
}
export async function sliceVideo(a: Asset, from: number, seconds: number) {
  const tmp = mediaPath(`${randomUUID()}.work.mp4`);
  try { await run('ffmpeg', ['-v', 'error', '-y', '-ss', from.toFixed(3), '-i', mediaPath(a.file), '-t', seconds.toFixed(3), '-an', ...X264, '-crf', '16', '-preset', 'fast', '-movflags', '+faststart', tmp], { timeout: 10 * 60_000 }); return { data: await fsp.readFile(tmp), mime: 'video/mp4' }; } finally { await fsp.rm(tmp, { force: true }); }
}
/** Fotogramas sueltos para comprobar el rostro. Quien llama los borra. */
export async function stills(a: Asset, at: number[]): Promise<string[]> {
  const out: string[] = [];
  for (const t of at) { const f = `${randomUUID()}.cuadro.jpg`; await run('ffmpeg', ['-v', 'error', '-y', '-ss', t.toFixed(2), '-i', mediaPath(a.file), '-frames:v', '1', '-q:v', '2', mediaPath(f)]); out.push(f); }
  return out;
}
