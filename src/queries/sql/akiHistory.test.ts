import { describe, expect, test } from 'vitest';
import {
  addHistoryStats,
  addHistoryViews,
  addHistoryVisitors,
  HISTORY_WEBSITE_ID,
  type HistoryDay,
  usesHistory,
  visitorsByMonth,
} from './akiHistory';

const day = (d: string, views = 10, visits = 4, browsers = 3): HistoryDay => ({
  day: d,
  views,
  visits,
  browsers,
});

const wholeJune = Array.from({ length: 30 }, (_, i) =>
  day(`2026-06-${String(i + 1).padStart(2, '0')}`),
);

describe('usesHistory', () => {
  test('applies to the unfiltered Akiyahopper overview', () => {
    expect(usesHistory(HISTORY_WEBSITE_ID, { unit: 'month', match: 'all' } as any)).toBe(true);
  });

  test('skips other websites, filters, segments and sub-day units', () => {
    expect(usesHistory('other', {})).toBe(false);
    expect(usesHistory(HISTORY_WEBSITE_ID, { path: '/japan' } as any)).toBe(false);
    expect(usesHistory(HISTORY_WEBSITE_ID, { country1: 'JP' } as any)).toBe(false);
    expect(usesHistory(HISTORY_WEBSITE_ID, { segment: 'abc' })).toBe(false);
    expect(usesHistory(HISTORY_WEBSITE_ID, { cohort_path: 'x' } as any)).toBe(false);
    expect(usesHistory(HISTORY_WEBSITE_ID, { excludeBounce: true } as any)).toBe(false);
    expect(usesHistory(HISTORY_WEBSITE_ID, { eventPropertyFilters: [{}] } as any)).toBe(false);
    expect(usesHistory(HISTORY_WEBSITE_ID, { unit: 'hour' })).toBe(false);
  });
});

describe('visitorsByMonth', () => {
  test('uses the stored monthly count for a whole, complete month', () => {
    const result = visitorsByMonth(wholeJune, [
      { month: '2026-06-01', browsers: 50, complete: true },
    ]);
    expect(result.get('2026-06-01')).toBe(50);
  });

  test('sums daily counts for a partial or incomplete month', () => {
    expect(
      visitorsByMonth(wholeJune.slice(0, 10), [
        { month: '2026-06-01', browsers: 50, complete: true },
      ]).get('2026-06-01'),
    ).toBe(30);
    expect(
      visitorsByMonth(wholeJune, [{ month: '2026-06-01', browsers: 50, complete: false }]).get(
        '2026-06-01',
      ),
    ).toBe(90);
  });
});

describe('chart series', () => {
  test('adds old days to stored buckets in date order', () => {
    const series = [{ x: '2026-07-01T00:00:00Z', y: 5 }];
    const days = [day('2026-06-30', 7), day('2026-07-01', 2)];

    expect(addHistoryViews(series, days, 'day')).toEqual([
      { x: '2026-06-30T00:00:00Z', y: 7 },
      { x: '2026-07-01T00:00:00Z', y: 7 },
    ]);
    expect(addHistoryViews(series, days, 'month')).toEqual([
      { x: '2026-06-01T00:00:00Z', y: 7 },
      { x: '2026-07-01T00:00:00Z', y: 7 },
    ]);
  });

  test('visitors by month use monthly unique counts', () => {
    expect(
      addHistoryVisitors(
        [],
        wholeJune,
        [{ month: '2026-06-01', browsers: 50, complete: true }],
        'month',
      ),
    ).toEqual([{ x: '2026-06-01T00:00:00Z', y: 50 }]);
    expect(addHistoryVisitors([], wholeJune.slice(0, 2), [], 'day')).toEqual([
      { x: '2026-06-01T00:00:00Z', y: 3 },
      { x: '2026-06-02T00:00:00Z', y: 3 },
    ]);
  });
});

describe('headline numbers', () => {
  test('adds totals and keeps bounce rate and visit duration of the stored window', () => {
    const stats = { pageviews: 100, visitors: 20, visits: 40, bounces: 10, totaltime: 4000 };
    const result = addHistoryStats(stats, [day('2026-06-01', 60, 40, 15)], []);

    expect(result).toEqual({
      pageviews: 160,
      visitors: 35,
      visits: 80,
      bounces: 20,
      totaltime: 8000,
    });
    expect(result.bounces / result.visits).toBe(stats.bounces / stats.visits);
  });

  test('leaves the numbers unchanged without old days', () => {
    const stats = { pageviews: 1, visitors: 1, visits: 1, bounces: 1, totaltime: 1 };
    expect(addHistoryStats(stats, [], [])).toBe(stats);
  });
});
