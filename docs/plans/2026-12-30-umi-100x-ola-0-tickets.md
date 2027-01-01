# Umi 100x — Backlog de Ejecución y Tickets de Ola 0

> **Estado de sincronización con Plane:** `PENDING` — `PLANE_API_KEY` no está configurada en el entorno local. Según [issue-tracker.md](../agents/issue-tracker.md), este archivo actúa como especificación local lista para importarse a Plane cuando exista acceso autenticado.
>
> **Destino en Plane:**
>
> - **Instancia:** `https://plane.umiconsulting.co`
> - **Workspace:** `umi`
> - **Proyecto:** `UMI`
> - **Plan rector:** [2026-12-30-umi-100x-architecture-plan.md](../architecture/2026-12-30-umi-100x-architecture-plan.md) (_v2.1 · Organismo Unificado_)

---

## 1. Objetivo y Reglas de Ola 0

**Objetivo:** Blindar la cápsula viva de **Umi Cash** (`kalalacafe`, `elgranribera`, 1,108 pases activos / 1,126 filas), salir de **Supabase** y **Vercel**, endurecer el VPS único `srv1774344`, confinar a **Hermes**, adelgazar **Plane CE**, activar observabilidad propia a `$0/mes` y superar una compuerta obligatoria de **72 horas sin errores** antes de iniciar Ola 1.

**Límites no negociables:**

- Prohibido ejecutar `git merge origin/dev` ciego sobre `main`.
- Prohibido ejecutar `060_drop_retired_schemas.sql` antes de confirmar `0` consultas Prisma en `apps/umi-cash`.
- Prohibido devolver `301`/`302` en `/api/{handle}/passes/apple/*` (iOS `passd` elimina `Authorization: ApplePass`).
- Prohibido borrar producto en pausa (`hospitality/`, `apps/umi-pos`, `apps/umi-dashboard`).
- Ningún ticket autoriza push, PR, merge ni deploy sin aprobación explícita de Juan.

---

## 2. Grafo de Dependencias (DAG)

```mermaid
flowchart TD
  O01["OLA0-01 [P0]\nSecretos MFA + Limpieza /home/juan"] --> O02["OLA0-02 [P0]\nHigiene VPS + Ansible + Zero-Ports"]
  O02 --> O03["OLA0-03 [P0]\nConfinar Hermes + Plane Slimmed"]
  O02 --> O07["OLA0-07 [P0]\nPG 17 Docker + PgBouncer + Valkey 8"]
  O07 --> O08["OLA0-08 [P0]\npgBackRest R2+B2 WORM + Restic + Drill"]
  O04["OLA0-04 [P0]\nDesactivar 4 Minas P0"] --> O05["OLA0-05 [P0]\n33 PNGs R2 + Edge Worker PassKit"]
  O04 --> O06["OLA0-06 [P0]\numi-cash Next Standalone en VPS"]
  O05 --> O06
  O06 --> O09["OLA0-09 [P0]\nEnsayo + Cutover Supabase a VPS"]
  O08 --> O09
  O07 --> O10["OLA0-10 [P1]\nBlue-Green Caddy + umi-obs + 6 Fixes"]
  O09 --> O12["OLA0-12 [P0]\nCompuerta 72h Go/No-Go"]
  O10 --> O12
  O03 --> O12
  O11["OLA0-11 [P1]\nFix Landing + Migrar .co a Cloudflare"] --> O12
```

---

## 3. Tabla Resumen de Tickets (`OLA0-01`..`OLA0-12`)

