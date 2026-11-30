# Validación final del menú Umi en staging

Estado: **pendiente de ejecución remota**. Se prepara localmente; no autoriza integrar ni desplegar el PR.
Rama: `hc_digital_menu_connect`. PR: https://github.com/umiconsulting/umi/pull/298

## Antes de iniciar

- [ ] Confirmar autorización para publicar y la versión desplegada de API, cliente y migración 069.
- [ ] Elegir restaurante/sucursal de prueba y personal responsable de Pedidos, POS y KDS.
- [ ] Confirmar mesa de prueba, QR emitido por la API y horarios efectivos.
- [ ] Identificar los pedidos como pruebas y acordar su cierre/cancelación. Evitar cocina y contactos de negocios reales.
- [ ] Completar precios, presentaciones y al menos una foto y descripción de prueba autorizada.
- [ ] Mantener recogida y solicitudes de mesa apagadas fuera de la sucursal de prueba.

## Consulta y catálogo

- [ ] Abrir /:handle/menu sin QR y elegir sucursal; comprobar dirección, horarios y moneda.
- [ ] Abrir QR válido y confirmar restaurante, sucursal y mesa; rechazar QR revocado o inválido.
- [ ] Buscar por producto, presentación y categoría; revisar búsqueda sin resultados.
- [ ] Verificar productos agotados, presentaciones y grupos obligatorios contra el catálogo real.
- [ ] Comprobar descripción completa, foto ampliada, respaldo sin foto y texto largo.

## Carrito y revisión

- [ ] Agregar, editar variantes/extras/notas, combinar líneas iguales, quitar, deshacer y vaciar.
- [ ] Cambiar precio o disponibilidad desde el entorno de prueba y revisar el aviso antes de confirmar.
- [ ] Comprobar que el total confirmado viene de API; el precio del carrito no reserva existencias ni importe.
- [ ] Asegurar separación del carrito al cambiar de restaurante, sucursal o QR.

## Pedido en mesa y recepción operativa

- [ ] Enviar un pedido de prueba desde QR y guardar la referencia sin exponer el token.
- [ ] Verificar productos, opciones, cantidades, notas y total en Pedidos, POS y KDS según sus permisos.
- [ ] Confirmar un solo pedido y ticket ante doble clic, dos pestañas y reintento de la misma clave.
- [ ] Simular pérdida de respuesta después de aceptar; recargar y comprobar el mismo envío sin duplicar.
- [ ] Mover estados reales y comprobar el seguimiento privado. Otro comprobante no debe permitir acceso.
- [ ] Bloquear almacenamiento y comprobar que no hay POST y que se conserva el carrito de la pestaña.

## Recogida

- [ ] Habilitar sólo la sucursal de prueba, dentro de horario, con pago al recoger.
- [ ] Enviar nombre/teléfono de prueba autorizados; comprobar recepción pendiente, sin ticket de cocina.
- [ ] Confirmar contacto y aceptar desde Pedidos. Verificar ticket único incluso con dos operadores.
- [ ] Probar rechazo, vencimiento, cierre de horario, límite de contacto y cambio de precio antes de aceptar.
- [ ] Comprobar que un pendiente no entra en POS ni puede avanzar mediante la transición genérica.
- [ ] Confirmar que ninguna pantalla promete identidad verificada por SMS ni recogida/pago garantizados.

## Atención en mesa

- [ ] Habilitar ayuda/cuenta sólo en prueba; QR válido y mesa ocupada.
- [ ] Pedir ayuda y cuenta; recibirlas en Pedidos y marcarlas atendidas.
- [ ] Repetir pulsaciones y comprobar deduplicación; no mostrar solicitudes de otra mesa o grupo.

## Accesibilidad y rendimiento reales

- [ ] Teclado, foco visible y retorno tras cerrar o actualizar diálogos; lector de pantalla real.
- [ ] Zoom nativo al 200 %, móvil de 320 px CSS y movimiento reducido.
- [ ] Red lenta, fotos reales, caché vacía/caliente y compresión HTTP; registrar dispositivo y condiciones.
- [ ] Registrar LCP/CLS y, con uso real, INP, errores, abandono y tiempos de atención. Evitar tokens, teléfonos y texto de pedidos en métricas.

## Cierre

- [ ] Guardar resultados, versión y referencias de prueba en lugar privado, sin credenciales ni capturas en el PR.
- [ ] Cerrar los pedidos de prueba y devolver interruptores a su configuración acordada.
- [ ] Resolver incidencias antes de habilitar sucursales reales.

## Evidencia local previa

Ya se comprobaron con Chromium y respuestas controladas: fallo de lectura/escritura/JSON del almacenamiento,
recarga tras respuesta perdida con cuerpo y clave idénticos, bloqueo de envío simultáneo entre dos pestañas,
descartar seguimiento tardío de otro pedido, zoom nativo al 200 %, teclado y movimiento reducido.
No se enviaron pedidos remotos. Estos resultados no marcan como aprobadas las casillas de staging.
