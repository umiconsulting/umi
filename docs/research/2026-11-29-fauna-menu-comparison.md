# Fauna y Umi: consulta del menú y pedidos

Fecha: 29 de noviembre de 2026, America/Mazatlan.

## Pregunta y decisión

¿Qué patrones del menú de Fauna conviene incorporar en Umi?
La decisión es mejorar consulta y contenido, sin sustituir el flujo de pedidos aprobado.
Se compara un solo sitio por petición explícita del usuario.

## Herramientas y evidencia

**Hecho documentado.** Se usó Chromium 151 con Playwright 1.62.1, Apache-2.0, ya instalado. Node 22.23.4.
Se reutiliza la herramienta del proyecto. No se instala ninguna dependencia.
Se abrió una instancia propia en CDP 9237 porque CDP 9222 conserva un service worker incompatible con Playwright.
Las capturas quedan en `/home/hceja/Desktop/Umi-menu/comparativa-fauna/`, fuera de Git.
La revisión usa páginas públicas y el código cliente que entrega el sitio. No accede a administración ni envía pedidos.
El estado de mantenimiento upstream de las herramientas queda **NO VERIFICADO**.

## Hallazgos comprobados

**Hecho observado.** [Menú de Fauna](https://faunatastingroomculiacan.com/menu): categorías persistentes que desplazan a secciones, fotos reales en parte del catálogo, descripción y precios por tamaño. La foto se amplía en diálogo; Escape lo cierra. Se probaron Marisquitos y Pizzas.
Capturas: `fauna-menu-viewport.png`, `fauna-menu-pizzas.png`, `fauna-foto-ampliada.png`, `fauna-menu-desktop.png`.

**Hecho observado.** [Cervezas](https://faunatastingroomculiacan.com/cervezas): filtros por estilo y cervecería, atributos ABV/IBU/SRM donde están registrados y fecha de actualización. Seleccionar American IPA deja dos productos. El selector de idioma visible en escritorio traduce controles; algunas descripciones siguen en español. Su botón no estaba visible en el viewport móvil probado.
Capturas: `fauna-cervezas-viewport.png`, `fauna-cervezas-filtro.png`, `fauna-cervezas-english.png`.

**Hecho observado.** [Contacto](https://faunatastingroomculiacan.com/contacto): dirección, horario semanal, enlaces a WhatsApp e Instagram. [Eventos](https://faunatastingroomculiacan.com/eventos) no tenía eventos publicados en esta consulta.
Capturas: `fauna-contacto-viewport.png`, `fauna-eventos-viewport.png`.

**Hecho observado.** La portada ofrece accesos a menú, cervezas y eventos. Obliga a otro toque antes de consultar platos.
Captura: `fauna-inicio-mobile.png`.

**NO VERIFICADO.** Pedido por mesa de Fauna, persistencia, deduplicación, precios del servidor y recepción en cocina. La ruta pública de consulta no muestra ese flujo. El código cliente contiene otra ruta de pedido; no tener un QR válido impide concluir que Fauna carezca de pedidos.

## Comparación

| Área                  | Fauna, navegador público                  | Umi, código y revisión local                                       |
| --------------------- | ----------------------------------------- | ------------------------------------------------------------------ |
| Identidad             | Logo y lenguaje visual propio             | Nombre del negocio; paleta Umi                                     |
| Contenido             | Fotos reales parciales y descripciones    | Soporta fotos y descripción; staging devuelve respaldo ilustrativo |
| Categorías            | Orden comercial y salto a secciones       | Filtros persistentes; orden alfabético publicado                   |
| Presentaciones        | Precios por tamaño visibles en pizzas     | Modal de variantes; falta exponer precio antes de abrir            |
| Información del lugar | Dirección, horarios, contacto             | Nombre y sucursal; perfil público pendiente                        |
| Especialización       | Carta de cervezas con atributos y filtros | Un catálogo genérico                                               |
| Búsqueda              | No observada en la carta pública          | Nombre y descripción, sin diferencias de acentos                   |
| Pedido                | Flujo de mesa NO VERIFICADO               | Carrito, selección, revisión, reintento e integración API/POS/KDS  |

**Hecho observado.** Umi local mostró 64 productos de ONCA. Los productos con variantes aún muestran opciones no disponibles contra la revisión desplegada. Esta comparación no certifica un backend nuevo desplegado.
Capturas: `umi-menu-mobile.png`, `umi-menu-desktop.png`.
Fuentes Umi: `apps/umi-menu/src/base.js:195`, `apps/umi-menu/src/app.js:163`, `apps/umi-menu/src/app.js:253`, `packages/contract/src/table-order.ts`, `apps/umi-api/src/modules/table-order/table-order.service.ts:90`.

## Decisión

**Inferencia Umi.** Incorporar perfil público con datos canónicos, orden comercial, precios por presentación y acceso más directo a fotografías. Mantener QR directo, búsqueda, tarjetas de altura fija, giro, carrito y pago con personal.
**Inferencia Umi.** Una carta especializada se justifica con atributos publicados. No inventar ABV, ingredientes, alérgenos, popularidad ni fotos reales.
**Inferencia Umi.** No copiar portada obligatoria, banner promocional grande ni tipografía de Fauna: no resuelven la selección del pedido en Umi.
**Alternativa descartada.** Reemplazar todo el diseño por una carta de una columna. Pierde continuidad con el diseño aprobado; puede evaluarse con métricas posteriores.

## Base técnica y límites

**Hecho documentado.** [MDN dialog](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/dialog) describe diálogo modal y cierre con Escape. Se conserva el elemento nativo existente.
**Hecho documentado.** [Carga diferida nativa](https://web.dev/articles/browser-level-image-lazy-loading) recomienda reservar dimensiones y no diferir imágenes críticas visibles. No hace falta otra biblioteca.
**Hecho documentado.** [WCAG 2.2, 2.5.8](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html) define tamaño mínimo o separación de controles. Se conserva objetivo interno de 44 px.
**NO VERIFICADO.** Rendimiento comparativo, conversión y accesibilidad completa. No se declaran puntuaciones de superioridad.

## Rutas y fallos

| Ruta/herramienta                                             | Resultado                                                                         |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| Lectura web, `/` y `/menu`                                   | Error interno de acceso                                                           |
| curl, `/`                                                    | HTTP 200                                                                          |
| Chromium, `/`, `/menu`, `/cervezas`, `/contacto`, `/eventos` | Acceso correcto                                                                   |
| CDP 9222                                                     | Fallo de conexión por service worker anterior; no se cerraron páginas del usuario |
| Chromium, espera networkidle en portada                      | Timeout; DOM y capturas funcionaron con domcontentloaded                          |
| Idioma en móvil                                              | Control no visible; comprobado después en escritorio                              |

La skill `product-feature-review` referida por AGENTS no existe en las ubicaciones examinadas. Se aplicaron las instrucciones presentes de investigación y del módulo.
No se buscaron reseñas ni otros competidores: la petición es una comparación directa de dos menús.

## Continuidad

Antecedentes: `2026-11-17-digital-menu-recommendations.md` y `Reporte-menu-digital-Umi.md` del escritorio.
No cambian la autoridad de precios en API, la separación de negocios ni la exigencia de estados reales para confirmar cocina.
La nueva evidencia cambia las prioridades de consulta: identidad, orden comercial y precios por presentación.
