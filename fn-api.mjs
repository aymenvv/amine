import { createRequire } from 'node:module';
const core = createRequire(import.meta.url)('../../core.cjs');

export default async (req, context) => {
  const url = new URL(req.url);
  const headers = {}; req.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
  const body = req.method === 'GET' || req.method === 'HEAD' ? '' : await req.text();
  const r = await core.handle({ method: req.method, path: url.pathname, query: url.searchParams, headers, body, ip: (context && context.ip) || headers['x-nf-client-connection-ip'] || 'x' });
  return new Response(r.body, { status: r.status, headers: r.headers });
};
export const config = { path: ['/api/*', '/webhooks/*', '/c/*'] };
