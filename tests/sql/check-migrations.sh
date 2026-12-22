#!/usr/bin/env bash
# Verifies two paths against real PostgreSQL:
#   1) fresh install: stubs + every migration twice (idempotency) + smoke test.
#   2) upgrade: stubs + all migrations up to 20261211150000 + seeded old data,
#      then every later migration twice (idempotent) + upgrade assertions.
# Usage: PGHOST=… PGPORT=… PGUSER=… PGDATABASE=… tests/sql/check-migrations.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
run() { psql -v ON_ERROR_STOP=1 -q "$@"; }
run_db() { local db="$1"; shift; psql -v ON_ERROR_STOP=1 -q -d "$db" "$@"; }
base_db="${PGDATABASE:-saeed}"
upgrade_db="${base_db}_upgrade"
new_migration="supabase/migrations/20261221000000_nexa_atomic_memory_and_inline_claim.sql"
apply_file() {
  local db="$1" file="$2"
  # pg_cron / pg_net are Supabase-managed extensions; stubs.sql provides cron.*.
  sed -E '/CREATE EXTENSION IF NOT EXISTS pg_(cron|net)/d' "$file" | run_db "$db" -f -
}

# --- 1) Fresh install -------------------------------------------------------
run -f tests/sql/stubs.sql
for pass in 1 2; do
  for f in supabase/migrations/*.sql; do
    apply_file "$base_db" "$f" || { echo "::error::fresh migration failed (pass $pass): $f"; exit 1; }
  done
  echo "PASS $pass: fresh install migrations applied"
done
run -f tests/sql/smoke.sql
run -f tests/sql/inbox-notes.sql

# --- 2) Upgrade from the previous production schema -------------------------
run -d postgres -c "DROP DATABASE IF EXISTS \"$upgrade_db\";"
run -d postgres -c "CREATE DATABASE \"$upgrade_db\";"
run_db "$upgrade_db" -f tests/sql/stubs.sql
for f in supabase/migrations/*.sql; do
  stamp="$(basename "$f" | sed -E 's/^([0-9]{14})_.*/\1/')"
  if [[ "$stamp" > "20261211150000" ]]; then continue; fi
  apply_file "$upgrade_db" "$f" || { echo "::error::pre-upgrade migration failed: $f"; exit 1; }
done
run_db "$upgrade_db" -f tests/sql/upgrade-seed.sql
for pass in 1 2; do
  for f in supabase/migrations/*.sql; do
    stamp="$(basename "$f" | sed -E 's/^([0-9]{14})_.*/\1/')"
    if [[ "$stamp" > "20261211150000" ]]; then
      apply_file "$upgrade_db" "$f" || { echo "::error::upgrade migration failed (pass $pass): $f"; exit 1; }
    fi
  done
  echo "PASS upgrade $pass: new migrations applied on existing data"
done
run_db "$upgrade_db" -f tests/sql/upgrade-verify.sql
run_db "$upgrade_db" -f tests/sql/smoke.sql
run_db "$upgrade_db" -f tests/sql/inbox-notes.sql
echo "PASS: fresh install, incremental upgrade, idempotency and smoke tests"
