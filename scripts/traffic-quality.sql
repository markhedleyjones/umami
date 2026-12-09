-- Read-only replay for one JST interval. A matched browser-day is a probable
-- catalogue sweep, not proof about the individual browser or its country.
-- psql variables: site, start_at, end_at. Keep this classifier versioned.
with browser_days as (
  select (e.created_at at time zone 'Asia/Tokyo')::date as local_day, e.session_id,
         count(*) filter (where e.event_type=1) as views,
         count(distinct e.url_path) filter (where e.event_type=1 and e.url_path ~ '^/(ja/)?japan/[^/]+/') as areas,
         count(*) filter (where e.event_type=2 and e.event_name not in
           ('cost estimate seen','travel results','near teaser shown','map: free view')) as other_events,
         bool_or(s.os='Windows 10' and s.browser='chrome' and
                 ((s.screen='1600x1600' and s.language='en') or (s.screen='1280x1200' and s.language='en-US'))) as profile
  from website_event e left join session s on e.session_id=s.session_id and e.website_id=s.website_id
  where e.website_id=:'site'::uuid and e.created_at>=:'start_at'::timestamptz and e.created_at<:'end_at'::timestamptz
  group by 1,2
), labelled as (
  select *, coalesce(profile and areas>=40 and other_events=0,false) as probable_sweep from browser_days
)
select local_day, sum(views) as observed_views,
       sum(case when probable_sweep then views else 0 end) as probable_sweep_views,
       sum(case when not probable_sweep then views else 0 end) as remaining_views,
       count(*) filter (where probable_sweep) as probable_sweep_browser_days
from labelled group by local_day order by local_day;
