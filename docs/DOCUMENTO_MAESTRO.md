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

## Progreso, 29-12-2026

«Probado» significa ejecutado de verdad. Lo que solo ha pasado pruebas automáticas con servicios simulados está en «pendiente de credenciales».

### Terminado y probado

| Módulo | Qué | Cómo se probó |
|---|---|---|
| Artistas | Crear uno propio o que la IA lo invente; ficha, fotos, versiones | Artista inventado por ChatGPT real |
| Música | Letra, estilo, crítica y reescritura; subir canciones propias o de Suno; discografía | ChatGPT real: letra completa en 20 s, 1 céntimo |
| Música | Grabar con voz e instrumentos desde el botón de la app | ElevenLabs real: 1:30, 1.033 créditos |
| Música | Separar la voz y colocar la letra palabra por palabra | ElevenLabs real, canción de 4:54 |
| Agentes | Director, compositor, crítico y community manager | ChatGPT real. El analista espera a tener datos reales |
| Videoclips | Guion al ritmo, montaje 16:9 y 9:16, letra en pantalla, borradores | Canción real; montaje de 4:54 |
| Editor propio | Cortes, dividir y unir, cámara, transiciones, color y texto por escena, vídeo propio | Pruebas automáticas con montaje real de FFmpeg |
| Viral Clip Factory | Clips en serie desde la canción, con gancho, letra y calendario, sin coste | Canción real. También con una sola foto en cada vídeo |
| Sacar más cortes | De un vídeo en el que ya canta salen tres, colocados solos en la canción, sin coste | Vídeo real de 55,6 s con la canción real de 6:30 |
| Textos para redes | Uno distinto por red, con título y hashtags | ChatGPT real, cuatro redes |
| Respuestas a comentarios | Propuesta de la IA; envía siempre una persona | ChatGPT real, incluido un comentario trampa |
| Costes | Registro de cada gasto y límite mensual para toda la app | Gasto real de ChatGPT apuntado |
| Seguridad | Claves cifradas desde la app, cambio de contraseña, frases de recuperación | Clave real de OpenAI comprobada desde la pantalla |
| Servidor | Instalación sin terminal, copia nocturna, actualización con vuelta atrás si falla | Ensayo completo en contenedores; falta en un servidor contratado |
| iPhone y ordenador | Todas las páginas; se puede añadir a la pantalla de inicio | Emulación de iPhone; falta en un iPhone real |

### Desarrollado, pendiente de credenciales o de una prueba de pago

| Módulo | Qué | Qué falta |
|---|---|---|
| Imágenes | Rostros, portadas, escenas y logotipos | Aceptar el gasto de una imagen |
| Animar fotos y videoclips con canto | Movimiento del cuerpo y labios, medida y corrección | Clave de fal.ai con saldo |
| [Motor propio de vídeo](MOTOR_PROPIO.md) | Modelo abierto que hace cantar una foto, con tope mensual | Cuenta de Modal y una primera prueba: no se ha ejecutado nunca |
| Publicar en Instagram, Facebook, TikTok y YouTube | Conexión, calendario, reintentos sin duplicar | Servidor con HTTPS y una app registrada en cada red |
| Comentarios | Leer y contestar en Instagram, Facebook y YouTube | Lo mismo |
| Analítica, campañas y optimización | Métricas, comparativas, informe por campaña, recomendaciones aplicadas | Publicaciones reales |
| Piloto automático | De la idea a los resultados | Todo lo anterior |
| Copia fuera del servidor | Cifrada, en cualquier almacén S3 | Una cuenta de almacenamiento |

### Pendiente de desarrollo

- Usuarios separados: hoy hay una sola contraseña para toda la app.
- Repartir el montaje entre varios servidores. Con uno basta para empezar.

### Bloqueado por terceros

| Qué | Por qué | Alternativa |
|---|---|---|
| Suno dentro de la app | Su servicio para otras apps es solo para socios | «Hacerla en Suno» y subir el audio |
| Crear perfiles en las redes | Ninguna API oficial lo permite | Crearlos a mano y conectarlos |
| TikTok público y automático | Exige pasar su auditoría y consentimiento en cada vídeo | Borrador en TikTok y un toque |
| Comentarios de TikTok | Su API no los da | Contestar en su app |
| Subir a Spotify y Apple Music | Solo a través de una distribuidora | Descargar audio, portada y datos |
| Rostro idéntico garantizado | Ningún generador lo asegura | Se mide y se repite una vez si falla |

## Decisiones

- **No duplicar antes que insistir.** Cada paso se guarda. Si se pierde una respuesta, se consulta a la red qué pasó; si no se puede saber, la publicación queda «Sin confirmar» y decide una persona.
- **No publicar a deshora.** Si el sistema estuvo parado más de 2 h (`MISSED_WINDOW_MINUTES`), avisa en vez de publicar tarde.
- **TikTok directo siempre pide aprobación**, incluso en modo automático: TikTok exige consentimiento en cada vídeo.
- **Etiqueta de contenido IA activada por defecto** en Instagram, TikTok y YouTube.

- **Una persona contesta los comentarios.** La IA solo propone.
- **El límite mensual manda sobre todo**, también sobre el piloto. Se aparta el dinero antes de pedir.

## Orden para llegar a la primera publicación real

1. Servidor ([sin terminal](DESPLIEGUE.md#instalar-sin-terminal)).
2. Claves en **Conexiones**: ElevenLabs, ChatGPT y fal.ai.
3. Una foto animada de 8 segundos.
4. YouTube, la red más sencilla de dar de alta, y primera publicación. Después Instagram y Facebook, y TikTok en borradores.