| ID        | Título                                                                               | Prioridad | Estado                       | Dependencias                               | Fecha última verificación |
| --------- | ------------------------------------------------------------------------------------ | :-------: | ---------------------------- | ------------------------------------------ | :-----------------------: |
| `OLA0-01` | Secretos a gestor MFA y purga de dumps/secretos sueltos en `srv1774344`              |    P0     | `Blocked on Decision`        | Ninguna                                    |        2026-12-30         |
| `OLA0-02` | Higiene VPS Day-0 y Ansible IaC base (slices, UFW, `wg0`, `cloudflared`)             |    P0     | `Pending Plane Sync / Ready` | `OLA0-01`                                  |        2026-12-30         |
| `OLA0-03` | Confinamiento de `Hermes` sin `sudo`/`docker` y adelgazamiento de `Plane CE`         |    P0     | `Pending Plane Sync / Ready` | `OLA0-02`                                  |        2026-12-30         |
| `OLA0-04` | Desactivación en orden estricto de las 4 Minas P0 (`origin/main` vs `origin/dev`)    |    P0     | `Pending Plane Sync / Ready` | Ninguna                                    |        2026-12-30         |
| `OLA0-05` | Migración de 33 PNGs a R2 y Edge Worker PassKit (45 LOC) en `cash.umiconsulting.co`  |    P0     | `Pending Plane Sync / Ready` | `OLA0-04`                                  |        2026-12-30         |
| `OLA0-06` | Salida de Vercel para `apps/umi-cash` (`output: 'standalone'` en VPS)                |    P0     | `Pending Plane Sync / Ready` | `OLA0-04`, `OLA0-05`                       |        2026-12-30         |
| `OLA0-07` | Despliegue `/srv/umi/prod-data/`: PG 17 Docker + PgBouncer Dual-UDS + Valkey 8 split |    P0     | `Pending Plane Sync / Ready` | `OLA0-02`                                  |        2026-12-30         |
| `OLA0-08` | Respaldos PITR `pgBackRest` Multi-Repo (R2+B2 WORM) + `Restic` + Restore Drill       |    P0     | `Blocked on Decision`        | `OLA0-07`                                  |        2026-12-30         |
| `OLA0-09` | Ensayo 24h antes, respaldo `age` 207 tablas y cutover Supabase → VPS (03:00 AM)      |    P0     | `Pending Plane Sync / Ready` | `OLA0-06`, `OLA0-08`                       |        2026-12-30         |
| `OLA0-10` | Caddy Admin API Blue-Green 0s + `umi-obs.slice` + 6 fixes de observabilidad          |    P1     | `Pending Plane Sync / Ready` | `OLA0-07`                                  |        2026-12-30         |
| `OLA0-11` | Fix inmediato `apps/umi-landing-page` y migración de `umiconsulting.co` a Cloudflare |    P1     | `Pending Plane Sync / Ready` | Ninguna                                    |        2026-12-30         |
| `OLA0-12` | Compuerta obligatoria Go/No-Go **72 horas en vivo** y baja de proveedores legados    |    P0     | `Pending Plane Sync / Ready` | `OLA0-03`, `OLA0-09`, `OLA0-10`, `OLA0-11` |        2026-12-30         |

---

## 4. Fichas Detalladas de Tickets

### `OLA0-01` — Secretos a gestor MFA y purga de dumps/secretos sueltos en `srv1774344`

- **Prioridad:** P0
- **Owner:** Juan + Ingeniería
- **Estado:** `Blocked on Decision` _(última verificación: 2026-12-30)_
- **Dependencias:** Ninguna
- **Alcance / Archivos / Hosts:**
  - Google Docs / OneDrive (origen de contraseñas a retirar).
  - Host `srv1774344`: `/home/juan/*.dump`, `.cloudflare-token`, `.umi-prod-db-env`, `.umi-qa-db-env`, `.umi-wallet-block`, `.umi-secrets-archive/`, `pin-backup-admin-onca.txt`, cuenta `/home/daniel`.
  - Cuentas externas: Cloudflare R2, Backblaze B2, GCP Cloud KMS (1 Root KEK `$0.09/m`).
- **Criterios de Aceptación:**
  - 100% de credenciales operativas y passphrases (`pgBackRest`, `.p12`, Wallet, Cloudflare) residen en el gestor cifrado con MFA obligatorio.
  - 0 documentos con contraseñas en texto plano en Google Docs / OneDrive.
  - 0 archivos `.dump` sin cifrar ni tokens sueltos en `/home/juan/`.
  - Cuenta `/home/daniel` eliminada tras auditar procesos y llaves SSH.
  - Llaves `ed25519` individuales generadas y registradas para los 4 desarrolladores.
- **Comando / Evidencia de Verificación:**
  - `ssh juan@2.24.204.15 'ls -la /home/juan/*.dump /home/juan/.umi-* /home/juan/.cloudflare-token /home/daniel 2>&1'` devuelve `No such file or directory`.
  - Inventario de llaves verificadas en el gestor MFA (sin copiar valores en logs ni tickets).
