#!/bin/sh
# VMP Encore worker: detect hardware encode backend, heartbeat capabilities to
# the supervisor, then keep encore-worker alive (stock worker exits when the
# queue drains — see https://svt.github.io/encore/deployment/).
set -eu

ENCORE_BIN="${ENCORE_WORKER_BIN:-/usr/local/bin/encore-worker}"
IDLE_SLEEP="${ENCORE_WORKER_IDLE_SLEEP_S:-5}"
HEARTBEAT_S="${VMP_WORKER_HEARTBEAT_S:-30}"
SUPERVISOR_URL="${VMP_SUPERVISOR_URL:-http://vmp-supervisor:8788}"
WORKER_ID="${VMP_WORKER_ID:-$(hostname)}"
FFMPEG="${FFMPEG_BIN:-ffmpeg}"
VAAPI_DEVICE="${VAAPI_DEVICE:-/dev/dri/renderD128}"

# Cleartext warnings — tokens/passwords over plain http/redis:// are only sane
# inside the compose network or a trusted LAN/VPN.
case "$SUPERVISOR_URL" in
  http://vmp-supervisor*|http://localhost*|http://127.*|https://*) ;;
  http://*) echo "heartbeat: WARNING — worker token over cleartext http to $SUPERVISOR_URL; use https:// or a VPN for remote links" >&2 ;;
esac
case "${WORKER_REDIS_URI:-redis://redis:6379}" in
  redis://redis:*|redis://127.*|redis://localhost*|rediss://*|redis://*:6379) ;;
  redis://*) echo "heartbeat: WARNING — redis password over cleartext redis://; use a tunnel/terminator for remote links" >&2 ;;
esac

probe() { # probe <label> <ffmpeg args...>
  label="$1"; shift
  if "$FFMPEG" -hide_banner -loglevel error "$@" -f null - 2>/dev/null; then
    echo "probe ok: $label" >&2; return 0
  fi
  return 1
}

detect_backend() {
  case "${VMP_FORCE_BACKEND:-}" in
    nvenc|vaapi|cpu) echo "$VMP_FORCE_BACKEND"; return ;;
  esac

  # 1-frame real encodes — presence of an encoder in `ffmpeg -encoders` does not
  # prove driver support, so probe actual device init.
  if probe nvenc -init_hw_device cuda=cuda:0 -f lavfi -i testsrc2=size=128x128:rate=30 \
       -frames:v 1 -filter_hw_device cuda -vf 'format=nv12,hwupload' -c:v h264_nvenc; then
    echo nvenc; return
  fi
  if [ -e "$VAAPI_DEVICE" ]; then
    # Covers AMD/Intel iGPU (i965/mesa) and Arc (iHD); QSV rides the VAAPI path.
    if probe vaapi -init_hw_device "vaapi=va:$VAAPI_DEVICE" -filter_hw_device va \
         -f lavfi -i testsrc2=size=128x128:rate=30 -frames:v 1 \
         -vf 'format=nv12,hwupload' -c:v h264_vaapi; then
      echo vaapi; return
    fi
  fi
  echo cpu
}

GPU_BACKEND="$(detect_backend)"

