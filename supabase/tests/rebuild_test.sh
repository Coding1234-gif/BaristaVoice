#!/bin/bash
# Builds an empty local database from supabase/baseline/ and checks it.
# Needs Postgres 17 (brew install postgresql@17). Touches nothing remote.
#   bash supabase/tests/rebuild_test.sh
set -euo pipefail
export LC_ALL=en_US.UTF-8
PATH="${PG_BIN:-/opt/homebrew/opt/postgresql@17/bin}:$PATH"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d /tmp/bvpg.XXXXXX)"
trap 'pg_ctl -D "$TMP/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$TMP"' EXIT

initdb -D "$TMP/data" -U postgres --auth=trust >/dev/null
pg_ctl -D "$TMP/data" -l "$TMP/server.log" -o "-k $TMP -c listen_addresses=''" -w start >/dev/null
run() { psql -h "$TMP" -U postgres -X -q -v ON_ERROR_STOP=1 "$@"; }
for role in anon authenticated "service_role bypassrls" supabase_admin; do run -d postgres -c "create role $role"; done
run -d postgres -c "create database rebuild"
run -d rebuild -f "$ROOT/tests/local_platform_stub.sql"
run -d rebuild -f "$ROOT/baseline/01_public_schema.sql" >/dev/null
run -d rebuild -f "$ROOT/baseline/02_outside_public.sql"
run -d rebuild -f "$ROOT/baseline/02_outside_public.sql" 2>/dev/null   # safe to re-run

# If the raw export is present, the rebuilt permissions and structure must match it.
if [ -f "$ROOT/live_schema.sql" ]; then
  pg_dump -h "$TMP" -U postgres -d rebuild --schema-only --schema=public -f "$TMP/again.sql"
  # Ignore version lines, random tokens, and supabase_admin defaults (Supabase sets those itself).
  strip() { grep -vE '^(-- Dumped|\\(un)?restrict|ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin|REVOKE USAGE ON SCHEMA public FROM PUBLIC|-- Name: DEFAULT PRIVILEGES.*supabase_admin)' "$1" | grep -vE '^(--)?$|^GRANT USAGE ON SCHEMA public '; }
  # Schema grants can come out in a different order, so compare them as a set.
  schema_grants() { grep '^GRANT USAGE ON SCHEMA public ' "$1" | sort; }
  if diff <(strip "$ROOT/live_schema.sql") <(strip "$TMP/again.sql") \
     && diff <(schema_grants "$ROOT/live_schema.sql") <(schema_grants "$TMP/again.sql"); then
    echo "PASS: rebuilt public schema matches the live export"
  else
    echo "FAIL: rebuilt public schema differs from the live export"; exit 1
  fi
fi

out="$(run -d rebuild -At -f "$ROOT/tests/signup_and_policies_test.sql")"
echo "$out"
if grep -q '^FAIL' <<<"$out"; then exit 1; fi

echo "--- storage, realtime and extensions, as capture_outside_public.sql sees them"
run -d rebuild -At -f "$ROOT/capture_outside_public.sql"
