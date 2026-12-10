import { runtimeDecision } from '../lib/runtime-policy.mjs';

const pausedWebsite = '2f10d8d3-678c-4708-bc67-b9a951a519cc';
const pausedOrigins = new Set(['https://akiyahopper.com', 'https://www.akiyahopper.com']);
const maxPayloadBytes = 64 * 1024;
// Behind this edge function the collector cannot see the visitor's address in
// the usual headers, so pass it on. Umami reads it through CLIENT_IP_HEADER.
const clientIpHeader = 'x-aki-client-ip';

const headers = {
  'Access-Control-Allow-Origin': '*',
  'Cache-Control': 'no-store',
  'X-Umami-Collection': 'paused',
};

export const config = {
  path: ['/api/send', '/api/send/'],
  method: ['OPTIONS', 'POST'],
  onError: 'bypass',
};

// Inspect a bounded copy so Umami receives the original body for other sites.
async function scopedEnvelope(request) {
  if (!request.body || Number(request.headers.get('content-length')) > maxPayloadBytes) {
    return false;
  }

  const reader = request.clone().body.getReader();
  const decoder = new TextDecoder();
  let bytesRead = 0;
  let body = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytesRead += value.byteLength;
      if (bytesRead > maxPayloadBytes) {
        // Do not wait for the other branch of the stream to finish reading.
        void reader.cancel().catch(() => {});
        return false;
      }
      body += decoder.decode(value, { stream: true });
    }
    const envelope = JSON.parse(body + decoder.decode());
    const payload = envelope?.payload;
    return typeof payload?.website === 'string' &&
      payload.website.toLowerCase() === pausedWebsite &&
      !payload.link &&
      !payload.pixel
      ? envelope
      : null;
  } catch {
    return false;
  }
}

// Any value a client sent in the header is replaced.
function forward(request, context) {
  if (!context?.ip || typeof context.next !== 'function') return;
  const forwarded = new Headers(request.headers);
  forwarded.set(clientIpHeader, context.ip);
  return context.next(new Request(request, { headers: forwarded }));
}

export function collectionGate(decide) {
  return async function collect(request, context) {
    const { pathname } = new URL(request.url);
    if (pathname !== '/api/send' && pathname !== '/api/send/') return;

    if (request.method === 'OPTIONS') {
      // Preflight does not carry a website ID. Leave other origins to Umami.
      if (
        !pausedOrigins.has(request.headers.get('origin')) ||
        request.headers.get('access-control-request-method') !== 'POST'
      ) {
        return;
      }
      return new Response(null, {
        status: 204,
        headers: {
          ...headers,
          'Access-Control-Allow-Methods': 'POST',
          'Access-Control-Allow-Headers':
            'content-type, x-umami-cache, x-umami-hostname, x-umami-website-id',
          'Access-Control-Max-Age': '600',
        },
      });
    }

    if (request.method === 'POST') {
      const envelope = await scopedEnvelope(request);
      if (!envelope) return forward(request, context);
      try {
        if (decide && (await decide(envelope, request, context))) return forward(request, context);
      } catch {
        /* The scoped collector stays quiet when its admission service is unavailable. */
      }
      return Response.json({}, { headers });
    }
  };
}

// A candidate policy must be enabled explicitly after its budget and telemetry
// have been verified. A new checkout or deployment cannot resume collection.
export default collectionGate(
  runtimeDecision(
    key => globalThis.Netlify?.env?.get(key),
    async options => {
      const { AwsClient } = await import('https://esm.sh/aws4fetch@1.0.20');
      const signer = new AwsClient(options);
      return signer.sign.bind(signer);
    },
  ),
);
