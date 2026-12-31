# Runbook: migración DNS de `umiconsulting.co` de Squarespace a Cloudflare

Estado: guía operativa lista para ejecutar. No se ha ejecutado desde este commit.
Fecha: 2026-12-30.
Dominio: `umiconsulting.co` (sitio canónico: `https://www.umiconsulting.co`).
Cuenta Cloudflare: `8aef562d6d0c51b70f1b83fa1d2912a4`.
Proyecto Cloudflare Pages de landing: `umi-landing`.

Este runbook traslada el DNS autoritativo de `umiconsulting.co` desde Squarespace hacia Cloudflare y luego transfiere el registro `.co` por EPP a Cloudflare Registrar. El objetivo principal es preservar el correo corporativo (`hola@umiconsulting.co`) y todos los subdominios activos sin caída.

## Reglas de seguridad

- No canceles Squarespace hasta completar la ventana de rollback de 7 días y confirmar la transferencia EPP.
- No actives el proxy (nube naranja) en registros de correo ni en subdominios no validados detrás de Cloudflare.
- Guarda el snapshot DNS original fuera del repositorio si contiene tokens sensibles de verificación.
- Ejecuta el cambio en horario de bajo tráfico y con acceso simultáneo a Squarespace, Cloudflare y al buzón de correo corporativo.

## Inventario conocido en el repositorio

Verifica los valores IP/CNAME reales contra el panel de Squarespace antes de modificar nada.

| Host                           | Uso conocido                                                                    | Estado inicial recomendado en Cloudflare                                 |
| ------------------------------ | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `umiconsulting.co` (apex)      | Redirige `301` hacia `www.umiconsulting.co`                                     | Proxied (nube naranja), obligatorio para Single Redirect Rule            |
| `www.umiconsulting.co`         | Landing en Cloudflare Pages (`umi-landing`)                                     | CNAME al target de Pages; confirmar estado Proxy/SSL antes de cambiar NS |
| `api.umiconsulting.co`         | API de producción                                                               | DNS only (nube gris) hasta validar TLS y proxy por separado              |
| `api-staging.umiconsulting.co` | API de staging                                                                  | DNS only (nube gris) hasta validar TLS y proxy por separado              |
| `cash.umiconsulting.co`        | Umi Cash producción (Vercel según `docs/deployment/cash-cloudflare-staging.md`) | DNS only (nube gris) mientras Vercel siga sirviendo producción           |

## 1. Snapshot y exportación completa de la zona DNS en Squarespace

1. Inicia sesión en Squarespace → **Domains** → `umiconsulting.co` → **DNS** → **DNS Settings**.
2. Toma captura de pantalla completa y exporta o copia cada registro existente:
   - `NS` actuales de Squarespace (obligatorios para rollback).
   - `A` y `AAAA` (apex y subdominios).
   - `CNAME` (`www`, verificación de proveedor de correo, DKIM, Vercel, Pages, etc.).
   - `MX` (hostname exacto, prioridad y TTL de cada entrada).
   - `TXT` (SPF `v=spf1 ...`, DMARC `_dmarc`, DKIM `<selector>._domainkey`, verificaciones de Google/Microsoft/Meta/otros).
   - `SRV`, `CAA` y cualquier otro registro personalizado.
3. Revisa **Domain Settings** → **DNSSEC**. Anota si está activo. Si está activo, desactívalo en Squarespace antes de cambiar los NS y espera a que el DS desaparezca del TLD `.co`.
4. Guarda un respaldo local por CLI antes de tocar nada:

```bash
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="dns-snapshot-umiconsulting-${STAMP}.txt"

{
  echo "=== NS ==="
  dig +nocmd +noall +answer NS umiconsulting.co
  echo "=== DS (DNSSEC) ==="
  dig +nocmd +noall +answer DS umiconsulting.co
  echo "=== A / AAAA apex ==="
  dig +nocmd +noall +answer A umiconsulting.co
  dig +nocmd +noall +answer AAAA umiconsulting.co
  echo "=== www ==="
  dig +nocmd +noall +answer ANY www.umiconsulting.co
  echo "=== api / api-staging / cash ==="
  dig +nocmd +noall +answer api.umiconsulting.co
  dig +nocmd +noall +answer api-staging.umiconsulting.co
  dig +nocmd +noall +answer cash.umiconsulting.co
  echo "=== MX ==="
  dig +nocmd +noall +answer MX umiconsulting.co
  echo "=== TXT (SPF / verificaciones) ==="
  dig +nocmd +noall +answer TXT umiconsulting.co
  echo "=== DMARC ==="
  dig +nocmd +noall +answer TXT _dmarc.umiconsulting.co
} > "$OUT"

cat "$OUT"
```

5. Para cada selector DKIM detectado en Squarespace, añade al respaldo:

