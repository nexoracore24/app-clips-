import { Readable } from 'node:stream';
import { Worker } from 'node:worker_threads';
import zlib from 'node:zlib';
import { db, one } from '../core/db.ts';
import { PlatformError, UserError } from '../core/errors.ts';
import { call, transport } from '../core/http.ts';
import { ingest, mediaPath, type Asset } from '../core/media.ts';
import { notify } from '../core/notify.ts';
import { paidCall, type PaidState } from '../core/paid.ts';
import { enqueue, type Handler } from '../core/queue.ts';
import { imageError } from '../visual/providers/shared.ts';
import type { Analysis } from './audio.ts';
import fs from 'node:fs/promises';

export interface Word { text: string; start: number; end: number }
export interface Line extends Word { words: Word[] }
/** ranges, en segundos de la canción. */
export interface Voice { assetId: string; offsetMs: number; match: number; ranges: [number, number][] }

/** Las cuentas sobre el audio van en otro hilo para no frenar la web. */
export function audioTask<T>(data: object): Promise<T> {
  return new Promise((ok, fail) => { const w = new Worker(new URL('./audio-worker.ts', import.meta.url), { workerData: data }); w.once('message', ok); w.once('error', fail); w.once('exit', (c) => { if (c) fail(new Error('Falló el análisis del audio')); }); });
}

export async function songById(id: string) {
  const s = await one('SELECT * FROM songs WHERE id=$1', [id]);
  if (!s) throw new UserError('Canción no encontrada', 404);
  return s;
}
export async function songAudio(song: any): Promise<Asset> {
  const a = song.audio_asset_id && await one<Asset>('SELECT * FROM assets WHERE id=$1', [song.audio_asset_id]);
  if (!a) throw new UserError(`«${song.title}» no tiene audio. Súbelo y asígnalo a la canción.`);
  return a;
}

export async function analysis(songId: string): Promise<Analysis> {
  const song = await songById(songId), audio = await songAudio(song);
  if (song.analysis && song.analysis_asset_id === audio.id) return song.analysis;
  const a = await audioTask<Analysis>({ task: 'analyze', file: mediaPath(audio.file) });
  if (a.duration < 5) throw new UserError('El audio es demasiado corto para un videoclip.');
  await db().query('UPDATE songs SET analysis=$2, analysis_asset_id=$3 WHERE id=$1', [songId, a, audio.id]);
  return a;
}

/** Comprueba que la pista de voz es de esta canción y la cuadra con la mezcla. */
export async function attachVoice(songId: string, assetId: string): Promise<Voice> {
  const song = await songById(songId), audio = await songAudio(song), v = await one<Asset>(`SELECT * FROM assets WHERE id=$1 AND artist_id=$2 AND kind='audio'`, [assetId, song.artist_id]);
  if (!v) throw new UserError('Esa pista de voz no es de este artista.');
  const m = await audioTask<{ offset: number; match: number; ranges: [number, number][] }>({ task: 'voice', file: mediaPath(audio.file), voice: mediaPath(v.file) });
  if (!m.ranges.length) throw new UserError('En esa pista no se oye ninguna voz.');
  if (m.match < 0.08) throw new UserError('Esa pista de voz no coincide con esta canción: comprueba que sea de la misma versión y que empiece a la vez.');
  const voice: Voice = { assetId, offsetMs: Math.round(m.offset * 1000), match: m.match, ranges: m.ranges.map(([a, b]) => [Math.max(0, a + m.offset), b + m.offset]) };
  await db().query('UPDATE songs SET vocals_asset_id=$2, voice=$3 WHERE id=$1', [songId, assetId, voice]);
  return voice;
}

/** Parte de una canción que se canta, entre 0 y 1. */
export function sung(ranges: [number, number][], start: number, end: number): number {
  return ranges.reduce((s, [a, b]) => s + Math.max(0, Math.min(b, end) - Math.max(a, start)), 0) / (end - start);
}

// ---------- Letra

