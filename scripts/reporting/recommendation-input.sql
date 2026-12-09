-- Read-only candidate for the nightly builder. A null result means retain
-- the previous cache; a verified empty section is a different result.
with bounds as (select :'through'::date as last_day),
coverage as (select count(*)=30 and bool_and(coverage='verified') and
  bool_and(day < last_day-13 or to_regclass('aki_reporting.step_'||to_char(day,'YYYYMMDD')) is not null) as complete from aki_reporting.day,bounds
  where day between last_day-29 and last_day),
popular as (select listing_id,sum(non_sweep_visits) as n from aki_reporting.listing,bounds
  where day between last_day-29 and last_day group by 1 having sum(non_sweep_visits)>0 order by n desc,listing_id limit 500),
seen as (select distinct browser_id,listing_id from aki_reporting.step,bounds
  where day between last_day-13 and last_day and kind='first listing view' and not probable_sweep and listing_id is not null),
eligible as (select browser_id from seen group by 1 having count(*) between 2 and 16),
pairs as (select a.listing_id as a,b.listing_id as b,count(*) as n from eligible e join seen a using(browser_id)
  join seen b using(browser_id) where a.listing_id < b.listing_id group by 1,2 having count(*)>=2),
edges as (select a,b,n from pairs union all select b,a,n from pairs),
ranked as (select *,row_number() over(partition by a order by n desc,b) as pos from edges),
neighbours as (select a,jsonb_agg(b order by pos) as ids from ranked where pos<=5 group by a)
select case when complete then jsonb_build_object('through',last_day,'property_views',
  coalesce((select jsonb_object_agg(listing_id,n) from popular),'{}'::jsonb),'coviewed_properties',
  coalesce((select jsonb_object_agg(a,ids) from neighbours),'{}'::jsonb)) end from coverage,bounds;