```bash
dig +nocmd +noall +answer TXT <selector>._domainkey.umiconsulting.co >> "$OUT"
```

6. Baja el TTL en Squarespace a `300` s (5 min) si la interfaz lo permite, al menos 1–2 horas antes del cambio de NS (opcional pero acelera el corte y el rollback).

## 2. Importación y verificación en Cloudflare DNS

1. En Cloudflare Dashboard (cuenta `8aef562d6d0c51b70f1b83fa1d2912a4`), pulsa **Add a domain** → `umiconsulting.co` → plan **Free** (o el plan vigente).
2. Revisa el escaneo automático de Cloudflare. **No confíes en él a ciegas**: el escaneo suele omitir selectores DKIM, subdominios poco consultados y registros `TXT` personalizados.
3. Compara línea por línea contra el snapshot de Squarespace y agrega o corrige cada registro faltante:
   - Todos los `MX`: misma prioridad, mismo destino y **sin proxy**.
   - Todos los `TXT`: verifica comillas y que no falte ningún token ni carácter.
     - Exactamente **un** registro SPF (`v=spf1 ...`) en el apex.
     - Exactamente **un** registro DMARC (`_dmarc.umiconsulting.co`).
     - Todos los `<selector>._domainkey` (TXT o CNAME) tal cual estaban en Squarespace.
   - `umiconsulting.co` (apex): si no hay origen propio porque el apex solo redirige, configura `A` `192.0.2.1` o `AAAA` `100::` **Proxied** (nube naranja) para activar la Single Redirect Rule. Si usas el dominio raíz directo en Pages, sigue el binding exacto de Cloudflare Pages.
   - `www`: confirma el target real de Pages (`umi-landing.pages.dev` o el asignado en el panel de Pages).
   - `api`, `api-staging` y `cash`: déjalos en **DNS only** (nube gris) durante el cambio de NS.
4. No pulses **Continue** hasta comprobar que la cantidad y el contenido de los registros `MX`, `TXT`, `SPF`, `DKIM`, `DMARC`, `CNAME`, `A` y `AAAA` coinciden al 100% con el snapshot.
5. Anota los dos nameservers asignados por Cloudflare (ejemplo: `<ns1>.ns.cloudflare.com` y `<ns2>.ns.cloudflare.com`).

## 3. Cambio de nameservers y verificación de propagación

1. Verifica que Cloudflare ya tiene la zona completa cargada y que DNSSEC en Squarespace esté desactivado (`dig DS umiconsulting.co` vacío).
2. En Squarespace → **Domains** → `umiconsulting.co` → **DNS** → **Nameservers** → selecciona **Use custom nameservers**.
3. Reemplaza los nameservers de Squarespace únicamente por los dos nameservers asignados por Cloudflare y guarda.
4. En Cloudflare, pulsa **Check nameservers now**.
5. Espera a que el estado de la zona pase de **Pending Nameserver Update** a **Active** (normalmente 15 min a 4 h; máximo típico 24–48 h).
6. Monitorea propagación con:

```bash
dig +short NS umiconsulting.co @1.1.1.1
dig +short NS umiconsulting.co @8.8.8.8
dig +short NS umiconsulting.co @9.9.9.9
```

7. Consulta directamente los NS de Cloudflare antes de dar por buena la zona:

```bash
dig +short MX umiconsulting.co @<ns1>.ns.cloudflare.com
dig +short TXT umiconsulting.co @<ns1>.ns.cloudflare.com
dig +short TXT _dmarc.umiconsulting.co @<ns1>.ns.cloudflare.com
```

8. Envía un correo de prueba entrante y uno saliente con `hola@umiconsulting.co` y revisa en los headers recibidos que `SPF=pass`, `DKIM=pass` y `DMARC=pass`.

## 4. Redirección 301, SSL/TLS, Always Use HTTPS y HSTS

Configura estos ajustes en Cloudflare solo cuando la zona ya esté **Active**:

### 4.1 Single Redirect Rule (apex → `www`)

Ve a **Rules** → **Overview** → **Create rule** → **Redirect Rule** (Single Redirect):

- **Rule name**: `Redirect apex to www`
- **If incoming requests match**: **Wildcard pattern**
  - **Request URL**: `https://umiconsulting.co/*`
- **Then**: **Static/Dynamic** (target con wildcard):
  - **Target URL**: `https://www.umiconsulting.co/${1}` (equivale a `https://umiconsulting.co/* -> https://www.umiconsulting.co/$1`)
  - **Status code**: `301`
  - **Preserve query string**: **activado**

Equivalente con **Custom filter expression** (si usas el modo de expresión):

- **Expression**: `(http.host eq "umiconsulting.co")`
- **Type**: `Dynamic`
- **Expression**: `concat("https://www.umiconsulting.co", http.request.uri.path)`
- **Status code**: `301`
- **Preserve query string**: **activado**

