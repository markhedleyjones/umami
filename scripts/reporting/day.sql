-- Rebuild one completed JST day in a consistent snapshot. Source tables are
-- read-only here. Never infer that a day was fully collected from row counts.
\set ON_ERROR_STOP on
begin isolation level repeatable read;
set local lock_timeout='2s';
set local statement_timeout='2min';
select pg_advisory_xact_lock(489317, (:'day'::date - date '2000-01-01'));
select set_config('aki.day', :'day', true);
do $$ begin
  if current_setting('aki.day')::date >= (now() at time zone 'Asia/Tokyo')::date then raise exception 'Day is not complete'; end if;
end $$;
create temp table snapshot on commit drop as select e.event_id,e.session_id,e.visit_id,e.created_at,e.event_type,e.event_name,
  e.url_path,e.referrer_domain,e.utm_source,e.utm_medium,e.utm_campaign,
  substring(e.url_path from '^/(?:ja/)?(?:listing|property|properties)/([a-zA-Z0-9]+)(?:/|$)') as listing_id
from public.website_event e where e.website_id='2f10d8d3-678c-4708-bc67-b9a951a519cc'
  and e.created_at >= (:'day'::date::timestamp at time zone 'Asia/Tokyo')
  and e.created_at < ((:'day'::date+1)::timestamp at time zone 'Asia/Tokyo');
-- Refuse to overwrite previously observed activity with a missing source.
do $$ begin
  if (select count(*) from snapshot) < coalesce((select received from aki_reporting.day where day=current_setting('aki.day')::date),0)
  then raise exception 'Source count fell; previous reports retained'; end if;
  if exists(select from aki_reporting.receipt r where r.day=current_setting('aki.day')::date
            and r.expected_event_rows<>(select count(*) from snapshot)) then raise exception 'Source and coverage receipt disagree'; end if;
end $$;
insert into aki_reporting.day(day,coverage,received,views,custom_events,browsers_with_view,visits_with_view)
select :'day'::date,coalesce((select coverage from aki_reporting.receipt where day=:'day'::date),'unknown'),count(*),count(*) filter(where event_type=1),count(*) filter(where event_type=2),
  count(distinct session_id) filter(where event_type=1),count(distinct visit_id) filter(where event_type=1) from snapshot
on conflict(day) do update set (coverage,received,views,custom_events,browsers_with_view,visits_with_view,updated_at)=
  (excluded.coverage,excluded.received,excluded.views,excluded.custom_events,excluded.browsers_with_view,excluded.visits_with_view,now());
delete from aki_reporting.feature where day=:'day'::date;
insert into aki_reporting.feature select :'day'::date,coalesce(event_name,'(unnamed)'),count(*),count(distinct session_id),count(distinct visit_id)
from snapshot where event_type=2 group by event_name;
create temp table quality on commit drop as select e.session_id,
  coalesce(bool_or(s.os='Windows 10' and s.browser='chrome' and ((s.screen='1600x1600' and s.language='en')
    or (s.screen='1280x1200' and s.language='en-US'))),false)
    and count(distinct e.url_path) filter(where e.event_type=1 and e.url_path ~ '^/(ja/)?japan/[^/]+/')>=40
    and count(*) filter(where e.event_type=2 and e.event_name not in ('cost estimate seen','travel results','near teaser shown','map: free view'))=0
    as probable_sweep
  from public.website_event e left join public.session s on e.session_id=s.session_id and e.website_id=s.website_id
  where e.website_id='2f10d8d3-678c-4708-bc67-b9a951a519cc'
    and e.created_at >= (:'day'::date::timestamp at time zone 'Asia/Tokyo') and e.created_at < ((:'day'::date+1)::timestamp at time zone 'Asia/Tokyo')
  group by e.session_id;
create unique index on quality(session_id);
delete from aki_reporting.population where day=:'day'::date;
insert into aki_reporting.population select :'day'::date,q.probable_sweep,count(distinct s.session_id),count(*)
  from snapshot s join quality q using(session_id) where event_type=1 group by q.probable_sweep;
delete from aki_reporting.dimension where day=:'day'::date;
insert into aki_reporting.dimension select :'day'::date,s.event_name,d.data_key,d.string_value,count(distinct s.visit_id),count(distinct s.event_id)
from snapshot s join public.event_data d on d.website_event_id=s.event_id and d.website_id='2f10d8d3-678c-4708-bc67-b9a951a519cc'
where s.event_type=2 and d.string_value is not null and (s.event_name,d.data_key) in (('changed currency','currency'),('changed language','language'),
  ('changed purchase option','option'),('changed theme','to'),('clicked source listing','destination_domain'),('clicked purchase support link','provider_id'))
