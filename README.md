# AI MUSIC EMPIRE

Sello de artistas virtuales con su propio gestor de redes sociales. Los artistas creados por ti y los creados por la IA conviven y usan las mismas herramientas. No depende de Metricool ni de ningún intermediario.

- [Documento maestro](docs/DOCUMENTO_MAESTRO.md): qué se pidió, qué está hecho y qué falta.
- [Identidad visual](docs/IDENTIDAD_VISUAL.md): rostro fijo de cada artista, generación de imágenes y proveedores.
- [Videoclips](docs/VIDEOCLIPS.md): canto sincronizado, guion, tomas y montaje.
- [Música y piloto automático](docs/MUSICA_Y_PILOTO.md): canciones, animar una foto y producción sola.
- [Redes sociales](docs/REDES_SOCIALES.md): cómo dar de alta cada red y qué limita.
- [Despliegue](docs/DESPLIEGUE.md): servidor, costes, claves, seguridad, copias y vigilancia.
- [Auditoría](docs/AUDITORIA.md): estado comprobado antes de esta fase.

## Ponerlo en marcha

Sin terminal, desde el móvil: [instalar sin terminal](docs/DESPLIEGUE.md#instalar-sin-terminal). A mano hace falta un servidor con Docker y un dominio que apunte a él.

```bash
cp .env.example .env   # rellena lo obligatorio
docker compose up -d --build
```

La copia nocturna ya va incluida. Guarda fuera del servidor `ENCRYPTION_KEY` y `BACKUP_PASSPHRASE`, y sigue [el plan de despliegue](docs/DESPLIEGUE.md).

## Desarrollo

Node 22.18+, PostgreSQL 16 y FFmpeg.

```bash
npm install
export DATABASE_URL=postgres://... APP_PASSWORD=... ENCRYPTION_KEY=$(openssl rand -base64 32)
npm start                                    # web + planificador + workers
TEST_DATABASE_URL=postgres://.../empire_test npm test   # BORRA esa base
npm run typecheck
```

`npm run web` y `npm run worker` los separan en procesos distintos; se pueden tener varios workers.

## Cómo está hecho

| Carpeta | Contenido |
|---|---|
| `src/core` | Base de datos, cola de trabajos, planificador, cifrado, claves, gastos, copia externa, medios |
| `src/social` | Un conector por red, cuentas y tokens, publicación, analítica |
| `src/visual` | Identidad visual, generadores de imagen, verificación del rostro, formatos |
| `src/video` | Análisis de la canción, voz y letra, guion, tomas, medida de labios y montaje |
| `src/music` | Letras, grabación, versiones y discografía |
| `src/autopilot` | Producciones de principio a fin, presupuesto y repetición |
| `src/artists` | Ficha de identidad e IA |
| `ops` | Instalación, actualización, copia y recuperación |
| `src/api`, `public` | API e interfaz web |

Para añadir una red se escribe un `Connector` (`src/social/types.ts`) y se registra en `src/social/registry.ts`. Para añadir un generador de imágenes, un `ImageProvider` en `src/visual/providers`; de vídeo, un `VideoProvider` en `src/video/providers`; de música, un `MusicProvider` en `src/music/providers`.