Requisito: el registro del apex `umiconsulting.co` debe estar en **Proxied** (nube naranja).

### 4.2 SSL/TLS y HTTPS

1. **SSL/TLS** → **Overview** → selecciona **Full (strict)**.
   - Antes de dejarlo en `Full (strict)`, confirma que cada host con **nube naranja** tiene certificado válido en su origen (Cloudflare Pages lo gestiona automáticamente).
2. **SSL/TLS** → **Edge Certificates**:
   - Activa **Always Use HTTPS**.
   - Verifica **Minimum TLS Version**: `TLS 1.2`.
   - Verifica **Automatic HTTPS Rewrites**: activado.
3. **HTTP Strict Transport Security (HSTS)** en **Edge Certificates** → **Enable HSTS**:
   - Fase inicial (primeras 48 h): `max-age = 1 hour` o `1 day`, **Include subdomains = OFF**, **Preload = OFF**, **No-Sniff = ON**.
   - Tras 7 días estables sin errores TLS en ningún subdominio: subir `max-age` a `6 months` (15552000 s) o `12 months` (31536000 s). Activa `Include subdomains` solo después de confirmar que ningún subdominio usa HTTP plano. No actives `Preload` hasta confirmar de forma permanente.

## 5. Transferencia EPP del dominio `.co` a Cloudflare Registrar (después de 48 h)

Inicia este paso **solo** cuando hayan pasado al menos 48 horas con la zona **Active**, correo validado (`SPF`/`DKIM`/`DMARC` en `pass`), landing y `/api/contact` operando bien, y sin incidencias abiertas.

1. Confirma en Squarespace que el dominio no tenga bloqueo de transferencia de 60 días (ICANN) ni renovación fallida.
2. Verifica en Cloudflare Registrar que el TLD `.co` está habilitado para transferencia y revisa el costo de renovación anual (Cloudflare cobra precio de costo y suma 1 año al vencimiento actual).
3. En Squarespace → **Domains** → `umiconsulting.co`:
   - Desactiva **Domain Lock** (debe quedar **Unlocked**).
   - Solicita **Send transfer code / Get authorization code (EPP)**.
   - Confirma que DNSSEC sigue desactivado antes de transferir.
4. En Cloudflare Dashboard → **Domain Registration** → **Transfer Domains**:
   - Selecciona `umiconsulting.co`.
   - Ingresa el código EPP exacto.
   - Verifica los datos de contacto registrant y completa la compra.
5. Aprueba el correo de confirmación de transferencia si Squarespace envía una notificación de liberación acelerada.
6. Monitorea el estado en Cloudflare Registrar hasta que pase a **Active** (puede tardar desde minutos hasta 5–7 días según la respuesta del registrador saliente).
7. Una vez completada la transferencia:
   - Verifica **Auto-renew = ON** y **Registrar Lock = ON** en Cloudflare.
   - Activa DNSSEC en Cloudflare solo después de confirmar que la transferencia terminó sin incidencias.

## 6. Comandos de verificación (`dig` y `curl`)

Ejecuta estos comandos después del paso 3 y repítelos después de los pasos 4 y 5:

```bash
# 1. Nameservers autoritativos
dig +short NS umiconsulting.co @1.1.1.1
dig +short NS umiconsulting.co @8.8.8.8

# 2. Correo: MX, SPF, DMARC y DKIM (sustituye <selector>)
dig +short MX umiconsulting.co @1.1.1.1
dig +short TXT umiconsulting.co @1.1.1.1
dig +short TXT _dmarc.umiconsulting.co @1.1.1.1
dig +short TXT <selector>._domainkey.umiconsulting.co @1.1.1.1

# 3. Subdominios críticos
dig +short www.umiconsulting.co @1.1.1.1
dig +short api.umiconsulting.co @1.1.1.1
dig +short api-staging.umiconsulting.co @1.1.1.1
dig +short cash.umiconsulting.co @1.1.1.1

# 4. Redirect 301 del apex (debe devolver 301 y Location con path + query)
curl -sS -I "https://umiconsulting.co/aviso-de-privacidad?utm_source=check" \
  | grep -iE '^(HTTP/|location:|strict-transport-security:)'

# 5. Always Use HTTPS en apex y www (debe redirigir http:// -> https://)
curl -sS -I "http://umiconsulting.co/" | grep -iE '^(HTTP/|location:)'
curl -sS -I "http://www.umiconsulting.co/" | grep -iE '^(HTTP/|location:)'

# 6. Landing canónica y cabecera HSTS
curl -sS -I "https://www.umiconsulting.co/" \
  | grep -iE '^(HTTP/|strict-transport-security:|server:|cf-ray:)'

# 7. Salud de API y disponibilidad de Cash
curl -sS -w "\nHTTP %{http_code}\n" "https://api.umiconsulting.co/health"
curl -sS -I "https://cash.umiconsulting.co/umi/login" | grep -iE '^(HTTP/|server:)'

# 8. Prueba controlada de /api/contact en Pages Function
# Debe responder JSON (no HTML 404/405 de estático). Usa payload inválido vacío para no crear lead real.
curl -sS -i -X POST "https://www.umiconsulting.co/api/contact" \
  -H "Content-Type: application/json" \
  -d '{}'
```

