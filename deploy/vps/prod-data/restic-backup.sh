#!/usr/bin/env bash
# Restic backup for VPS configs + weekly plain pg_dump logical snapshot.
# Source prod-data.env (0600) or export RESTIC_*, AWS_*, and optional HC_RESTIC_URL.
set -euo pipefail

ENV_FILE="${ENV_FILE:-/srv/umi/prod-data/prod-data.env}"
PG_CONTAINER="${PG_CONTAINER:-umi-prod-data-postgres-1}"
PG_USER="${POSTGRES_USER:-postgres}"
PG_DB="${POSTGRES_DB:-umi}"
DRY_RUN=false
WITH_DUMP=auto
DUMP_DIR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN=true
      shift
      ;;
    --with-dump)
      WITH_DUMP=true
      shift
      ;;
    --no-dump)
      WITH_DUMP=false
      shift
      ;;
    *)
      echo "ERROR: Unknown option: $1" >&2
      echo "Usage: $0 [--dry-run] [--with-dump|--no-dump]" >&2
      exit 2
      ;;
  esac
done

if [[ -f "$ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
fi

cleanup() {
  if [[ -n "$DUMP_DIR" && -d "$DUMP_DIR" ]]; then
    rm -rf -- "$DUMP_DIR"
  fi
}
trap cleanup EXIT

ping_hc() {
  local suffix="${1:-}"
  if [[ -n "${HC_RESTIC_URL:-}" && "$DRY_RUN" != "true" ]]; then
    curl -fsS -m 10 --retry 3 "${HC_RESTIC_URL}${suffix}" >/dev/null || true
  fi
}

on_err() {
  local rc=$?
  ping_hc "/fail"
  exit "$rc"
}
trap on_err ERR

BACKUP_PATHS=(
  /srv/umi/edge
  /srv/umi/prod-app
  /srv/umi/obs
  /etc/wireguard
  /etc/docker/daemon.json
  /etc/ufw/after.rules
  /etc/systemd/system/umi-*.slice
)

RUN_DUMP=false
if [[ "$WITH_DUMP" == "true" ]]; then
  RUN_DUMP=true
elif [[ "$WITH_DUMP" == "auto" && "$(date -u +%u)" == "7" ]]; then
  # Weekly plain SQL pg_dump on Sundays (UTC).
  RUN_DUMP=true
fi

if [[ "$RUN_DUMP" == "true" ]]; then
  DUMP_DIR="$(mktemp -d /srv/umi/prod-data/.restic-dump.XXXXXX)"
  chmod 0700 "$DUMP_DIR"
  DUMP_FILE="${DUMP_DIR}/umi-$(date -u +%Y%m%dT%H%M%SZ).sql"
  if [[ "$DRY_RUN" == "true" ]]; then
    echo "[restic-backup] [dry-run] Would run plain pg_dump from ${PG_CONTAINER} -> ${DUMP_FILE}"
  else
    echo "[restic-backup] Creating plain pg_dump from ${PG_CONTAINER}..."
    docker exec "${PG_CONTAINER}" pg_dump \
      -h /run/postgresql \
      -U "${PG_USER}" \
      -d "${PG_DB}" \
      --format=plain \
      --no-owner \
      --no-acl > "${DUMP_FILE}"
    chmod 0600 "${DUMP_FILE}"
    BACKUP_PATHS+=("${DUMP_FILE}")
  fi
fi

if [[ "$DRY_RUN" == "true" ]]; then
  echo "[restic-backup] [dry-run] Would execute: restic backup --exclude=/srv/umi/prod-data/pg17 --exclude=/srv/umi/prod-data/spool ${BACKUP_PATHS[*]}"
  echo "[restic-backup] [dry-run] Would execute: restic forget --keep-daily 7 --keep-weekly 5 --keep-monthly 6 --prune"
  exit 0
fi

: "${RESTIC_REPOSITORY:?set RESTIC_REPOSITORY}"
: "${RESTIC_PASSWORD:?set RESTIC_PASSWORD}"

ping_hc "/start"
restic backup \
  --tag umi-vps \
  --exclude=/srv/umi/prod-data/pg17 \
  --exclude=/srv/umi/prod-data/spool \
  "${BACKUP_PATHS[@]}"

restic forget \
  --tag umi-vps \
  --keep-daily 7 \
  --keep-weekly 5 \
  --keep-monthly 6 \
  --prune

ping_hc ""
echo "[restic-backup] Backup and retention prune completed."
