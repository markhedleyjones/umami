import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAdmission, createSweepDetector, knownFleet } from '../netlify/lib/admission.mjs';
import { collectionPolicy } from '../netlify/lib/collection-policy.mjs';
import pause, { collectionGate } from '../netlify/edge-functions/quiet-collection-pause.mjs';

const site = '2f10d8d3-678c-4708-bc67-b9a951a519cc';
const body = (i, name) => ({
  type: 'event',
  payload: { website: site, url: `/listing/${i}`, ...(name && { name }) },
});
function ledger(limits) {
  const rows = new Map(
    Object.entries(limits).map(([k, limit]) => [
      k,
      { etag: 'seed', data: { hour: 0, spent: 0, limit } },
    ]),
  );
  let rev = 0;
  return {
    read: async k => rows.get(k),
    replace: async (k, tag, data) => {
      if (rows.get(k)?.etag !== tag) return false;
      rows.set(k, { etag: `v${++rev}`, data });
      return true;
    },
  };
}
test('admit quiet visitors; screen fast distinct-listing sweeps, not geography or repeating the same page', () => {
  let time = 0;
  const classify = createSweepDetector({ now: () => time });
  for (let i = 0; i < 50; i++) assert.equal(classify(body(1), 'quiet', 'ordinary'), 'unclassified');
  for (let i = 0; i < 24; i++) assert.equal(classify(body(i), 'sweep', 'ordinary'), 'unclassified');
  assert.equal(classify(body(24), 'sweep', 'ordinary'), 'probable-sweep');
  assert.equal(classify(body(1), 'quiet', 'Googlebot/2.1'), 'declared-crawler');
  time = 61000;
  assert.equal(classify(body(24), 'sweep', 'ordinary'), 'unclassified');
});
test('shared limits survive bursts, isolate restarts, lost acknowledgements and hour changes', async () => {
  let time = 3600000;
  const store = ledger({ views: 9, actions: 2 });
  const make = () =>
    createAdmission({ store, limits: { views: 9, actions: 2 }, now: () => time, block: 3 });
  const workers = Array.from({ length: 20 }, make);
  const burst = () => Promise.all(Array.from({ length: 200 }, (_, i) => workers[i % 20]('views')));
  let total = 0;
  for (let i = 0; i < 5; i++) {
    total += (await burst()).filter(Boolean).length;
    time += 2000;
  }
  assert.equal(total, 9);
  assert.equal(await make()('views'), false);
  assert.equal(await make()('actions'), true);
  time += 3600000;
  assert.equal(await make()('views'), true);
  time -= 3600000;
  assert.equal(await make()('views'), false);
  const broken = {
    read: store.read,
    async replace(...args) {
      await store.replace(...args);
      throw Error('lost response');
    },
  };
  time += 7200000;
  assert.equal(
    await createAdmission({ store: broken, limits: { views: 9 }, block: 9, now: () => time })(
      'views',
    ),
    false,
  );
  assert.equal(await make()('views'), false);
});
test('both hosts share the allowance, actions have reserved space, six controls pass untouched, default stays paused', async () => {
  const limits = { views: 2, actions: 1, other: 0 },
    policy = collectionPolicy({ limits, store: ledger(limits), block: 1 }),
    gate = collectionGate(policy.decide);
  const hosts = ['analytics.akiyahopper.com', 'umami-analytic.netlify.app'];
  const req = (i, p) =>
    new Request(`https://${hosts[i % 2]}/api/send`, { method: 'POST', body: JSON.stringify(p) });
  for (let i = 0; i < 10; i++) {
    const res = await gate(req(i, body(i)), { ip: 'sample' });
    assert.equal(res?.status, i < 2 ? undefined : 200);
  }
  assert.equal(await gate(req(2, body(2, 'clicked source listing')), { ip: 'sample' }), undefined);
  for (let i = 1; i <= 6; i++) {
    const b = body(i);
    b.payload.website = `00000000-0000-4000-8000-00000000000${i}`;
    const r = req(i, b);
    assert.equal(await gate(r, {}), undefined);
    assert.deepEqual(await r.json(), b);
  }
  assert.equal((await pause(req(0, body(1)), {})).status, 200);
  assert.equal(
    (
      await collectionGate(async () => {
        throw Error('down');
      })(req(0, body(1)), {})
    ).status,
    200,
  );
});

