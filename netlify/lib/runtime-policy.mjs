import { collectionPolicy } from './collection-policy.mjs';
import { s3Ledger } from './s3-ledger.mjs';

// Dependencies are initialised only on an explicitly enabled Akiyahopper POST.
// Credentials must be scoped to GetObject and conditional PutObject on the three ledger keys.
export function runtimeDecision(getEnv, loadSigner) {
  let policy;
  return async (event, request, context) => {
    if (getEnv('AKI_COLLECTION_MODE') !== 'limited-v1') return false;
    if (!policy) {
      const init = async () => {
        const bucket = getEnv('AKI_LEDGER_BUCKET');
        const id = getEnv('AKI_LEDGER_ACCESS_KEY_ID'),
          secret = getEnv('AKI_LEDGER_SECRET_ACCESS_KEY');
        if (!bucket || !/^[a-z0-9.-]{3,63}$/.test(bucket) || !id || !secret)
          throw Error('incomplete ledger configuration');
        const limits = JSON.parse(getEnv('AKI_HOURLY_LIMITS') || 'null');
        if (
          !limits ||
          !['actions', 'views', 'other'].every(
            k => Number.isSafeInteger(limits[k]) && limits[k] >= 0,
          )
        )
          throw Error('invalid quotas');
        const sign = await loadSigner({
          region: 'ap-northeast-1',
          service: 's3',
          accessKeyId: id,
          secretAccessKey: secret,
          retries: 0,
        });
        const store = s3Ledger({
          endpoint: `https://s3.ap-northeast-1.amazonaws.com/${bucket}/private/umami-admission/v1`,
          sign,
        });
        // Leases of 16 keep the ledger requests to about one per 16 events, under USD 1 a month.
        return collectionPolicy({ limits, store, block: 16 });
      };
      policy = init();
    }
    return (await policy).decide(event, request, context);
  };
}
