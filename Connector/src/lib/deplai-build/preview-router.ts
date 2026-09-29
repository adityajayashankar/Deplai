/** Deplai-owned preview router. Generated applications do not supply this process. */
export const PREVIEW_ROUTER_SOURCE = `import http from 'node:http';

const web = process.env.DEPLAI_WEB_URL || 'http://web:3000';
const api = process.env.DEPLAI_API_URL || 'http://api:8000';
const identity = {
  'X-Deplai-Preview': process.env.DEPLAI_PREVIEW_ID || '',
  'X-Deplai-Execution': process.env.DEPLAI_EXECUTION_ID || '',
  'X-Deplai-Revision': process.env.DEPLAI_REVISION_ID || '',
};
const hop = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

function safePath(value) {
  const path = value || '/';
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\\\')) return null;
  return path;
}

function destination(raw) {
  const path = safePath(raw);
  if (!path) return null;
  if (path === '/backend' || path.startsWith('/backend/') || path.startsWith('/backend?')) {
    const rest = path.replace(/^\\/backend/, '') || '/';
    if (!rest.startsWith('/')) return null;
    return new URL(rest, api);
  }
  return new URL(path, web);
}

const server = http.createServer((req, res) => {
  const method = req.method || 'GET';
  if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(method)) {
    res.writeHead(405, identity);
    res.end('method not allowed');
    return;
  }
  const length = Number(req.headers['content-length'] || 0);
  if (Number.isFinite(length) && length > 1_000_000) {
    res.writeHead(413, identity);
    res.end('payload too large');
    return;
  }
  if (req.url === '/__deplai/health') {
    const body = JSON.stringify({
      previewId: process.env.DEPLAI_PREVIEW_ID || '',
      executionId: process.env.DEPLAI_EXECUTION_ID || '',
      revisionId: process.env.DEPLAI_REVISION_ID || '',
    });
    res.writeHead(200, { ...identity, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(method === 'HEAD' ? undefined : body);
    return;
  }
  const target = destination(req.url || '/');
  if (!target || (target.origin !== new URL(web).origin && target.origin !== new URL(api).origin)) {
    res.writeHead(400, identity);
    res.end('path rejected');
    return;
  }
  // Next.js Server Actions and Auth.js compare the browser Origin with the forwarded host, not the upstream Host.
  const headers = { ...req.headers, host: target.host, 'x-forwarded-host': req.headers.host || target.host, 'x-forwarded-proto': 'http' };
  for (const name of hop) delete headers[name];
  delete headers['x-deplai-preview'];
  delete headers['x-deplai-execution'];
  delete headers['x-deplai-revision'];
  const proxy = http.request(target, { method, headers, timeout: 30_000 }, (upstream) => {
    const responseHeaders = { ...upstream.headers };
    for (const name of hop) delete responseHeaders[name];
    delete responseHeaders['x-deplai-preview'];
    delete responseHeaders['x-deplai-execution'];
    delete responseHeaders['x-deplai-revision'];
    res.writeHead(upstream.statusCode || 502, { ...responseHeaders, ...identity });
    upstream.pipe(res);
  });
  proxy.on('timeout', () => proxy.destroy());
  proxy.on('error', () => {
    if (!res.headersSent) res.writeHead(502, identity);
    res.end('preview upstream unavailable');
  });
  req.pipe(proxy);
});

server.listen(3000, '0.0.0.0');
`;