/** Letra con tiempos en formato LRC ([mm:ss.xx] línea). null si no lleva tiempos. */
export function parseLrc(text: string, duration: number): Line[] | null {
  const found = text.split('\n').flatMap((l) => { const t = [...l.matchAll(/\[(\d+):(\d+(?:[.:]\d+)?)\]/g)], s = l.replace(/\[[^\]]*\]/g, '').trim(); return t.map((m) => ({ start: Number(m[1]) * 60 + Number(m[2]!.replace(':', '.')), text: s })); }).sort((a, b) => a.start - b.start);
  if (!found.length) return null;
  return found.flatMap((l, i) => {
    if (!l.text || l.start >= duration) return [];
    const end = Math.min(found[i + 1]?.start ?? duration, l.start + Math.max(2, l.text.length * 0.12), duration), parts = l.text.split(/\s+/), size = parts.reduce((s, w) => s + w.length + 1, 0);
    let at = l.start; const words = parts.map((w) => { const start = at; at += (end - l.start) * (w.length + 1) / size; return { text: w, start, end: at }; });
    return [{ ...l, end, words }];
  });
}
/** Une los tiempos del alineador con las líneas escritas, contando letras: no depende de cómo separe las palabras. */
export function toLines(text: string, timed: Word[]): Line[] {
  const chars = timed.flatMap((w) => { const c = [...w.text.replace(/\s+/g, '')]; return c.map((_, i) => ({ start: w.start + (w.end - w.start) * i / c.length, end: w.start + (w.end - w.start) * (i + 1) / c.length })); });
  let k = 0; const out: Line[] = [];
  for (const raw of cleanLyrics(text).split('\n')) {
    const words = raw.split(/\s+/).filter(Boolean).flatMap((w) => { const n = [...w].length, a = chars[k], b = chars[Math.min(k + n, chars.length) - 1]; k += n; return a && b ? [{ text: w, start: a.start, end: b.end }] : []; });
    if (words.length) out.push({ text: raw.trim(), start: words[0]!.start, end: words.at(-1)!.end, words });
  }
  return out;
}
/** Quita las marcas que no se cantan: [Estribillo], (x2)… */
export const cleanLyrics = (t: string) => t.split('\n').map((l) => l.replace(/\[[^\]]*\]/g, '').replace(/\(x\d+\)/gi, '').trim()).filter(Boolean).join('\n');

