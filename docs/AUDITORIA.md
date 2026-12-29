# Auditoría del 29-12-2026

Se probó la aplicación en marcha, con base de datos vacía y con la web y el worker en procesos separados. Conclusión: es un estudio y un gestor de redes que funciona, pero **todavía no es una fábrica musical autónoma**.

## A. Terminado y verificado

| Qué | Cómo se comprobó |
|---|---|
| Artistas propios: ficha, versiones, fotos, canciones | API y pantalla de iPhone emulada |
| Identidad facial: detecta el rostro y mide el parecido | Foto e imágenes reales |
| Análisis de la canción, guion y montaje de videoclips | Canción real de 4:54: 67 escenas y vídeo 1080×1920 |
| Letra sincronizada y pista de voz cuadrada | Con ElevenLabs real y también con archivos subidos a mano |
| Medir y corregir la sincronía de los labios | Dos tomas reales |
| Vídeos para redes: crear, aprobar y programar | Seis vídeos reales y recorrido completo en iPhone emulado |
| Calendario, cola y planificador propios | Publicaciones lanzadas a su hora |
| Recuperación de caídas | Worker matado a mitad de un montaje: otro lo terminó. Se adelantó a mano la espera de 90 s |
| Acceso | Sin sesión, contraseña mala, petición de otra web y archivo falso: rechazados |
| Ordenador y móvil | 13 pantallas en 1280 px y en iPhone 14 emulado, sin errores ni desbordes |

Pruebas automáticas: 65 de 65 bien (motor 20, API 6, imagen 14, vídeo 25). En ellas internet está sustituido por respuestas de prueba: comprueban nuestro código, no a los proveedores.

## B. Desarrollado, pendiente de credenciales o pruebas

| Qué | Falta |
|---|---|
| Publicar y leer estadísticas en Instagram, Facebook, TikTok y YouTube | Credenciales, cuentas y HTTPS. Con un token inválido, YouTube contestó de verdad y la aplicación marcó el fallo. Meta y TikTok no eran accesibles desde el entorno de prueba |
| Inventar artistas, escribir textos, planificar y recomendar con IA | `ANTHROPIC_API_KEY`. Nunca probado con clave real |
| Crear imágenes con la identidad del artista | Una clave de imagen. Nunca probado desde la aplicación |
| Artista que canta y se mueve | `FAL_KEY` o ElevenLabs Pro. Las tomas reales se hicieron en ElevenLabs, fuera de la aplicación |
| Animar imágenes | Clave de Google Veo, Runway o ElevenLabs Pro |
| Puesta en internet | Servidor y dominio. La instalación con Docker (aplicación, base de datos y HTTPS local) arrancó bien, pero sin FFmpeg: su descarga estaba bloqueada en el entorno de prueba y ese paso no se comprobó |

## C. Pendiente de desarrollo

- Generar la música y la voz: hoy la canción se sube.
- Piloto automático que encadene artista, canción, imágenes, vídeo y publicación.
- Leer y responder comentarios.
- Generar logotipos, informe de campañas y avisos por correo o móvil.

## Datos simulados

Ninguno en la aplicación. Sin credenciales devuelve un error que dice qué falta. No depende de Metricool ni de n8n.
