-- Only retire managed detail partitions. A missing daily report or coverage
-- receipt leaves the detail in place for investigation.
\set ON_ERROR_STOP on
begin;
set local lock_timeout='2s';
do $$ declare p record; d date; begin
  for p in select c.relname from pg_inherits i join pg_class c on c.oid=i.inhrelid
    where i.inhparent='aki_reporting.step'::regclass and c.relnamespace='aki_reporting'::regnamespace
  loop
    if p.relname !~ '^step_[0-9]{8}$' then raise exception 'Unexpected partition name'; end if;
    d=to_date(right(p.relname,8),'YYYYMMDD');
    if d >= (now() at time zone 'Asia/Tokyo')::date - 30 then continue; end if;
    perform pg_advisory_xact_lock(489317,d-date '2000-01-01');
    if not exists(select 1 from aki_reporting.day where day=d and coverage='verified') then
      raise exception 'Missing verified summary for %',d;
    end if;
    execute format('drop table aki_reporting.%I',p.relname);
  end loop;
end $$;
commit;
