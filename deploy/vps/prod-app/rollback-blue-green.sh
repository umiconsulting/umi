#!/usr/bin/env bash
# Instant (<3s) blue/green rollback via atomic Caddy Admin API PATCH.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="${COMPOSE_FILE:-${SCRIPT_DIR}/compose.yml}"
ENV_FILE="${PROD_APP_ENV_FILE:-${SCRIPT_DIR}/prod-app.env}"
STATE_DIR="${STATE_DIR:-/srv/umi/prod-app}"
LOCK_FILE="${LOCK_FILE:-/var/lock/umi-prod-deploy.lock}"
CADDY_ADMIN="${CADDY_ADMIN:-http://127.0.0.1:2019}"
CADDY_UPSTREAM_ID="${CADDY_UPSTREAM_ID:-umi-api-upstream}"

TARGET_SLOT="${1:-}"

mkdir -p "$STATE_DIR" "$(dirname "$LOCK_FILE")"
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "ERROR: Another deployment or rollback is already in progress." >&2
  exit 1
fi

ACTIVE_SLOT_FILE="${STATE_DIR}/active-slot"
PREVIOUS_SLOT_FILE="${STATE_DIR}/previous-slot"

CURRENT_SLOT="$(cat "$ACTIVE_SLOT_FILE" 2>/dev/null | tr -d '[:space:]' || true)"
if [[ -z "$TARGET_SLOT" ]]; then
  TARGET_SLOT="$(cat "$PREVIOUS_SLOT_FILE" 2>/dev/null | tr -d '[:space:]' || true)"
fi

if [[ "$TARGET_SLOT" != "blue" && "$TARGET_SLOT" != "green" ]]; then
  echo "ERROR: Invalid or unknown target slot '${TARGET_SLOT}'. Usage: $0 [blue|green]" >&2
  exit 2
fi

TARGET_SERVICE="umi-api-${TARGET_SLOT}"
START_NS="$(date +%s%N)"

CONTAINER_ID="$(docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" ps -q "$TARGET_SERVICE" 2>/dev/null || true)"
if [[ -z "$CONTAINER_ID" ]]; then
  echo "ERROR: Rollback slot ${TARGET_SERVICE} is not running." >&2
  exit 1
fi

if ! docker exec "$CONTAINER_ID" node -e \
  "fetch('http://127.0.0.1:3000/health/ready').then(r=>process.exit(r.status===200?0:1)).catch(()=>process.exit(1))" \
  >/dev/null 2>&1; then
  echo "ERROR: Rollback slot ${TARGET_SERVICE} failed /health/ready check; aborting PATCH." >&2
  exit 1
fi

curl -fsS -m 2 -X PATCH \
  -H 'Content-Type: application/json' \
  -d "[{\"dial\":\"${TARGET_SERVICE}:3000\"}]" \
  "${CADDY_ADMIN}/id/${CADDY_UPSTREAM_ID}/upstreams"

if [[ -n "$CURRENT_SLOT" && "$CURRENT_SLOT" != "$TARGET_SLOT" ]]; then
  echo "$CURRENT_SLOT" > "$PREVIOUS_SLOT_FILE"
fi
echo "$TARGET_SLOT" > "$ACTIVE_SLOT_FILE"

END_NS="$(date +%s%N)"
ELAPSED_MS=$(( (END_NS - START_NS) / 1000000 ))
echo "[rollback] Switched ${CADDY_UPSTREAM_ID} -> ${TARGET_SERVICE}:3000 in ${ELAPSED_MS}ms."
