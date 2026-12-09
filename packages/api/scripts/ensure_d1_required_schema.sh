#!/usr/bin/env bash
# Idempotent D1 schema the current API Worker requires.
#
# IMPORTANT (remote/staging/production):
#   Prefer this script (and the Worker cron ensure). Do NOT run
#   `wrangler d1 migrations apply` against a DB whose schema was already
#   created via `d1 execute --file` / ensure — non-idempotent CREATE TABLE
#   migrations (e.g. 0067 irl_events) will fail with "already exists" while
#   leaving later migrations (e.g. 0068 otp_hash) unapplied in Wrangler history.
#   If that already happened, see DEPLOYMENT.md and
#   scripts/repair_d1_wrangler_migration_history.sh.
#
# Historical migrations/*.sql were applied with `d1 execute --file` and are not
# Wrangler migration history. This script only adds missing columns/tables.
set -euo pipefail

DB_NAME="${DB_NAME:-video-subscription-db}"
MODE_FLAG="--remote"
if [[ "${1:-}" == "--local" ]]; then
  MODE_FLAG="--local"
elif [[ "${1:-}" == "--remote" || -z "${1:-}" ]]; then
  MODE_FLAG="--remote"
else
  echo "Usage: $0 [--remote|--local]" >&2
  exit 2
fi

run_scalar() {
  local sql="$1"
  npx wrangler d1 execute "$DB_NAME" "$MODE_FLAG" --command "$sql" --json \
    | node -e '
      const fs = require("fs");
      const input = fs.readFileSync(0, "utf8").trim();
      const payload = JSON.parse(input);
      const firstResult = payload?.[0]?.results?.[0] ?? {};
      const firstValue = Object.values(firstResult)[0];
      process.stdout.write(String(firstValue ?? 0));
    '
}

column_exists() {
  local table="$1"
  local column="$2"
  local n
  n="$(run_scalar "SELECT COUNT(*) AS n FROM pragma_table_info('$table') WHERE name = '$column';")"
  [[ "$n" == "1" ]]
}

echo "[ensure-d1] ${DB_NAME} (${MODE_FLAG})"

if column_exists users deletion_pending; then
  echo "[ensure-d1] users.deletion_pending already present"
else
  echo "[ensure-d1] adding users.deletion_pending"
  npx wrangler d1 execute "$DB_NAME" "$MODE_FLAG" --command \
    "ALTER TABLE users ADD COLUMN deletion_pending INTEGER NOT NULL DEFAULT 0;"
fi

if column_exists magic_link_tokens otp_hash; then
  echo "[ensure-d1] magic_link_tokens.otp_hash already present"
else
  echo "[ensure-d1] adding magic_link_tokens.otp_hash"
  npx wrangler d1 execute "$DB_NAME" "$MODE_FLAG" --command \
    "ALTER TABLE magic_link_tokens ADD COLUMN otp_hash TEXT;"
fi

if column_exists videos raw_source_key; then
  echo "[ensure-d1] videos.raw_source_key already present"
else
  echo "[ensure-d1] adding videos.raw_source_key"
  npx wrangler d1 execute "$DB_NAME" "$MODE_FLAG" --command \
    "ALTER TABLE videos ADD COLUMN raw_source_key TEXT;"
fi

if column_exists videos pipeline_mode; then
  echo "[ensure-d1] videos.pipeline_mode already present"
else
  echo "[ensure-d1] adding videos.pipeline_mode"
  npx wrangler d1 execute "$DB_NAME" "$MODE_FLAG" --command \
    "ALTER TABLE videos ADD COLUMN pipeline_mode TEXT;"
fi

if column_exists videos encoding_progress; then
  echo "[ensure-d1] videos.encoding_progress already present"
else
  echo "[ensure-d1] adding videos.encoding_progress"
  npx wrangler d1 execute "$DB_NAME" "$MODE_FLAG" --command \
    "ALTER TABLE videos ADD COLUMN encoding_progress REAL;"
fi

if column_exists videos hls_renditions; then
  echo "[ensure-d1] videos.hls_renditions already present"
else
  echo "[ensure-d1] adding videos.hls_renditions"
  npx wrangler d1 execute "$DB_NAME" "$MODE_FLAG" --command \
    "ALTER TABLE videos ADD COLUMN hls_renditions TEXT;"
fi

# Partial index is optional; ignore failure if the column was just added on a
# dialect that rejects IF NOT EXISTS on indexes (D1 accepts it).
npx wrangler d1 execute "$DB_NAME" "$MODE_FLAG" --command \
  "CREATE INDEX IF NOT EXISTS idx_magic_link_otp_hash ON magic_link_tokens(otp_hash) WHERE otp_hash IS NOT NULL;" \
  >/dev/null || echo "[ensure-d1] idx_magic_link_otp_hash skipped/already ok"

echo "[ensure-d1] ensuring Step 10 tables/indexes"
npx wrangler d1 execute "$DB_NAME" "$MODE_FLAG" --file=./scripts/ensure_d1_step10_tables.sql

echo "[ensure-d1] ensuring Club entitlement tables/indexes (IRL + playback sessions)"
npx wrangler d1 execute "$DB_NAME" "$MODE_FLAG" --file=./scripts/ensure_d1_club_entitlements.sql

# Wrangler history — when d1_migrations exists (someone ran `migrations apply`
# before), stamp the media-pipeline migrations this script covers so a later
# apply does not re-run their unguarded ALTERs. Skip silently on DBs that
# never initialized Wrangler history.
table_exists() {
  local table="$1"
  local n
  n="$(run_scalar "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = '$table';")"
  [[ "$n" == "1" ]]
}
migration_stamp() {
  local name="$1"
  table_exists d1_migrations || return 0
  local n
  n="$(run_scalar "SELECT COUNT(*) AS n FROM d1_migrations WHERE name = '$name';")"
  [[ "$n" == "0" ]] || return 0
  echo "[ensure-d1] stamping migration history: $name"
  npx wrangler d1 execute "$DB_NAME" "$MODE_FLAG" --command \
    "INSERT INTO d1_migrations (name) VALUES ('$name');"
}
if column_exists videos raw_source_key; then
  migration_stamp "0069_video_raw_source_key.sql"
fi
if column_exists videos pipeline_mode; then
  migration_stamp "0070_video_pipeline_mode.sql"
fi
if column_exists videos encoding_progress; then
  migration_stamp "0071_video_encoding_progress.sql"
fi
if column_exists videos hls_renditions; then
  migration_stamp "0072_video_hls_renditions.sql"
fi

echo "[ensure-d1] done"
