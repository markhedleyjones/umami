const pausedWebsite = '2f10d8d3-678c-4708-bc67-b9a951a519cc';
const pausedOrigins = new Set(['https://akiyahopper.com', 'https://www.akiyahopper.com']);
const maxPayloadBytes = 64 * 1024;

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
async function isPausedWebsite(request) {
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
    const { payload } = JSON.parse(body + decoder.decode()) ?? {};
    return (
      typeof payload?.website === 'string' &&
      payload.website.toLowerCase() === pausedWebsite &&
      !payload.link &&
      !payload.pixel
    );
  } catch {
    return false;
  }
}

export default async function quietCollectionPause(request) {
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

  if (request.method === 'POST' && (await isPausedWebsite(request))) {
    // Do not disable the tracker until reload; rollbacks must work in open tabs.
    return Response.json({}, { headers });
  }
}
