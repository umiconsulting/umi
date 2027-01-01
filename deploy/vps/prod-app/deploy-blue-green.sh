#!/usr/bin/env bash
# Zero-downtime blue/green deploy for umi-api (+ optional worker/cash roll).
# Uses flock, waits for /health/ready == 200, atomically PATCHes Caddy Admin API
# at 127.0.0.1:2019, keeps the previous slot warm for 15 minutes, and retains the
# last 5 image SHAs (explicitly NEVER runs `docker image prune -f`).
set -euo pipefail

TAG="${1:?Usage: $0 sha-<40-hex-commit> [--also-worker] [--cash-tag sha-<40-hex-commit>]}"
shift

if [[ ! "$TAG" =~ ^sha-[0-9a-f]{40}$ ]]; then
  echo "ERROR: Tag must match sha-<40-hex-commit>, got: $TAG" >&2
  exit 2
fi

ALSO_WORKER=false
CASH_TAG=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --also-worker)
      ALSO_WORKER=true
      shift
      ;;
    --cash-tag)
      CASH_TAG="${2:?--cash-tag requires sha-<40-hex-commit>}"
      if [[ ! "$CASH_TAG" =~ ^sha-[0-9a-f]{40}$ ]]; then
        echo "ERROR: --cash-tag must match sha-<40-hex-commit>, got: $CASH_TAG" >&2
        exit 2
      fi
      shift 2
      ;;
    *)
      echo "ERROR: Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="${COMPOSE_FILE:-${SCRIPT_DIR}/compose.yml}"
ENV_FILE="${PROD_APP_ENV_FILE:-${SCRIPT_DIR}/prod-app.env}"
STATE_DIR="${STATE_DIR:-/srv/umi/prod-app}"
LOCK_FILE="${LOCK_FILE:-/var/lock/umi-prod-deploy.lock}"
CADDY_ADMIN="${CADDY_ADMIN:-http://127.0.0.1:2019}"
CADDY_UPSTREAM_ID="${CADDY_UPSTREAM_ID:-umi-api-upstream}"
IMAGE_REPO="${IMAGE_REPO:-ghcr.io/umiconsulting/umi-api}"
RETAIN_COUNT=5
WARM_SECONDS=900

mkdir -p "$STATE_DIR" "$(dirname "$LOCK_FILE")"
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "ERROR: Another deployment is already running (lock: ${LOCK_FILE})" >&2
  exit 1
fi

ACTIVE_SLOT_FILE="${STATE_DIR}/active-slot"
PREVIOUS_SLOT_FILE="${STATE_DIR}/previous-slot"
HISTORY_FILE="${STATE_DIR}/deployed-shas.log"

ACTIVE_SLOT="blue"
if [[ -f "$ACTIVE_SLOT_FILE" ]]; then
  ACTIVE_SLOT="$(tr -d '[:space:]' < "$ACTIVE_SLOT_FILE")"
fi

if [[ "$ACTIVE_SLOT" == "blue" ]]; then
  NEXT_SLOT="green"
  NEXT_TAG_VAR="UMI_API_GREEN_TAG"
else
  ACTIVE_SLOT="green"
  NEXT_SLOT="blue"
  NEXT_TAG_VAR="UMI_API_BLUE_TAG"
fi

NEXT_SERVICE="umi-api-${NEXT_SLOT}"
OLD_SERVICE="umi-api-${ACTIVE_SLOT}"

echo "[deploy] Active slot: ${ACTIVE_SLOT} -> Target slot: ${NEXT_SLOT} (${TAG})"

update_env_var() {
  local key="$1" val="$2"
  touch "$ENV_FILE"
  chmod 0600 "$ENV_FILE"
  if grep -q "^${key}=" "$ENV_FILE"; then
    sed -i "s|^${key}=.*|${key}=${val}|" "$ENV_FILE"
  else
    printf '%s=%s\n' "$key" "$val" >> "$ENV_FILE"
  fi
}

echo "[deploy] Pulling ${IMAGE_REPO}:${TAG}..."
docker pull "${IMAGE_REPO}:${TAG}"

update_env_var "$NEXT_TAG_VAR" "$TAG"
export "${NEXT_TAG_VAR}=${TAG}"

echo "[deploy] Starting ${NEXT_SERVICE}..."
docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" up -d --no-deps "$NEXT_SERVICE"

CONTAINER_ID="$(docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" ps -q "$NEXT_SERVICE")"
if [[ -z "$CONTAINER_ID" ]]; then
  echo "ERROR: Failed to locate container for ${NEXT_SERVICE}" >&2
  exit 1
