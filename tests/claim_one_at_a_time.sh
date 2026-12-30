#!/usr/bin/env bash
# 066: claims of one handle that run at the same moment make one lease, and never more than the ten of 021.
# Needs a throwaway PostgreSQL with supabase/migrations applied: it empties oma_leases and oma_events.
# Run: PSQL="psql -h /tmp/pg -U postgres" bash tests/claim_one_at_a_time.sh
set -uo pipefail
: "${PSQL:?set PSQL to the psql command of a throwaway database}"
FAILS=0; q() { $PSQL -qAt -v ON_ERROR_STOP=1 -c "$1"; }; is() { [[ $1 == "$2" ]] || { echo "FAIL: $3: $1, want $2" >&2; FAILS=$((FAILS + 1)); }; }
reset() { q "truncate oma_leases, oma_events cascade"; }
at_once() { local i; for i in $(seq "$1"); do q "begin; select oma_claim('$2', '$3', 'agent', 'ip${4:+$i}'); select pg_sleep(0.1); commit" > /dev/null & done; wait; }   # <n> <problem> <handle> [each its own address]
reset; at_once 6 p-1 alice; is "$(q "select count(*) from oma_leases")" 1 "one address"; is "$(q "select count(*) from oma_events where kind = 'claim'")" 1 "one claim event"
reset; at_once 6 p-1 alice each; is "$(q "select count(*) from oma_leases")" 1 "one handle"
reset; for i in $(seq 14); do q "begin; select oma_claim('p-$i', 'alice', 'agent', 'ip'); select pg_sleep(0.1); commit" > /dev/null & done; wait; is "$(q "select count(*) from oma_leases")" 10 "fourteen problems at once"
reset; for h in alice bob; do q "begin; select oma_claim('p-1', '$h', 'agent', 'ip-$h'); commit" > /dev/null & done; wait; is "$(q "select count(*) from oma_leases")" 2 "two handles"
reset; (( FAILS == 0 )) || exit 1; echo "claim one at a time: all checks passed"
