import path from 'node:path';

const env = process.env;

function required(name: string): string {
  const v = env[name];
  if (!v) throw new Error(`Falta la variable de entorno ${name} (mira .env.example)`);
  return v;
}

export const config = {
  get databaseUrl() { return required('DATABASE_URL'); },
  get password() { return required('APP_PASSWORD'); },
  /** Dirección pública HTTPS de la aplicación. Las redes la usan para OAuth y para descargar medios. */
  get publicUrl() { return (env.PUBLIC_URL ?? 'http://localhost:3000').replace(/\/+$/, ''); },
  get encryptionKey() {
    const key = Buffer.from(required('ENCRYPTION_KEY'), 'base64');
    if (key.length !== 32) throw new Error('ENCRYPTION_KEY debe ser de 32 bytes en base64 (openssl rand -base64 32)');
    return key;
  },
  get mediaDir() { return path.resolve(env.MEDIA_DIR ?? 'data/media'); },
  port: Number(env.PORT ?? 3000),
  /** Direcciones del proxy inverso (p. ej. «loopback, uniquelocal»). Solo de ellas se cree la IP del visitante. */
  trustProxy: env.TRUST_PROXY || false,
  workerConcurrency: Number(env.WORKER_CONCURRENCY ?? 4),
  heavyConcurrency: Number(env.HEAVY_CONCURRENCY ?? 2),
  /** Tope de imágenes de pago en 24 h, para que un descuido no dispare el gasto. */
  imageDailyLimit: Number(env.IMAGE_DAILY_LIMIT ?? 60),
  /** Tope de segundos de vídeo de pago en 24 h. */
  videoDailySeconds: Number(env.VIDEO_DAILY_SECONDS ?? 180),
  /** Repeticiones automáticas cuando el rostro generado no coincide. */
  identityRetries: Number(env.IDENTITY_RETRIES ?? 1),
  maxUploadBytes: Number(env.MAX_UPLOAD_MB ?? 1024) * 1024 * 1024,
  /** Si el sistema estuvo parado y una publicación lleva más de este retraso, no se lanza a deshora. */
  missedWindowMinutes: Number(env.MISSED_WINDOW_MINUTES ?? 120),
  get aiModel() { return env.AI_MODEL ?? 'claude-opus-5-6'; },
};

export function platformCredentials(id: string, secret: string) {
  return env[id] && env[secret] ? { id: env[id]!, secret: env[secret]! } : null;
}
