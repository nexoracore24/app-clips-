# Plan de despliegue

29-12-2026. Los precios marcados con * salen de búsquedas web y no de la página del proveedor, que no se pudo abrir desde aquí. Compruébalos antes de pagar.

## Recomendación

Un servidor de 8 núcleos y 16 GB, sin GPU, y ElevenLabs Creator. Unos **45 $ al mes fijos**, más unos **3 a 5 $ por canción con videoclip y clips**.

## Instalar sin terminal

Se puede hacer desde el iPhone.

1. Crea una cuenta en Hetzner Cloud y pulsa **Add Server**.
2. Elige Ubuntu 24.04, el servidor recomendado abajo y una dirección IPv4.
3. En **Cloud config** pega el contenido de [`ops/servidor.yaml`](../ops/servidor.yaml) y cambia la línea `CLAVE` por una contraseña tuya de 10 caracteres o más, sin espacios, comillas, `$` ni `\`.
4. Crea el servidor y espera unos 10 minutos. La dirección es la IP con guiones: `https://203-0-113-7.sslip.io`.
5. Entra, ve a **Motor**, cambia la contraseña y guarda las **frases de recuperación** fuera de la app.
6. Pon las demás claves en **Conexiones**.

La dirección `sslip.io` es gratuita y sirve para empezar. Para dar de alta las redes conviene un dominio propio: TikTok pide verificarlo y Google puede exigirlo. Se pone en la línea `DOMINIO`.

El servidor busca una versión nueva cada noche a las 04:30 UTC. Antes hace una copia y, si la versión nueva no arranca, vuelve a la anterior. Instala lo que haya en la rama del repositorio: protege esa cuenta de GitHub con verificación en dos pasos.

**Sin probar:** la instalación en un servidor de Hetzner de verdad. Se ensayó con los mismos contenedores, sin la descarga de paquetes del sistema.

## 1. Arquitectura

```
móvil / ordenador ── HTTPS ── caddy ── app ── db (PostgreSQL)
                                       │ ├── archivos (fotos, canciones, vídeos)
                                       │ └── FFmpeg: montaje y clips
                                       └── motores externos y redes sociales
                              backup ── copia nocturna ── almacenamiento externo
```

Un solo servidor con cuatro contenedores (`compose.yaml`). `app` lleva la web, el calendario, la publicación y el montaje. Los trabajos se guardan en la base de datos: si el servidor se reinicia, siguen donde estaban.

**Para crecer:** los trabajos pesados se pueden llevar a más procesos con `npm run worker`. En otro servidor necesitarían compartir la carpeta de archivos; eso no está montado ni probado.

## 2. Tamaño del servidor

Medido con 4 núcleos y la canción real de 4:54:

| | |
|---|---|
| Videoclip completo, vertical 1080p, desde cero | 12 min 25 s |
| Memoria máxima de la app y FFmpeg | 0,8 GB |
| Tamaño del videoclip | 166 MB |
| Un clip para redes | 0,5 a 2 min, unos 8 MB |

Las escenas de esa prueba eran fotos con movimiento de cámara. Repetir un montaje tarda menos: solo rehace lo que cambia.

Cada canción con su videoclip y 12 clips ocupa unos 0,3 GB, y el doble con la copia local. En 160 GB caben más de 200. Con 8 GB de memoria basta para empezar; se recomiendan 16 GB sobre todo porque esa gama trae los 8 núcleos, que son los que acortan el montaje.

| | Mínimo | Recomendado | Muchos artistas |
|---|---|---|---|
| Núcleos | 4 | 8 | 8 dedicados |
| Memoria | 8 GB (`APP_MEMORY=5g`) | 16 GB | 32 GB |
| Disco | 80 GB | 160 GB | 320 GB o más |
| GPU | No | No | No |

La GPU no hace falta porque la canción, las imágenes y el canto los generan los motores externos.

## 3. Servicios externos

| Servicio | Para qué | ¿Imprescindible? |
|---|---|---|
| Servidor y dominio | Que la app funcione y las redes puedan conectarse | Sí |
| ElevenLabs Creator | Letra, canción, voz separada e imágenes | Sí |
| fal.ai | Que el artista cante y se mueva | Para animar |
| OpenAI (ChatGPT) o Anthropic (Claude) | Mejores letras, artistas inventados, guion, textos y recomendaciones | Para el piloto completo |
| Meta, TikTok y Google | Publicar y ver estadísticas | Gratis; exigen registrar la app y, en parte, pasar su revisión |
| Almacenamiento externo | Segunda copia | Muy recomendable |
| Vigilante externo (p. ej. UptimeRobot) | Avisar si se cae el servidor entero | Muy recomendable |

