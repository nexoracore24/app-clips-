# Identidad visual e imágenes

## Cómo funciona

1. **Fijar la identidad.** Se suben fotos (o la IA propone rostros) y se dice para qué sirve cada una: rostro de frente (obligatorio), tres cuartos, perfil, cuerpo, cabello, vestuario. Se añaden los rasgos fijos por escrito. Cada cambio es una versión nueva y se puede volver a cualquiera.
2. **Crear.** Una imagen o una colección. Cada petición lleva siempre las fotos y los rasgos de la versión vigente. Se puede partir de una imagen de la biblioteca: entera, solo el lugar o solo la ropa.
3. **Comprobar.** El rostro generado se compara con las referencias. Si es otra persona se descarta y se repite (`IDENTITY_RETRIES`, 1 por defecto).
4. **Revisar.** Aprobar, rechazar o regenerar con correcciones, que se acumulan. Solo lo aprobado entra en la biblioteca y se puede publicar.
5. **Adaptar.** Al aprobar se recorta, centrado en el rostro y sin volver a pagar, a las medidas de cada red. Si un recorte saldría borroso, cortaría el rostro o perdería demasiado, no se hace. Las imágenes con texto no se recortan.

Los artistas inventados por la IA reciben tres propuestas de rostro (se puede desactivar). La elegida pasa a ser su identidad.

## Qué garantiza y qué no

Ningún generador asegura un rostro idéntico. El sistema lo refuerza con las referencias, lo mide y deja la decisión en una persona.

La comparación usa un modelo de reconocimiento facial que se ejecuta en tu servidor: las fotos no salen de él para comprobarse y los datos faciales no se guardan. La distancia va de 0 (igual) hacia arriba:

| Distancia | Aviso | Ajuste |
|---|---|---|
| hasta 0,5 | Mismo rostro | `FACE_MATCH` |
| 0,5 a 0,6 | Rostro dudoso | |
| más de 0,6 | Parece otra persona | `FACE_DIFFERENT` |

Es un filtro, no una prueba: dos personas parecidas pueden pasar y un perfil o un plano lejano puede salir dudoso. Solo mide el rostro; cuerpo, cabello y vestuario se piden en cada imagen, pero los revisas tú.

## Generadores

Basta una clave en `.env`. Se cambia con `IMAGE_MODEL=proveedor:modelo`, por artista o en cada petición.

| Proveedor | Clave | Referencias usadas | Documentación |
|---|---|---|---|
| ElevenLabs (varios modelos) | `ELEVENLABS_API_KEY` | 10–14 | [API](https://elevenlabs.io/docs/api-reference) |
| Google Gemini | `GEMINI_API_KEY` | 5 (máximo de personaje) | [Guía](https://ai.google.dev/gemini-api/docs/image-generation) |
| OpenAI | `OPENAI_API_KEY` | 10 | [Guía](https://platform.openai.com/docs/guides/image-generation) |
| Black Forest Labs FLUX.2 | `BFL_API_KEY` | 8 | [API](https://docs.bfl.ai) |

Para añadir otro se escribe un `ImageProvider` (`src/visual/providers/types.ts`) y se registra en `registry.ts`. Nada más cambia.

⚠ Sin probar con claves reales: los cuatro conectores siguen la documentación oficial y se prueban contra respuestas simuladas. Las referencias se envían al proveedor elegido; revisa sus condiciones si son fotos de una persona real.

## Gasto

- Tope de `IMAGE_DAILY_LIMIT` imágenes en 24 h (60). Las repeticiones cuentan en el uso, pero pueden pasarse un poco del tope.
- Una petición de pago no se repite a ciegas: si se pierde la respuesta, la imagen queda con error y decides tú.
- El precio lo pone cada proveedor y no se calcula aquí. Referencia del 29-12-2026 en ElevenLabs, a 1K: Nano Banana 2 costó 406 créditos sin referencia y 609 con una; Nano Banana Pro se estimó en 1218.

## Material para el motor de videoclips

Lo usa el [motor de videoclips](VIDEOCLIPS.md).

`GET /api/artists/:id/video-kit` entrega la identidad vigente y los planos listos: imagen, forma, medidas, posición del rostro, movimiento sugerido, si sirve para sincronizar labios, escena, vestuario, canción, colección y versión de identidad.

Un plano está listo si está aprobado, es 16:9 o 9:16, mide al menos 720 px de lado menor y el rostro coincide (o no sale nadie).
