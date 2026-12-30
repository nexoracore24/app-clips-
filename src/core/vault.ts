import { platformCredentials } from './config.ts';
import { decrypt, encrypt } from './crypto.ts';
import { db, one, rows } from './db.ts';
import { UserError } from './errors.ts';
import { call, form } from './http.ts';
import { checkOffsite } from './offsite.ts';

// Las claves se pueden poner en el archivo .env del servidor o desde la aplicación. Las de la aplicación mandan, se guardan
// cifradas y se cargan en process.env, así que ningún motor necesita saber de dónde salen.

type Check = 'ok' | 'bad' | 'unknown';
interface Entry { name: string; group: string; label: string; secret: boolean }
interface Group { id: string; label: string; what: string; url?: string; steps: string[]; fields: [name: string, label: string, secret?: boolean][]; check?(): Promise<Check> }

const verdict = (r: { status: number }): Check => r.status === 401 || r.status === 403 ? 'bad' : r.status < 300 ? 'ok' : 'unknown';
const get = async (url: string, headers: Record<string, string>) => verdict(await call(url, { headers, timeoutMs: 15_000 }));
const E = (n: string) => process.env[n] ?? '';

export const GROUPS: Group[] = [
  { id: 'elevenlabs', label: 'ElevenLabs', what: 'Graba canciones con voz, separa la voz y escribe letras.', url: 'https://elevenlabs.io/app/settings/api-keys', steps: ['Entra en ElevenLabs y abre «API Keys».', 'Crea una clave con permiso de Music, Audio Isolation / Stems, Forced Alignment y Speech to Text.', 'Cópiala y pégala aquí.'],
    fields: [['ELEVENLABS_API_KEY', 'Clave', true]],
    async check() { const r = await call('https://api.elevenlabs.io/v1/user/subscription', { headers: { 'xi-api-key': E('ELEVENLABS_API_KEY') }, timeoutMs: 15_000 }); return r.body?.detail?.status === 'missing_permissions' ? 'ok' : verdict(r); } },
  { id: 'openai', label: 'ChatGPT (OpenAI)', what: 'Escribe letras, artistas, historias y textos para redes. También crea imágenes.', url: 'https://platform.openai.com/account/api-keys', steps: ['Entra en platform.openai.com y añade saldo en «Billing».', 'En «API keys» crea una clave nueva.'],
    fields: [['OPENAI_API_KEY', 'Clave', true]], check: () => get('https://api.openai.com/v1/models', { authorization: `Bearer ${E('OPENAI_API_KEY')}` }) },
  { id: 'anthropic', label: 'Claude (Anthropic)', what: 'Alternativa a ChatGPT para escribir.', url: 'https://platform.claude.com/settings/keys', steps: ['Crea una clave en la consola de Anthropic.'],
    fields: [['ANTHROPIC_API_KEY', 'Clave', true]], check: () => get('https://api.anthropic.com/v1/models', { 'x-api-key': E('ANTHROPIC_API_KEY'), 'anthropic-version': '2023-06-01' }) },
  { id: 'motor', label: 'Motor propio', what: 'Hace que tus artistas canten y se muevan, en tu cuenta de Modal y con el saldo que regala cada mes.', url: 'https://modal.com/signup', steps: ['Instálalo una vez con la guía «Motor propio».', 'Copia aquí la dirección que acaba en modal.run y la clave que elegiste.'],
    fields: [['MOTOR_URL', 'Dirección'], ['MOTOR_KEY', 'Clave', true]], check: () => get(`${E('MOTOR_URL').replace(/\/+$/, '')}/estado`, { authorization: `Bearer ${E('MOTOR_KEY')}` }) },
  { id: 'fal', label: 'fal.ai', what: 'Hace que tus artistas canten y se muevan en vídeo.', url: 'https://fal.ai/dashboard/keys', steps: ['Crea una cuenta en fal.ai y añade saldo.', 'En «Keys» crea una clave de tipo API.'],
    fields: [['FAL_KEY', 'Clave', true]],
    // Consulta un encargo que no existe: con una clave mala responde 401; con una buena, que no lo encuentra. No crea ni cobra nada.
    async check() { const r = await call('https://queue.fal.run/fal-ai/kling-video/requests/00000000-0000-0000-0000-000000000000/status', { headers: { authorization: `Key ${E('FAL_KEY')}` }, timeoutMs: 15_000 }); return r.status === 401 || r.status === 403 ? 'bad' : r.status < 500 ? 'ok' : 'unknown'; } },
  { id: 'gemini', label: 'Google Gemini', what: 'Alternativa para imágenes, canciones (Lyria) y vídeo sin canto (Veo).', url: 'https://aistudio.google.com/apikey', steps: ['Crea una clave en Google AI Studio.'],
    fields: [['GEMINI_API_KEY', 'Clave', true]], async check() { const r = await call('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', { headers: { 'x-goog-api-key': E('GEMINI_API_KEY') }, timeoutMs: 15_000 }); return r.status === 400 ? 'bad' : verdict(r); } },
  { id: 'bfl', label: 'FLUX (Black Forest Labs)', what: 'Alternativa para imágenes.', url: 'https://dashboard.bfl.ai', steps: ['Crea una clave en su panel.'], fields: [['BFL_API_KEY', 'Clave', true]] },
  { id: 'runway', label: 'Runway', what: 'Alternativa para animar escenas sin canto.', url: 'https://dev.runwayml.com', steps: ['Crea una clave en su portal de desarrolladores.'], fields: [['RUNWAYML_API_SECRET', 'Clave', true]] },
  { id: 'instagram', label: 'App de Instagram', what: 'Permite conectar cuentas profesionales de Instagram.', url: 'https://developers.facebook.com/apps', steps: ['En Meta for Developers crea una app con el caso de uso de Instagram.', 'En «API setup with Instagram login» copia el identificador y el secreto de Instagram.', 'Añade allí la dirección de retorno que ves abajo.', 'Añade tus cuentas como evaluadoras de Instagram y acepta la invitación.'],
    fields: [['INSTAGRAM_APP_ID', 'Identificador de la app de Instagram'], ['INSTAGRAM_APP_SECRET', 'Secreto', true]] },
  { id: 'facebook', label: 'App de Facebook', what: 'Permite conectar tus páginas de Facebook.', url: 'https://developers.facebook.com/apps', steps: ['En la misma app de Meta añade «Facebook Login for Business».', 'Copia el identificador y el secreto de «App settings, Basic».', 'Añade la dirección de retorno que ves abajo.'],
    fields: [['META_APP_ID', 'Identificador de la app'], ['META_APP_SECRET', 'Secreto', true]],
    async check() { const c = platformCredentials('META_APP_ID', 'META_APP_SECRET'); if (!c) return 'unknown'; const r = await call('https://graph.facebook.com/oauth/access_token', { method: 'POST', body: form({ client_id: c.id, client_secret: c.secret, grant_type: 'client_credentials' }), timeoutMs: 15_000 }); return r.status >= 500 || r.status === 429 ? 'unknown' : r.body?.access_token ? 'ok' : 'bad'; } },
  { id: 'tiktok', label: 'App de TikTok', what: 'Permite conectar cuentas de TikTok.', url: 'https://developers.tiktok.com/apps', steps: ['Crea una app con «Login Kit» y «Content Posting API».', 'Añade la dirección de retorno que ves abajo y verifica tu dominio.', 'Copia «Client key» y «Client secret».'],
    fields: [['TIKTOK_CLIENT_KEY', 'Client key'], ['TIKTOK_CLIENT_SECRET', 'Client secret', true]],
    async check() { const c = platformCredentials('TIKTOK_CLIENT_KEY', 'TIKTOK_CLIENT_SECRET'); if (!c) return 'unknown'; const r = await call('https://open.tiktokapis.com/v2/oauth/token/', { method: 'POST', body: form({ client_key: c.id, client_secret: c.secret, grant_type: 'client_credentials' }), timeoutMs: 15_000 }); return r.status >= 500 || r.status === 429 ? 'unknown' : r.body?.access_token ? 'ok' : 'bad'; } },
  { id: 'youtube', label: 'App de YouTube (Google)', what: 'Permite conectar canales de YouTube.', url: 'https://console.cloud.google.com/apis/credentials', steps: ['Crea un proyecto y activa «YouTube Data API v3» y «YouTube Analytics API».', 'Crea un cliente OAuth de tipo «Aplicación web» con la dirección de retorno que ves abajo.', 'Copia el identificador y el secreto.'],
    fields: [['GOOGLE_CLIENT_ID', 'Identificador de cliente'], ['GOOGLE_CLIENT_SECRET', 'Secreto', true]] },
  { id: 'copias', label: 'Copia fuera del servidor', what: 'Cada noche guarda una segunda copia cifrada en otro sitio. Si el servidor se pierde, no pierdes nada.', url: 'https://www.backblaze.com/cloud-storage', steps: ['Crea una cuenta en Backblaze B2, Cloudflare R2 u otro almacén compatible con S3.', 'Crea un «bucket» privado.', 'Crea una clave de aplicación con permiso para leer y escribir en ese bucket.', 'Copia aquí los cuatro datos. Se probará subiendo un archivo diminuto.'],
    fields: [['S3_ENDPOINT', 'Dirección (Endpoint)'], ['S3_BUCKET', 'Nombre del bucket'], ['S3_KEY_ID', 'Identificador de la clave'], ['S3_SECRET', 'Clave secreta', true]], check: checkOffsite },
  { id: 'avisos', label: 'Avisos en el móvil', what: 'Recibe un aviso cuando algo te necesite o falle.', url: 'https://ntfy.sh', steps: ['Instala la app ntfy y suscríbete a un nombre largo que nadie adivine.', 'Pega aquí la dirección: https://ntfy.sh/ese-nombre'], fields: [['ALERT_URL', 'Dirección', true]] },
];
const ENTRIES = new Map<string, Entry>(GROUPS.flatMap((g) => g.fields.map(([name, label, secret]) => [name, { name, group: g.id, label, secret: !!secret }] as const)));
/** Ajustes de la aplicación que no son claves de un servicio. */
const PLAIN = new Set(['MONTHLY_LIMIT_USD', 'AI_PROVIDER', 'APP_PASSWORD']);
const known = (n: string) => ENTRIES.has(n) || PLAIN.has(n);

