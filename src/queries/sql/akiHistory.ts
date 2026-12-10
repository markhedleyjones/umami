// Long-term totals for the Akiyahopper site.
//
// Individual events are kept for a limited window (see scripts/reporting/nightly.sql);
// older days survive only as daily and monthly totals in the aki_reporting schema.
// These helpers add those totals to the overview chart, the headline numbers and the
// "All time" range, for days before the oldest stored event. Filtered views, bounce
// rate and visit duration need individual events, so they cover the stored window only.
import { FILTER_COLUMNS } from '@/lib/constants';
import prisma from '@/lib/prisma';
import type { QueryFilters } from '@/lib/types';

export const HISTORY_WEBSITE_ID = '2f10d8d3-678c-4708-bc67-b9a951a519cc';

export interface HistoryDay {
  day: string; // YYYY-MM-DD, Japan calendar day
  views: number;
  visits: number;
  browsers: number;
}

export interface HistoryMonth {
  month: string; // YYYY-MM-01
  browsers: number;
  complete: boolean;
}

type Series = { x: string; y: number }[];

const BUCKET_UNITS = ['day', 'month', 'year'];

export function usesHistory(websiteId: string, filters: QueryFilters = {}) {
  if (websiteId !== HISTORY_WEBSITE_ID) return false;
  if (filters.unit && !BUCKET_UNITS.includes(filters.unit)) return false;

  const set = (value: unknown) => value !== undefined && value !== null && value !== '';
  const filtered =
    Object.entries(filters).some(
      ([key, value]) =>
        set(value) &&
        (key.replace(/\d+$/, '') in FILTER_COLUMNS ||
          key.startsWith('cohort_') ||
          ['segment', 'cohort', 'screen', 'fullPath', 'minDuration'].includes(key)),
    ) ||
    !!filters.excludeBounce ||
    !!filters.eventPropertyFilters?.length ||
    !!filters.sessionPropertyFilters?.length ||
    !!filters.cohortFilters;

  return !filtered;
}

export async function loadHistory(
  filters: QueryFilters,
): Promise<{ days: HistoryDay[]; months: HistoryMonth[] }> {
  const { startDate, endDate, timezone = 'utc' } = filters;
  const tz = !timezone || timezone.toLowerCase() === 'utc' ? 'UTC' : timezone;

  // Days are Japan calendar days, the boundary the nightly upkeep removes events by.
  const days: HistoryDay[] = (
    await prisma.rawQuery(
      `
      with stored as (
        select (min(created_at) at time zone 'Asia/Tokyo')::date as first_day
        from website_event
        where website_id = {{websiteId::uuid}}
      )
      select to_char(d.day, 'YYYY-MM-DD') as "day",
        d.views, d.visits_with_view as "visits", d.browsers_with_view as "browsers"
      from aki_reporting.day d, stored
      where d.day < coalesce(stored.first_day, 'infinity'::date)
        and d.day >= ({{startDate}}::timestamptz at time zone {{timezone}})::date
        and d.day <= ({{endDate}}::timestamptz at time zone {{timezone}})::date
      order by d.day
      `,
      { websiteId: HISTORY_WEBSITE_ID, startDate, endDate, timezone: tz },
      'getHistoryDays',
    )
  ).map((row: any) => ({
    day: row.day,
    views: Number(row.views),
    visits: Number(row.visits),
    browsers: Number(row.browsers),
  }));

  if (!days.length) return { days, months: [] };

  const months: HistoryMonth[] = (
    await prisma.rawQuery(
      `
      select to_char(month, 'YYYY-MM-DD') as "month", browsers, complete
      from aki_reporting.month
      where month between {{first}}::date and {{last}}::date
      `,
      { first: monthOf(days[0].day), last: monthOf(days[days.length - 1].day) },
      'getHistoryMonths',
    )
  ).map((row: any) => ({
    month: row.month,
    browsers: Number(row.browsers),
    complete: !!row.complete,
  }));

  return { days, months };
}

