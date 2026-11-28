# Recuperación verificada de Wallet y resiliencia de cliente en Umi Cash

_ADR · `umi-api` · `umi-cash` · `@umi/contract` · 2026-11-28_

**Estado:** PROPUESTO (rama `docs/cash-wallet-recovery-architecture`, base `origin/dev`).
**Incidente de origen:** 2026-11-28 en `https://cash.umiconsulting.co/elgranribera` (PR hotfix #336 en `main`).
**Relacionado con:** commit `d5c81828` (`Preserve sessions for returning Cash customers`), commit `65d99e44` (`fix(api): require phone proof before a Cash card session`), `apps/umi-api/src/modules/cash/cash-register.service.ts`, `apps/umi-api/src/modules/cash/cash-customer.controller.ts`, `apps/umi-api/src/shared/http/all-exceptions.filter.ts`, `apps/umi-cash/src/lib/backend-proxy.ts`, `apps/umi-cash/src/app/[slug]/(auth)/register/page.tsx`, `apps/umi-cash/src/app/[slug]/(customer)/card/page.tsx`.

---

## 1. Contexto y anatomía del incidente

El 2026-11-28 una clienta registrada (`merchant.customer` activo desde `2026-04-19`) intentó volver a emitir su pase de Apple Wallet en `cash.umiconsulting.co/elgranribera/register`. El navegador mostró:

> `Application error: a client-side exception has occurred (see the browser console for more information).`

Un desarrollador en Android Brave observó el mismo mensaje, mientras que registros con un teléfono nuevo completaban `201 Created` y emitían pases con normalidad.

### 1.1 Hechos verificados en producción

1. **Pérdida de `accessToken` y cambio de forma de error en `umi-api` (`e6bc6ce`):**
   - `CashRegisterService.register()` lanzaba `ConflictException({ error: 'Este teléfono ya está registrado', accessToken, user })`.
   - `AllExceptionsFilter` interceptaba la excepción, descartaba `accessToken` y `user`, y serializaba el sobre estándar `{ statusCode: 409, error: { code: 'CONFLICT', message, retryable, correlationId }, requestId, timestamp }`.
   - En Vercel (`origin/main`), `next.config.mjs` reenvía `/api/:handle/customers` directo a `umi-api` sin pasar por `backend-proxy.ts`.
   - `apps/umi-cash/src/app/[slug]/(auth)/register/page.tsx` asumía que `data.error` era `string` y lo renderizaba en JSX (`<p>{error}</p>`), provocando `Minified React error #31` (`Objects are not valid as a React child`).
2. **Fallos de cliente en navegadores móviles (Android Brave y Safari estricto):**
   - `apps/umi-cash/src/app/[slug]/(customer)/card/page.tsx` leía `localStorage.getItem('accessToken')` sin `try/catch`. Cuando el navegador bloquea almacenamiento (Brave Shields estricto, modo privado, WebViews), lanza `SecurityError` sin capturar y cae en la misma pantalla de error de Next.js.
   - `useAuth()` inicializaba `token = null` y el `useEffect` de `CardPage` redirigía de inmediato a `/${slug}/register` antes de completar la lectura de `localStorage`.
   - `handleGoogle()` en `register/page.tsx` y ambos manejadores de Wallet en `card/page.tsx` no tenían bloque `catch` ni parseo seguro de `res.json()`.
3. **Divergencia activa entre `main` y `dev`:**
   - El hotfix #336 en `main` restauró temporalmente la respuesta `409` con `accessToken` para no bloquear a clientes existentes que necesitan re-descargar su Wallet.
   - Sin embargo, en `dev`, el commit `65d99e44` cambió `POST /api/:merchantRef/customers` a `202 Accepted` con `{ verificationRequired: true, message }` y **sin `accessToken`**, porque escribir un teléfono en un formulario público no prueba posesión del número.
   - **Riesgo de regresión crítica:** hoy no existe un transporte de verificación en `dev`. Promover `dev` a `staging`/`main` tal como está dejaría sin botones de Wallet tanto a clientes nuevos como a clientes recurrentes.

---

## 2. Problema arquitectónico de fondo

El sistema tiene tres tensiones reales que un hotfix no resuelve de raíz:

1. **Recuperación de Wallet vs. apropiación de cuenta (ATO):**
   - Un cliente real cambia de teléfono, borra el pase por error o reinstala su dispositivo. Debe poder recuperar su Apple Wallet o Google Wallet en menos de 30 segundos frente a la barra.
   - Al mismo tiempo, devolver un JWT `CUSTOMER` sin verificación permite a cualquiera que conozca un teléfono leer saldo (`loyalty_stored_value_balance`), ver historial y descargar el pase/QR ajeno.
2. **Acoplamiento implícito de sobres HTTP entre `umi-api` y clientes web:**
   - `umi-api` emite un sobre estructurado (`ApiErrorEnvelope`), mientras pantallas heredadas de `umi-cash` esperan `{ error: string }`. Sin un contrato tipado compartido ni pruebas de contrato de error, cualquier excepción nueva puede tumbar el render de React.
3. **Fragilidad ante el ecosistema móvil real:**
   - El tráfico de Umi Cash entra por QR físico en barra desde Safari iOS, Chrome/Brave Android y WebViews embebidos (Instagram, WhatsApp, cámara nativa). Estos entornos bloquean `localStorage`, interceptan descargas `.pkpass` y suprimen `window.alert()`.

---

## 3. Decisión arquitectónica

Adoptamos cuatro pilares coordinados con migración en fases y sin cortes en producción:

1. **Recuperación de Wallet de doble canal (autoservicio verificado + reemisión asistida en barra).**
2. **Separación de privilegios en tokens de cliente (`wallet:download` efímero vs. `customer:card` verificado).**
3. **Contrato único de errores HTTP en `@umi/contract` con Error Boundaries en `umi-cash`.**
4. **Endurecimiento móvil (almacenamiento seguro, detección de WebView, UI sin `alert()` y matriz E2E en Playwright).**

---

## 4. Diseño detallado

### 4.1 Pilar 1 — Flujo de identidad y recuperación de Wallet en dos canales

#### Evaluación de alternativas

| Opción                                                                        | Fricción en barra  | Seguridad ante teléfono ajeno    | Funciona sin señal / sin WhatsApp                          | Costo operativo                          | Decisión                                       |
| ----------------------------------------------------------------------------- | ------------------ | -------------------------------- | ---------------------------------------------------------- | ---------------------------------------- | ---------------------------------------------- |
| A. 409 con `accessToken` sin prueba (hotfix actual)                           | Mínima (10 s)      | Baja (conocer el teléfono basta) | Sí                                                         | $0                                       | **Solo puente temporal**                       |
| B. Solo OTP por WhatsApp/SMS                                                  | Media (20–30 s)    | Alta                             | No (falla si el cliente no tiene datos o cambió de número) | ~$0.005/msg                              | Insuficiente por sí sola                       |
| C. Passkeys / WebAuthn                                                        | Alta en primer uso | Muy alta                         | Parcial                                                    | $0                                       | Descartada (rompe "sin apps, sin contraseñas") |
| **D. Autoservicio OTP WhatsApp (fallback SMS) + Reemisión asistida en barra** | **Baja (15–25 s)** | **Alta**                         | **Sí (canal asistido cubre 100% de excepciones)**          | **Bajo (solo al recuperar o verificar)** | **Seleccionada**                               |

#### Arquitectura del doble canal

```mermaid
flowchart TD
    A["Cliente abre /{slug}/register o /{slug}/recover"] --> B["POST /api/{slug}/customers/challenge"]
    B --> C{"¿Teléfono nuevo o existente?"}
    C -->|"Nuevo"| D["Crea customer + loyalty_card sin sesión"]
    C -->|"Existente"| E["No modifica perfil existente"]
    D --> F["Genera código 6 dígitos (hash SHA-256) en runtime.customer_verification_challenge"]
    E --> F
    F --> G["Envía código vía Twilio WhatsApp (fallback SMS) y responde 202 constante"]
    G --> H["Cliente ingresa código en UI -> POST /api/{slug}/customers/verify"]
    H --> I{"¿Código válido, vigente y dentro de intentos?"}
    I -->|"Sí"| J["Consume challenge y emite token acotado (wallet:download o customer:card)"]
    I -->|"No"| K["400/429 con sobre canónico ApiErrorEnvelope"]

    S["Barista en UmiPOS / Dashboard (permiso loyalty.wallet.reissue)"] --> T["POST /api/{slug}/admin/customers/{id}/wallet-link"]
    T --> U["Emite enlace efímero de un solo uso (TTL 10m, scope wallet:download)"]
    U --> V["Muestra QR en caja o envía por WhatsApp al cliente"]
    V --> W["Cliente abre /{slug}/wallet/{token} -> descarga Apple o Google Wallet"]
```

#### Modelo de datos aditivo (`runtime` y `merchant`)

1. **`runtime.customer_verification_challenge`** (migración aditiva en `db/migrations/`):
   - `id uuid primary key default gen_random_uuid()`
   - `merchant_id uuid not null`
   - `customer_id uuid not null`
   - `phone_hash text not null` (SHA-256 HMAC con clave de servidor; nunca almacenar OTP en texto plano)
   - `code_hash text not null` (SHA-256 con salt por reto)
   - `channel text not null check (channel in ('whatsapp', 'sms'))`
   - `purpose text not null check (purpose in ('register_verify', 'wallet_reissue'))`
   - `attempts integer not null default 0`
   - `max_attempts integer not null default 5`
   - `expires_at timestamptz not null` (TTL 5 minutos)
   - `consumed_at timestamptz`
   - `created_at timestamptz not null default now()`
2. **`runtime.wallet_reissue_link`** (para canal asistido en barra):
   - `id uuid primary key default gen_random_uuid()`
   - `merchant_id uuid not null`
   - `customer_id uuid not null`
   - `issued_by_user_id uuid not null`
   - `token_hash text not null unique` (32 bytes aleatorios CSPRNG, solo se guarda SHA-256)
   - `expires_at timestamptz not null` (TTL 10 minutos)
   - `redeemed_at timestamptz`
   - `device_ua text`
   - `created_at timestamptz not null default now()`
3. **Auditoría en `merchant.audit_event`:**
   - Registrar cada emisión de `wallet_reissue_link` y cada descarga de pase (`wallet.pass.reissued`) con `merchant_id`, `customer_id`, `channel` (`otp_whatsapp`, `otp_sms`, `staff_assisted`), `platform` (`apple`, `google`) y `actor_id` cuando intervenga personal.

#### Reglas de seguridad y anti-abuso

- **Anti-enumeración:** `POST /api/:merchantRef/customers/challenge` responde siempre `202 Accepted` con el mismo cuerpo `{ challengeId, channel, ttlSeconds, message }` y latencia acotada, sin revelar si el número ya existía.
- **Límites de tasa por capas (Redis en `umi-api`):**
  - Máximo 3 retos por `(merchantId, phoneHash)` cada 15 minutos y 6 por día.
  - Máximo 10 retos por IP cada 15 minutos.
  - Bloqueo del reto al superar 5 intentos fallidos (`429` con `Retry-After`).
- **Canal de envío:** reutilizar `TwilioAdapter` (`apps/umi-api/src/shared/adapters/twilio.adapter.ts`) extendido con plantilla aprobada de autenticación WhatsApp (Meta Authentication Template) y fallback a Twilio SMS cuando el número no tenga WhatsApp o falle la entrega.

---

### 4.2 Pilar 2 — Separación de privilegios en tokens de cliente

Hoy `CustomerSessionService` firma un único JWT `CUSTOMER` (`15m`) con `{ sub, role: 'CUSTOMER', merchantId }` que abre todas las rutas de cliente (`/card`, `/card/qr`, `/passes/apple`, `/passes/google`).

Se separan dos alcances explícitos mediante el claim `scope`:

| Scope             | Duración                    | Rutas permitidas                                              | Cómo se obtiene                                                      |
| ----------------- | --------------------------- | ------------------------------------------------------------- | -------------------------------------------------------------------- |
| `wallet:download` | 10 minutos                  | `GET /api/:slug/passes/apple`, `GET /api/:slug/passes/google` | Enlace asistido por staff (`wallet_reissue_link`) o verificación OTP |
| `customer:card`   | 15 minutos (+ refresh 30 d) | `/card`, `/card/qr`, `/passes/apple`, `/passes/google`        | Únicamente tras verificación OTP completada                          |

**Beneficio:** la reemisión asistida en barra permite volver a instalar el pase en iOS/Android sin abrir el historial de movimientos ni generar sesiones de larga duración en un teléfono prestado o compartido.

---

### 4.3 Pilar 3 — Contrato canónico de errores HTTP y Error Boundaries

1. **Contrato único en `@umi/contract`:**
   - Exportar el tipo `ApiErrorEnvelope` (alineado con `AllExceptionsFilter`) y la función pura `extractApiError(payload: unknown, fallback: string): string`.
   - En `apps/umi-cash/src/lib/backend-proxy.ts`, conservar el sobre completo (`error`, `statusCode`, `requestId`) y añadir un campo explícito `errorMessage: string` o normalizar de forma consistente; **aun así, toda pantalla React debe usar `extractApiError()`** como defensa en profundidad para no depender de ningún proxy intermedio.
2. **Error Boundaries de Next.js en `apps/umi-cash`:**
   - Añadir `apps/umi-cash/src/app/[slug]/error.tsx` y `apps/umi-cash/src/app/global-error.tsx`.
   - Mostrar una pantalla amigable en español con botón "Reintentar", enlace de regreso a `/${slug}` y código de soporte (`correlationId` si existe), en lugar de la pantalla genérica en inglés de Next.js.
   - Enviar telemetría anónima y acotada (sin PII, sin teléfono, sin tokens) con ruta, mensaje truncado, `userAgent` simplificado y build SHA hacia un endpoint con rate-limit en `umi-api`.
3. **Pruebas de contrato de error obligatorias en CI:**
   - Añadir prueba HTTP montada en `apps/umi-api/src/modules/cash/` que valide la forma exacta de `400`, `401`, `403`, `404`, `409`, `429` y `500`.
   - Añadir regla de verificación en `apps/umi-cash` que impida asignar `data.error` sin pasar por `extractApiError`.

---

### 4.4 Pilar 4 — Resiliencia en navegadores móviles (Android, iOS y WebViews)

1. **Almacenamiento seguro con respaldo en memoria:**
   - Centralizar todo acceso a `localStorage` en `apps/umi-cash/src/lib/client-safety.ts` (`safeStorageGet/Set/Remove`) con respaldo en un `Map` en memoria durante la vida de la pestaña. Así, si Brave Shields o Safari privado bloquean `localStorage`, el flujo de registro → descarga de Wallet sigue funcionando sin excepciones.
2. **Experiencia móvil sin `window.alert()` ni bloqueos en WebViews:**
   - Reemplazar `alert(...)` en `WalletAddButtons` y `WalletButtons` por un banner de error inline accesible (muchos WebViews de Instagram/WhatsApp/Android silencian `alert()`).
   - **Detección de WebViews en iOS:** iOS WKWebView (Instagram, WhatsApp, Facebook) no abre `.pkpass` correctamente mediante `<a download>`. Mostrar un aviso claro "Abre este enlace en Safari para agregar tu tarjeta a Apple Wallet" con botón para copiar el enlace.
   - **Google Wallet en Android:** manejar `try/catch` explícito en `handleGoogle()`, validar respuesta JSON con `.catch(() => ({}))`, y abrir `saveUrl` asegurando compatibilidad con Brave/Chrome Android (sin perder el estado si el usuario vuelve atrás).
3. **Matriz E2E automatizada con Playwright (en CI de `umi-cash`):**
   - Perfil iOS Safari (registro nuevo, cliente existente, descarga `.pkpass`).
   - Perfil Android Chrome/Brave (registro nuevo, cliente existente, redirección `pay.google.com`).
   - Perfil con `localStorage` lanzando `SecurityError` en `/elgranribera`, `/register` y `/card`.
   - Perfil recibiendo sobres de `AllExceptionsFilter` (`400`, `409`, `429`, `500`) en `/register` verificando 0 errores de consola y 0 pantallas de crash.

---

## 5. Plan de transición seguro (`dev` → `staging` → `main` y migración a Cloudflare)

### Regla de no-regresión inmediata

Antes de promover `dev` (que contiene `65d99e44`) a `staging` o `main`, `umi-api` debe soportar un modo configurable explícito por entorno:

```text
CASH_PUBLIC_REGISTRATION_MODE = legacy_reissue | otp_required
```

- Mientras el transporte OTP WhatsApp/SMS no esté certificado en `staging`, producción mantiene `legacy_reissue` (comportamiento del hotfix #336) con rate-limit estricto por teléfono e IP.
- Al activar `otp_required` en `staging` y validar la matriz completa iOS + Android, se cambia a `otp_required` en producción sin necesidad de un deploy de código de emergencia; el rollback es cambiar una sola variable de entorno.

### Fases de ejecución

| Fase                                            | Alcance                                                                                  | Entregables y verificación                                                                                                                                                     | Rollback                                                              |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| **Fase 0 (Inmediata)**                          | Portar defensas del hotfix #336 a `dev`                                                  | `client-safety.ts`, `useAuth` con `ready`, `catch` en Apple/Google Wallet y `CASH_PUBLIC_REGISTRATION_MODE` en `dev`.                                                          | Revertir PR en `dev`.                                                 |
| **Fase 1 (Contrato y observabilidad)**          | `@umi/contract` + Error Boundaries + Playwright móvil                                    | `extractApiError` compartido, `app/[slug]/error.tsx`, `global-error.tsx`, suite Playwright con 4 perfiles móviles en CI.                                                       | Revertir PR; sin cambios de esquema.                                  |
| **Fase 2 (Reemisión asistida en barra)**        | `runtime.wallet_reissue_link` + scope `wallet:download` + UI en Dashboard/POS            | Migración aditiva idempotente, endpoint staff con permiso `loyalty.wallet.reissue`, ruta pública `/{slug}/wallet/{token}`, auditoría en `merchant.audit_event`.                | Deshabilitar botón en UI; tabla aditiva sin impacto en rutas previas. |
| **Fase 3 (Autoservicio OTP WhatsApp/SMS)**      | `runtime.customer_verification_challenge` + Twilio Auth Template + UI paso 2             | Flujo `challenge` → `verify` con anti-enumeración, rate-limit Redis y métricas en staging y prod; activación progresiva por variable de entorno.                               | Cambiar `CASH_PUBLIC_REGISTRATION_MODE=legacy_reissue`.               |
| **Fase 4 (Cutover Cloudflare + retiro legacy)** | Migrar `cash.umiconsulting.co` de Vercel a Cloudflare Workers y retirar `legacy_reissue` | Validación en staging + canary DNS, verificación de `backend-proxy.ts` y `passes/apple/v1/*`, eliminación del código `legacy_reissue` tras 14 días estables en `otp_required`. | Reapuntar CNAME de `cash.umiconsulting.co` a Vercel si falla cutover. |

---

## 6. Observabilidad y criterios de aceptación

### Métricas operativas mínimas

- `cash_register_challenge_total{merchant,channel,outcome}`
- `cash_register_verify_total{merchant,outcome}` (`ok`, `invalid_code`, `expired`, `rate_limited`)
- `cash_wallet_pass_issue_total{merchant,platform,channel,status}` (`apple`/`google`, `otp`/`staff_assisted`/`legacy`)
- `cash_client_error_boundary_total{route,browser_family}` (sin PII)

### Criterios para cerrar el ciclo completo

1. Cero ocurrencias de `Minified React error #31` o `SecurityError` en clientes móviles (iOS Safari, Android Brave/Chrome, WebViews) bajo pruebas Playwright con almacenamiento bloqueado y respuestas `4xx`/`5xx`.
2. Un cliente existente puede recuperar su Apple Wallet o Google Wallet en menos de 30 segundos vía OTP WhatsApp/SMS o mediante enlace asistido emitido en caja.
3. Ninguna petición no autenticada obtiene un JWT `customer:card` solo ingresando un teléfono ajeno una vez activada la Fase 3.
4. La promoción `dev` → `staging` → `main` conserva paridad verificada sin romper el flujo de emisión de pases.