## 4. Coste fijo al mes

| Concepto | Coste |
|---|---|
| Hetzner CX43 (8 núcleos, 16 GB) | 16 a 17 € sin IVA* |
| Dirección IP | 0,50 €* |
| Copia externa, 200 GB en Backblaze B2 | 1,40 $* |
| Dominio | 1 $ aprox. |
| ElevenLabs Creator | 22 $ |
| **Total** | **unos 45 $** |

La gama CX tiene poca disponibilidad*. La alternativa de Hetzner con la misma memoria, CPX42, ronda los 70 €*; compara otros proveedores antes de pagarla.

## 5. Coste por pieza

| Pieza | Coste | De dónde sale |
|---|---|---|
| Letra | 0 $; con Claude, unos 0,05 $ | |
| Canción de 2:30 | 0,38 $ | 0,15 $ por minuto*; otras fuentes dicen 0,30 $ |
| Separar la voz y colocar la letra | 0,60 $ | Medido: 6.456 créditos para 4:54 |
| **Canción completa** | **1 $ aprox.** | |
| Imágenes del videoclip (10) | 1,50 $ | Reserva prudente de 0,15 $ cada una |
| 3 escenas cantando, 21 s | 1,20 a 3,40 $ | fal.ai: 0,056 a 0,16 $ por segundo* |
| Montaje | 0 $ | Lo hace el servidor |
| **Videoclip** | **2,70 a 4,90 $** | |
| Clips para redes | 0 $ | Salen del videoclip |
| Animar una foto, 15 s | 0,95 a 2,65 $ | |
| Crear el rostro de un artista | 1 $ aprox. | Una sola vez |

Medido el 29-12-2026: 1 minuto de canción por el conector de ElevenLabs gastó 376 créditos. Ese conector tiene descuento de lanzamiento; el precio directo, que es el que usa la app, sigue sin medir.

La canción y la voz gastan unos 5.500 créditos de ElevenLabs. Los 122.797 de tu plan Creator dan para unas 20 al mes **sin pagar más**, si no los usas en otra cosa.

| Artista | Al mes, además del fijo |
|---|---|
| 1 canción con videoclip y clips | 4 a 6 $ |
| 2 | 8 a 12 $ |
| 4 | 15 a 24 $ |

Repetir una toma o una canción cuesta lo mismo otra vez.

## 6. Variables y claves

Las de motores, redes, avisos y copia externa se ponen en **Conexiones**, dentro de la app. También pueden ir en `.env`, en el servidor (`.env.example` las explica todas); si están en los dos sitios manda la de la app. Nunca por chat ni en el repositorio.

| Grupo | Variables |
|---|---|
| Obligatorias | `APP_PASSWORD` `ENCRYPTION_KEY` `POSTGRES_PASSWORD` `BACKUP_PASSPHRASE` `DOMAIN` |
| Motores | `ELEVENLABS_API_KEY` `FAL_KEY` y `OPENAI_API_KEY` o `ANTHROPIC_API_KEY`; opcionales `GEMINI_API_KEY` `BFL_API_KEY` `RUNWAYML_API_SECRET` |
| Redes | `INSTAGRAM_APP_ID/SECRET` `META_APP_ID/SECRET` `TIKTOK_CLIENT_KEY/SECRET` `GOOGLE_CLIENT_ID/SECRET` |
| Topes | `MUSIC_DAILY_LIMIT` `IMAGE_DAILY_LIMIT` `VIDEO_DAILY_SECONDS` `IMAGE_USD` |
| Elegir motor | `AI_PROVIDER` `OPENAI_MODEL` `MUSIC_MODEL` `IMAGE_MODEL` `VIDEO_MODEL` `LIPSYNC_MODEL` |
| Servidor | `ALERT_URL` `APP_MEMORY` `VIDEO_FAST` `BACKUP_KEEP_DAYS` |

La clave de ElevenLabs necesita permiso de música, separación de voz (*audio isolation*), alineación (*forced alignment*), transcripción e imágenes. Pon un límite de gasto en cada proveedor que lo ofrezca.

## 7. Seguridad

**Ya hecho:** HTTPS automático; permisos de las redes cifrados (AES-256-GCM); bloqueo tras 5 contraseñas fallidas; protección contra formularios de otras webs; enlaces de archivos firmados y con caducidad; la app no corre como administrador; la base de datos no se ve desde internet; ninguna clave llega al navegador.