function monthOf(day: string) {
  return `${day.slice(0, 7)}-01`;
}

function daysInMonth(month: string) {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

// Distinct visitors cannot be added across days. A whole month in history uses its
// stored monthly count; a partial month falls back to the sum of its daily counts.
export function visitorsByMonth(days: HistoryDay[], months: HistoryMonth[]) {
  const byMonth = new Map<string, { days: number; browsers: number }>();

  for (const d of days) {
    const key = monthOf(d.day);
    const entry = byMonth.get(key) ?? { days: 0, browsers: 0 };
    entry.days++;
    entry.browsers += d.browsers;
    byMonth.set(key, entry);
  }

  const result = new Map<string, number>();

  for (const [key, entry] of byMonth) {
    const stored = months.find(m => m.month === key);
    const whole = entry.days === daysInMonth(key) && stored?.complete;
    result.set(key, whole ? stored.browsers : entry.browsers);
  }

  return result;
}

function bucket(day: string, unit: string) {
  if (unit === 'year') return `${day.slice(0, 4)}-01-01T00:00:00Z`;
  if (unit === 'month') return `${day.slice(0, 7)}-01T00:00:00Z`;
  return `${day}T00:00:00Z`;
}

function merge(series: Series, extra: Map<string, number>): Series {
  const totals = new Map<string, number>();

  for (const [x, y] of extra) totals.set(x, y);
  for (const { x, y } of series) totals.set(x, (totals.get(x) ?? 0) + Number(y));

  return [...totals.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([x, y]) => ({ x, y }));
}

export function addHistoryViews(series: Series, days: HistoryDay[], unit = 'day'): Series {
  const extra = new Map<string, number>();

  for (const d of days) {
    const x = bucket(d.day, unit);
    extra.set(x, (extra.get(x) ?? 0) + d.views);
  }

  return merge(series, extra);
}

export function addHistoryVisitors(
  series: Series,
  days: HistoryDay[],
  months: HistoryMonth[],
  unit = 'day',
): Series {
  const extra = new Map<string, number>();

  if (unit === 'day') {
    for (const d of days) extra.set(bucket(d.day, unit), d.browsers);
  } else {
    for (const [month, browsers] of visitorsByMonth(days, months)) {
      const x = bucket(month, unit);
      extra.set(x, (extra.get(x) ?? 0) + browsers);
    }
  }

  return merge(series, extra);
}

export interface Stats {
  pageviews: number;
  visitors: number;
  visits: number;
  bounces: number;
  totaltime: number;
}

// Bounces and time on site were not kept for old days. Scaling them with the added
// visits keeps bounce rate and average visit duration equal to the stored window's.
export function addHistoryStats(stats: Stats, days: HistoryDay[], months: HistoryMonth[]): Stats {
  if (!days.length) return stats;

  const visits = Number(stats?.visits ?? 0);
  const bounces = Number(stats?.bounces ?? 0);
  const totaltime = Number(stats?.totaltime ?? 0);
  const addedVisits = days.reduce((sum, d) => sum + d.visits, 0);
  const scale = visits > 0 ? (visits + addedVisits) / visits : 1;

  return {
    pageviews: Number(stats?.pageviews ?? 0) + days.reduce((sum, d) => sum + d.views, 0),
    visitors:
      Number(stats?.visitors ?? 0) +
      [...visitorsByMonth(days, months).values()].reduce((sum, n) => sum + n, 0),
    visits: visits + addedVisits,
    bounces: Math.round(bounces * scale),
    totaltime: Math.round(totaltime * scale),
  };
}

export async function getHistoryStartDate(): Promise<Date | null> {
  const [row] = await prisma.rawQuery(
    `select min(day)::timestamp at time zone 'Asia/Tokyo' as "startDate" from aki_reporting.day where views > 0`,
    {},
    'getHistoryStartDate',
  );

  return row?.startDate ? new Date(row.startDate) : null;
}
