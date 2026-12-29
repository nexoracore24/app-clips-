# Música, animar una foto y piloto automático

## Canciones

1. **Escribir la letra.** Se dice de qué va, o se deja vacío y sale de la ficha del artista. La escribe ChatGPT (`OPENAI_API_KEY`) o Claude (`ANTHROPIC_API_KEY`); sin ninguna, el planificador de ElevenLabs, que no cobra. Tiene en cuenta las canciones anteriores, los aprendizajes y los resultados.
2. **Revisar.** Título, letra por partes, estilo y duración se pueden cambiar.
3. **Grabar.** Se enseña el precio y solo se graba si se acepta. Cada grabación es una versión: se escucha y se elige.
4. **Discografía.** Canciones, versiones, sencillos, EP y álbumes, con fecha, UPC y enlaces. Subirlas a Spotify es trabajo de una distribuidora.

**Subir una canción propia:** en Música, «Subir mi canción» recibe MP3, WAV o M4A, con título y letra opcionales. Desde ahí sirve para todo lo demás.

| Motor | Clave | Notas |
|---|---|---|
| ElevenLabs Music | `ELEVENLABS_API_KEY` | Respeta la letra y la duración de cada parte |
| Google Lyria | `GEMINI_API_KEY` | Decide la duración |
| MiniMax | `FAL_KEY` | Decide la duración |

`MUSIC_MODEL` elige motor. `MUSIC_DAILY_LIMIT` limita las grabaciones diarias. Si se corta una petición de pago no se repite sola: pudo cobrarse.

El nombre del artista no se envía al motor. ElevenLabs rechazó «Ayra» porque coincide con el de una cantante real.

**Suno** solo admite socios elegidos en una beta cerrada. Los servicios que ofrecen «API de Suno» no son oficiales y no se usan. En cada canción, «Hacerla en Suno» copia la letra y el estilo, abre Suno y recibe el audio en la misma canción.

Suno ofrece además un [conector para asistentes](https://help.suno.com/en/articles/14551361) como ChatGPT o Claude (`https://api.suno.com/mcp`). La persona puede usarlo en su asistente; la app no lo usa por su cuenta porque no hemos encontrado una autorización para eso.

### Derechos con ElevenLabs Creator

Según sus [condiciones de Eleven Music](https://elevenlabs.io/eleven-music-model-specific-terms), consultadas a través de un buscador el 29-12-2026: uso comercial dentro y fuera de internet, distribución en plataformas de streaming y sin obligación de citar a ElevenLabs. Quedan fuera cine, televisión, radio y videojuegos de estudio. Hay que cumplir lo que cada plataforma pida sobre avisar de que es IA.

## Animar mi foto

Foto + canción → la app separa la voz, elige un momento cantado entero, lo corta entre frases, pide al motor que la foto cante y se mueva, mide los labios, corrige el desfase y monta el vídeo con la canción original. Necesita `FAL_KEY` (Kling Avatar, Aurora u OmniHuman). Exige confirmar que se tiene permiso para usar la foto.

Se mueve lo que se ve: un primer plano mueve la cara; para que mueva el cuerpo, la foto debe llegar al menos a la cintura.

## Piloto automático

Letra → canción → voz → rostro → portada → videoclip → montaje → clips → publicaciones → resultados. Es igual para artistas propios y de la IA.

- **Revisión.** «Yo apruebo cada paso» se detiene en cada pieza. «Lo hace todo solo» sigue sin parar.
- **Publicar** lo decide aparte el modo de aprobación de la ficha. TikTok directo siempre pide consentimiento.
- **Dinero.** Cada producción tiene un tope y cada artista otro mensual. Se reserva antes de pedir; si no alcanza, pregunta. Son estimaciones con los precios conocidos: el cobro real está en la cuenta de cada proveedor.
- **Si falta algo** (una clave, una red, una foto) se para, dice qué falta y, cuando se puede, deja seguir sin ello.
- **Resultados.** Tres días después de publicar guarda lo conseguido, y la siguiente canción lo tiene en cuenta.