# SheepIt-style warmup: one fixed 150-frame 720p encode on the detected
# backend, wall-clocked. fps lands in the heartbeat as speedFactor so the
# supervisor can rank workers (Encore itself routes by queue, not speed —
# this is ranking/capacity data, not per-job steering).
BENCH_MS=""
if [ "${VMP_SKIP_BENCHMARK:-0}" != "1" ]; then
  t0=$(date +%s%N)
  ok=1
  # A hung hw-device init would otherwise wedge startup before heartbeat_loop
  # begins — timeout counts the same as a failed encode (no speedFactor).
  case "$GPU_BACKEND" in
    nvenc)
      timeout "${VMP_BENCH_TIMEOUT_S:-60}" "$FFMPEG" -hide_banner -loglevel error -init_hw_device cuda=cuda:0 \
        -f lavfi -i testsrc2=size=1280x720:rate=30 -frames:v 150 \
        -filter_hw_device cuda -vf 'format=nv12,hwupload' \
        -c:v h264_nvenc -f null - || ok=0 ;;
    vaapi)
      timeout "${VMP_BENCH_TIMEOUT_S:-60}" "$FFMPEG" -hide_banner -loglevel error \
        -init_hw_device "vaapi=va:$VAAPI_DEVICE" -filter_hw_device va \
        -f lavfi -i testsrc2=size=1280x720:rate=30 -frames:v 150 \
        -vf 'format=nv12,hwupload' -c:v h264_vaapi -f null - || ok=0 ;;
    *)
      timeout "${VMP_BENCH_TIMEOUT_S:-60}" "$FFMPEG" -hide_banner -loglevel error \
        -f lavfi -i testsrc2=size=1280x720:rate=30 -frames:v 150 \
        -c:v libx264 -preset veryfast -f null - || ok=0 ;;
  esac
  if [ "$ok" = 1 ]; then
    BENCH_MS=$(( ($(date +%s%N) - t0) / 1000000 ))
    echo "benchmark: 150 frames in ${BENCH_MS}ms (~$((150000 / (BENCH_MS > 0 ? BENCH_MS : 1))) fps)" >&2
  else
    echo "benchmark: encode failed — reporting no speedFactor" >&2
  fi
fi

# Backend-capability queues (see encorePriorities.ts): nvenc=0, vaapi=1,
# cpu=2. Strict pinning is required — higher-prio polling can steal the other
# GPU flavor's jobs.
case "$GPU_BACKEND" in
  nvenc) default_queue=0 ;;
  vaapi) default_queue=1 ;;
  *) default_queue=2 ;;
esac
export ENCORE_SETTINGS_POLL_QUEUE="${ENCORE_SETTINGS_POLL_QUEUE:-$default_queue}"
export ENCORE_SETTINGS_POLL_HIGHER_PRIO="${ENCORE_SETTINGS_POLL_HIGHER_PRIO:-false}"
export ENCORE_SETTINGS_WORKER_DRAIN_QUEUE="${ENCORE_SETTINGS_WORKER_DRAIN_QUEUE:-true}"

# FFmpeg 8 requires hwupload's device bound explicitly; Encore global-params land before inputs.
set --
if [ "$GPU_BACKEND" = "vaapi" ]; then
  set -- \
    "--encore-settings.encoding.global-params[init_hw_device]=vaapi=va:$VAAPI_DEVICE" \
    "--encore-settings.encoding.global-params[filter_hw_device]=va"
fi

echo "worker=$WORKER_ID backend=$GPU_BACKEND pollQueue=$ENCORE_SETTINGS_POLL_QUEUE higherPrio=$ENCORE_SETTINGS_POLL_HIGHER_PRIO" >&2

