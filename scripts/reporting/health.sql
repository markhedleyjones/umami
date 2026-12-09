-- Machine-readable read-only heartbeat. Missing or partial collection is not zero traffic.
with expected as (select (now() at time zone 'Asia/Tokyo')::date-1 as yesterday),
storage as (select pg_database_size(current_database()) as database_bytes,
  coalesce(sum(pg_total_relation_size(c.oid)),0) as reporting_bytes from pg_class c
  where c.relkind='r' and c.relnamespace='aki_reporting'::regnamespace),
state as (select yesterday, d.coverage,d.updated_at,d.received,d.views,d.custom_events from expected
  left join aki_reporting.day d on d.day=yesterday)
select jsonb_build_object('date',yesterday,'status',case when coverage is null then 'missing' else coverage end,
  'observed_views',views,'received',received,'custom_events',custom_events,'last_summary_at',updated_at,
  'database_bytes',database_bytes,'reporting_bytes',reporting_bytes) from state,storage;
