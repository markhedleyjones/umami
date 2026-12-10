-- Count one JST month's page views, visits and unique browsers from individual
-- records. A month whose records are already partly gone is marked incomplete
-- and never replaces a complete count.
\set ON_ERROR_STOP on
begin;
set local statement_timeout='5min';
insert into aki_reporting.month(month,views,visits,browsers,complete)
select :'month'::date,count(*),count(distinct visit_id),count(distinct session_id),
  coalesce((select min(created_at) from public.website_event where website_id='2f10d8d3-678c-4708-bc67-b9a951a519cc')
    <= (:'month'::date::timestamp at time zone 'Asia/Tokyo'),false)
  and (:'month'::date + interval '1 month')::date <= (now() at time zone 'Asia/Tokyo')::date
from public.website_event where website_id='2f10d8d3-678c-4708-bc67-b9a951a519cc' and event_type=1
  and created_at >= (:'month'::date::timestamp at time zone 'Asia/Tokyo')
  and created_at < ((:'month'::date + interval '1 month')::date::timestamp at time zone 'Asia/Tokyo')
on conflict(month) do update set (views,visits,browsers,complete,updated_at)=
  (excluded.views,excluded.visits,excluded.browsers,excluded.complete,now())
  where excluded.complete or not aki_reporting.month.complete;
commit;
