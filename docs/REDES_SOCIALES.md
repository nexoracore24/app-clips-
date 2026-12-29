# Redes sociales: alta y límites

Comprobado en diciembre de 2026 mediante búsquedas en la documentación oficial; las páginas no se pudieron abrir enteras desde el entorno de desarrollo. **Lo marcado con ⚠ hay que confirmarlo en la página oficial o en la primera prueba real.**

La dirección de retorno de cada red es `https://TU-DOMINIO/oauth/RED/callback` (la app la muestra en Cuentas).

## Instagram
- Crea una app en developers.facebook.com con el producto Instagram («API with Instagram Login»). Variables: `INSTAGRAM_APP_ID`, `INSTAGRAM_APP_SECRET`.
- Permisos: `instagram_business_basic`, `instagram_business_content_publish`, `instagram_business_manage_insights`, `instagram_business_manage_comments`.
- Cuentas propias: añádelas como evaluadores. Cuentas de terceros: App Review.
- Cupo: la documentación dice 100 en una página y 50 en otras. La app pregunta a Instagram el cupo real de cada cuenta.
- Instagram descarga los archivos de tu servidor: necesita HTTPS público.
- [Publicación](https://developers.facebook.com/docs/instagram-platform/content-publishing/) · [Estadísticas](https://developers.facebook.com/documentation/instagram-platform/reference/instagram-media/insights) · [Cambios](https://developers.facebook.com/documentation/instagram-platform/changelog/)

## Facebook
- App con Facebook Login. Variables: `META_APP_ID`, `META_APP_SECRET`.
- Permisos: `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`, `read_insights`, `pages_read_user_content`, `pages_manage_engagement`.
- Solo páginas. Máximo 30 reels por API en 24 h. ⚠ Duración de 3 a 90 s.
- ⚠ El campo `views` de los reels: Meta está cambiando estas métricas.
- [Reels](https://developers.facebook.com/documentation/video-api/guides/reels-publishing) · [Graph API v25](https://developers.facebook.com/blog/post/2026/02/18/introducing-graph-api-v25-and-marketing-api-v25/)

La versión de Graph API es v26.0 y se cambia con `META_GRAPH_VERSION`.

## TikTok
- App en developers.tiktok.com con Login Kit y Content Posting API. Variables: `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET`.
- Permisos: `user.info.basic`, `user.info.stats`, `video.list`, `video.upload`, `video.publish`.
- **Borradores (recomendado):** el vídeo llega a tu app de TikTok y lo publicas tú.
- **Directo sin auditoría:** solo en privado, con la cuenta en privado y 5 usuarios al día.
- **Aviso:** sus normas ponen como uso no aceptable «a utility tool to help upload contents to the account(s) you or your team manages». Si la app es solo para ti, cuenta con que rechacen la auditoría.
- Unas 15 publicaciones al día por cuenta, según TikTok.
- [Publicación directa](https://developers.tiktok.com/docs/en/content-posting-api-reference-direct-post) · [Normas](https://developers.tiktok.com/docs/en/content-sharing-guidelines) · [Subida por trozos](https://developers.tiktok.com/docs/en/content-posting-api-media-transfer-guide)

## YouTube
- Proyecto en Google Cloud con YouTube Data API v3 y YouTube Analytics API, y cliente OAuth web. Variables: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`.
- Pasa la pantalla de consentimiento a «In production»; en «Testing» la conexión caduca a los 7 días.
- Cupo: 100 subidas al día por proyecto.
- ⚠ Antes, los proyectos sin auditar solo podían subir en privado; la documentación actual dice que ya no. La app avisa si YouTube deja el vídeo con otra privacidad.
- La retención llega con uno o dos días de retraso.
- [videos.insert](https://developers.google.com/youtube/v3/docs/videos/insert) · [Cupos](https://developers.google.com/youtube/data/determine_quota_cost)

## Comentarios

| Red | Leer y contestar | Permiso |
|---|---|---|
| Instagram | Sí | `instagram_business_manage_comments` |
| Facebook | Sí | `pages_read_user_content` y `pages_manage_engagement` |
| YouTube | Sí; cada respuesta gasta 50 unidades del cupo diario | `youtube.force-ssl` |
| TikTok | No lo permite su API | |

Se consultan cada hora los dos primeros días y cada seis horas hasta el mes. Las cuentas conectadas antes de añadir estos permisos hay que volver a conectarlas; la página **Comentarios** lo avisa. Si se pierde la respuesta de la red al contestar, queda «Sin confirmar» y no se repite sola.

Fuentes: [Instagram](https://developers.facebook.com/documentation/instagram-platform/comment-moderation) · [Facebook](https://developers.facebook.com/docs/graph-api/reference/object/comments) · [YouTube](https://developers.google.com/youtube/v3/docs/comments/insert)
