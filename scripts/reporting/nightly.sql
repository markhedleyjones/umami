-- Nightly upkeep for Akiyahopper analytics, run inside the Umami database by
-- pg_cron. Builds the daily and monthly summaries, then removes Akiyahopper's
-- individual records older than 32 days (only days that have a summary), and
-- merges summaries older than 13 months into months. Other sites are untouched.
-- Each run writes one row to aki_reporting.nightly_log.
create table if not exists aki_reporting.nightly_log (
  at timestamptz primary key default now(), ok boolean not null, detail jsonb not null
);

create or replace function aki_reporting.build_day(d date) returns jsonb language plpgsql as $fn$
declare
  site constant uuid := '2f10d8d3-678c-4708-bc67-b9a951a519cc';
  lo timestamptz := d::timestamp at time zone 'Asia/Tokyo';
  hi timestamptz := (d + 1)::timestamp at time zone 'Asia/Tokyo';
  n bigint;
begin
  perform pg_advisory_xact_lock(489317, d - date '2000-01-01');
  if d >= (now() at time zone 'Asia/Tokyo')::date then raise exception 'Day is not complete'; end if;
  drop table if exists pg_temp.snapshot, pg_temp.quality;
  create temp table snapshot on commit drop as select e.event_id,e.session_id,e.visit_id,e.created_at,e.event_type,e.event_name,
    e.url_path,e.referrer_domain,e.utm_source,e.utm_medium,e.utm_campaign,
    substring(e.url_path from '^/(?:ja/)?(?:listing|property|properties)/([a-zA-Z0-9]+)(?:/|$)') as listing_id
  from public.website_event e where e.website_id=site and e.created_at >= lo and e.created_at < hi;
  select count(*) into n from snapshot;
  -- Refuse to overwrite previously observed activity with a missing source.
  if n < coalesce((select received from aki_reporting.day where day=d),0) then
    raise exception 'Source count fell; previous reports retained';
  end if;
  insert into aki_reporting.day(day,coverage,received,views,custom_events,browsers_with_view,visits_with_view)
  select d,'unknown',count(*),count(*) filter(where event_type=1),count(*) filter(where event_type=2),
    count(distinct session_id) filter(where event_type=1),count(distinct visit_id) filter(where event_type=1) from snapshot
  on conflict(day) do update set (coverage,received,views,custom_events,browsers_with_view,visits_with_view,updated_at)=
    (excluded.coverage,excluded.received,excluded.views,excluded.custom_events,excluded.browsers_with_view,excluded.visits_with_view,now());
  delete from aki_reporting.feature where day=d;
  insert into aki_reporting.feature select d,coalesce(event_name,'(unnamed)'),count(*),count(distinct session_id),count(distinct visit_id)
  from snapshot where event_type=2 group by event_name;
  -- Known fleets (fixed window size, see the collector's knownFleet) count as bots outright.
  create temp table quality on commit drop as select e.session_id,
    coalesce(bool_or((s.screen='1600x1600' and s.language='en') or (s.screen='1280x1200' and s.language='en-US' and s.country='CN')),false)
    or coalesce(bool_or(s.os='Windows 10' and s.browser='chrome' and ((s.screen='1600x1600' and s.language='en')
      or (s.screen='1280x1200' and s.language='en-US'))),false)
      and count(distinct e.url_path) filter(where e.event_type=1 and e.url_path ~ '^/(ja/)?japan/[^/]+/')>=40
      and count(*) filter(where e.event_type=2 and e.event_name not in ('cost estimate seen','travel results','near teaser shown','map: free view'))=0
      as probable_sweep
    from public.website_event e left join public.session s on e.session_id=s.session_id and e.website_id=s.website_id
    where e.website_id=site and e.created_at >= lo and e.created_at < hi
    group by e.session_id;
  create unique index on quality(session_id);
  delete from aki_reporting.population where day=d;
  insert into aki_reporting.population select d,q.probable_sweep,count(distinct s.session_id),count(*)
    from snapshot s join quality q using(session_id) where event_type=1 group by q.probable_sweep;
  delete from aki_reporting.dimension where day=d;
  insert into aki_reporting.dimension select d,s.event_name,dd.data_key,dd.string_value,count(distinct s.visit_id),count(distinct s.event_id)
  from snapshot s join public.event_data dd on dd.website_event_id=s.event_id and dd.website_id=site
  where s.event_type=2 and dd.string_value is not null and (s.event_name,dd.data_key) in (('changed currency','currency'),('changed language','language'),
    ('changed purchase option','option'),('changed theme','to'),('clicked source listing','destination_domain'),('clicked purchase support link','provider_id'))
  group by s.event_name,dd.data_key,dd.string_value;
  delete from aki_reporting.traffic where day=d;
  with v as (select s.*,se.country,se.language,se.device,se.browser,se.os from snapshot s
    left join public.session se on se.session_id=s.session_id and se.website_id=site where s.event_type=1),
  t as (select x.dim,coalesce(nullif(x.val,''),'(none)') val,count(*) views,count(distinct v.visit_id) visits from v
    cross join lateral (values ('referrer',v.referrer_domain),('utm_source',v.utm_source),('utm_medium',v.utm_medium),('utm_campaign',v.utm_campaign),
      ('page',case when v.listing_id is not null then '(listing)' else v.url_path end),
      ('country',v.country),('language',v.language),('device',v.device),('browser',v.browser),('os',v.os),
      ('hour',to_char(v.created_at at time zone 'Asia/Tokyo','HH24'))) x(dim,val)
    group by 1,2),
  r as (select *,row_number() over (partition by dim order by views desc,val) rn from t)
  insert into aki_reporting.traffic select d,dim,case when rn<=50 then val else '(other)' end,sum(views),sum(visits)
  from r group by dim,case when rn<=50 then val else '(other)' end;
  delete from aki_reporting.listing where day=d;
  insert into aki_reporting.listing select d,listing_id,count(*),count(distinct visit_id),count(distinct visit_id) filter(where not probable_sweep)
  from snapshot join quality using(session_id) where event_type=1 and listing_id is not null group by listing_id;
  if d >= (now() at time zone 'Asia/Tokyo')::date - 30 then
    execute format('create table if not exists aki_reporting.%I partition of aki_reporting.step for values from (%L) to (%L)',
      'step_'||to_char(d,'YYYYMMDD'), d, d+1);
    delete from aki_reporting.step where day=d;
    with first_views as (select distinct on(visit_id,listing_id) * from snapshot where event_type=1 and listing_id is not null order by visit_id,listing_id,created_at,event_id),
    steps as (select * from first_views union all select * from snapshot where event_type=2 and coalesce(event_name,'') not in
      ('travel results','cost estimate seen','near teaser shown','map: free view'))
    insert into aki_reporting.step select d,s.created_at,s.event_id,s.session_id,s.visit_id,
      case when s.event_type=1 then 'first listing view' else coalesce(s.event_name,'(unnamed)') end,s.listing_id,detail.props,q.probable_sweep
    from steps s join quality q using(session_id) left join lateral (select jsonb_object_agg(dd.data_key,coalesce(to_jsonb(dd.string_value),to_jsonb(dd.number_value))) props
      from public.event_data dd where dd.website_id=site and dd.website_event_id=s.event_id
        and dd.data_key in ('listing_id','destination_domain','provider_id','language','currency','option','situation','source','to','from','premium')) detail on true;
  end if;
  if (select coalesce(sum(events),0) from aki_reporting.feature where day=d)<>(select custom_events from aki_reporting.day where day=d)
  then raise exception 'Feature reconciliation failed'; end if;
  if (select coalesce(sum(views),0) from aki_reporting.listing where day=d)<>(select count(*) from snapshot where event_type=1 and listing_id is not null)
  then raise exception 'Listing reconciliation failed'; end if;
  if (select coalesce(sum(pageviews),0) from aki_reporting.population where day=d)<>(select views from aki_reporting.day where day=d)
  then raise exception 'Traffic classification reconciliation failed'; end if;
  if exists(select from (select dimension,sum(views) v from aki_reporting.traffic where day=d group by 1) t
            where t.v<>(select views from aki_reporting.day where day=d))
  then raise exception 'Traffic dimension reconciliation failed'; end if;
  drop table if exists pg_temp.snapshot, pg_temp.quality;
  return jsonb_build_object('day',d,'received',n);
end $fn$;

create or replace function aki_reporting.build_month(m date) returns jsonb language plpgsql as $fn$
declare
  site constant uuid := '2f10d8d3-678c-4708-bc67-b9a951a519cc';
  lo timestamptz := m::timestamp at time zone 'Asia/Tokyo';
  hi timestamptz := (m + interval '1 month')::date::timestamp at time zone 'Asia/Tokyo';
begin
  insert into aki_reporting.month(month,views,visits,browsers,complete)
  select m,count(*),count(distinct visit_id),count(distinct session_id),
    coalesce((select min(created_at) from public.website_event where website_id=site) <= lo,false)
    and (m + interval '1 month')::date <= (now() at time zone 'Asia/Tokyo')::date
  from public.website_event where website_id=site and event_type=1 and created_at >= lo and created_at < hi
  on conflict(month) do update set (views,visits,browsers,complete,updated_at)=
    (excluded.views,excluded.visits,excluded.browsers,excluded.complete,now())
    where excluded.complete or not aki_reporting.month.complete;
  return jsonb_build_object('month',m);
end $fn$;

create or replace procedure aki_reporting.nightly() language plpgsql as $fn$
declare
  site constant uuid := '2f10d8d3-678c-4708-bc67-b9a951a519cc';
  today date := (now() at time zone 'Asia/Tokyo')::date;
  cutoff timestamptz;
  d date;
  n bigint;
  log jsonb := '{}';
  failed boolean := false;
  keep int;
begin
  perform set_config('statement_timeout','15min',false);
  perform set_config('lock_timeout','5s',false);
  if not pg_try_advisory_lock(489318) then
    insert into aki_reporting.nightly_log(ok,detail) values (true,'{"skipped":"already running"}');
    return;
  end if;
  -- 1. Summaries for the last three complete days (late arrivals are counted again).
  for d in select generate_series(today-3,today-1,'1 day')::date loop
    begin
      log := log || jsonb_build_object('day:'||d, aki_reporting.build_day(d));
    exception when others then
      failed := true; log := log || jsonb_build_object('day:'||d, sqlerrm);
    end;
  end loop;
  commit;
  -- 2. Last month's unique counts, while its records still exist (retried on the 1st-3rd).
  if extract(day from today) <= 3 then
    log := log || jsonb_build_object('month', aki_reporting.build_month((date_trunc('month',today) - interval '1 month')::date));
    commit;
  end if;
  -- 3. Remove old individual records, only where the day has a summary.
  -- Normally 32 days. If a traffic flood makes the database large, keep fewer
  -- days so the disk stays below the provider's automatic expansion point.
  keep := case when pg_database_size(current_database()) > 7.5e9 then 7
               when pg_database_size(current_database()) > 6e9 then 14 else 32 end;
  log := log || jsonb_build_object('days_kept',keep);
  cutoff := (today - keep)::timestamp at time zone 'Asia/Tokyo';
  loop
    with gone as (delete from public.website_event e where e.event_id in (
        select event_id from public.website_event x where x.website_id=site and x.created_at < cutoff
          and exists(select from aki_reporting.day r where r.day=(x.created_at at time zone 'Asia/Tokyo')::date)
        limit 20000) returning event_id),
      data as (delete from public.event_data dd using gone where dd.website_event_id=gone.event_id and dd.website_id=site)
    select count(*) into n from gone;
    log := jsonb_set(log,'{events_deleted}',to_jsonb(coalesce((log->>'events_deleted')::bigint,0)+n));
    commit;
    exit when n < 20000;
  end loop;
  delete from public.event_data dd where dd.website_id=site and dd.created_at < cutoff
    and not exists(select from public.website_event e where e.event_id=dd.website_event_id);
  commit;
  with gone as (select s.session_id from public.session s where s.website_id=site and s.created_at < cutoff
      and not exists(select from public.website_event e where e.session_id=s.session_id and e.website_id=site)
      and not exists(select from public.session_data sd where sd.session_id=s.session_id and sd.website_id=site and sd.created_at >= cutoff)
      limit 50000),
    sd as (delete from public.session_data x using gone g where x.session_id=g.session_id and x.website_id=site),
    ss as (delete from public.session x using gone g where x.session_id=g.session_id and x.website_id=site returning 1)
  select count(*) into n from ss;
  log := log || jsonb_build_object('sessions_deleted',n);
  commit;
  -- 4. Detail partitions older than 30 days, then daily rows older than 13 months into months.
  for d in select to_date(right(c.relname,8),'YYYYMMDD') from pg_inherits i join pg_class c on c.oid=i.inhrelid
      where i.inhparent='aki_reporting.step'::regclass and c.relname ~ '^step_[0-9]{8}$' loop
    if d < today - 30 and exists(select from aki_reporting.day where day=d) then
      execute format('drop table aki_reporting.%I','step_'||to_char(d,'YYYYMMDD'));
    end if;
  end loop;
  with moved as (delete from aki_reporting.listing where day < (date_trunc('month',today) - interval '13 months')::date returning *)
  insert into aki_reporting.listing_month select date_trunc('month',day)::date,listing_id,sum(views),sum(visits),sum(non_sweep_visits)
  from moved group by 1,2
  on conflict(month,listing_id) do update set views=listing_month.views+excluded.views,visits=listing_month.visits+excluded.visits,
    non_sweep_visits=listing_month.non_sweep_visits+excluded.non_sweep_visits;
  with moved as (delete from aki_reporting.traffic where day < (date_trunc('month',today) - interval '13 months')::date returning *)
  insert into aki_reporting.traffic_month select date_trunc('month',day)::date,dimension,value,sum(views),sum(visits)
  from moved group by 1,2,3
  on conflict(month,dimension,value) do update set views=traffic_month.views+excluded.views,visits=traffic_month.visits+excluded.visits;
  log := log || jsonb_build_object('database_bytes',pg_database_size(current_database()));
  insert into aki_reporting.nightly_log(ok,detail) values (not failed,log);
  delete from aki_reporting.nightly_log where at < now() - interval '400 days';
  commit;
  perform pg_advisory_unlock(489318);
end $fn$;
