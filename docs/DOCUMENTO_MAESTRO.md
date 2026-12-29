# Documento maestro

Recoge la actualización «Artistas y sistema propio de redes sociales». Las especificaciones anteriores no estaban en el repositorio y no se han dado por supuestas.

## Reglas

1. Artistas propios y artistas de IA existen a la vez, con las mismas herramientas.
2. Las redes se gestionan con un motor propio. Metricool nunca es una dependencia.
3. Solo APIs oficiales. Si una red no permite algo, se dice y se ofrece la alternativa autorizada.
4. Nada simulado: ni publicaciones ni estadísticas. Un dato que la red no da se muestra como «—».
5. Ninguna acción externa de la IA se salta el modo de aprobación del artista.

## Estado

✅ hecho · 🟡 parcial · ⬜ pendiente

| Requisito | Estado | Detalle |
|---|---|---|
| Artista propio: ficha, fotos, referencias, voz, vestuario, canciones, portadas, vídeos | ✅ | Los cambios de identidad guardan la versión anterior |
| Artista inventado por la IA: nombre, historia, personalidad, sonido, descripción visual | ✅ | Nace como propuesta y se aprueba |
| Generar rostros, fotos, logotipos y portadas | ⬜ | La ficha ya guarda la descripción visual fija que usará el generador |
| Generar música y voz | ⬜ | |
| Generar videoclips, animación y edición | 🟡 | Solo adaptación a vertical 9:16 |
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
| Avisos | 🟡 | Dentro de la app; falta correo o móvil |

## Decisiones

- **No duplicar antes que insistir.** Cada paso se guarda. Si se pierde una respuesta, se consulta a la red qué pasó; si no se puede saber, la publicación queda «Sin confirmar» y decide una persona.
- **No publicar a deshora.** Si el sistema estuvo parado más de 2 h (`MISSED_WINDOW_MINUTES`), avisa en vez de publicar tarde.
- **TikTok directo siempre pide aprobación**, incluso en modo automático: TikTok exige consentimiento en cada vídeo.
- **Etiqueta de contenido IA activada por defecto** en Instagram, TikTok y YouTube.

## Siguiente fase propuesta

1. Conectar cuentas reales y hacer la primera publicación en cada red.
2. Imagen de los artistas (rostro consistente, portadas, logotipos).
3. Música y voz.
4. Videoclips y edición de clips a partir de la canción.