heartbeat_loop() {
  [ -n "${VMP_WORKER_TOKEN:-}" ] || { echo "heartbeat: VMP_WORKER_TOKEN unset — not registering" >&2; return; }
  while true; do
    # Register while an encore-worker process is alive OR right after a clean
    # exit — the stock worker is one-shot (exits when the queue drains), so
    # alive-only gating skips nearly every heartbeat while idle. A worker that
    # fails at startup exits non-zero and never writes WORKER_OK_FILE.
    if { [ -f "$WORKER_PID_FILE" ] && kill -0 "$(cat "$WORKER_PID_FILE")" 2>/dev/null; } \
      || [ -f "$WORKER_OK_FILE" ]; then
      # Resource utilization for the supervisor dashboard. loadavg/meminfo are
      # free reads; nvidia-smi only runs on nvenc workers (vaapi has no cheap
      # util counter without intel_gpu_top).
      cpu_count=$(nproc 2>/dev/null || echo 0)
      load1=$(awk '{print $1+0}' /proc/loadavg 2>/dev/null || echo 0)
      mem_pct=$(awk '/MemTotal:/{t=$2}/MemAvailable:/{a=$2}END{if(t>0)printf "%.1f",(t-a)/t*100;else print 0}' /proc/meminfo 2>/dev/null || echo 0)
      gpu_util=null
      if [ "$GPU_BACKEND" = "nvenc" ] && command -v nvidia-smi >/dev/null 2>&1; then
        gpu_util=$(timeout 5 nvidia-smi --query-gpu=utilization.gpu --format=csv,noheader,nounits 2>/dev/null | head -n1 | tr -dc '0-9.' || true)
        [ -n "$gpu_util" ] || gpu_util=null
      fi
      # jq-encoded — a quote/backslash in WORKER_ID or VMP_WORKER_VERSION must
      # not break the JSON body (or inject fields).
      payload=$(jq -cn \
        --arg workerId "$WORKER_ID" \
        --arg hostname "$(hostname)" \
        --arg gpuBackend "$GPU_BACKEND" \
        --arg version "${VMP_WORKER_VERSION:-docker}" \
        --argjson pollQueue "$ENCORE_SETTINGS_POLL_QUEUE" \
        --argjson pollHigherPrio "$ENCORE_SETTINGS_POLL_HIGHER_PRIO" \
        --argjson cpuCount "${cpu_count:-0}" \
        --argjson load1 "${load1:-0}" \
        --argjson memPct "${mem_pct:-0}" \
        --argjson gpuUtilPct "${gpu_util:-null}" \
        --argjson benchMs "${BENCH_MS:-null}" \
        '{workerId:$workerId,hostname:$hostname,gpuBackend:$gpuBackend,pollQueue:$pollQueue,pollHigherPrio:$pollHigherPrio,version:$version,cpuCount:$cpuCount,load1:$load1,memPct:$memPct}
         + (if ($gpuUtilPct|type) == "number" and $gpuUtilPct >= 0 and $gpuUtilPct <= 100 then {gpuUtilPct:$gpuUtilPct} else {} end)
         + (if ($benchMs|type) == "number" and $benchMs > 0 then
              ((150000/$benchMs*10|round)/10) as $f
              | (if $f > 0 and $f <= 100000 then {speedFactor: $f} else {} end)
            else {} end)') \
        || { echo "heartbeat: payload encode failed" >&2; sleep "$HEARTBEAT_S"; continue; }
      curl -sf -m 5 -X POST "$SUPERVISOR_URL/api/workers/heartbeat" \
        -H "x-vmp-worker-token: $VMP_WORKER_TOKEN" -H 'content-type: application/json' \
        -d "$payload" \
        >/dev/null 2>&1 || echo "heartbeat: supervisor unreachable" >&2
    fi
    sleep "$HEARTBEAT_S"
  done
}

deregister_worker() {
  [ -n "${VMP_WORKER_TOKEN:-}" ] || return 0
  payload=$(jq -cn --arg workerId "$WORKER_ID" '{workerId:$workerId}') || return 0
  curl -sf -m 3 -X POST "$SUPERVISOR_URL/api/workers/shutdown" \
    -H "x-vmp-worker-token: $VMP_WORKER_TOKEN" -H 'content-type: application/json' \
    -d "$payload" >/dev/null 2>&1 || true
}

WORKER_PID_FILE="${WORKER_PID_FILE:-/tmp/encore-worker.pid}"
WORKER_OK_FILE="${WORKER_OK_FILE:-/tmp/encore-worker.ok}"
# Drop a marker left by an earlier run before the first heartbeat.
rm -f "$WORKER_OK_FILE"
heartbeat_loop &
heartbeat_pid=$!

worker_pid=""
forward_signal() {
  if [ -n "$heartbeat_pid" ]; then
    kill -TERM "$heartbeat_pid" 2>/dev/null || true
    wait "$heartbeat_pid" 2>/dev/null || true
  fi
  deregister_worker
  if [ -n "$worker_pid" ]; then
    kill -TERM "$worker_pid" 2>/dev/null || true
    wait "$worker_pid" 2>/dev/null || true
  fi
  exit 143
}
trap 'forward_signal' TERM INT

while true; do
  set +e
  "$ENCORE_BIN" "$@" &
  worker_pid=$!
  echo "$worker_pid" > "$WORKER_PID_FILE"
  wait "$worker_pid"
  code=$?
  worker_pid=""
  rm -f "$WORKER_PID_FILE"
  # Clean drain-exit → stay registered; crash loop → drop out of the registry.
  if [ "$code" -eq 0 ]; then touch "$WORKER_OK_FILE"; else rm -f "$WORKER_OK_FILE"; fi
  set -e
  echo "worker exited $code; restart in ${IDLE_SLEEP}s" >&2
  sleep "$IDLE_SLEEP"
done
