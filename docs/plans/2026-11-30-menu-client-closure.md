# Umi: cierre del cliente y pendientes

Fecha: 30 de noviembre de 2026. Rama: `hc_digital_menu_connect`. PR: https://github.com/umiconsulting/umi/pull/298

## Entregado sin cambiar los endpoints de API

- Búsqueda por palabras, acentos, categoría y presentaciones; recuperación de resultados fuera del filtro.
- Lectura de textos largos y descripciones con saltos de línea.
- Edición de cantidad, presentación, extras e indicaciones desde el carrito; combinación de líneas iguales.
- Consulta del catálogo antes de confirmar pedidos nuevos. Cambios de precio, moneda o disponibilidad requieren revisión; los fallos de red conservan el carrito.
- Los reintentos pendientes conservan su cuerpo y clave. No se modifica un pedido cuyo envío sea incierto.
- Fotos fallidas con respaldo ilustrativo y sin ampliación vacía.
- Acceso por teclado para saltar al menú, foco al volver del editor y mensaje sin JavaScript.
- Reserva del espacio de carga y minificación de los archivos del cliente.
- Entrada de paquete específica para contratos del menú. No cambia endpoints, esquemas HTTP ni reglas de negocio de API.

## Evidencia local

- Chromium: 320, 390, 768 y 1440 px para búsqueda y lectura; 320 y 1440 px para edición, precio cambiado, agotados, fotos fallidas y corte de red.
- Flujo controlado de recogida, recibo, seguimiento, recarga sin otro envío y solicitud de atención. No se crean pedidos remotos.
- Axe: sin incidencias automáticas en el catálogo y el modal de producto de los ejemplos probados. No equivale a certificar accesibilidad completa.
- La única prueba del menú y los 146 tests existentes del contrato pasan. No se agregan casos ni suites.
- Catálogo real de staging consultado sólo para lectura: 64 productos, 12 con presentaciones, cero fotos y cero descripciones.

Una medición local antes/después, 390×844, caché vacía, RTT 150 ms, descarga 200.000 bytes/s y CPU limitada 4×:

| Medida                                                        |           Antes |       Después |
| ------------------------------------------------------------- | --------------: | ------------: |
| JavaScript de conexión API sin compresión HTTP                |   466.133 bytes | 197.168 bytes |
| Transferencia de recursos, servidor local sin compresión HTTP | 1.030.581 bytes | 744.260 bytes |
| LCP de laboratorio                                            |          5,74 s |        4,18 s |
| CLS de laboratorio                                            |           0,826 |        0,0046 |

Es una muestra local con catálogo real servido mediante respuestas controladas. No acredita percentiles de producción ni INP real.

## Pendientes necesarios, en orden

1. **Publicar lo ya desarrollado en un entorno de prueba.** Integrar y desplegar API/migración 069 y cliente cuando el usuario lo indique. El PR permanece sin integrar.
2. **Certificar el recorrido real completo al final.** Consulta pública, selección de sucursal, QR, variantes, cambios de precio, mesa, POS/KDS, recogida aceptada/rechazada/vencida, ayuda/cuenta y recuperación de red. Con sucursal de prueba y pedidos identificados para ese fin.
3. **Completar contenido del restaurante.** Fotos, descripciones, categorías y su orden, presentaciones, disponibilidad, alérgenos declarados, dirección, contacto y horarios. No fabricar información ni copiar fotos de otros negocios.
4. **Preparar la operación de recogida.** Elegir sucursales piloto, responsable de revisar Pedidos, contacto con el cliente y proceso de rechazo/vencimiento. La función permanece deshabilitada hasta configuración explícita.
5. **Medir en dispositivos y red reales.** Revisar carga con compresión HTTP y fotos definitivas, tiempos de atención, abandono, incidencias y duplicados. Comprobar manualmente lector de pantalla y zoom. El laboratorio local no sustituye esta validación.
6. **Revisar el precio entre consulta y envío si se exige una garantía estricta.** La consulta previa detecta cambios observados; no reserva precio ni existencias. Una garantía atómica necesita soporte de versión o importe esperado en API. La API actual calcula el total final.

## Mejoras posteriores condicionadas a datos y uso

- Idiomas: requiere traducciones mantenidas por el negocio, en especial descripciones y alérgenos.
- Filtros alimentarios o carta especializada: requiere atributos publicados y fiables. No inferir restricciones de una foto o del nombre.
- Repetir pedidos y recomendaciones: requiere evidencia de uso y revisión del catálogo vigente. No inventar popularidad.
- Pedidos programados: requiere capacidad, horarios y reglas de aceptación en API.
- Telemetría de campo: definir eventos mínimos, destino y privacidad; excluir tokens, teléfonos y contenido de pedidos.

Pago en línea, delivery, OTP y programas de fidelización no forman parte del alcance actual.

## Estado de publicación

Todo queda en la rama del usuario. No se realiza integración, despliegue manual, activación de sucursales reales ni escrituras de pedidos en staging.
Las capturas, los catálogos descargados, los scripts temporales y las credenciales quedan fuera del PR.

## Revisión adicional de recuperación y accesibilidad

- Se corrigen lectura parcial del almacenamiento, borrado del carrito al fallar la lectura y clasificación de intentos que no llegaron a la red.
- Se ignoran respuestas tardías de otro recibo y se conserva el foco al actualizar un diálogo.
- Un producto retirado conserva respaldo visual y opción de quitarlo.
- Chromium comprueba lectura/escritura/JSON inválido, recarga con clave/cuerpo idénticos, dos pestañas con un POST activo y seguimiento retrasado.
- Zoom nativo al 200 %: ancho CSS 1236 → 618, DPR 1 → 2, sin desbordamiento. Teclado y movimiento reducido comprobados en producto, carrito, confirmación y seguimiento.
- Tres muestras locales con 64 productos: LCP 4.176/4.204/4.212 ms, mediana 4.204 ms; CLS 0,0046. Mismas condiciones locales documentadas arriba. No son métricas de campo.
- Checklist remoto preparado: [validación final de staging](2026-11-30-menu-staging-checklist.md). Sus casillas permanecen pendientes hasta ejecutar el recorrido remoto.
- Se conserva la única prueba del menú. Los recorridos temporales no se incorporan a la suite ni al PR.