test('a failing ledger is retried with bounded backoff that outlasts the hour', async () => {
  let time = 3_600_000 * 10;
  let reads = 0;
  let broken = true;
  const book = ledger({ views: 8 });
  const store = {
    read: async k => {
      reads++;
      if (broken) throw Error('ledger unavailable');
      return book.read(k);
    },
    replace: book.replace,
  };
  const admit = createAdmission({ store, limits: { views: 8 }, now: () => time });
  // One isolate under steady traffic for three hours, one request a second.
  for (let s = 0; s < 3 * 3600; s++, time += 1000) await admit('views');
  // 15 s, 30 s, 1 min, 2 min, 5 min, then every 10 min: 23 reads, not 720.
  assert.ok(reads <= 24, `reads: ${reads}`);
  broken = false;
  time += 600_000;
  assert.equal(await admit('views'), true, 'recovers once the ledger works');
  broken = true;
  const before = reads;
  // The lease holds eight permits: the next seven requests need no ledger read.
  for (let s = 0; s < 7; s++, time += 1000) assert.equal(await admit('views'), true);
  assert.equal(reads, before, 'a fresh lease serves the following requests');
});

test('known automated fleets are screened without using admission', async () => {
  const { collectionPolicy } = await import('../netlify/lib/collection-policy.mjs');
  let reads = 0;
  const book = ledger({ views: 100, actions: 100, other: 100 });
  const store = { read: async k => (reads++, book.read(k)), replace: book.replace };
  const policy = collectionPolicy({ store, limits: { views: 100, actions: 100, other: 100 } });
  const request = { headers: new Headers({ 'user-agent': 'Mozilla/5.0 Chrome/120' }) };
  const view = (screen, language) => ({
    type: 'event',
    payload: { website: 'x', url: '/listing/abc', screen, language },
  });
  const cn = { ip: '1.2.3.4', geo: { country: { code: 'CN' } } };
  const jp = { ip: '5.6.7.8', geo: { country: { code: 'JP' } } };
  assert.equal(await policy.decide(view('1600x1600', 'en'), request, cn), false);
  assert.equal(await policy.decide(view('1600x1600', 'en'), request, jp), false);
  assert.equal(await policy.decide(view('1600x1600', 'zh-CN'), request, cn), false);
  assert.equal(await policy.decide(view('1280x1200', 'en-US'), request, cn), false);
  assert.equal(await policy.decide(view('1800x1125', 'en-US'), request, cn), false);
  assert.equal(reads, 0, 'screened fleets never reach the ledger');
  assert.equal(await policy.decide(view('1280x1200', 'en-US'), request, jp), true);
  assert.equal(await policy.decide(view('1800x1125', 'en-US'), request, jp), true);
  assert.equal(await policy.decide(view('1920x1080', 'en'), request, cn), true);
});

test('forwarded events carry the visitor address and replace a client-supplied one', async () => {
  const seen = [];
  const context = { ip: '203.0.113.7', next: async r => (seen.push(r), new Response('ok')) };
  const gate = collectionGate(async () => true);
  const send = website =>
    new Request('https://analytics.akiyahopper.com/api/send', {
      method: 'POST',
      headers: { 'x-aki-client-ip': '198.51.100.1' },
      body: JSON.stringify({ type: 'event', payload: { website, url: '/' } }),
    });
  await gate(send('2f10d8d3-678c-4708-bc67-b9a951a519cc'), context);
  await gate(send('00000000-0000-4000-8000-000000000001'), context);
  assert.equal(seen.length, 2);
  for (const r of seen) {
    assert.equal(r.headers.get('x-aki-client-ip'), '203.0.113.7');
    assert.equal(JSON.parse(await r.text()).payload.url, '/');
  }
});