- **Rollback:**
  - Mantener copia cifrada `age` temporal de dumps necesarios fuera del servidor antes del borrado; las llaves revocadas se reemplazan con nueva rotación, nunca restaurando archivos en texto plano.
- **Decisiones reservadas a Juan:**
  - Elegir gestor de contraseñas con MFA (`Bitwarden` vs `1Password`).
  - Confirmar alta de cuenta `Backblaze B2` (free tier 10 GB) y proyecto `GCP Cloud KMS` (1 Root KEK, sin Persona Moral requerida).

---

### `OLA0-02` — Higiene VPS Day-0 y Ansible IaC base (`slices`, UFW, `wg0`, `cloudflared`)

- **Prioridad:** P0
- **Owner:** Ingeniería Infra
- **Estado:** `Pending Plane Sync / Ready` _(última verificación: 2026-12-30)_
- **Dependencias:** `OLA0-01`
- **Alcance / Archivos / Hosts:**
  - Nuevos archivos en repo: `deploy/ansible/`, `/etc/docker/daemon.json`, `/etc/systemd/system/umi-*.slice`, `/etc/ssh/sshd_config`, `/etc/ufw/after.rules` (`DOCKER-USER`).
  - Host `srv1774344`: stack zombi `umi-menu-hc-preview`, ~48 GB de imágenes Docker muertas, directorio raíz `/srv/umi/{edge,prod-data,prod-app,staging,obs}`.
- **Criterios de Aceptación:**
  - Stack `umi-menu-hc-preview` (5 contenedores) eliminado y ~48 GB de imágenes muertas purgadas (timer semanal de prune `until=168h` activo).
  - `/etc/docker/daemon.json` configurado con `log-driver: local` (`20m`×`3`, `compress: true`), `live-restore: true`, `icc: false` y `default-address-pools`.
  - 5 slices `systemd` cgroups v2 creados (`umi-prod-data` 8G `-900`, `umi-prod-app` 6G `-500`, `umi-staging` 4G `+300`, `umi-plane` 3.5G `+500`, `umi-obs` 2G `+400`).
  - `sshd` ligado a `ListenAddress 10.66.66.1` (`wg0`), `PermitRootLogin no`, `PasswordAuthentication no`.
  - UFW `default deny incoming` + reglas `DOCKER-USER` + CrowdSec Community + `cloudflared` (×2) enrutando a Caddy interno `127.0.0.1:8080`.
  - 0 puertos TCP públicos abiertos (`22`, `80`, `443` cerrados); solo `51820/udp` para WireGuard.
- **Comando / Evidencia de Verificación:**
  - `ansible-playbook deploy/ansible/site.yml --check` sin drift tras aplicar.
  - `ufw status verbose`, `ss -tulpn`, `docker info --format '{{.LiveRestoreEnabled}} {{.LoggingDriver}}'`, `systemd-cgtop` y escaneo externo confirmando `22/80/443` filtrados.
- **Rollback:**
  - Mantener abierta una sesión SSH de respaldo durante el switch a `wg0`; script de emergencia vía consola KVM de Hostinger para restaurar `sshd_config.bak` y abrir `443/tcp` directo en Caddy en `<5 min`.

---

### `OLA0-03` — Confinamiento de `Hermes` sin `sudo`/`docker` y adelgazamiento de `Plane CE`

- **Prioridad:** P0
- **Owner:** Ingeniería Infra / Seguridad
- **Estado:** `Pending Plane Sync / Ready` _(última verificación: 2026-12-30)_
- **Dependencias:** `OLA0-02`
- **Alcance / Archivos / Hosts:**
  - Host `srv1774344`: nuevo usuario Linux `hermes` (`/home/hermes/`), `/srv/umi/prod-*` (`chmod 700`), `/opt/plane/docker-compose.override.yml`, `hermes.service` (`MemoryMax=1.5G`, `CPUQuota=100%`).
