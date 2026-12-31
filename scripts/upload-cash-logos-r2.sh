#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
LOGOS_DIR="${REPO_ROOT}/apps/umi-cash/public/logos"
BUCKET="umi-public-assets"
EXPECTED_COUNT=33
CACHE_CONTROL="public, max-age=31536000, immutable"
CONTENT_TYPE="image/png"

MODE="dry-run"
MODE_SET=""
ALLOW_COUNT_MISMATCH=0

usage() {
  cat <<'EOF'
Usage: scripts/upload-cash-logos-r2.sh [--dry-run | --apply] [--allow-count-mismatch]

Uploads PNG logo assets from apps/umi-cash/public/logos to Cloudflare R2 bucket
umi-public-assets under logos/<filename> with immutable cache headers.

Options:
  --dry-run               Print planned wrangler commands without uploading (default)
  --apply                 Execute wrangler r2 object put for each PNG file
  --allow-count-mismatch  Warn instead of exiting when PNG count differs from 33
  -h, --help              Show this help text
EOF
}

for arg in "$@"; do
  case "$arg" in
    --dry-run)
      if [[ "${MODE_SET}" == "apply" ]]; then
        echo "ERROR: Cannot combine --dry-run and --apply." >&2
        exit 2
      fi
      MODE="dry-run"
      MODE_SET="dry-run"
      ;;
    --apply)
      if [[ "${MODE_SET}" == "dry-run" ]]; then
        echo "ERROR: Cannot combine --dry-run and --apply." >&2
        exit 2
      fi
      MODE="apply"
      MODE_SET="apply"
      ;;
    --allow-count-mismatch)
      ALLOW_COUNT_MISMATCH=1
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: Unknown option: ${arg}" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ ! -d "${LOGOS_DIR}" ]]; then
  echo "ERROR: Logos directory not found: ${LOGOS_DIR}" >&2
  exit 1
fi

mapfile -d '' PNG_FILES < <(find "${LOGOS_DIR}" -maxdepth 1 -type f -name '*.png' -print0 | LC_ALL=C sort -z)
ACTUAL_COUNT="${#PNG_FILES[@]}"

if [[ "${ACTUAL_COUNT}" -ne "${EXPECTED_COUNT}" ]]; then
  if [[ "${ALLOW_COUNT_MISMATCH}" -eq 1 ]]; then
    echo "WARN: Expected ${EXPECTED_COUNT} PNG files in ${LOGOS_DIR}, found ${ACTUAL_COUNT} (continuing due to --allow-count-mismatch)." >&2
  else
    echo "ERROR: Expected ${EXPECTED_COUNT} PNG files in ${LOGOS_DIR}, found ${ACTUAL_COUNT}. Pass --allow-count-mismatch to proceed." >&2
    exit 1
  fi
fi

if [[ "${MODE}" == "apply" ]] && ! command -v wrangler >/dev/null 2>&1; then
  echo "ERROR: wrangler CLI is required for --apply." >&2
  exit 1
fi

echo "Mode: ${MODE} | Bucket: ${BUCKET} | Source: ${LOGOS_DIR} | Count: ${ACTUAL_COUNT}/${EXPECTED_COUNT}"

UPLOADED=0
for file in "${PNG_FILES[@]}"; do
  filename="$(basename "${file}")"
  object_ref="${BUCKET}/logos/${filename}"
  if [[ "${MODE}" == "dry-run" ]]; then
    printf '[dry-run] wrangler r2 object put %q --file %q --content-type %q --cache-control %q\n' \
      "${object_ref}" "${file}" "${CONTENT_TYPE}" "${CACHE_CONTROL}"
  else
    wrangler r2 object put "${object_ref}" \
      --file "${file}" \
      --content-type "${CONTENT_TYPE}" \
      --cache-control "${CACHE_CONTROL}"
  fi
  UPLOADED=$((UPLOADED + 1))
done

if [[ "${MODE}" == "dry-run" ]]; then
  echo "Dry-run complete: ${UPLOADED} logo(s) ready to upload."
else
  echo "Upload complete: ${UPLOADED} logo(s) uploaded to ${BUCKET}/logos/."
fi
