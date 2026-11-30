# Menú digital: consulta y operación

## Alcance autorizado

El usuario autorizó cambios del menú, API y productos relacionados. La entrega continúa en el PR de `hc_digital_menu_connect` hacia `staging`.

1. Incorporar los hallazgos útiles de Fauna sin sustituir el diseño aprobado.
2. Resolver los pendientes de API, seguimiento y recogida.
3. Usar pago al recoger. El personal acepta desde Pedidos del dashboard.
4. Evitar preparación automática de solicitudes de recogida no confirmadas.

## Decisiones

- El catálogo, las presentaciones, los precios y los estados pertenecen a umi-api.
- El logo, la dirección, el mapa y los horarios reutilizan datos existentes.
- La recogida requiere habilitación explícita por sucursal y horarios registrados.
- Una solicitud de recogida no entra en cocina hasta la aceptación del personal.
- El teléfono escrito por el visitante no acredita identidad. La interfaz no lo llama verificado.
- El personal confirma el contacto antes de aceptar. Ningún SMS o WhatsApp se envía de forma automática.
- Los límites por IP y contacto reducen abuso. No garantizan que un cliente pague o recoja.
- El comprobante privado autoriza seguimiento de un solo pedido; el QR compartido no abre historial de otros clientes.

## Verificación

Mantener una sola prueba nueva del menú. Usar recorridos temporales de navegador y una base local para certificar nuevas transacciones. No enviar pedidos reales ni mensajes sin una instrucción específica.
No incorporar capturas, tokens ni archivos temporales al PR.

## Dependencias externas

Las fotografías y los datos comerciales faltantes requieren contenido del negocio. El despliegue y la integración del PR son pasos separados. No publicar servicios ni activar recogida para negocios reales durante el desarrollo.

## Resultado verificado

- Cliente: consulta, recogida, normalización de teléfono, comprobante, estados y recarga sin otro envío.
- Personal: atención de solicitudes de mesa, aceptación con contacto confirmado y ajustes de sucursal.
- PostgreSQL local: idempotencia, aceptación concurrente, una proyección KDS, precio cambiado, rechazo, vencimiento y separación por sucursal.
- Esquema base, migraciones y reaplicación de RLS aprobados en una base desechable.
- 15 pruebas existentes de mesa, 49 pruebas existentes de API y 146 pruebas de contrato aprobadas.
- Se conserva una prueba del menú. Los recorridos temporales y las capturas quedan fuera del repositorio.

## Herramientas

Playwright 1.62.1 y Chromium 151 verifican los clics. PostgreSQL 17 con pgvector 0.8.5 verifica datos y transacciones.
Sharp 0.34.5 convierte los fondos a WebP. FontTools 4.65.0 convierte las fuentes a WOFF2 fuera del entorno del proyecto.
No se añade una dependencia de ejecución. Se usa la documentación oficial de [Sharp](https://sharp.pixelplumbing.com/api-output/)
y [FontTools](https://fonttools.readthedocs.io/en/latest/ttLib/woff2.html).
Los cinco archivos de fuentes pasan de 838.744 a 290.184 bytes; los cuatro fondos pasan de 475.111 a 168.320 bytes.
Son pesos de archivos, no tiempos de carga ni métricas de campo.

## Pendientes externos

El PR debe integrarse y desplegarse en staging para certificar el recorrido remoto con las revisiones nuevas.
El usuario exige conservar todo en su rama; esta ejecución no integra ni despliega.
El negocio debe publicar sus fotos, categorías, descripciones, contacto y horarios reales. No se inventa contenido.
El piloto debe medir abandono y rendimiento en redes y dispositivos reales. La aceptación manual reduce preparación no confirmada; no garantiza recogida o pago.
