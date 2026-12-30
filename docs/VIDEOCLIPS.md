# Motor de videoclips

Convierte una canción y las imágenes de un artista en un videoclip montado, con el artista cantando su letra. Funciona igual para artistas propios y de IA.

## Recorrido

1. **Voz y letra.** Se separa la voz de la música y se sabe en qué segundo se canta cada palabra.
2. **Guion.** La canción se corta en escenas al pulso. No gasta nada.
3. **Imágenes.** Se piden las que falten con la identidad fijada, o eliges de la biblioteca. Se aprueban en Imagen.
4. **Tomas.** Se generan las escenas cantadas y animadas, y las apruebas.
5. **Montaje.** Borrador, versión final 16:9 o 9:16 y adelanto vertical. Al aprobarlo se puede publicar.

Cada escena es de un tipo:

| Tipo | Qué es | Coste |
|---|---|---|
| Movimiento de cámara | Desplazamiento o acercamiento sobre una imagen | Ninguno |
| Animada | La imagen cobra vida, con la boca cerrada | Por segundos |
| Canta a cámara | Los labios siguen la voz | Por segundos |
| Vídeo propio | Un vídeo tuyo de la biblioteca | Ninguno, salvo que se le pongan los labios |

## Cómo encajan los labios

- **La voz se envía sola.** Con la mezcla completa, la batería también mueve la boca.
- **La voz separada se comprueba con la mezcla.** Si llega desplazada se corrige, y si es de otra canción se rechaza.
- **Solo se canta donde se canta.** Un plano cantado exige que la voz suene en buena parte de la escena. La IA tampoco puede saltárselo.
- **Se mide el resultado.** Se compara la apertura de la boca, 25 veces por segundo, con la fuerza de la voz y con lo abierta que suena la vocal, y cuenta la que mejor encaje:

| Aviso | Significado |
|---|---|
| Labios en sincronía | Boca y voz van a la vez |
| Labios corregidos | Había un desfase constante y el montaje lo compensa |
| Labios dudosos | Se parecen poco: mírala con sonido |
| Los labios no siguen la voz | Boca quieta o a su aire: genera otra |
| Labios sin medir | Rostro de perfil, tapado o demasiado pequeño |

- **Ajuste fino a mano** de ±450 ms.
- El sonido final es siempre tu canción, nunca el audio de la toma.
- Mover un corte no rompe la sincronía. Si la escena crece más que la toma, se pide otra.

La medida orienta y no sustituye al oído: sabe si la boca se abre cuando toca, no si pronuncia bien cada sílaba. Comparando una toma real con 208 trozos equivocados de la misma canción, un 10 % también habría pasado por bueno.

## Letra

- Pegada como texto: ElevenLabs coloca cada palabra.
- Vacía: se transcribe de la voz, y conviene revisarla.
- En formato LRC (`[00:12.50] texto`): no hace falta proveedor. Dentro de cada línea, las palabras se reparten de forma aproximada.

Sin ElevenLabs también se puede: sube la voz sola y la letra en LRC.

## Proveedores

| Proveedor | Clave | Para qué |
|---|---|---|
| ElevenLabs | `ELEVENLABS_API_KEY`: voz y letra con Creator; vídeo por API, solo con Pro o superior | Separar la voz, colocar la letra, cantar desde imagen (`creatify-aurora-2`) o sobre vídeo (`eleven_lipsync_v1`) y animar (`veo-3.1`) |
| fal.ai | `FAL_KEY`, pago por uso | Cantar desde imagen: `fal-ai/creatify/aurora` (720p, hasta 59 s) o `fal-ai/bytedance/omnihuman/v1.5` (1080p hasta 29 s) |
| [Motor propio](MOTOR_PROPIO.md) | `MOTOR_URL` y `MOTOR_KEY` | Cantar desde imagen con un modelo abierto. Sin estrenar |
| Google Veo | `GEMINI_API_KEY` | Animar |
| Runway | `RUNWAYML_API_SECRET` | Animar |

`VIDEO_MODEL` y `LIPSYNC_MODEL` fijan otro como `proveedor:modelo`. Para añadir uno se escribe un `VideoProvider` (`src/video/providers/types.ts`) y se registra en `registry.ts`.

La clave de ElevenLabs necesita estos permisos: generación de música (separa la voz), alineación forzada, voz a texto, generación de imágenes y vídeo, y sincronización labial con escritura.

**Probado de verdad (29-12-2026, plan Creator):** separar la voz de una canción de 4:54 (unos 6.400 créditos) y colocar sus 57 frases. El vídeo por API se rechazó con `paid_plan_required`: exige Pro.