Criterios de éxito:

- `dig NS` devuelve únicamente los dos NS de Cloudflare en `1.1.1.1` y `8.8.8.8`.
- `MX`, `SPF`, `DMARC` y `DKIM` coinciden exactamente con el snapshot original.
- `https://umiconsulting.co/aviso-de-privacidad?utm_source=check` devuelve `301` con `Location: https://www.umiconsulting.co/aviso-de-privacidad?utm_source=check`.
- `https://www.umiconsulting.co/` devuelve `200` con cabecera `strict-transport-security` cuando HSTS esté activo.
- `POST https://www.umiconsulting.co/api/contact` responde `400`/`422` JSON desde la API (o `503` si falta `API_ORIGIN`, nunca `404`/`405` estático de Pages).
- `api.umiconsulting.co/health` devuelve `200`.
- `cash.umiconsulting.co/umi/login` devuelve `200`.

## 7. Plan de rollback (ventana de 7 días)

### Disparadores de rollback

Ejecuta rollback si ocurre cualquiera de estos casos y no se corrige en 15 minutos:

- Falla la recepción o entrega de correo de `hola@umiconsulting.co`, o falla `SPF`/`DKIM`/`DMARC`.
- `www.umiconsulting.co`, `api.umiconsulting.co` o `cash.umiconsulting.co` devuelven errores TLS, `525`/`526`, `5xx` sostenidos o bucles de redirección.
- El redirect del apex pierde paths o query strings, o apunta a un destino incorrecto.
- `/api/contact` falla de forma atribuible al cambio DNS/TLS.

### Procedimiento de rollback rápido

1. **Primero intenta corrección local en Cloudflare** (más rápido que revertir NS):
   - Si falla un subdominio proxied: pásalo de **Proxied** (nube naranja) a **DNS only** (nube gris).
   - Si falla un registro `MX`, `TXT`, `SPF`, `DKIM` o `DMARC`: restáuralo exactamente desde `dns-snapshot-umiconsulting-*.txt`.
   - Si falla TLS con origen: cambia temporalmente la regla/HSTS o verifica que el origen presente certificado válido; no bajes a `Flexible` salvo emergencia puntual documentada.
2. **Rollback completo de DNS a Squarespace** (si el problema persiste):
   - Mientras no haya terminado la transferencia EPP, Squarespace sigue siendo el registrador y conserva la zona DNS anterior.
   - Entra a Squarespace → **Domains** → `umiconsulting.co` → **DNS** → **Nameservers**.
   - Cambia a **Use Squarespace nameservers** (o introduce manualmente los NS originales guardados en el paso 1).
   - Si HSTS ya había sido activado con `max-age` corto, los navegadores respetarán la expiración corta; por eso **no** se activa `Preload` ni `max-age` largo durante los primeros 7 días.
   - Confirma reversión con:

```bash
dig +short NS umiconsulting.co @1.1.1.1
dig +short MX umiconsulting.co @1.1.1.1
curl -sS -I "https://www.umiconsulting.co/" | grep -iE '^(HTTP/|location:|server:)'
```

- Si ya iniciaste la transferencia EPP y necesitas abortarla antes de que finalice, cancélala desde Squarespace o Cloudflare Registrar antes de la aprobación final.

3. **Si la transferencia EPP ya finalizó**:
   - No es necesario volver a transferir de inmediato para revertir DNS; el problema suele resolverse corrigiendo los registros dentro de Cloudflare DNS o restaurando el snapshot completo desde `dns-snapshot-umiconsulting-*.txt`.

### Checklist de cierre (día 7)

- [ ] 7 días sin incidencias de correo (`SPF`/`DKIM`/`DMARC` en `pass`).
- [ ] `www`, `api`, `api-staging` y `cash` respondiendo con certificados válidos.
- [ ] Redirect `301` del apex confirmado con path y query string.
- [ ] `POST /api/contact` verificado en producción desde el formulario real.
- [ ] HSTS endurecido a `max-age` largo si todos los checks TLS pasaron.
- [ ] Transferencia EPP `.co` completada (o fecha acordada tras las 48 h), con `Auto-renew` y `Registrar Lock` activos.
- [ ] Snapshot original archivado de forma segura y plan de baja de DNS en Squarespace aprobado por Juan.
