// One pre-provisioned ledger per priority, shared by all regions, deploys and
// collector hostnames. A lost lease reduces coverage; it cannot mint new calls.
// A failing ledger is retried with exponential backoff per isolate and lane,
// kept across hours, so a fault cannot become a metered request storm.
const FAULT_BACKOFF_MS = [15_000, 30_000, 60_000, 120_000, 300_000, 600_000];
export function createAdmission({ store, limits, block = 8, now = Date.now }) {
  const lanes = new Map();
  const faults = new Map();
  const hour = () => Math.floor(now() / 3_600_000);
  return async function admit(lane) {
    const limit = limits[lane];
    if (!Number.isSafeInteger(limit) || limit <= 0 || !Number.isSafeInteger(block) || block <= 0)
      return false;
    const epoch = hour();
    let state = lanes.get(lane);
    if (!state || state.epoch !== epoch) {
      // A backoff from a ledger fault outlasts the hour; an exhausted lane does not.
      state = { epoch, left: 0, retryAt: faults.get(lane)?.retryAt ?? 0, pending: null };
      lanes.set(lane, state);
    }
    // A landing view and its settings can arrive concurrently. Let the second
    // caller claim a fresh lease if the first caller consumed the last permit.
    for (let round = 0; round < 2; round++) {
      if (hour() !== epoch) return false;
      if (state.left > 0) {
        state.left--;
        return true;
      }
      if (now() < state.retryAt) return false;
      if (!state.pending) {
        state.pending = (async () => {
          try {
            for (let attempt = 0; attempt < 3; attempt++) {
              const row = await store.read(lane);
              if (
                !row?.etag ||
                row.data.limit !== limit ||
                !Number.isSafeInteger(row.data.hour) ||
                row.data.hour > epoch ||
                !Number.isSafeInteger(row.data.spent) ||
                row.data.spent < 0 ||
                row.data.spent > limit
              )
                throw Error('invalid ledger');
              const spent = row.data.hour === epoch ? row.data.spent : 0;
              const n = Math.min(block, limit - spent);
              if (!n) {
                state.retryAt = (epoch + 1) * 3_600_000;
                return;
              }
              if (await store.replace(lane, row.etag, { hour: epoch, limit, spent: spent + n })) {
                faults.delete(lane);
                state.left = n;
                return;
              }
            }
            state.retryAt = now() + 1000;
          } catch {
            const failures = (faults.get(lane)?.failures ?? 0) + 1;
            const wait = FAULT_BACKOFF_MS[Math.min(failures, FAULT_BACKOFF_MS.length) - 1];
            state.retryAt = now() + wait;
            faults.set(lane, { failures, retryAt: state.retryAt });
          }
        })();
      }
      const pending = state.pending;
      await pending;
      if (pending === state.pending) state.pending = null;
      if (hour() === epoch && state.left > 0) {
        state.left--;
        return true;
      }
    }
    return false;
  };
}

const actions = new Set([
  'clicked source listing',
  'clicked purchase support link',
  'opened gallery',
  'added bookmark',
  'removed bookmark',
  'shared listing',
  'commute search',
  'expanded cost estimate',
  'applied filter',
  'changed currency',
  'changed theme',
  'changed language',
  'changed purchase option',
  'used discovery chip',
  'navigated with searchbar',
  'opened fullscreen map',
]);

export function priority({ type, payload }) {
  return type === 'event' && actions.has(payload.name)
    ? 'actions'
    : type === 'identify' || (type === 'event' && !payload.name)
      ? 'views'
      : 'other';
}

// Behavioural signal, not a human identity. The key is ephemeral, local to
// this worker and never emitted. A shared network alone is not a sweep.
// Automated fleets identified in stored traffic (2026-11/12). They run headless
// Chrome with a fixed window size, the same on every operating system they claim;
// real visitors with these sizes are rare. 800x600 is the headless default, and
// no real display is square (1366x1366 and 1600x1600 fleets).
// The 1600x1600 fleet browses slowly and steadily for days, one page every few
// minutes, so rate-based detection does not see it.
// The area index and area pages are swept by direct, referrer-less single views.
// Visitors moving between pages always send the previous page as referrer, so
// only direct landings match. Three desktop Chrome profiles do this: Windows at
// 1920x1080 with en-US or zh-CN (residential networks in many countries), 1800x1125
// with en-US, and zh-CN with a randomised, nearly square screen that no real
// display has (CN, HK and SG).
function square(screen) {
  const [w, h] = String(screen).split('x').map(Number);
  return w >= 1000 && w === h;
}

function squarish(screen) {
  const [w, h] = String(screen).split('x').map(Number);
  return w >= 1200 && w <= 1420 && h >= 1050 && h <= 1320;
}

function areaSweep(envelope, agent) {
  const { screen, language, referrer, name, url } = envelope.payload ?? {};
  if (envelope.type !== 'event' || name || referrer) return false;
  if (!/Chrome\//.test(agent) || /Edg\//.test(agent)) return false;
  const profile =
    (screen === '1920x1080' &&
      (language === 'en-US' || language === 'zh-CN') &&
      /Windows NT 10\.0/.test(agent)) ||
    (screen === '1800x1125' && language === 'en-US') ||
    (language === 'zh-CN' && squarish(screen));
  if (!profile) return false;
  let path;
  try {
    path = new URL(url, 'https://akiyahopper.com').pathname;
  } catch {
    return false;
  }
  return /^\/(?:ja\/)?japan(?:\/|$)/.test(path);
}

export function knownFleet(envelope, country, agent = '') {
  const { screen, language } = envelope.payload ?? {};
  return (
    square(screen) ||
    (screen === '1280x1200' && language === 'en-US' && country === 'CN') ||
    (screen === '1800x1125' && language === 'en-US' && country === 'CN') ||
    screen === '800x600' ||
    areaSweep(envelope, agent)
  );
}

export function createSweepDetector({ now = Date.now, maxClients = 2048 } = {}) {
  const clients = new Map();
  return function classify(envelope, client, agent = '') {
    if (/\b(?:googlebot|bingbot|yandexbot|baiduspider|bytespider|petalbot)\b/i.test(agent))
      return 'declared-crawler';
    const path = envelope.payload?.url;
    const listing =
      typeof path === 'string' &&
      /^\/(?:ja\/)?listing\/([a-z0-9]+)\/?(?:[?#].*)?$/i.exec(path)?.[1];
    if (!client) return 'unclassified';
    const stamp = now();
    let state = clients.get(client);
    if (state && stamp - state.start >= 60_000) {
      clients.delete(client);
      state = null;
    }
    if (state?.sweep) return 'probable-sweep';
    if (envelope.type !== 'event' || envelope.payload.name || !listing) return 'unclassified';
    if (!state) {
      if (clients.size >= maxClients) clients.delete(clients.keys().next().value);
      state = { start: stamp, listings: new Set(), sweep: false };
      clients.set(client, state);
    }
    state.listings.add(listing);
    state.sweep = state.listings.size >= 25;
    return state.sweep ? 'probable-sweep' : 'unclassified';
  };
}