- **Criterios de Aceptación:**
  - `hermes` no pertenece a `sudo` ni a `docker`; obtiene `EACCES` al intentar leer `/srv/umi/prod-data`, `/srv/umi/prod-app` o respaldos.
  - `hermes` opera solo con API key de `Plane` acotada, token de solo lectura a observabilidad y PAT de GitHub limitado a ramas `agent/*` (sin push a `main`).
  - Contenedor `plane-space-1` (origen de `FailingStreak: 200,408`) desactivado; `PYTHONMALLOC=malloc` y Celery `--concurrency=1` aplicados; consumo de `Plane` reducido de `~4.5 GiB` a `~2.0 GiB` dentro de `umi-plane.slice`.
  - Acceso a `Plane` restringido a `wg0` o Cloudflare Access Free.
- **Comando / Evidencia de Verificación:**
  - `id hermes` (sin `sudo`/`docker`); `sudo -u hermes ls /srv/umi/prod-data` falla con `Permission denied`.
  - `docker stats --no-stream` muestra `Plane` total `<=2.2 GiB` y `0` contenedores `unhealthy`.
- **Rollback:**
  - Respaldo previo de `/opt/plane/docker-compose.override.yml` y `/home/juan/.hermes` antes de migrar propietario; reactivación reversible de `plane-space` con `healthcheck: { test: ["NONE"] }` si se llegara a necesitar.

---

### `OLA0-04` — Desactivación en orden estricto de las 4 Minas P0 (`origin/main` vs `origin/dev`)