const base = new Map<string, string | undefined>(); let loaded = new Map<string, string>();
/** Se llama al arrancar y cada pocos segundos: así todos los procesos ven un cambio sin reiniciar. */
export async function loadVault() {
  const next = new Map<string, string>();
  for (const r of await rows('SELECT name, value_enc FROM app_settings')) if (known(r.name)) try { next.set(r.name, decrypt(r.value_enc, `setting:${r.name}`)); } catch { console.error(`[claves] No se puede leer ${r.name}: ha cambiado ENCRYPTION_KEY. Vuelve a ponerla en Conexiones.`); }
  for (const n of new Set([...loaded.keys(), ...next.keys()])) {
    if (!base.has(n)) base.set(n, process.env[n]);
    const v = next.get(n) ?? base.get(n); if (v === undefined) delete process.env[n]; else process.env[n] = v;
  }
  loaded = next;
}
export function watchVault(signal: AbortSignal) { const t = setInterval(() => void loadVault().catch((e) => console.error('[claves]', e.message)), 10_000); t.unref(); signal.addEventListener('abort', () => clearInterval(t)); }
export async function setPlain(name: string, value: string) {
  if (!PLAIN.has(name)) throw new UserError('Ajuste desconocido', 404);
  await db().query(`INSERT INTO app_settings(name,value_enc) VALUES($1,$2) ON CONFLICT (name) DO UPDATE SET value_enc=$2, updated_at=now()`, [name, encrypt(value, `setting:${name}`)]); await loadVault();
}

