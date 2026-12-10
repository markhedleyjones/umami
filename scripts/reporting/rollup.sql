-- Merge daily listing and traffic rows older than 13 months into monthly rows.
-- Atomic and repeatable: rows move in one transaction.
\set ON_ERROR_STOP on
begin;
set local lock_timeout='2s';
select (date_trunc('month',(now() at time zone 'Asia/Tokyo')::date) - interval '13 months')::date as before \gset
with moved as (delete from aki_reporting.listing where day < :'before'::date returning *)
insert into aki_reporting.listing_month select date_trunc('month',day)::date,listing_id,sum(views),sum(visits),sum(non_sweep_visits)
from moved group by 1,2
on conflict(month,listing_id) do update set views=listing_month.views+excluded.views,visits=listing_month.visits+excluded.visits,
  non_sweep_visits=listing_month.non_sweep_visits+excluded.non_sweep_visits;
with moved as (delete from aki_reporting.traffic where day < :'before'::date returning *)
insert into aki_reporting.traffic_month select date_trunc('month',day)::date,dimension,value,sum(views),sum(visits)
from moved group by 1,2,3
on conflict(month,dimension,value) do update set views=traffic_month.views+excluded.views,visits=traffic_month.visits+excluded.visits;
commit;
