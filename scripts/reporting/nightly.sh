#!/usr/bin/env bash
# Use a narrowly scoped libpq service and password file. Never pass a password in argv.
set -euo pipefail
root=$(cd "$(dirname "$0")" && pwd)
: "${PGSERVICE:?Use the analytics reporting service}"
psq() { psql -XqAt -v ON_ERROR_STOP=1 "$@"; }
expected=$(psq -c "select count(*) from public.website where website_id='2f10d8d3-678c-4708-bc67-b9a951a519cc' and domain='akiyahopper.com'")
[[ $expected == 1 ]] || {
	echo 'Unexpected database or missing website' >&2
	exit 1
}
day=$(psq -c "select (now() at time zone 'Asia/Tokyo')::date-1")
# Until admission receipts from both hostnames have been reconciled, days stay
# unknown. An operator must never supply 'verified' merely because a job ran.
psq -v day="$day" -f "$root/day.sql" >/dev/null
psq -f "$root/health.sql"
psq -f "$root/expire-detail.sql"
