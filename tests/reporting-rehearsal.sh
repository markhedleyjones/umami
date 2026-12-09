#!/usr/bin/env bash
set -euo pipefail
# Disposable PostgreSQL only; no network, no host credentials, no connection URL.
root=$(cd "$(dirname "$0")/.." && pwd)
docker run --rm -i --network none --user postgres --tmpfs /scratch:rw,mode=1777,size=500m \
	-v "$root/scripts/reporting:/sql:ro" --entrypoint bash public.ecr.aws/supabase/postgres:15.19.0.016 -es <<'SH'
set -euo pipefail
initdb -D /scratch/db -A trust --no-locale >/dev/null
pg_ctl -D /scratch/db -l /scratch/log -o "-k /tmp -c listen_addresses= -c shared_preload_libraries=" -w start >/dev/null
psq(){ psql -h /tmp -XqAt -v ON_ERROR_STOP=1 "$@"; }
psq -f /sql/schema.sql
psq <<'SQL'
create table website_event(event_id uuid primary key,website_id uuid,session_id uuid,visit_id uuid,created_at timestamptz,event_type int,event_name text,url_path text);
create table event_data(website_id uuid,website_event_id uuid,data_key text,string_value text,number_value numeric);
create table session(website_id uuid,session_id uuid,os text,browser text,screen text,language text);
with base as (select '2f10d8d3-678c-4708-bc67-b9a951a519cc'::uuid site, gen_random_uuid() browser,gen_random_uuid() visit,(date_trunc('day',now() at time zone 'Asia/Tokyo')-interval '12 hours') at time zone 'Asia/Tokyo' t)
insert into website_event select md5(i::text)::uuid,case when i=6 then md5('control')::uuid else site end,browser,visit,t+i*interval '1 second',case when i<4 then 1 else 2 end,case when i=4 then 'clicked source listing' when i=5 then 'travel results' end,case when i=3 then '/ja/listing/b' else '/listing/a' end from base cross join generate_series(1,6)i;
insert into event_data select website_id,event_id,'destination_domain','source.example',null from website_event where event_name='clicked source listing';
SQL
day=$(psq -c "select (now() at time zone 'Asia/Tokyo')::date-1")
psq -v day="$day" -f /sql/day.sql >/dev/null
[[ $(psq -c 'select coverage from aki_reporting.day') == unknown ]]
psq -c "insert into aki_reporting.receipt values ('$day','fixture','verified',5,0,0)"
for run in 1 2; do psq -v day="$day" -f /sql/day.sql >/dev/null; done
[[ $(psq -c "select received||'/'||views||'/'||custom_events||'/'||browsers_with_view||'/'||visits_with_view from aki_reporting.day") == '5/3/2/1/1' ]]
[[ $(psq -c 'select count(*) from aki_reporting.step') == 3 ]]
[[ $(psq -c "select value||'/'||events from aki_reporting.dimension where event='clicked source listing'") == 'source.example/1' ]]
[[ -z $(psq -v through="$day" -f /sql/recommendation-input.sql) ]]
[[ $(psq -c "select properties->>'destination_domain' from aki_reporting.step where kind='clicked source listing'") == 'source.example' ]]
psq -c "delete from website_event where event_name='clicked source listing'";
if psq -v day="$day" -f /sql/day.sql >/dev/null 2>&1; then exit 1; fi
[[ $(psq -c 'select received from aki_reporting.day') == 5 ]]
psq -c "create table aki_reporting.step_20000101 partition of aki_reporting.step for values from ('2000-01-01') to ('2000-01-02')"
if psq -f /sql/expire-detail.sql >/dev/null 2>&1; then exit 1; fi
[[ $(psq -c "select to_regclass('aki_reporting.step_20000101') is not null") == t ]]
psq -c "insert into aki_reporting.day values ('2000-01-01','verified',0,0,0,0,0,now())"
psq -f /sql/expire-detail.sql
[[ $(psq -c "select to_regclass('aki_reporting.step_20000101') is null") == t ]]
[[ $(psq -c 'select count(*) from aki_reporting.step') == 3 ]]
echo 'Idempotent JST totals, distinct browsers/visits, source detail, site isolation, smaller-source rollback and guarded expiry passed.'
SH
