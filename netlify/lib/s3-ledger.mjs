// Supply a server-side SigV4 signer scoped only to these existing objects.
// No credentials or storage location are taken from the incoming event.
export function s3Ledger({ endpoint, sign, timeout = 1200 }) {
  async function request(lane, options) {
    if (!['actions', 'views', 'other'].includes(lane)) throw Error('unknown priority');
    const req = await sign(`${endpoint}/${lane}.json`, options);
    return fetch(req, { signal: AbortSignal.timeout(timeout), redirect: 'error' });
  }
  return {
    async read(lane) {
      const res = await request(lane, { method: 'GET' });
      if (!res.ok) throw Error('ledger unavailable');
      return { etag: res.headers.get('etag'), data: await res.json() };
    },
    async replace(lane, etag, data) {
      const res = await request(lane, {
        method: 'PUT',
        headers: { 'if-match': etag },
        body: JSON.stringify(data),
      });
      await res.body?.cancel();
      if (res.status === 412 || res.status === 409) return false;
      if (!res.ok) throw Error('reservation failed');
      return true;
    },
  };
}
