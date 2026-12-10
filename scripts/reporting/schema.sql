-- Reporting tables are separate from Umami's collector and dashboard tables.
create schema if not exists aki_reporting;
-- Reconciler-owned, separate from the nightly reporting writer. A missing
-- receipt (including a collection pause) never certifies a zero-traffic day.
create table if not exists aki_reporting.receipt (
  day date primary key, policy_version text not null,
  coverage text not null check (coverage in ('verified','partial')),
  expected_event_rows bigint not null check(expected_event_rows>=0),
  screened bigint not null check(screened>=0), limited bigint not null check(limited>=0),
  check(coverage<>'verified' or limited=0)
);
create table if not exists aki_reporting.day (
  day date primary key, coverage text not null check (coverage in ('verified','partial','unknown')),
  received bigint not null, views bigint not null, custom_events bigint not null,
  browsers_with_view bigint not null, visits_with_view bigint not null,
  updated_at timestamptz not null default now()
);
create table if not exists aki_reporting.feature (
  day date not null references aki_reporting.day on delete cascade,
  name text not null, events bigint not null, browsers bigint not null, visits bigint not null,
  primary key(day,name)
);
create table if not exists aki_reporting.listing (
  day date not null references aki_reporting.day on delete cascade,
  listing_id text not null, views bigint not null, visits bigint not null, non_sweep_visits bigint not null,
  primary key(day,listing_id)
);
create table if not exists aki_reporting.step (
  day date not null, at timestamptz not null, event_id uuid not null,
  browser_id uuid not null, visit_id uuid not null, kind text not null,
  listing_id text, properties jsonb, probable_sweep boolean not null, primary key(day,event_id)
) partition by range(day);
create table if not exists aki_reporting.population (
  day date not null references aki_reporting.day on delete cascade,
  probable_sweep boolean not null, browser_days int not null, pageviews bigint not null,
  primary key(day,probable_sweep)
);
create table if not exists aki_reporting.dimension (
  day date not null references aki_reporting.day on delete cascade,
  event text not null, attribute text not null, value text not null, visits bigint not null, events bigint not null,
  primary key(day,event,attribute,value)
);
-- Page-view traffic by source, place, device, page and hour. Each dimension
-- keeps its top 50 values per day; the rest are counted under '(other)'.
create table if not exists aki_reporting.traffic (
  day date not null references aki_reporting.day on delete cascade,
  dimension text not null, value text not null, views bigint not null, visits bigint not null,
  primary key(day,dimension,value)
);
-- Unique counts cannot be added up from days, so each month is counted while
-- its individual records still exist. complete=false when records were missing.
create table if not exists aki_reporting.month (
  month date primary key, views bigint not null, visits bigint not null, browsers bigint not null,
  complete boolean not null, updated_at timestamptz not null default now()
);
-- Daily listing and traffic rows older than 13 months are merged into months.
create table if not exists aki_reporting.listing_month (
  month date not null, listing_id text not null, views bigint not null, visits bigint not null,
  non_sweep_visits bigint not null, primary key(month,listing_id)
);
create table if not exists aki_reporting.traffic_month (
  month date not null, dimension text not null, value text not null, views bigint not null,
  visits bigint not null, primary key(month,dimension,value)
);
