import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { tmp } from './helpers.ts';
const { RATE } = await import('../src/video/audio.ts');

// ---------- Canción de prueba: 120 pulsos por minuto y una voz entre 8 y 20 s con el mismo dibujo que la boca del vídeo persona1-canta.
export const DUR = 24, SING = 8;
export const mouthAt = (t: number) => t < 0 || t > 12 ? 0 : Math.max(0, Math.sin(2 * Math.PI * 1.7 * t)) * Math.max(0, Math.sin(2 * Math.PI * .23 * t + .5)) + .6 * Math.max(0, Math.sin(2 * Math.PI * 2.9 * t + 1)) * (Math.sin(2 * Math.PI * .31 * t) > 0 ? 1 : 0);
export const wave = (f: (t: number, i: number) => number) => Float32Array.from({ length: RATE * DUR }, (_, i) => f(i / RATE, i));
let seed = 7; const noise = () => { seed = seed * 16807 % 2147483647; return seed / 1073741823 - 1; };
export const drums = wave((t) => { const b = t % 0.5, bar = t % 2 < 0.5; return Math.exp(-b * 30) * (bar ? 0.7 * Math.sin(2 * Math.PI * 60 * b) : 0.25 * noise()) * (t < 8 ? 0.35 : 1); });
export const voice = wave((t) => { const x = 2 * Math.PI * 233 * t; return 0.3 * mouthAt(t - SING) * (Math.sin(x) + 0.5 * Math.sin(2 * x) + 0.3 * Math.sin(3 * x)); });
export function wav(x: Float32Array, name: string) {
  const f = path.join(tmp, name), d = Buffer.alloc(x.length * 2), h = Buffer.alloc(44); x.forEach((v, i) => d.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), i * 2));
  h.write('RIFF'); h.writeUInt32LE(36 + d.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(RATE, 24); h.writeUInt32LE(RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(d.length, 40);
  fs.writeFileSync(f, Buffer.concat([h, d])); return f;
}
export const mixFile = wav(drums.map((v, i) => v + voice[i]!), 'mezcla.wav'), voiceFile = wav(voice, 'voz.wav');
export function zip(files: Record<string, Buffer>) {
  const parts: Buffer[] = [], dir: Buffer[] = []; let at = 0;
  for (const [name, data] of Object.entries(files)) {
    const z = zlib.deflateRawSync(data), n = Buffer.from(name), l = Buffer.alloc(30), c = Buffer.alloc(46);
    l.writeUInt32LE(0x04034b50); l.writeUInt16LE(8, 8); l.writeUInt32LE(z.length, 18); l.writeUInt32LE(data.length, 22); l.writeUInt16LE(n.length, 26);
    c.writeUInt32LE(0x02014b50); c.writeUInt16LE(8, 10); c.writeUInt32LE(z.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(at, 42);
    parts.push(l, n, z); dir.push(c, n); at += 30 + n.length + z.length;
  }
  const d = Buffer.concat(dir), e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50); e.writeUInt16LE(Object.keys(files).length, 10); e.writeUInt32LE(d.length, 12); e.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, d, e]);
}
export const bin = (b: Buffer) => new Response(new Uint8Array(b));