- **Prioridad:** P0
- **Owner:** Ingeniería Backend / Cash
- **Estado:** `Pending Plane Sync / Ready` _(última verificación: 2026-12-30)_
- **Dependencias:** Ninguna
- **Alcance / Archivos / Hosts:**
  - Rama de estabilización nueva desde `origin/dev` (sin merge ciego a `main`).
  - 1. `client-safety.ts` (desde PR #336).
  - 2. `apps/umi-api/src/modules/cash/cash-register.service.ts` (commit `65d99e44`).
  - 3. `apps/umi-cash/src/app/[slug]/(admin)/admin/layout.tsx` (commit `badb2eb3`).
  - 4. Auditoría de 0 rutas Prisma en `apps/umi-cash/` frente a `db/migrations/060_drop_retired_schemas.sql`.
- **Criterios de Aceptación:**
  - **Orden 1 (Mina #4):** `client-safety.ts` portado y probado (0 crashes de `localStorage`/React #31 en Brave y Safari privado).
  - **Orden 2 (Mina #2):** registro público Wallet emite `accessToken`/sesión inmediata para comercios activos; verificación de correo detrás de flag `OFF`.
  - **Orden 3 (Mina #3):** admin de `umi-cash` abre directo sin requerir `?legacy=1` y sin redirigir a `dash.umiconsulting.co`.
  - **Orden 4 (Mina #1):** comprobado estáticamente y en staging que `apps/umi-cash` tiene `0` consultas Prisma (`DATABASE_URL` Prisma desactivado durante 48h con E2E Cash + Wallet verde).
- **Comando / Evidencia de Verificación:**
  - `grep -rn "prisma" apps/umi-cash/src/` sin llamadas activas en runtime.
  - Pruebas unitarias/integración de `umi-api` (`cash`) y E2E en staging (registro, escaneo, canje, admin, descarga Apple/Google Wallet) en verde.
- **Rollback:**
  - La producción actual (`origin/main`) no se altera hasta pasar staging y la compuerta `OLA0-12`. Cada mina se corrige en commit atómico reversible con `git revert`.

---

### `OLA0-05` — Migración de 33 PNGs a R2 y Edge Worker PassKit (45 LOC) en `cash.umiconsulting.co`

- **Prioridad:** P0
- **Owner:** Ingeniería Edge / Wallet
- **Estado:** `Pending Plane Sync / Ready` _(última verificación: 2026-12-30)_
- **Dependencias:** `OLA0-04`
- **Alcance / Archivos / Hosts:**
  - Nuevo archivo: `deploy/edge/passkit-worker/src/index.ts`.
  - Assets: `apps/umi-cash/public/logos/*` (33 PNGs, `<15 MB`) → bucket R2 `umi-public-assets/logos/*`.
  - Cloudflare: desactivar Bot Fight Mode y desafíos JS en `/api/*/passes/apple/*` y `/webhooks/*`.
- **Criterios de Aceptación:**
  - 33 PNGs servidos desde R2 con `Cache-Control: public, max-age=31536000, immutable` (`$0` egress).
  - `APP_QR_SECRET`, `.p12` y llaves Google SA permanecen exclusivamente en `umi-api` en el VPS.
  - `/api/{handle}/passes/apple/*` responde **HTTP 200 directo (0 redirects `301`/`302`)**, preservando `POST`/`DELETE` y `Authorization: ApplePass <token>`.
  - Prueba física en iPhone con macOS `Console.app` (`passd`): registro de dispositivo, fetch de pase (`Last-Modified`), push silencioso APNs y actualización en vivo + prueba Google Wallet.
- **Comando / Evidencia de Verificación:**
  - `curl -sS -D - -o /dev/null -H "Authorization: ApplePass <test>" https://cash.umiconsulting.co/api/kalalacafe/passes/apple/v1/passes/...` confirma `HTTP/2 200` sin cabecera `location:`.
  - Registro de captura de `Console.app` (`passd`) y actualización de pase en dispositivo físico.
- **Rollback:**
  - Revertir ruta DNS/Worker de `cash.umiconsulting.co` al origen previo en `<1 min` sin tocar los 1,108 pases firmados.

---

### `OLA0-06` — Salida de Vercel para `apps/umi-cash` (`output: 'standalone'` en VPS)

- **Prioridad:** P0
- **Owner:** Ingeniería Frontend / Infra
- **Estado:** `Pending Plane Sync / Ready` _(última verificación: 2026-12-30)_
- **Dependencias:** `OLA0-04`, `OLA0-05`
- **Alcance / Archivos / Hosts:**
  - `apps/umi-cash/next.config.mjs` (`output: 'standalone'`), Dockerfile slim Node 22 endurecido (`USER node`, `read_only: true`, `cap_drop: [ALL]`, cap `300m`).
  - `/srv/umi/prod-app/` dentro de `umi-prod-app.slice`.
  - Variable `CASH_UI_ORIGIN` del Edge Worker PassKit.
- **Criterios de Aceptación:**
  - `apps/umi-cash` corre en `srv1774344` (`~100–180 MB` RAM activa, `$0/mes`, 0 Prisma) y responde todas las rutas de cliente, tarjeta y admin baristas.
  - `CASH_UI_ORIGIN` apunta al contenedor Standalone en el VPS a través de Cloudflare Tunnel + Caddy interno.
  - Vercel aún no se cancela (se mantiene en espera hasta pasar `OLA0-12`).
- **Comando / Evidencia de Verificación:**
  - `docker stats --no-stream umi-cash` muestra `<200 MiB` RAM y estado `healthy`.
  - Smoke E2E en vivo de `/{handle}`, `/card` y `/admin` (sin `?legacy=1`) devolviendo `200 OK`.
- **Rollback:**
  - Cambiar `CASH_UI_ORIGIN` de regreso a Vercel (o `umi-cash-staging` Workers Paid) en `<10 segundos`.

---

### `OLA0-07` — Despliegue `/srv/umi/prod-data/`: PG 17 Docker + PgBouncer Dual-UDS + Valkey 8 split

- **Prioridad:** P0
- **Owner:** Ingeniería Datos / Infra
- **Estado:** `Pending Plane Sync / Ready` _(última verificación: 2026-12-30)_
- **Dependencias:** `OLA0-02`
- **Alcance / Archivos / Hosts:**
  - Nuevos archivos: `deploy/vps/prod-data/compose.yml`, `postgresql.conf`, `pgbouncer.ini`, Dockerfile hijo de `pgvector/pgvector:0.8.5-pg17-bookworm` (fijado por SHA256) incluyendo `pgbackrest`.
  - `apps/umi-api/src/jobs/` (aplicar `removeOnComplete`/`removeOnFail` en todas las colas BullMQ Cash).
  - Host: `/srv/umi/prod-data/pg17`, `/run/postgresql` (UDS compartido `0770`).
- **Criterios de Aceptación:**
  - PG 17 corre en `umi-prod-data.slice` con `shm_size: 2g`, `stop_grace_period: 60s`, `oom_score_adj: -900`, red `internal: true` (0 puertos en `0.0.0.0`), y las 6 extensiones (`vector`, `btree_gist`, `pgcrypto`, `pg_trgm`, `unaccent`, `pg_stat_statements`).
  - `postgresql.conf` aplica afinado NVMe (`shared_buffers=2GB`, `effective_cache_size=6GB`, `work_mem=16MB`, `random_page_cost=1.1`, `archive_timeout=60s`).
  - PgBouncer 1.24+ expone Dual-UDS (`.s.PGSQL.6432` transaction pooling para apps con `max_prepared_statements=200` y `.s.PGSQL.5432` directo para migraciones/`LISTEN`).
  - Valkey 8 (BSD-3) dividido en `valkey-durable` (`256mb`, `noeviction`, AOF `everysec`) y `valkey-ephemeral` (`128mb`, `allkeys-lru`, sin disco).
  - Fuga `bull:system` (`+3,765` llaves/día) detenida con políticas `removeOnComplete: { count: 1000, age: 86400 }` y `removeOnFail: { count: 5000, age: 604800 }`.
- **Comando / Evidencia de Verificación:**
  - `pg_isready` en `.6432` y `.5432`; `SELECT extname FROM pg_extension;` devuelve las 6 extensiones.
  - `valkey-cli info memory` confirma límites y políticas en ambas instancias; medición de llaves a 24h muestra estabilidad.
- **Rollback:**
  - `umi-api` sigue apuntando a Supabase hasta `OLA0-09`; este ticket es 100% aditivo y se puede detener con `docker compose down` sin impacto en producción.

---

### `OLA0-08` — Respaldos PITR `pgBackRest` Multi-Repo (R2+B2 WORM) + `Restic` + Restore Drill

- **Prioridad:** P0
- **Owner:** Ingeniería Datos / Infra
- **Estado:** `Blocked on Decision` _(última verificación: 2026-12-30; depende de cuentas R2/B2 de `OLA0-01`)_
- **Dependencias:** `OLA0-07`
- **Alcance / Archivos / Hosts:**
  - `/srv/umi/prod-data/pgbackrest.conf` (sin secretos en Git), spool NVMe `/srv/umi/prod-data/spool` (3–5 GB), configuración `Restic`, timer `systemd` dominical 04:30.
  - Buckets externos: Cloudflare R2 (Bucket Lock WORM) + Backblaze B2 (S3 Object Lock Compliance 35d).
- **Criterios de Aceptación:**
  - `pgBackRest` configurado con `archive-async=y`, `process-max=2` (evita `429` en R2), `compress-type=zst`, `bundle=y`, `block=y`, cifrado cliente `aes-256-cbc` (passphrase en gestor MFA + copia física sellada).
  - Retención `repo2` (B2) configurada en `>=36` días (estrictamente mayor que el Object Lock de 35d).
  - `Restic` respalda diariamente `/etc/caddy`, `/srv/umi/*/*.yml`, configs Ansible y un `pg_dump --format=plain --no-owner` semanal.
  - Timer semanal (domingos 04:30) ejecuta Restore Drill efímero desde R2 (`$0` egress), valida conteos, lag RPO y `amcheck`, reporta a Telegram/Healthchecks.io y destruye el contenedor temporal.
- **Comando / Evidencia de Verificación:**
  - `pgbackrest --stanza=umi check` y `pgbackrest --stanza=umi info --output=json` devuelven `status: ok` en `repo1` y `repo2`.
  - Ejecución manual del primer Restore Drill devuelve `OK` con `RPO <=60s` y `RTO` medido.
- **Rollback:**
  - Ningún riesgo para producción; si un bucket remoto falla, `archive-async=y` retiene WAL en spool NVMe sin detener PG.
- **Decisiones reservadas a Juan:**
  - Alta de bucket Backblaze B2 con Object Lock 35 días y resguardo físico sellado de la passphrase `aes-256-cbc`.

---

### `OLA0-09` — Ensayo 24h antes, respaldo `age` 207 tablas y cutover Supabase → VPS (03:00 AM)

- **Prioridad:** P0
- **Owner:** Ingeniería Datos / Backend
- **Estado:** `Pending Plane Sync / Ready` _(última verificación: 2026-12-30)_
- **Dependencias:** `OLA0-06`, `OLA0-08`
- **Alcance / Archivos / Hosts:**
  - Origen: Supabase PG 17 (Supavisor Session Mode puerto **5432**, jamás 6543).
  - Destino: PG 17 Docker en `/srv/umi/prod-data/` (UDS `.5432` para restore, `.6432` para app).
  - Archivo frío: `s3://umi-backups/cold-archive/supabase-full-207tables-2026.dump.age` en R2.
- **Criterios de Aceptación:**
  - Auditoría recursiva de `pg_constraint` confirma 0 FKs colgantes entre los 3 esquemas canónicos (`umi`, `merchant`, `runtime` ~121 MB, excluyendo los 237 MB `net`/`cron` de Supabase).
  - Respaldo completo de las 207 tablas cifrado con `age` almacenado en R2.
  - Ensayo completo ejecutado 24 horas antes del corte verificando secuencias y flujos Wallet.
  - Cutover en ventana de 03:00 AM (`~90 s`), `ANALYZE`, verificación criptográfica exacta de conteos y saldos (`kalalacafe`: 445, `elgranribera`: 661, `nectarcafe`: 19, `northwestcafe`: 1 = 1,126 filas de pases) y latencia BD `<1 ms`.
  - Supabase permanece en modo **solo lectura durante 14 días** como red de reversa.
- **Comando / Evidencia de Verificación:**
  - Comparativa SQL fila-a-fila y suma de saldos/sellos entre Supabase RO y `umi_prod` local = `0` diferencias.
  - Primer `pgbackrest --stanza=umi backup --type=full` completado tras el cutover.
- **Rollback:**
  - Reapuntar `DATABASE_URL` / `DIRECT_URL` hacia Supabase (solo lectura → escritura) en `<2 minutos` si falla cualquier verificación de paridad o Wallet.

---

### `OLA0-10` — Caddy Admin API Blue-Green 0s + `umi-obs.slice` + 6 fixes de observabilidad

- **Prioridad:** P1
- **Owner:** Ingeniería Infra / Backend
- **Estado:** `Pending Plane Sync / Ready` _(última verificación: 2026-12-30)_
- **Dependencias:** `OLA0-07`
- **Alcance / Archivos / Hosts:**
  - `deploy/vps/obs/compose.yml` (`umi-obs.slice` cap 2.0 GiB: GlitchTip PG-only 512M, VictoriaLogs 512M, VictoriaTraces 384M, OTel Collector 192M, Beszel 128M, Dozzle+socket-proxy 64M).
  - Scripts: `deploy.sh` (`flock`, retención 5 SHAs, sin `docker image prune -f`) y `rollback.sh` (PATCH a Caddy `127.0.0.1:2019`).
  - Código: `apps/umi-api/src/shared/logging/json.logger.ts`, `apps/umi-api/src/worker.ts`, `apps/umi-api/src/modules/health/health.service.ts`, `apps/umi-api/Dockerfile`, `apps/umi-api/docker-compose.yml`.
  - Externo (`$0/mes`): UptimeRobot Free + Healthchecks.io Free.
- **Criterios de Aceptación:**
  - Deploy Blue-Green completo con `0 s` de caída (`grace_period 30s`, `lb_try_duration 15s`, `lb_policy cookie umi_lb`, warm standby 15m) y rollback probado en `1–3 s`.
  - 6 fixes de código aplicados: _(1)_ `JsonLogger` serializa `trace` redactado + `trace_id`/`span_id`; _(2)_ `--require @opentelemetry/auto-instrumentations-node/register` restaurado + `otel-collector:4318`; _(3)_ heartbeat real cada 15s en `/tmp/umi-worker-heartbeat` (`<45s`) + ping 60s a Healthchecks.io; _(4)_ `runtime.migration_head()` validado en `/health/ready`; _(5)_ Error Boundaries + SDKs Sentry → GlitchTip en backend y apps activas; _(6)_ subida de `*.map` vía `sentry-cli` antes del borrado en `Dockerfile`.
  - UptimeRobot monitoreando `/health/ready` y frontends con alertas a Telegram/Slack.
- **Comando / Evidencia de Verificación:**
  - Ejecutar `deploy.sh` y `rollback.sh` bajo tráfico sintético: `0` errores HTTP 5xx.
  - Provocar error de prueba controlado y verificar correlación `trace_id` entre VictoriaLogs, VictoriaTraces y GlitchTip.
- **Rollback:**
  - `umi-obs.slice` es sacrificable y no bloquea producción; si falla un collector se puede apagar `OTEL_SDK_DISABLED=true` temporalmente y revertir con `rollback.sh` en `<3 s`.

---

### `OLA0-11` — Fix inmediato `apps/umi-landing-page` y migración de `umiconsulting.co` a Cloudflare

- **Prioridad:** P1
- **Owner:** Ingeniería Web / DNS
- **Estado:** `Pending Plane Sync / Ready` _(última verificación: 2026-12-30)_
- **Dependencias:** Ninguna
- **Alcance / Archivos / Hosts:**
  - `.github/workflows/deploy-landing.yml` (`working-directory: apps/umi-landing-page`).
  - `apps/umi-landing-page/src/.../ContactSection.tsx` (fix `[object Object]`) + test de contrato de `functions/api/contact.ts`.
  - DNS `umiconsulting.co`: clonado completo de zona (incluyendo `MX`/`TXT` de correo corporativo) desde Squarespace hacia Cloudflare DNS y regla `301` `https://umiconsulting.co/* -> https://www.umiconsulting.co/$1`, `Full (Strict)`, HSTS.
- **Criterios de Aceptación:**
  - `POST https://www.umiconsulting.co/api/contact` responde `200`/`400` JSON válido (deja de devolver `405`).
  - Formulario no renderiza `[object Object]` ante errores de validación.
  - `https://umiconsulting.co` redirige vía `301` directo a `https://www.umiconsulting.co/` sin downgrade a `http://`.
  - Registros `MX`/`TXT` verificados intactos tras el cambio de nameservers; transferencia EPP `.co` a Cloudflare Registrar iniciada/programada tras 48h.
- **Comando / Evidencia de Verificación:**
  - `curl -sS -D - -o /dev/null https://umiconsulting.co` muestra `HTTP/2 301` hacia `https://www.umiconsulting.co/`.
  - `curl -sS -X POST -H 'content-type: application/json' -d '{}' https://www.umiconsulting.co/api/contact` no devuelve `405`.
  - `dig MX umiconsulting.co` idéntico al snapshot previo.
- **Rollback:**
  - Conservar snapshot de la zona DNS previa en Squarespace durante 7 días para reversa inmediata de nameservers.

---

### `OLA0-12` — Compuerta obligatoria Go/No-Go **72 horas en vivo** y baja de proveedores legados

- **Prioridad:** P0
- **Owner:** Juan + Equipo
- **Estado:** `Pending Plane Sync / Ready` _(última verificación: 2026-12-30)_
- **Dependencias:** `OLA0-03`, `OLA0-09`, `OLA0-10`, `OLA0-11`
- **Alcance / Archivos / Hosts:**
  - Operación real de `kalalacafe` y `elgranribera`, borde `api.`, `cash.`, `www.`, `srv1774344` y cuentas Vercel / Squarespace / Supabase.
- **Criterios de Aceptación (TODOS obligatorios):**
  - 3 días hábiles consecutivos con **0 errores HTTP 5xx** en `kalalacafe` y `elgranribera`.
  - **0 quejas de baristas** (acceso admin directo sin `?legacy=1`, escaneos y canjes limpios).
  - Prueba física iPhone (`passd` HTTP 200 directo + push APNs) y Google Wallet verificadas en vivo.
  - **1er Restore Drill dominical** (`pgBackRest` + `amcheck`) en verde.
  - `scripts/verify-edge-security.mjs` 100% verde (HSTS, `nosniff`, XFO, CSP, sin `ACAO: *`, `__Host-umi_sid`, `logout` → `401` en replay).
  - 0 dumps sin cifrar o secretos sueltos en `/home/juan/`, Google Docs o OneDrive.
  - Solo tras aprobar todo: cancelar **Vercel Pro** y **Squarespace**, programar baja de **Supabase** al cumplir 14 días en solo lectura y habilitar arranque de **Ola 1**.
- **Comando / Evidencia de Verificación:**
  - Registro consolidado en `docs/reports/` con export de VictoriaLogs (72h, `status>=500` count = `0`), salida del Restore Drill y salida de `verify-edge-security.mjs`.
- **Rollback:**
  - Si falla cualquier criterio dentro de las 72h, NO cancelar Vercel/Supabase/Squarespace, revertir el componente afectado según el rollback de `OLA0-06`/`OLA0-09`/`OLA0-10` y abrir incidente en `Plane`.
