// Se ejecuta en un hilo aparte: el cálculo dura cerca de un segundo y no debe frenar la web ni las publicaciones.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import { parentPort } from 'node:worker_threads';

const run = promisify(execFile), require = createRequire(import.meta.url);
async function init() {
  const f = require('@vladmandic/face-api/dist/face-api.node-wasm.js'), tf = f.tf;
  require('@tensorflow/tfjs-backend-wasm').setWasmPaths(`${path.dirname(require.resolve('@tensorflow/tfjs-backend-wasm/package.json'))}/dist/`);
  await tf.setBackend('wasm'); await tf.ready();
  const dir = path.join(path.dirname(require.resolve('@vladmandic/face-api/package.json')), 'model');
  for (const [net, name] of [['ssdMobilenetv1', 'ssd_mobilenetv1'], ['faceLandmark68Net', 'face_landmark_68'], ['faceRecognitionNet', 'face_recognition']]) {
    const specs = JSON.parse(fs.readFileSync(`${dir}/${name}_model-weights_manifest.json`, 'utf8')).flatMap((g: any) => g.weights);
    const bin = fs.readFileSync(`${dir}/${name}_model.bin`);
    f.nets[net!].loadFromWeightMap(tf.io.decodeWeights(bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.length), specs));
  }
  return f;
}
const ready = init();

async function analyze({ file, width, height }: { file: string; width: number; height: number }) {
  const f = await ready, s = Math.min(1, 1000 / Math.max(width, height)), w = Math.round(width * s), h = Math.round(height * s);
  const { stdout } = await run('ffmpeg', ['-v', 'error', '-i', file, '-frames:v', '1', '-vf', `scale=${w}:${h}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { encoding: 'buffer', maxBuffer: w * h * 3 + 1 });
  const t = f.tf.tensor3d(new Uint8Array(stdout), [h, w, 3], 'int32');
  try {
    const found = await f.detectAllFaces(t, new f.SsdMobilenetv1Options({ minConfidence: 0.5 })).withFaceLandmarks().withFaceDescriptors();
    return found.map((x: any) => { const b = x.detection.box; return { box: { x: b.x / w, y: b.y / h, w: b.width / w, h: b.height / h }, score: x.detection.score, descriptor: Array.from(x.descriptor) }; });
  } finally { t.dispose(); }
}
/** Apertura de la boca en cada fotograma, relativa a la distancia entre los ojos. null = no se ve el rostro. */
async function mouth({ file, fps }: { file: string; fps: number }) {
  const f = await ready, S = 640;
  const { stdout } = await run('ffmpeg', ['-v', 'error', '-i', file, '-t', '12', '-an', '-vf', `fps=${fps},scale=${S}:${S}:force_original_aspect_ratio=decrease,pad=${S}:${S}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { encoding: 'buffer', maxBuffer: S * S * 3 * fps * 62 });
  const size = S * S * 3, out: (number | null)[] = []; let box: any = null;
  for (let i = 0; i * size < stdout.length; i++) {
    const t = f.tf.tensor3d(new Uint8Array(stdout.subarray(i * size, (i + 1) * size)), [S, S, 3], 'int32');
    try {
      if (i % 12 === 0 || !box) box = (await f.detectAllFaces(t, new f.SsdMobilenetv1Options({ minConfidence: 0.5 }))).sort((a: any, b: any) => b.box.area - a.box.area)[0]?.box ?? null;
      if (!box || box.width < 40) { out.push(null); continue; }
      const [crop] = await f.extractFaceTensors(t, [box]), p = (await f.detectFaceLandmarks(crop)).positions; crop.dispose();
      const d = (a: number, b: number) => Math.hypot(p[a].x - p[b].x, p[a].y - p[b].y), eyes = Math.hypot((p[36].x + p[39].x - p[42].x - p[45].x) / 2, (p[36].y + p[39].y - p[42].y - p[45].y) / 2);
      out.push((d(61, 67) + d(62, 66) + d(63, 65)) / 3 / (eyes || 1));
    } finally { t.dispose(); }
  }
  return out;
}
let chain: Promise<unknown> = Promise.resolve();
parentPort!.on('message', (m) => { chain = chain.then(() => (m.fps ? mouth(m) : analyze(m))).then((faces) => parentPort!.postMessage({ id: m.id, faces }), (e) => parentPort!.postMessage({ id: m.id, error: String(e?.message ?? e) })); });