**Al montar el servidor:**

1. Entrar solo con clave SSH, sin contraseña.
2. Abrir únicamente los puertos 22, 80 y 443.
3. Activar las actualizaciones automáticas de seguridad.
4. `chmod 600 .env`.
5. Guardar `ENCRYPTION_KEY` y `BACKUP_PASSPHRASE` en un gestor de contraseñas. Sin la primera hay que reconectar las redes; sin la segunda no hay copia que valga.
6. Verificación en dos pasos en todas las cuentas.

**Límite conocido:** hay una sola contraseña para toda la app. Antes de dar acceso a más personas hacen falta usuarios separados.

## 8. Copias

- **Cada noche**, a las 03:15 UTC: base de datos cifrada y archivos nuevos. Se comprueba que se lee antes de darla por buena.
- **Se guardan** 14 días y la del día 1 de cada mes durante 6 meses. Un archivo borrado en la app sigue 14 días en la copia.
- **A mano:** `docker compose run --rm --no-deps backup once`
- **Recuperar** (sustituye la base actual):

```bash
docker compose stop app
docker compose run --rm --no-deps backup restore
docker compose start app
```

Probado el 29-12-2026 con los datos reales de Ayra: se destruyó la base, se recuperó y los 35 archivos salieron idénticos. Con una contraseña equivocada no toca nada.

**Copia fuera del servidor:** se activa en **Conexiones → Copia fuera del servidor** con un almacén compatible con S3. Sube cifrada la última base y los archivos nuevos, y avisa si pasan 48 horas sin salir. No borra nada del almacén.

**Recuperar en un servidor nuevo:** instálalo con las mismas `ENCRYPTION_KEY` y `BACKUP_PASSPHRASE`, añade los cuatro datos `S3_*` a `.env` y ejecuta:

```bash
docker compose run --rm --user root app node src/main.ts traer-copia
docker compose stop app && docker compose run --rm --no-deps backup restore && docker compose start app
```

La ida y la vuelta están probadas con un almacén simulado y la firma se comprobó con el ejemplo oficial de Amazon; falta hacerlo con uno real. Una vez al mes conviene una recuperación de prueba.

## 9. Vigilancia

- La página **Motor** enseña disco, cola, fallos, última copia y gasto del mes.
- Con **Avisos en el móvil**, en Conexiones, los avisos llegan al móvil: copia atrasada, disco lleno, publicaciones con retraso, cuentas por reconectar y producciones que te necesitan.
- El vigilante externo debe consultar `https://TU-DOMINIO/api/health?full=1`: responde 503 si algo falla, sin enseñar datos.
- Docker reinicia lo que se cierre y limita el tamaño de los registros.

## 10. Orden para arrancar

1. Dominio y servidor. `docker compose up -d --build`.
2. Clave de ElevenLabs y una canción de prueba.
3. fal.ai con poco saldo y una foto animada de 8 segundos.
4. Registrar la app en Meta, Google y TikTok. Es lo más lento: sus revisiones no dependen de nosotros.
5. Conectar un artista y publicar una prueba.
6. Copia externa (Conexiones) y vigilante.
7. Piloto con «Yo apruebo cada paso». Cuando convenza, solo.

**Probado aquí:** los cuatro contenedores arrancan juntos, con HTTPS, control de salud y la primera copia hecha sola.

**Sin probar todavía:** la descarga de FFmpeg al construir la imagen (bloqueada desde aquí), una publicación en una red real y una vuelta del piloto con motores de pago.

## Fuentes de precios

[Hetzner](https://docs.hetzner.com/general/infrastructure-and-availability/price-adjustment/) · [Northflank sobre Hetzner](https://northflank.com/blog/hetzner-cloud-server-price-increases) · [Kling Avatar en fal.ai](https://fal.ai/models/fal-ai/kling-video/ai-avatar/v2/standard) · [ElevenLabs](https://elevenlabs.io/pricing/api) · [Puter sobre ElevenLabs](https://developer.puter.com/tutorials/elevenlabs-api-pricing/) · [Backblaze B2](https://www.backblaze.com/cloud-storage/pricing) · [Suno en Music Business Worldwide](https://www.musicbusinessworldwide.com/sunos-new-mcp-tool-lets-users-make-songs-inside-chatgpt-claude-and-gemini-as-its-developer-api-gets-a-sign-in-portal-but-remains-in-beta)
