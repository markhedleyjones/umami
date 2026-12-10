import { createAdmission, createSweepDetector, knownFleet, priority } from './admission.mjs';

export function collectionPolicy(options) {
  const admit = createAdmission(options);
  const classify = createSweepDetector(options);
  const totals = new Map();
  return {
    totals,
    async decide(envelope, request, context) {
      const agent = request.headers.get('user-agent') || '';
      const lane = priority(envelope);
      const kind = knownFleet(envelope, context?.geo?.country?.code, agent)
        ? 'known-fleet'
        : classify(envelope, context?.ip ? `${context.ip}\0${agent.slice(0, 256)}` : null, agent);
      // A shared IP can contain real people too. Keep deliberate actions
      // eligible for their own budget. A declared crawler needs no origin call.
      const screened =
        kind === 'declared-crawler' ||
        kind === 'known-fleet' ||
        (kind === 'probable-sweep' && lane !== 'actions');
      const forward = !screened && (await admit(lane));
      const key = `${lane}/${kind}/${screened ? 'screened' : forward ? 'forwarded' : 'not-admitted'}`;
      totals.set(key, (totals.get(key) || 0) + 1);
      return forward;
    },
  };
}
