# Motor propio de vídeo

Hace cantar a tus artistas con un modelo abierto, LongCat-Video-Avatar 1.6 (pesos con licencia MIT), en tu cuenta de Modal. La aplicación lo usa como a cualquier otro motor: manda la foto y la voz sola, espera y mide los labios.

⚠ **Escrito y sin estrenar.** La conexión con la aplicación y la puerta de entrada tienen pruebas automáticas. La generación no se ha ejecutado nunca: falta una cuenta de Modal. Tampoco se sabe aún qué calidad da con Ayra.

## Qué cuesta

Modal anuncia 30 $ de uso gratis al mes en su plan Starter y unos 0,00055 $ por segundo de L40S (consultado con un buscador el 30-12-2026; su web no era accesible desde aquí). Comprueba al registrarte si pide tarjeta.

Estimación a partir de los tiempos que publica [el autor de los nodos](https://github.com/PedroMarinhoDev/ComfyUI-LongCat-Avatar) para una RTX 4090. Sin medir en una L40S:

| Vídeo de 50 s | Máquina reservada | Coste | Con el tope de 10 h |
|---|---|---|---|
| Normal, 480×832 | 21 min | 0,9 $ | unos 28 al mes |
| HD, 720×1280 | 64 min | 2,6 $ | unos 9 al mes |

La reserva lleva margen; al acabar se cambia por lo gastado de verdad.

- **Tope.** El motor no acepta encargos que pasen de `MOTOR_HORAS` (10) al mes. Es una cuenta propia, aproximada: pon además un límite de gasto en Modal.
- **Se apaga solo** 30 segundos después de cada vídeo.
- De cada vídeo salen tres con «Sacar más cortes».

## Instalarlo sin terminal

1. Crea una cuenta en `modal.com` y, en sus ajustes, un «API token». Da dos valores.
2. En GitHub, en este repositorio: Settings, Secrets and variables, Actions. Crea tres secretos: `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET` y `MOTOR_KEY`, que es una contraseña larga que inventas tú (20 letras o más).
3. En «Actions» abre «Instalar el motor de vídeo» y pulsa «Re-run all jobs». Al final escribe una dirección que acaba en `modal.run`.
4. En la aplicación, en «Conexiones», «Motor propio», pega esa dirección y la misma contraseña.

## Límites

- 25 imágenes por segundo y 60 s como máximo. Al llevarlo a 1080p se amplía, así que se ve menos nítido que un motor de pago en 1080p.
- Necesita la voz sola: con música debajo, según su autor, la boca se pierde al segundo. Separar la voz cuesta créditos de ElevenLabs una vez por canción.
- El modelo se describe para habla. Sobre canto no publica medidas.
- Modal recibe la foto y la voz para procesarlas, y guarda el resultado de cada encargo unos días.
