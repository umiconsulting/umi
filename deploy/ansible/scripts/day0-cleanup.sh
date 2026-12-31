#!/usr/bin/env bash
# Day-0 VPS cleanup helper.
# Defaults to --dry-run. Refuses to delete /home/juan/*.dump or /home/juan/.umi-*
# unless --confirm-secrets-in-mfa is explicitly passed.
set -euo pipefail

APPLY=false
CONFIRM_SECRETS_IN_MFA=false
PREVIEW_CONTAINER="umi-menu-hc-preview"
TARGET_HOME="/home/juan"

usage() {
  cat <<'EOF'
Usage: day0-cleanup.sh [--dry-run] [--apply] [--confirm-secrets-in-mfa]

Options:
  --dry-run                 Report planned actions without making changes (default).
  --apply                   Execute cleanup actions (stops preview container and
                            prunes unused Docker images/builder cache).
  --confirm-secrets-in-mfa  Explicit attestation that /home/juan/*.dump and
                            /home/juan/.umi-* backups/secrets are safely stored
                            in MFA-protected vault before deletion.
  -h, --help                Show this help text.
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
    --confirm-secrets-in-mfa)
      CONFIRM_SECRETS_IN_MFA=true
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

log() {
  printf '[day0-cleanup] %s\n' "$*"
}

print_metrics() {
  local label="$1"
  log "=== Disk metrics ($label) ==="
  df -h / /srv 2>/dev/null || df -h /
  if command -v docker >/dev/null 2>&1; then
    docker system df 2>/dev/null || log "docker daemon unavailable"
  fi
}

BEFORE_FREE_KB=$(df -Pk / | awk 'NR==2 {print $4}')
print_metrics "before"

# 1. Stop preview container if present.
if command -v docker >/dev/null 2>&1; then
  if docker ps -a --format '{{.Names}}' | grep -Fxq "${PREVIEW_CONTAINER}"; then
    if [[ "$APPLY" == "true" ]]; then
      log "Stopping and removing container: ${PREVIEW_CONTAINER}"
      docker stop "${PREVIEW_CONTAINER}" >/dev/null 2>&1 || true
      docker rm "${PREVIEW_CONTAINER}" >/dev/null 2>&1 || true
    else
      log "[dry-run] Would stop and remove container: ${PREVIEW_CONTAINER}"
    fi
  else
    log "Container not present: ${PREVIEW_CONTAINER}"
  fi

  # 2. Prune unused Docker images and builder cache (never touches volumes).
  if [[ "$APPLY" == "true" ]]; then
    log "Pruning unused Docker images..."
    docker image prune -af
    log "Pruning Docker builder cache..."
    docker builder prune -af
  else
    log "[dry-run] Would run: docker image prune -af"
    log "[dry-run] Would run: docker builder prune -af"
  fi
else
  log "WARNING: docker not found; skipping container and image cleanup."
fi

# 3. Guarded deletion check for sensitive dumps and dot-directories.
shopt -s nullglob
SENSITIVE_PATHS=("${TARGET_HOME}"/*.dump "${TARGET_HOME}"/.umi-*)
shopt -u nullglob

if [[ ${#SENSITIVE_PATHS[@]} -eq 0 ]]; then
  log "No matching ${TARGET_HOME}/*.dump or ${TARGET_HOME}/.umi-* entries found."
else
  log "Detected sensitive paths:"
  for path in "${SENSITIVE_PATHS[@]}"; do
    log "  - ${path}"
  done

  if [[ "$CONFIRM_SECRETS_IN_MFA" != "true" ]]; then
    log "REFUSING to delete ${TARGET_HOME}/*.dump or ${TARGET_HOME}/.umi-* (pass --confirm-secrets-in-mfa to allow)."
  elif [[ "$APPLY" != "true" ]]; then
    log "[dry-run] Would delete the sensitive paths listed above (--confirm-secrets-in-mfa set)."
  else
    for path in "${SENSITIVE_PATHS[@]}"; do
      log "Deleting confirmed path: ${path}"
      rm -rf -- "${path}"
    done
  fi
fi

print_metrics "after"
AFTER_FREE_KB=$(df -Pk / | awk 'NR==2 {print $4}')
RECLAIMED_KB=$(( AFTER_FREE_KB - BEFORE_FREE_KB ))
log "Net root filesystem reclaim: ${RECLAIMED_KB} KiB ($(( RECLAIMED_KB / 1024 )) MiB)"

if [[ "$APPLY" != "true" ]]; then
  log "Dry-run complete. Re-run with --apply to execute safe Docker cleanup."
fi