fi

echo "[deploy] Waiting for ${NEXT_SERVICE} /health/ready == 200..."
READY=false
for attempt in $(seq 1 30); do
  if docker exec "$CONTAINER_ID" node -e \
    "fetch('http://127.0.0.1:3000/health/ready').then(r=>process.exit(r.status===200?0:1)).catch(()=>process.exit(1))" \
    >/dev/null 2>&1; then
    READY=true
    echo "[deploy] ${NEXT_SERVICE} ready after attempt ${attempt}."
    break
  fi
  sleep 2
done

if [[ "$READY" != "true" ]]; then
  echo "ERROR: ${NEXT_SERVICE} did not reach /health/ready == 200; aborting cutover." >&2
  exit 1
fi

echo "[deploy] Atomically PATCHing Caddy upstream ${CADDY_UPSTREAM_ID} -> ${NEXT_SERVICE}:3000..."
curl -fsS -m 3 -X PATCH \
  -H 'Content-Type: application/json' \
  -d "[{\"dial\":\"${NEXT_SERVICE}:3000\"}]" \
  "${CADDY_ADMIN}/id/${CADDY_UPSTREAM_ID}/upstreams"

echo "$ACTIVE_SLOT" > "$PREVIOUS_SLOT_FILE"
echo "$NEXT_SLOT" > "$ACTIVE_SLOT_FILE"
printf '%s %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$NEXT_SLOT" "$TAG" >> "$HISTORY_FILE"

if [[ "$ALSO_WORKER" == "true" ]]; then
  echo "[deploy] Updating umi-worker to ${TAG}..."
  update_env_var "UMI_WORKER_TAG" "$TAG"
  export "UMI_WORKER_TAG=${TAG}"
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" up -d --no-deps umi-worker
fi

if [[ -n "$CASH_TAG" ]]; then
  echo "[deploy] Pulling and updating umi-cash to ${CASH_TAG}..."
  docker pull "ghcr.io/umiconsulting/umi-cash:${CASH_TAG}"
  update_env_var "UMI_CASH_TAG" "$CASH_TAG"
  export "UMI_CASH_TAG=${CASH_TAG}"
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" up -d --no-deps umi-cash
fi

# Keep the previous slot warm for 15 minutes so rollback is instantaneous.
echo "[deploy] Keeping ${OLD_SERVICE} warm for ${WARM_SECONDS}s (15m) before stopping."
if command -v systemd-run >/dev/null 2>&1; then
  systemd-run --quiet --unit="umi-stop-${OLD_SERVICE}-$(date +%s)" --on-active="${WARM_SECONDS}s" \
    /usr/bin/docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" stop "$OLD_SERVICE" || \
    echo "[deploy] WARNING: Failed to schedule delayed stop; stop ${OLD_SERVICE} manually after 15m."
else
  echo "[deploy] systemd-run unavailable; leaving ${OLD_SERVICE} running for manual drain after 15m."
fi

# Retain the 5 most recent unique deployed SHAs only; NEVER run `docker image prune -f`.
mapfile -t RETAINED_TAGS < <(tac "$HISTORY_FILE" | awk '!seen[$3]++ {print $3}' | head -n "$RETAIN_COUNT")
# Also guard the currently running worker tag in case --also-worker was omitted.
WORKER_CURRENT_TAG="$(grep '^UMI_WORKER_TAG=' "$ENV_FILE" | head -n1 | cut -d= -f2- || true)"
if [[ -n "$WORKER_CURRENT_TAG" ]]; then
  RETAINED_TAGS+=("$WORKER_CURRENT_TAG")
fi
echo "[deploy] Retaining last ${RETAIN_COUNT} ${IMAGE_REPO} tags: ${RETAINED_TAGS[*]}"

while IFS= read -r local_tag; do
  [[ -z "$local_tag" || "$local_tag" == "<none>" ]] && continue
  keep=false
  for retained in "${RETAINED_TAGS[@]}"; do
    if [[ "$local_tag" == "$retained" ]]; then
      keep=true
      break
    fi
  done
  if [[ "$keep" == "false" ]]; then
    echo "[deploy] Removing retired image tag: ${IMAGE_REPO}:${local_tag}"
    docker image rm "${IMAGE_REPO}:${local_tag}" >/dev/null 2>&1 || true
  fi
done < <(docker images --format '{{.Tag}}' "$IMAGE_REPO")

echo "[deploy] Cutover complete. Active slot: ${NEXT_SLOT} (${TAG})."
