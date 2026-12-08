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

export default function quietCollectionPause(request) {
  const { pathname } = new URL(request.url);
  if (pathname !== '/api/send' && pathname !== '/api/send/') return;

  if (request.method === 'OPTIONS') {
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
    // Do not disable the tracker until reload; rollbacks must work in open tabs.
    return Response.json({}, { headers });
  }
}
