# Umi: personalización y cierre de pendientes locales

Fecha: 30 de noviembre de 2026. Rama: `hc_digital_menu_connect`. PR #298.

## Decisión del usuario

La personalización debe estar junta en el producto. Se conserva un solo diálogo con desplazamiento vertical:
no se introduce un asistente ni pantallas sucesivas. La API conserva precios, disponibilidad y reglas de negocio.

## Entregado

1. **Personalización del producto.** Tamaño o presentación al inicio; opciones y extras con sus nombres y orden canónicos; indicadores de obligatorio/opcional, reglas y cantidad seleccionada. Resumen visible de cantidad, presentación y extras. Cantidad e indicaciones en el mismo diálogo. No se muestran secciones vacías.
2. **Cantidad coherente para recogida.** Editor, edición, incrementos del carrito, combinación y deshacer respetan `pickup.maxUnits`. El límite suma todas las líneas; no se fija un máximo comercial nuevo en JavaScript. Se conserva el máximo existente por línea y la validación de API.
3. **Revisión final.** Total estimado destacado, cantidad total y detalle de presentación/extras por unidad. El servidor sigue calculando el importe confirmado; no se promete una reserva de precio ni existencias.
4. **Contacto.** Validación con los esquemas compartidos, errores junto a nombre/teléfono y foco en el primer campo inválido. Conserva texto durante la misma visita y lo limpia al confirmar envío. México admite diez dígitos con normalización existente a +52; otros países usan código internacional. Un teléfono escrito no acredita identidad.

La validación se realiza al solicitar el pedido y se actualiza al corregir un campo ya marcado. Se evita introducir mensajes durante la pérdida de foco que muevan el botón entre pulsación y liberación. Un intento pendiente conserva cuerpo, clave y contacto originales.

## Rendimiento: evaluación cerrada sin otro cambio de carga

Se probaron tres muestras por alternativa con 64 productos, viewport 390×844, caché vacía,
RTT 150 ms, descarga 200.000 bytes/s y CPU limitada 4×, en el servidor local sin compresión HTTP.

| Alternativa                              | Mediana LCP | Mediana FCP |    CLS |
| ---------------------------------------- | ----------: | ----------: | -----: |
| Carga existente con las funciones nuevas |    4.212 ms |    1.012 ms | 0,0046 |
| Scripts diferidos desde cabecera         |    4.228 ms |    1.056 ms | 0,0046 |
| Precarga de dos fuentes principales      |    4.108 ms |    1.220 ms | 0,0046 |

No se conservan esas alternativas: la primera no mejora la carga; la segunda aporta poco a LCP
y retrasa FCP. Se conserva el cargador anterior, las tipografías y las optimizaciones ya verificadas.
La semántica de orden de ejecución se contrastó con [MDN script](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/script).
Estas mediciones no representan percentiles de producción ni INP de usuarios reales.

## Verificación

- Chromium con respuestas controladas en 320, 390, 768 y 1440 px: tamaños, grupos obligatorios, máximos de extras, resumen, edición y conservación de notas.
- Pedido de recogida con máximo de prueba publicado en la respuesta: editor, combinación e incrementos no lo sobrepasan.
- Confirmación con total y costos de extras; contacto inválido no produce POST; corregir y reabrir conserva el texto y envía el contrato normalizado.
- Se conserva una sola prueba del menú. Se añaden comprobaciones dentro del caso existente, sin nuevos casos.
- Recorridos temporales, capturas y datos de prueba fuera del repositorio. Ningún pedido remoto ni mensaje enviado.

## Lo que sigue pendiente

- Integrar y desplegar lo ya desarrollado cuando el usuario lo autorice, y ejecutar al final el checklist real de staging con API, POS/KDS, recogida y atención.
- Completar fotos, descripciones, grupos y presentaciones en el catálogo del restaurante; el menú no inventa opciones ausentes.
- Elegir sucursal piloto y responsables operativos.
- Comprobar lector de pantalla y dispositivos/red reales, y medir comportamiento real.
- Idiomas, filtros alimentarios y otras funciones posteriores requieren contenido mantenido y evidencia de uso. Dependencias condicionales entre opciones o precios distintos de extras según tamaño requieren que el catálogo describa esas reglas; no se infieren del nombre.

La rama permanece sin integrar. Este trabajo no publica una API nueva ni modifica sus endpoints o base de datos.
