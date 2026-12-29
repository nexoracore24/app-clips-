# Documento maestro

Recoge las actualizaciones «Artistas y sistema propio de redes sociales», «Identidad visual y generación de imágenes» ([detalle](IDENTIDAD_VISUAL.md)) y «Motor de videoclips» ([detalle](VIDEOCLIPS.md)). Las especificaciones anteriores no estaban en el repositorio y no se han dado por supuestas.

## Reglas

1. Artistas propios y artistas de IA existen a la vez, con las mismas herramientas.
2. Las redes se gestionan con un motor propio. Metricool nunca es una dependencia.
3. Solo APIs oficiales. Si una red no permite algo, se dice y se ofrece la alternativa autorizada.
4. Nada simulado: ni publicaciones ni estadísticas. Un dato que la red no da se muestra como «—».
5. Ninguna acción externa de la IA se salta el modo de aprobación del artista.
6. Un artista no cambia de rostro: sin identidad fijada no se generan imágenes suyas, y solo se publica lo aprobado.
7. Los generadores de imagen y de vídeo se pueden cambiar sin tocar el resto.
8. Los labios siguen la voz de la canción: el artista solo canta a cámara donde de verdad se canta.
9. Ningún vídeo de pago se genera sin que alguien acepte antes los segundos exactos.

## Estado

✅ hecho · 🟡 parcial · ⬜ pendiente

| Requisito | Estado | Detalle |
|---|---|---|
| Artista propio: ficha, fotos, referencias, voz, vestuario, canciones, portadas, vídeos | ✅ | Los cambios de identidad guardan la versión anterior |
| Artista inventado por la IA: nombre, historia, personalidad, sonido, descripción visual | ✅ | Nace como propuesta y se aprueba |
| Identidad visual: referencias por ángulo, rasgos fijos y versiones | ✅ | |
| Rostro coherente entre imágenes | 🟡 | Se refuerza, se mide y se repite si falla; ningún generador lo garantiza al 100 % |
| Cuerpo, cabello y vestuario coherentes | 🟡 | Van en cada petición; su comprobación es visual |
| Fotografías, portadas, promoción y escenarios, sueltos o en colección | 🟡 | Falta probar los conectores con una clave real |
| Material para Instagram, TikTok, YouTube y Facebook | ✅ | Recorte automático al aprobar |
| Rostro automático para artistas de la IA | ✅ | Tres propuestas; eliges una |
| Aprobar, rechazar y regenerar imágenes | ✅ | Siempre decide una persona, también en modo automático |
| Biblioteca visual permanente | ✅ | Con petición, generador y versión de identidad de cada imagen |
| Imágenes preparadas para videoclips | ✅ | `video-kit` |
| Generar logotipos | ⬜ | Se pueden subir |
| Escribir letras originales | ✅ | Probado con el servicio real de ElevenLabs, sin coste |
| Escribir con ChatGPT o con Claude | ✅ | Letra real escrita por ChatGPT desde la app en 18 s. Los demás textos usan la misma conexión, probada solo con respuestas simuladas |
| Grabar canciones con voz | 🟡 | ElevenLabs Music, Google Lyria y MiniMax. El motor de ElevenLabs está probado con una canción real de 1 minuto: voz, banda y mezcla. Se grabó por su conector y se guardó, reprodujo y descargó en la app; falta grabar una con el botón de la app. Suno no abre su servicio a otras aplicaciones: sus canciones se suben a mano |
| Discografía: versiones, sencillos, EP y álbumes | ✅ | La subida a Spotify la hace una distribuidora |
| Animar mi foto en un paso | 🟡 | Foto y canción, y sale el vídeo. Falta probarlo con una clave de fal.ai |
| Piloto automático: de la canción a los resultados | 🟡 | Probado entero con servicios simulados en las pruebas; falta una vuelta con claves reales y redes conectadas |
| Guion del videoclip al ritmo de la canción | ✅ | Con IA o sin ella |
| Labios encajados con la música y la letra | 🟡 | Se generan desde la voz sola, se miden y se corrigen; falta probarlo con un vídeo generado de verdad |
| Escenas animadas y vídeo propio | 🟡 | Falta probar los conectores con una clave real |
| Edición: cortes, planos, letra en pantalla, color y rótulo | ✅ | |
| Montaje 16:9, 9:16, borrador y adelanto | ✅ | Se publica solo lo aprobado |
| Vídeos cortos para redes en serie, sin coste por vídeo | ✅ | Momentos, planos, letra, aprobación y calendario |
| Crear los perfiles en las redes | 🟡 | Ninguna API oficial permite abrir cuentas: se crean a mano y se conectan |
| Conexión OAuth y tokens cifrados con renovación automática | ✅ | |
| Varios artistas y varias cuentas | ✅ | |
| Textos, títulos y hashtags adaptados a cada red | ✅ | Con IA o a mano |
| Calendario, planificador, cola, workers, reintentos y registro | ✅ | |
| Publicar en Instagram, Facebook, YouTube y TikTok | ✅ | Falta probarlo con cuentas reales |
| Estadísticas, seguidores y comparativas | ✅ | Artista, canción, red, formato y hora |
| Número de comentarios | ✅ | Leer y responder comentarios: ⬜ |
| Recomendaciones y aplicarlas a lo siguiente | ✅ | Desde 5 publicaciones con datos |
| Campañas | 🟡 | Agrupan publicaciones; falta su informe |
| Avisos | ✅ | En la app y, con `ALERT_URL`, en el móvil |
| Panel con todos los artistas y comprobación de cada conexión | ✅ | |
| Copias cifradas, recuperación y vigilancia | ✅ | Recuperación probada; [plan de despliegue](DESPLIEGUE.md) |

## Decisiones

- **No duplicar antes que insistir.** Cada paso se guarda. Si se pierde una respuesta, se consulta a la red qué pasó; si no se puede saber, la publicación queda «Sin confirmar» y decide una persona.
- **No publicar a deshora.** Si el sistema estuvo parado más de 2 h (`MISSED_WINDOW_MINUTES`), avisa en vez de publicar tarde.
- **TikTok directo siempre pide aprobación**, incluso en modo automático: TikTok exige consentimiento en cada vídeo.
- **Etiqueta de contenido IA activada por defecto** en Instagram, TikTok y YouTube.

## Siguiente fase propuesta

1. Hacer una escena cantada con ElevenLabs (por API exige el plan Pro) con una canción y un artista reales.
2. Conectar cuentas reales y hacer la primera publicación en cada red.
3. Música y voz.