test('direct area-page sweeps are screened; navigation, actions and other profiles are not', () => {
  const win =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
  const view = (url, extra = {}) => ({
    type: 'event',
    payload: { website: site, url, screen: '1920x1080', language: 'en-US', ...extra },
  });
  assert.equal(knownFleet(view('/japan/tohoku/miyagi'), 'US', win), true);
  assert.equal(
    knownFleet(view('https://akiyahopper.com/ja/japan/kansai/kyoto/funai'), 'BR', win),
    true,
  );
  assert.equal(
    knownFleet(view('/japan/tohoku/miyagi', { referrer: '/japan/tohoku' }), 'US', win),
    false,
  );
  assert.equal(
    knownFleet(view('/japan/tohoku/miyagi', { referrer: 'https://www.google.com/' }), 'US', win),
    false,
  );
  assert.equal(
    knownFleet(view('/japan/tohoku/miyagi', { name: 'opened gallery' }), 'US', win),
    false,
  );
  assert.equal(knownFleet(view('/listing/abc123'), 'US', win), false);
  assert.equal(knownFleet(view('/japan'), 'BR', win), true);
  assert.equal(knownFleet(view('/japan/kansai', { language: 'zh-CN' }), 'CN', win), true);
  assert.equal(knownFleet(view('/japan/kansai', { screen: '1800x1125' }), 'US', win), true);
  assert.equal(knownFleet(view('/listing/abc', { screen: '800x600' }), 'US', win), true);
  assert.equal(knownFleet(view('/listing/abc', { screen: '1366x1366' }), 'SG', win), true);
  assert.equal(
    knownFleet(view('/listing/abc', { screen: '1600x1600', language: 'de' }), 'DE', win),
    true,
  );
  assert.equal(knownFleet(view('/listing/abc', { screen: '820x1180' }), 'US', win), false);
  assert.equal(knownFleet(view('/japan/kansai', { language: 'ja' }), 'JP', win), false);
  assert.equal(knownFleet(view('/ja/japan/'), 'VN', win), true);
  assert.equal(knownFleet(view('/japanese-guide'), 'US', win), false);
  assert.equal(knownFleet(view('/japan/tohoku/miyagi', { screen: '1536x864' }), 'US', win), false);
  assert.equal(
    knownFleet(
      view('/japan/tohoku/miyagi'),
      'US',
      win.replace('Safari/537.36', 'Safari/537.36 Edg/140.0'),
    ),
    false,
  );
  assert.equal(
    knownFleet(
      view('/japan/tohoku/miyagi'),
      'US',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/140.0',
    ),
    false,
  );
});

test('zh-CN area-page sweeps with a randomised square screen are screened; real displays are not', () => {
  const mac =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
  const view = (url, extra = {}) => ({
    type: 'event',
    payload: { website: site, url, screen: '1277x1131', language: 'zh-CN', ...extra },
  });
  assert.equal(knownFleet(view('/japan/tohoku'), 'CN', mac), true);
  assert.equal(knownFleet(view('/ja/japan/near', { screen: '1384x1295' }), 'HK', mac), true);
  assert.equal(knownFleet(view('/japan/tohoku', { screen: '1920x1080' }), 'CN', mac), false);
  assert.equal(knownFleet(view('/japan/tohoku', { screen: '1440x900' }), 'CN', mac), false);
  assert.equal(knownFleet(view('/japan/tohoku', { language: 'en-US' }), 'CN', mac), false);
  assert.equal(knownFleet(view('/japan/tohoku', { referrer: '/japan' }), 'CN', mac), false);
  assert.equal(knownFleet(view('/listing/abc123'), 'CN', mac), false);
  assert.equal(knownFleet(view('/account/login'), 'CN', mac), false);
});
