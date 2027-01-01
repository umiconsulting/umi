#!/usr/bin/env bash
# Cutover migration helper: Supabase (Supavisor session mode port 5432 ONLY,
# NEVER transaction mode port 6543) -> VPS PostgreSQL 17.
#
# Steps (when --apply is passed):
#   1. Verify Supavisor URL uses port 5432 (hard fail on 6543 or non-5432).
#   2. Full dump of all tables (expected 207), encrypt with age, upload to R2.
#   3. Schema dump of umi, merchant, runtime via Supavisor port 5432.
#   4. Parallel restore via `pg_restore -j 4` onto VPS Postgres.
#   5. Run `ANALYZE;` and `verify-cutover-parity.sql`.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PARITY_SQL="${PARITY_SQL:-${SCRIPT_DIR}/verify-cutover-parity.sql}"
EXPECTED_TABLES="${EXPECTED_TABLES:-207}"
APPLY=false
WORK_DIR=""

usage() {
  cat <<'EOF'
Usage: cutover-supabase-to-vps.sh [--dry-run] [--apply]

Required environment variables (for --apply):
  SUPABASE_DB_URL   Supavisor session-mode URL using port 5432 (NEVER 6543)
  TARGET_DB_URL     VPS PostgreSQL 17 target URL
  AGE_RECIPIENT     age public key (age1...) for encrypting the full R2 archive
  R2_ARCHIVE_DEST   rclone remote path (e.g. r2:umi-backups/cutover)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      APPLY=false
      shift
      ;;
    --apply)
      APPLY=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

cleanup() {
  if [[ -n "$WORK_DIR" && -d "$WORK_DIR" ]]; then
    rm -rf -- "$WORK_DIR"
  fi
}
trap cleanup EXIT

extract_db_port() {
  python3 - "$1" <<'PY'
import sys
from urllib.parse import urlparse

parsed = urlparse(sys.argv[1])
print("" if parsed.port is None else parsed.port)
PY
}

if [[ -n "${SUPABASE_DB_URL:-}" ]]; then
  SRC_PORT="$(extract_db_port "$SUPABASE_DB_URL")"
  if [[ "$SRC_PORT" == "6543" ]]; then
    echo "ERROR: Refusing Supavisor transaction-pooler port 6543. Use session-mode port 5432!" >&2
    exit 1
  fi
  if [[ "$SRC_PORT" != "5432" ]]; then
    echo "ERROR: SUPABASE_DB_URL must explicitly specify session-mode port 5432 (got: '${SRC_PORT:-<none>}')." >&2
    exit 1
  fi
fi

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
FULL_ARCHIVE_NAME="supabase-full-${STAMP}.dump.age"

if [[ "$APPLY" != "true" ]]; then
  echo "[cutover] [dry-run] Verified port guard (requires Supavisor port 5432, rejects 6543)."
  echo "[cutover] [dry-run] 1. Would count base tables (expected ${EXPECTED_TABLES}) and dump full DB via pg_dump -Fc -> age -> \${R2_ARCHIVE_DEST}/${FULL_ARCHIVE_NAME}"
  echo "[cutover] [dry-run] 2. Would dump schemas (umi, merchant, runtime) via Supavisor port 5432"
  echo "[cutover] [dry-run] 3. Would restore into TARGET_DB_URL via pg_restore -j 4 --no-owner --no-privileges --exit-on-error"
  echo "[cutover] [dry-run] 4. Would run ANALYZE; and psql -v ON_ERROR_STOP=1 -f ${PARITY_SQL}"
  echo "[cutover] Dry-run complete. Re-run with --apply once write freeze is active."
  exit 0
fi

: "${SUPABASE_DB_URL:?set SUPABASE_DB_URL (port 5432)}"
: "${TARGET_DB_URL:?set TARGET_DB_URL}"
: "${AGE_RECIPIENT:?set AGE_RECIPIENT}"
: "${R2_ARCHIVE_DEST:?set R2_ARCHIVE_DEST}"

for bin in psql pg_dump pg_restore age rclone; do
  command -v "$bin" >/dev/null 2>&1 || { echo "ERROR: Missing required binary: ${bin}" >&2; exit 1; }
done

WORK_DIR="$(mktemp -d "${TMPDIR:-/home/juan}/.umi-cutover.XXXXXX")"
chmod 0700 "$WORK_DIR"
FULL_DUMP="${WORK_DIR}/supabase-full-${STAMP}.dump"
FULL_DUMP_AGE="${WORK_DIR}/${FULL_ARCHIVE_NAME}"
SCHEMAS_DUMP="${WORK_DIR}/umi-merchant-runtime-${STAMP}.dump"

echo "[cutover] Counting source base tables..."
SRC_TABLE_COUNT="$(psql -Atqc "SELECT count(*) FROM information_schema.tables WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema');" "$SUPABASE_DB_URL")"
echo "[cutover] Source base table count: ${SRC_TABLE_COUNT} (expected: ${EXPECTED_TABLES})"
if [[ "$SRC_TABLE_COUNT" != "$EXPECTED_TABLES" ]]; then
  echo "[cutover] WARNING: Source table count (${SRC_TABLE_COUNT}) differs from expected ${EXPECTED_TABLES}." >&2
fi

echo "[cutover] Creating full archive dump (all ${SRC_TABLE_COUNT} tables)..."
pg_dump --format=custom --no-owner --no-privileges --file="$FULL_DUMP" "$SUPABASE_DB_URL"

echo "[cutover] Encrypting full dump with age and uploading to ${R2_ARCHIVE_DEST}/${FULL_ARCHIVE_NAME}..."
age -r "$AGE_RECIPIENT" -o "$FULL_DUMP_AGE" "$FULL_DUMP"
rclone copyto "$FULL_DUMP_AGE" "${R2_ARCHIVE_DEST%/}/${FULL_ARCHIVE_NAME}"
rm -f -- "$FULL_DUMP"

echo "[cutover] Dumping schemas umi, merchant, runtime via Supavisor port 5432..."
pg_dump \
  --format=custom \
  --no-owner \
  --no-privileges \
  --schema=umi \
  --schema=merchant \
  --schema=runtime \
  --file="$SCHEMAS_DUMP" \
  "$SUPABASE_DB_URL"

echo "[cutover] Restoring into VPS PostgreSQL 17 with pg_restore -j 4..."
pg_restore \
  --jobs=4 \
  --no-owner \
  --no-privileges \
  --exit-on-error \
  --dbname="$TARGET_DB_URL" \
  "$SCHEMAS_DUMP"

echo "[cutover] Running ANALYZE..."
psql -v ON_ERROR_STOP=1 -c "ANALYZE;" "$TARGET_DB_URL"

echo "[cutover] Running parity verification (${PARITY_SQL})..."
psql -v ON_ERROR_STOP=1 -f "$PARITY_SQL" "$TARGET_DB_URL"

echo "[cutover] Cutover and parity verification succeeded."
