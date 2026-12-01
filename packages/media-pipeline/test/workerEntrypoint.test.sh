#!/bin/sh
# VAAPI workers must pass ffmpeg 8's required hw device binding into Encore.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT INT TERM

cat >"$TMP/encore-worker" <<'EOF'
#!/bin/sh
{ printf '%s\n' "$@"; printf 'POLL=%s/%s\n' "$ENCORE_SETTINGS_POLL_QUEUE" "$ENCORE_SETTINGS_POLL_HIGHER_PRIO"; } > "${ENCORE_ARGS_OUT:?}"
exit 0
EOF
chmod +x "$TMP/encore-worker"

# The worker respawns after the stub's clean exit; timeout simply stops that loop.
ENCORE_ARGS_OUT="$TMP/args" \
ENCORE_WORKER_BIN="$TMP/encore-worker" \
VAAPI_DEVICE= \
ENCORE_SETTINGS_POLL_QUEUE= \
ENCORE_SETTINGS_POLL_HIGHER_PRIO= \
VMP_FORCE_BACKEND=vaapi \
VMP_SKIP_BENCHMARK=1 \
VMP_WORKER_TOKEN= \
ENCORE_WORKER_IDLE_SLEEP_S=1 \
timeout 2s sh "$ROOT/worker/entrypoint.sh" >/dev/null 2>&1 || true

test -f "$TMP/args"
grep -Fqx -- '--encore-settings.encoding.global-params[init_hw_device]=vaapi=va:/dev/dri/renderD128' "$TMP/args"
grep -Fqx -- '--encore-settings.encoding.global-params[filter_hw_device]=va' "$TMP/args"

grep -Fqx -- 'POLL=1/false' "$TMP/args"
