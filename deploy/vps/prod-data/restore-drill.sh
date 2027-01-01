#!/usr/bin/env bash
# Weekly ephemeral restore drill from pgBackRest repo1 (Cloudflare R2).
# Restores into a temporary directory/container, checks row counts + amcheck
# btree integrity, pings Healthchecks.io, and cleans up unconditionally.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${ENV_FILE:-/srv/umi/prod-data/prod-data.env}"
PG_IMAGE="${PG_IMAGE:-umi-pg17:0.8.5-pg17-bookworm}"
PGBACKREST_CONF="${PGBACKREST_CONF:-${SCRIPT_DIR}/pgbackrest.conf}"
DRILL_BASE="${DRILL_BASE:-/srv/umi/prod-data/.restore-drill}"
DRILL_CONTAINER="umi-restore-drill-$$"
DRILL_DIR=""
DRY_RUN=false

if [[ "${1:-}" == "--dry-run" ]]; then
  DRY_RUN=true
fi

if [[ -f "$ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
fi

ping_hc() {
  local suffix="${1:-}"
  if [[ -n "${HC_RESTORE_DRILL_URL:-}" && "$DRY_RUN" != "true" ]]; then
    curl -fsS -m 10 --retry 3 "${HC_RESTORE_DRILL_URL}${suffix}" >/dev/null || true
  fi
}

cleanup() {
  docker rm -f "${DRILL_CONTAINER}" >/dev/null 2>&1 || true
  if [[ -n "${DRILL_DIR}" && -d "${DRILL_DIR}" ]]; then
    rm -rf -- "${DRILL_DIR}"
  fi
}
trap cleanup EXIT

on_err() {
  local rc=$?
  echo "[restore-drill] FAILED (exit ${rc})" >&2
  ping_hc "/fail"
  exit "$rc"
}
trap on_err ERR

if [[ "$DRY_RUN" == "true" ]]; then
  echo "[restore-drill] [dry-run] Would restore stanza=umi from repo1 using ${PG_IMAGE} into ${DRILL_BASE}/run-*"
  echo "[restore-drill] [dry-run] Would verify table row counts and run amcheck bt_index_check()"
  echo "[restore-drill] [dry-run] Would ping HC_RESTORE_DRILL_URL and delete ephemeral artifacts"
  exit 0
fi

: "${PGBACKREST_REPO1_S3_KEY:?set PGBACKREST_REPO1_S3_KEY}"
: "${PGBACKREST_REPO1_S3_KEY_SECRET:?set PGBACKREST_REPO1_S3_KEY_SECRET}"
: "${PGBACKREST_REPO1_CIPHER_PASS:?set PGBACKREST_REPO1_CIPHER_PASS}"

ping_hc "/start"

mkdir -p "${DRILL_BASE}"
chmod 0700 "${DRILL_BASE}"
DRILL_DIR="$(mktemp -d "${DRILL_BASE}/run-XXXXXX")"
mkdir -p "${DRILL_DIR}/pgdata" "${DRILL_DIR}/spool"
chown -R 999:999 "${DRILL_DIR}"
chmod 0700 "${DRILL_DIR}/pgdata" "${DRILL_DIR}/spool"

echo "[restore-drill] Restoring pgBackRest stanza=umi from repo1..."
docker run --rm \
  --user postgres \
  --network bridge \
  -e PGBACKREST_REPO1_S3_KEY \
  -e PGBACKREST_REPO1_S3_KEY_SECRET \
  -e PGBACKREST_REPO1_CIPHER_PASS \
  -e PGBACKREST_REPO2_S3_KEY="${PGBACKREST_REPO2_S3_KEY:-unused}" \
  -e PGBACKREST_REPO2_S3_KEY_SECRET="${PGBACKREST_REPO2_S3_KEY_SECRET:-unused}" \
  -e PGBACKREST_REPO2_CIPHER_PASS="${PGBACKREST_REPO2_CIPHER_PASS:-unused}" \
  -v "${PGBACKREST_CONF}:/etc/pgbackrest/pgbackrest.conf:ro" \
  -v "${DRILL_DIR}/pgdata:/var/lib/postgresql/data" \
  -v "${DRILL_DIR}/spool:/var/spool/pgbackrest" \
  "${PG_IMAGE}" \
  pgbackrest --stanza=umi --repo=1 --delta --type=default restore

# Disable archiving and bind loopback-only for ephemeral verification.
cat >> "${DRILL_DIR}/pgdata/postgresql.auto.conf" <<'EOF'
listen_addresses = '127.0.0.1'
archive_mode = off
restore_command = ''
EOF

echo "[restore-drill] Starting ephemeral PostgreSQL instance ${DRILL_CONTAINER}..."
docker run -d \
  --name "${DRILL_CONTAINER}" \
  --network none \
  --shm-size 1g \
  -v "${DRILL_DIR}/pgdata:/var/lib/postgresql/data" \
  "${PG_IMAGE}" \
  postgres -c listen_addresses=127.0.0.1 -c archive_mode=off >/dev/null

for _ in $(seq 1 60); do
  if docker exec "${DRILL_CONTAINER}" pg_isready -U postgres -d "${POSTGRES_DB:-umi}" >/dev/null 2>&1; then
    break
  fi
  sleep 2
done

docker exec "${DRILL_CONTAINER}" pg_isready -U postgres -d "${POSTGRES_DB:-umi}"

echo "[restore-drill] Checking row counts across umi/merchant/runtime..."
docker exec -i "${DRILL_CONTAINER}" psql -v ON_ERROR_STOP=1 -U postgres -d "${POSTGRES_DB:-umi}" <<'SQL'
SELECT table_schema, table_name,
       (xpath('/row/cnt/text()',
         query_to_xml(format('SELECT count(*) AS cnt FROM %I.%I', table_schema, table_name), false, true, '')
       ))[1]::text::bigint AS row_count
FROM information_schema.tables
WHERE table_type = 'BASE TABLE'
  AND table_schema IN ('umi', 'merchant', 'runtime')
ORDER BY table_schema, table_name;

CREATE EXTENSION IF NOT EXISTS amcheck;

DO $$
DECLARE
  idx RECORD;
  checked integer := 0;
BEGIN
  FOR idx IN
    SELECT n.nspname AS schema_name, c.relname AS index_name
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_class t ON t.oid = i.indrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_am am ON am.oid = c.relam
    WHERE am.amname = 'btree'
      AND n.nspname IN ('umi', 'merchant', 'runtime')
      AND i.indisvalid
      AND i.indisready
      AND t.relkind = 'r'
  LOOP
    PERFORM bt_index_check(format('%I.%I', idx.schema_name, idx.index_name)::regclass);
    checked := checked + 1;
  END LOOP;
  RAISE NOTICE 'amcheck passed on % btree indexes', checked;
END $$;
SQL

echo "[restore-drill] Verification succeeded; sending Healthchecks.io ping."
ping_hc ""