const groupOf = (id: string) => GROUPS.find((g) => g.id === id) ?? (() => { throw new UserError('Conexión desconocida', 404); })();
/** Nunca incluye los valores. */
export async function listKeys() {
  const saved = new Map((await rows('SELECT name, updated_at FROM app_settings')).map((r) => [r.name, r.updated_at]));
  return GROUPS.map((g) => ({ id: g.id, label: g.label, what: g.what, url: g.url, steps: g.steps, checkable: !!g.check, fields: g.fields.map(([name, label, secret]) => ({ name, label, secret: !!secret, set: !!process.env[name], from: loaded.has(name) ? 'app' : process.env[name] ? 'server' : null, at: saved.get(name) ?? null })),
    ready: g.fields.every(([n]) => !!process.env[n]) }));
}
const probe = async (g: Group): Promise<Check> => { try { return await g.check!(); } catch { return 'unknown'; } };
export async function checkKey(id: string) { const g = groupOf(id); if (!g.fields.every(([n]) => process.env[n])) throw new UserError('Primero guarda la clave.', 409); return { result: g.check ? await probe(g) : 'unknown' as Check }; }

/** Se prueba antes de guardarla: una clave que el servicio rechaza no sustituye a la que ya funcionaba. */
export async function saveKeys(id: string, values: Record<string, string>) {
  const g = groupOf(id), names = g.fields.map(([n]) => n), next: Record<string, string> = {};
  for (const n of names) {
    const v = (values[n] ?? '').trim(); if (!v) { if (!process.env[n]) throw new UserError(`Falta: ${ENTRIES.get(n)!.label}.`); continue; }
    if (/\s/.test(v) || v.length > 2000) throw new UserError(`${ENTRIES.get(n)!.label}: tiene espacios o es demasiado larga. Cópiala otra vez.`);
    if ((n === 'ALERT_URL' || n === 'MOTOR_URL') && !v.startsWith('https://')) throw new UserError('La dirección tiene que empezar por https://');
    next[n] = v;
  }
  if (!Object.keys(next).length) throw new UserError('Pega la clave antes de guardar.');
  const before = Object.fromEntries(Object.keys(next).map((n) => [n, process.env[n]])); Object.assign(process.env, next);
  const result = g.check ? await probe(g) : 'unknown';
  // Se deja como estaba y la carga normal pone los valores nuevos: así se recuerda lo que venía del servidor.
  for (const [n, v] of Object.entries(before)) if (v === undefined) delete process.env[n]; else process.env[n] = v;
  if (result === 'bad') throw new UserError(`${g.label} no acepta esa clave. Revisa que la copiaste entera. No se ha guardado.`, 422);
  for (const [n, v] of Object.entries(next)) await db().query(`INSERT INTO app_settings(name,value_enc) VALUES($1,$2) ON CONFLICT (name) DO UPDATE SET value_enc=$2, updated_at=now()`, [n, encrypt(v, `setting:${n}`)]);
  await loadVault(); return { result };
}
export async function deleteKeys(id: string) {
  const g = groupOf(id), names = g.fields.map(([n]) => n);
  if (!(await one('DELETE FROM app_settings WHERE name=ANY($1) RETURNING name', [names]))) throw new UserError(names.some((n) => process.env[n]) ? 'Esta clave está en el archivo .env del servidor y se quita allí.' : 'No hay ninguna clave guardada.', 409);
  await loadVault(); return { ok: true };
}
