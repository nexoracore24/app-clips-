import { execFileSync } from 'node:child_process';
import { parentPort, workerData } from 'node:worker_threads';
import { analyze, envelope, matchVoice, RATE, voiceRanges, vowels } from './audio.ts';

const decode = (file: string, from = 0, seconds?: number) => {
  const b = execFileSync('ffmpeg', ['-v', 'error', '-ss', String(from), ...(seconds ? ['-t', String(seconds)] : []), '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', String(RATE), '-f', 'f32le', '-'], { maxBuffer: 1024 ** 3 });
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + (b.length & ~3)));
};
const d = workerData;
if (d.task === 'analyze') parentPort!.postMessage(analyze(decode(d.file)));
if (d.task === 'voice') { const mix = decode(d.file), voice = decode(d.voice); parentPort!.postMessage({ ...matchVoice(mix, voice), ranges: voiceRanges(voice) }); }
if (d.task === 'envelope') { const x = decode(d.file, d.from, d.seconds); parentPort!.postMessage([envelope(x, d.fps), vowels(x, d.fps)]); }
