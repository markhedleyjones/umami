import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAdmission, createSweepDetector } from '../netlify/lib/admission.mjs';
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
