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
| Google Veo | `GEMINI_API_KEY` | Animar |
| Runway | `RUNWAYML_API_SECRET` | Animar |

`VIDEO_MODEL` y `LIPSYNC_MODEL` fijan otro como `proveedor:modelo`. Para añadir uno se escribe un `VideoProvider` (`src/video/providers/types.ts`) y se registra en `registry.ts`.

La clave de ElevenLabs necesita estos permisos: generación de música (separa la voz), alineación forzada, voz a texto, generación de imágenes y vídeo, y sincronización labial con escritura.

**Probado de verdad (29-12-2026, plan Creator):** separar la voz de una canción de 4:54 (unos 6.400 créditos) y colocar sus 57 frases. El vídeo por API se rechazó con `paid_plan_required`: exige Pro.

Una toma cantada de 5,7 s con `creatify-aurora-2`, hecha desde la web de ElevenLabs con la misma foto y la misma voz que envía la aplicación, quedó en sincronía (0,47; 24 ms) y costó 1.487 créditos con un 50 % de descuento. Una segunda, a medio cuerpo con micrófono y con descripción escrita, midió 0,47 y 0 ms por el mismo precio. La API de ese modelo no admite descripción ni correcciones escritas; la web, sí.

⚠ **Sin probar con claves reales:** la generación de vídeo desde la propia aplicación. Los conectores de Veo y Runway siguen sus SDK oficiales, porque su documentación no era accesible desde aquí; la documentación pública de Veo describe de otra forma el envío de la primera imagen, así que es lo primero que hay que comprobar.

## Gasto

- Antes de generar se muestran los segundos, y el servidor rechaza la petición si no coinciden con los aceptados.
- Tope de `VIDEO_DAILY_SECONDS` segundos en 24 h (180). La separación de voz y la letra no cuentan en él.
- Una petición de pago no se repite a ciegas: si se pierde la respuesta, queda con error y decides tú.
- El precio lo pone cada proveedor y no se calcula aquí.

## Límites

- El vertical sacado de imágenes 16:9 recorta y pierde nitidez. Si el videoclip es para Reels o TikTok, créalo en 9:16.
- Las tomas cantadas llevan 0,4 s de margen por cada lado, que también se pagan.
- La detección del pulso espera un tempo estable. Con rubato o cambios de tempo, revisa los cortes.
- El montaje final usa mucho procesador. Las escenas que no cambian se reutilizan.