/** Lee un ZIP sin dependencias (sin cifrar y sin ZIP64: de sobra para unas pistas de audio). */
export function unzip(z: Buffer): { name: string; data: Buffer }[] {
  let e = z.length - 22; while (e >= 0 && z.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new PlatformError('permanent', 'zip', 'El proveedor devolvió un archivo ilegible.');
  let p = z.readUInt32LE(e + 16); const out = [];
  for (let i = z.readUInt16LE(e + 10); i > 0; i--) {
    const method = z.readUInt16LE(p + 10), size = z.readUInt32LE(p + 20), full = z.readUInt32LE(p + 24), n = z.readUInt16LE(p + 28), at = z.readUInt32LE(p + 42), name = z.toString('utf8', p + 46, p + 46 + n);
    if (full > 1024 ** 3) throw new PlatformError('permanent', 'zip', 'Archivo demasiado grande');
    const s = at + 30 + z.readUInt16LE(at + 26) + z.readUInt16LE(at + 28), raw = z.subarray(s, s + size);
    out.push({ name, data: method ? zlib.inflateRawSync(raw, { maxOutputLength: 1024 ** 3 }) : raw });
    p += 46 + n + z.readUInt16LE(p + 30) + z.readUInt16LE(p + 32);
  }
  return out;
}

const API = 'https://api.elevenlabs.io/v1';
export const voiceToolsConfigured = () => !!process.env.ELEVENLABS_API_KEY;
const upload = async (a: Asset, field = 'file') => { const f = new FormData(); f.set(field, new Blob([new Uint8Array(await fs.readFile(mediaPath(a.file)))], { type: a.mime }), a.file); return f; };
const headers = () => ({ 'xi-api-key': process.env.ELEVENLABS_API_KEY ?? '' });
async function eleven(path: string, body: FormData) {
  const r = await call(`${API}/${path}`, { method: 'POST', headers: headers(), body, timeoutMs: 15 * 60_000 });
  const d = r.body?.detail;
  if (!r.ok) throw imageError('ElevenLabs', 'ELEVENLABS_API_KEY', r, typeof d === 'string' ? d : d?.message ?? JSON.stringify(d ?? ''));
  return r.body;
}
async function separate(audio: Asset): Promise<Buffer> {
  const f = await upload(audio); f.set('stem_variation_id', 'two_stems_v1');
  let res: Response;
  try { res = await transport.fetch(`${API}/music/stem-separation?output_format=mp3_44100_192`, { method: 'POST', headers: headers(), body: f, signal: AbortSignal.timeout(15 * 60_000) }); if (res.ok) return Buffer.from(await res.arrayBuffer()); }
  catch (e: any) { throw new PlatformError('transient', 'network', `No hubo respuesta de api.elevenlabs.io: ${e.cause?.code ?? e.name}`); }
  const text = await res.text(); let d: any = text; try { d = JSON.parse(text).detail; } catch { /* no es JSON */ }
  throw imageError('ElevenLabs', 'ELEVENLABS_API_KEY', { status: res.status, ok: false, headers: res.headers, body: {} }, typeof d === 'string' ? d.slice(0, 300) : d?.message ?? '');
}

/** Separa la voz y coloca la letra palabra por palabra. Lo que ya esté hecho no se vuelve a pagar. */
export async function prepareVoice(songId: string) {
  const song = await songById(songId), audio = await songAudio(song), a = await analysis(songId);
  const lrc = parseLrc(song.lyrics, a.duration);
  if (!voiceToolsConfigured() && !(song.vocals_asset_id && lrc)) throw new UserError('Para separar la voz y sincronizar la letra conecta ElevenLabs en Conexiones. O sube tú la pista de voz sola y pega la letra con tiempos (formato LRC).', 503);
  await db().query(`UPDATE songs SET voice_status='working', voice_error=NULL, voice_state='{}' WHERE id=$1`, [songId]);
  await enqueue('voice', { songId, audioId: audio.id }, { dedupeKey: `voice:${songId}`, maxAttempts: 4 });
}

export const voiceHandler: Handler = {
  async run(job) {
    const { songId } = job.payload, song = await songById(songId), audio = await songAudio(song), a = await analysis(songId);
    let state: PaidState & { step?: string } = song.voice_state;
    const paid = async (step: string, start: () => Promise<Buffer>) => {
      const mine = state.step === step ? state : {};
      const r = await paidCall({ label: 'ElevenLabs', state: mine, cost: { artistId: song.artist_id, kind: 'voice', label: step === 'voz' ? `Separar la voz de «${song.title}»` : `Colocar la letra de «${song.title}»`, usd: (step === 'voz' ? 0.2 : 0.04) * (audio.duration_ms ?? 0) / 60_000, estimated: true }, giveUpMs: 0, keep: {}, start: async () => ({ file: await start() }), poll: async () => null,
        save: (s) => { state = { ...s, step }; return db().query('UPDATE songs SET voice_state=$2 WHERE id=$1', [songId, state]); } });
      return r!;
    };
    let voice: Voice | null = song.voice?.assetId === song.vocals_asset_id && song.voice?.assetId ? song.voice : null;
    if (!voice) {
      let id = song.vocals_asset_id;
      if (!id) {
        const files = unzip(await paid('voz', () => separate(audio))), v = files.find((f) => /vocal|voice/i.test(f.name) && !/instrumental|no.?vocal/i.test(f.name));
        if (!v) throw new PlatformError('permanent', 'stems', `ElevenLabs no devolvió la voz separada (${files.map((f) => f.name).join(', ')}).`);
        id = (await ingest(Readable.from([v.data]), { artistId: song.artist_id, title: `${song.title} · solo voz`, aiGenerated: audio.ai_generated, derivedFrom: audio.id })).id;
        await db().query(`UPDATE songs SET vocals_asset_id=$2, voice_state='{}' WHERE id=$1`, [songId, id]); state = {};
      }
      voice = await attachVoice(songId, id);
    }
    let lines: Line[] | null = parseLrc(song.lyrics, a.duration), lyrics = song.lyrics;
    if (!lines && !song.lyric_lines && voiceToolsConfigured()) {
      const vocals = (await one<Asset>('SELECT * FROM assets WHERE id=$1', [voice.assetId]))!, f = await upload(vocals), text = cleanLyrics(song.lyrics);
      if (text) f.set('text', text); else f.set('model_id', 'scribe_v2');
      const r = JSON.parse((await paid('letra', async () => Buffer.from(JSON.stringify(await eleven(text ? 'forced-alignment' : 'speech-to-text', f))))).toString());
      const shift = voice.offsetMs / 1000, words: Word[] = (r.words ?? []).filter((w: any) => w.text.trim() && (w.type ?? 'word') === 'word').map((w: any) => ({ text: w.text.trim(), start: Math.max(0, w.start + shift), end: w.end + shift }));
      if (!text) {
        // Sin letra escrita: se transcribe y cada pausa abre una línea. Conviene revisarla.
        const groups: Word[][] = []; for (const w of words) { const g = groups.at(-1), l = g?.at(-1); if (g && l && w.start - l.end < 0.6 && g.length < 9) g.push(w); else groups.push([w]); }
        lyrics = groups.map((g) => g.map((w) => w.text).join(' ')).join('\n');
      }
      lines = toLines(lyrics, words);
    }
    await db().query(`UPDATE songs SET lyrics=$2, lyric_lines=coalesce($3,lyric_lines), voice_status='ready', voice_state='{}' WHERE id=$1`, [songId, lyrics, lines ? JSON.stringify(lines) : null]);
    await notify('info', `«${song.title}»: voz y letra listas`, song.lyrics ? '' : 'La letra se ha transcrito sola: revísala.');
  },
  async onDead(job, e) {
    await db().query(`UPDATE songs SET voice_status='failed', voice_error=$2 WHERE id=$1`, [job.payload.songId, e.message.slice(0, 500)]);
    await notify('error', 'No se pudo preparar la voz', e.message.slice(0, 300));
  },
};

/** Cambia letra, audio o pista de voz. Lo que dependía de lo anterior se invalida. */
export async function editSong(id: string, b: { title?: string; notes?: string; lyrics?: string; audio_asset_id?: string | null; vocals_asset_id?: string | null; cover_asset_id?: string | null }) {
  const s = await songById(id);
  for (const k of ['audio_asset_id', 'vocals_asset_id'] as const) if (b[k] && !(await one(`SELECT 1 FROM assets WHERE id=$1 AND artist_id=$2 AND kind='audio'`, [b[k], s.artist_id]))) throw new UserError('Ese audio no es de este artista.');
  if (b.cover_asset_id && !(await one(`SELECT 1 FROM assets WHERE id=$1 AND artist_id=$2 AND mime='image/jpeg'`, [b.cover_asset_id, s.artist_id]))) throw new UserError('Esa portada no es de este artista.');
  if (s.voice_status === 'working' && (b.audio_asset_id !== undefined || b.lyrics !== undefined || b.vocals_asset_id !== undefined)) throw new UserError('Se está preparando la voz. Espera a que termine.', 409);
  const newAudio = b.audio_asset_id !== undefined && b.audio_asset_id !== s.audio_asset_id, newLyrics = b.lyrics !== undefined && b.lyrics !== s.lyrics;
  const vocals = b.vocals_asset_id !== undefined ? b.vocals_asset_id : newAudio ? null : s.vocals_asset_id, newVoice = vocals !== s.vocals_asset_id;
  await db().query(`UPDATE songs SET title=coalesce($2,title), notes=coalesce($3,notes), lyrics=coalesce($4,lyrics), audio_asset_id=$5, vocals_asset_id=$6, cover_asset_id=$7,
      voice=CASE WHEN $8 THEN NULL ELSE voice END, lyric_lines=CASE WHEN $9 THEN NULL ELSE lyric_lines END, voice_status=CASE WHEN $8 OR $9 THEN 'none' ELSE voice_status END WHERE id=$1`,
    [id, b.title ?? null, b.notes ?? null, b.lyrics ?? null, b.audio_asset_id !== undefined ? b.audio_asset_id : s.audio_asset_id, vocals, b.cover_asset_id !== undefined ? b.cover_asset_id : s.cover_asset_id, newVoice || newAudio, newLyrics || newAudio]);
  return songById(id);
}
