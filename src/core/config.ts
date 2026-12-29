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
  /** Tope de canciones de pago en 24 h. */
  musicDailyLimit: Number(env.MUSIC_DAILY_LIMIT ?? 12),
  /** Monta más deprisa a cambio de archivos más pesados. Para servidores modestos. */
  get videoFast() { return env.VIDEO_FAST === '1'; },
  /** Lo que se reserva por imagen al calcular presupuestos. Ajústalo al precio de tu proveedor. */
  imageUsd: Number(env.IMAGE_USD ?? 0.15),
  /** Reserva por segundo de vídeo cuando el proveedor no publica un precio por uso. Prudente a propósito. */
  videoUsd: Number(env.VIDEO_USD ?? 0.4),
  /** Tope de gasto de toda la aplicación al mes. Se cambia en Gastos. */
  get monthlyLimitUsd() { const n = Number(env.MONTHLY_LIMIT_USD || 50); return Number.isFinite(n) && n >= 0 ? n : 50; },
  /** Repeticiones automáticas cuando el rostro generado no coincide. */
  identityRetries: Number(env.IDENTITY_RETRIES ?? 1),
  maxUploadBytes: Number(env.MAX_UPLOAD_MB ?? 1024) * 1024 * 1024,
  /** Si el sistema estuvo parado y una publicación lleva más de este retraso, no se lanza a deshora. */
  missedWindowMinutes: Number(env.MISSED_WINDOW_MINUTES ?? 120),
  /** Carpeta donde el servicio de copias deja la señal de la última. Sin ella no se vigila. */
  get backupDir() { return env.BACKUP_DIR || null; },
  /** Dirección que recibe los avisos importantes en el móvil (ntfy o compatible). */
  get alertUrl() { return env.ALERT_URL || null; },
  get aiModel() { return env.AI_MODEL ?? 'claude-opus-5-6'; },
};

export function platformCredentials(id: string, secret: string) {
  return env[id] && env[secret] ? { id: env[id]!, secret: env[secret]! } : null;
}
