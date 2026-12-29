import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from './config.ts';

/** AES-256-GCM. `context` ata el cifrado a su dueño: un token copiado a otra fila no se descifra. */
export function encrypt(plain: string, context: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', config.encryptionKey, iv);
  c.setAAD(Buffer.from(context));
  const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64url'), c.getAuthTag().toString('base64url'), body.toString('base64url')].join('.');
}

export function decrypt(token: string, context: string): string {
  const [v, iv, tag, body] = token.split('.');
  if (v !== 'v1' || !iv || !tag || body === undefined) throw new Error('Token cifrado no válido');
  const d = createDecipheriv('aes-256-gcm', config.encryptionKey, Buffer.from(iv, 'base64url'), { authTagLength: 16 });
  d.setAAD(Buffer.from(context));
  d.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([d.update(Buffer.from(body, 'base64url')), d.final()]).toString('utf8');
}

export function sign(value: string, purpose: string): string {
  const key = Buffer.from(hkdfSync('sha256', config.encryptionKey, '', purpose, 32));
  return createHmac('sha256', key).update(value).digest('base64url');
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