Una toma cantada de 5,7 s con `creatify-aurora-2`, hecha desde la web de ElevenLabs con la misma foto y la misma voz que envía la aplicación, quedó en sincronía (0,47; 24 ms) y costó 1.487 créditos con un 50 % de descuento. Una segunda, a medio cuerpo con micrófono y con descripción escrita, midió 0,47 y 0 ms por el mismo precio. La API de ElevenLabs para ese modelo no admite descripción ni correcciones escritas; su web y fal.ai, sí.

⚠ **Sin probar con claves reales:** la generación de vídeo desde la propia aplicación. Con `FAL_KEY` presente, fal.ai es quien hace cantar por defecto. Su SDK no dice qué versión de Aurora usa, así que la calidad puede diferir de las tomas de arriba, hechas con Aurora 2. Los conectores de fal.ai, Veo y Runway siguen sus SDK oficiales, porque su documentación no era accesible desde aquí; la documentación pública de Veo describe de otra forma el envío de la primera imagen, así que es lo primero que hay que comprobar.

## Vídeos para redes

En **Vídeos para redes** eliges canción y cuántos (hasta 30 por tanda, sin límite de tandas). Se montan en tu servidor con FFmpeg: no hay coste por vídeo.

1. **Momentos.** Busca fragmentos de 8 a 30 s que empiezan y acaban en el pulso sin partir una frase. Puntúan más la fuerza de la música, el estribillo, el título en la letra, que se cante al empezar y tener una toma cantada.
2. **Planos.** Cada toma cantada aprobada va en su frase. Si el estribillo se repite con las mismas palabras y tiempos, y la voz se parece lo suficiente (0,7), la misma toma vale también ahí. En una prueba con 502 trozos distintos de una canción, solo 1 habría pasado la comprobación de voz por error. El resto alterna imágenes, encuadres y movimientos, y evita los primeros planos con la boca cerrada mientras se canta.
3. **Textos.** Gancho al empezar, letra en tres estilos y texto final.
4. **Sin copias.** Dos vídeos no pueden enseñar lo mismo sobre la misma música más del 55 % del tiempo. Cuenta también los anteriores y los descartados. Si el material no da para más, hace menos y lo dice.
5. **Aprobar y programar.** Solo se programan los aprobados, repartidos por días y horas y alternando momentos. A TikTok llegan como borrador.

Los vídeos propios sueltos solo se mezclan si los eliges: si mueven la boca, no seguirán la canción. El vídeo que se rehace o se descarta se borra del disco. En una máquina de 4 núcleos, cada uno tarda entre medio minuto y dos minutos.

### Sacar más cortes

De un vídeo en el que el artista ya canta (con sonido y sin letra puesta) salen hasta tres: entero, medio cuerpo y primer plano, cada uno con un estilo de letra. No genera nada nuevo ni cuesta nada.

1. **Sitio en la canción.** Compara el sonido del vídeo con la canción y, si hace falta, con la voz sola. Si no coincide en un único sitio, no monta nada y lo dice. Si el vídeo es mudo, se escribe el minuto a mano.
2. **Encuadre.** Mira el rostro en siete momentos del vídeo y recorta dejando sitio encima del pelo para la frase del principio. Sin rostro claro solo sale la versión entera.
3. **Sonido.** Pone la canción original, a -14 LUFS.

El primer plano amplía la imagen hasta 1,9 veces, así que pierde algo de nitidez.

**Probado de verdad:** seis vídeos con una canción de 4:54, tres imágenes y dos tomas cantadas.

## Gasto

- Antes de generar se muestran los segundos, y el servidor rechaza la petición si no coinciden con los aceptados.
- Tope de `VIDEO_DAILY_SECONDS` segundos en 24 h (180). La separación de voz y la letra no cuentan en él.
- Una petición de pago no se repite a ciegas: si se pierde la respuesta, queda con error y decides tú.
- Con fal.ai se enseña además un precio orientativo por segundo empezado: 0,14 $ en Aurora y 0,16 $ en OmniHuman. Son tarifas publicadas, sin comprobar en una factura; manda lo que cobre fal.ai. Con los demás solo se muestran los segundos.

## Límites

- El vertical sacado de imágenes 16:9 recorta y pierde nitidez. Si el videoclip es para Reels o TikTok, créalo en 9:16.
- Las tomas cantadas llevan 0,4 s de margen por cada lado, que también se pagan.
- La detección del pulso espera un tempo estable. Con rubato o cambios de tempo, revisa los cortes.
- El montaje final usa mucho procesador. Las escenas que no cambian se reutilizan.
