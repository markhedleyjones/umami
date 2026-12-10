// End-to-end check of a running Umami: it starts, signs in, stores an event,
// uses the visitor address the edge function passes on, and shows long-term totals.
// Usage: node scripts/upgrade/smoke.mjs <base-url>
// Env: UMAMI_USERNAME, UMAMI_PASSWORD, CHECK_WEBSITE_ID, CHECK_HOSTNAME,
//      BLOCKED_IP (optional: an address in IGNORE_IP), HISTORY_DAY (optional: YYYY-MM-DD
//      with known views in aki_reporting.day), HISTORY_VIEWS (optional).
import assert from 'node:assert/strict';

const base = process.argv[2]?.replace(/\/$/, '');
const env = process.env;
assert.ok(base, 'base URL required');

const userAgent =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

async function call(path, { body, token, headers = {} } = {}) {
  const res = await fetch(base + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      'content-type': 'application/json',
      'user-agent': userAgent,
      ...(token && { authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

const send = (path, ip) =>
  call('/api/send', {
    headers: ip ? { 'x-aki-client-ip': ip } : {},
    body: {
      type: 'event',
      payload: {
        website: env.CHECK_WEBSITE_ID,
        hostname: env.CHECK_HOSTNAME,
        url: path,
        screen: '1920x1080',
        language: 'en-GB',
        title: 'upgrade check',
      },
    },
  });

const heartbeat = await call('/api/heartbeat');
assert.equal(heartbeat.status, 200, `heartbeat ${heartbeat.status}`);
console.log('heartbeat ok');

const login = await call('/api/auth/login', {
  body: { username: env.UMAMI_USERNAME, password: env.UMAMI_PASSWORD },
});
assert.equal(login.status, 200, `login ${login.status}`);
const token = login.json.token;
console.log('login ok');

const marker = `/__upgrade-check-${Date.now()}`;
const sent = await send(marker, env.BLOCKED_IP ? '198.51.100.2' : undefined);
assert.equal(sent.status, 200, `send ${sent.status} ${JSON.stringify(sent.json)}`);

const now = Date.now();
let stored = 0;
for (let i = 0; i < 10 && !stored; i++) {
  const stats = await call(
    `/api/websites/${env.CHECK_WEBSITE_ID}/stats?startAt=${now - 3600_000}&endAt=${now + 3600_000}&path=${encodeURIComponent(marker)}`,
    { token },
  );
  stored = Number(stats.json?.pageviews ?? 0);
  if (!stored) await new Promise(r => setTimeout(r, 3000));
}
assert.equal(stored, 1, 'test event was not stored');
console.log('event stored');

if (env.BLOCKED_IP) {
  const blocked = await send(`${marker}-blocked`, env.BLOCKED_IP);
  assert.equal(blocked.status, 403, `visitor address not used: send ${blocked.status}`);
  console.log('visitor address used');
}

if (env.HISTORY_DAY) {
  const start = Date.parse(`${env.HISTORY_DAY}T00:00:00+09:00`);
  const views = await call(
    `/api/websites/${env.HISTORY_WEBSITE_ID}/pageviews?startAt=${start}&endAt=${start + 86_399_000}&unit=day&timezone=Asia/Tokyo`,
    { token },
  );
  assert.equal(views.status, 200, `pageviews ${views.status}`);
  const total = views.json.pageviews.reduce((sum, p) => sum + Number(p.y), 0);
  assert.ok(total > 0, 'long-term totals missing');
  if (env.HISTORY_VIEWS) assert.equal(total, Number(env.HISTORY_VIEWS));
  console.log(`history ok (${total} views on ${env.HISTORY_DAY})`);
}

console.log(`marker ${marker}`);