group by s.event_name,d.data_key,d.string_value;
delete from aki_reporting.traffic where day=:'day'::date;
with v as (select s.*,se.country,se.language,se.device,se.browser,se.os from snapshot s
  left join public.session se on se.session_id=s.session_id and se.website_id='2f10d8d3-678c-4708-bc67-b9a951a519cc' where s.event_type=1),
d as (select x.dim,coalesce(nullif(x.val,''),'(none)') val,count(*) views,count(distinct v.visit_id) visits from v
  cross join lateral (values ('referrer',v.referrer_domain),('utm_source',v.utm_source),('utm_medium',v.utm_medium),('utm_campaign',v.utm_campaign),
    -- Listing pages are counted per listing above; here they are one page type.
    ('page',case when v.listing_id is not null then '(listing)' else v.url_path end),
    ('country',v.country),('language',v.language),('device',v.device),('browser',v.browser),('os',v.os),
    ('hour',to_char(v.created_at at time zone 'Asia/Tokyo','HH24'))) x(dim,val)
  group by 1,2),
r as (select *,row_number() over (partition by dim order by views desc,val) rn from d)
-- '(other)' visits add up per value, so a visit seen under two rare values counts twice.
insert into aki_reporting.traffic select :'day'::date,dim,case when rn<=50 then val else '(other)' end,sum(views),sum(visits)
from r group by dim,case when rn<=50 then val else '(other)' end;
delete from aki_reporting.listing where day=:'day'::date;
insert into aki_reporting.listing select :'day'::date,listing_id,count(*),count(distinct visit_id),count(distinct visit_id) filter(where not probable_sweep)
from snapshot join quality using(session_id) where event_type=1 and listing_id is not null group by listing_id;
select :'day'::date >= (now() at time zone 'Asia/Tokyo')::date - 30 as keep_steps \gset
\if :keep_steps
select format('create table if not exists aki_reporting.%I partition of aki_reporting.step for values from (%L) to (%L)',
  'step_'||to_char(:'day'::date,'YYYYMMDD'), :'day'::date, :'day'::date+1) \gexec
delete from aki_reporting.step where day=:'day'::date;
with first_views as (select distinct on(visit_id,listing_id) * from snapshot where event_type=1 and listing_id is not null order by visit_id,listing_id,created_at,event_id),
-- Keep new feature names by default; known passive displays still have complete feature totals above.
steps as (select * from first_views union all select * from snapshot where event_type=2 and coalesce(event_name,'') not in
  ('travel results','cost estimate seen','near teaser shown','map: free view'))
insert into aki_reporting.step select :'day'::date,s.created_at,s.event_id,s.session_id,s.visit_id,
  case when s.event_type=1 then 'first listing view' else coalesce(s.event_name,'(unnamed)') end,s.listing_id,detail.props,q.probable_sweep
from steps s join quality q using(session_id) left join lateral (select jsonb_object_agg(d.data_key,coalesce(to_jsonb(d.string_value),to_jsonb(d.number_value))) props
  from public.event_data d where d.website_id='2f10d8d3-678c-4708-bc67-b9a951a519cc' and d.website_event_id=s.event_id
    and d.data_key in ('listing_id','destination_domain','provider_id','language','currency','option','situation','source','to','from','premium')) detail on true;
\endif
do $$ declare d date:=current_setting('aki.day')::date; begin
  if (select coalesce(sum(events),0) from aki_reporting.feature where day=d)<>(select custom_events from aki_reporting.day where day=d)
  then raise exception 'Feature reconciliation failed'; end if;
  if (select coalesce(sum(views),0) from aki_reporting.listing where day=d)<>(select count(*) from snapshot where event_type=1 and listing_id is not null)
  then raise exception 'Listing reconciliation failed'; end if;
  if (select coalesce(sum(pageviews),0) from aki_reporting.population where day=d)<>(select views from aki_reporting.day where day=d)
  then raise exception 'Traffic classification reconciliation failed'; end if;
  if exists(select from (select dimension,sum(views) v from aki_reporting.traffic where day=d group by 1) t
            where t.v<>(select views from aki_reporting.day where day=d))
  then raise exception 'Traffic dimension reconciliation failed'; end if;
end $$;
commit;
