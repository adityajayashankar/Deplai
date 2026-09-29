import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { runSchemaFuzz, schemathesisNoCases, summarizeSchemaFuzzFailure } from './schema-fuzz';

test('fuzz repair summary names the route and failure without exposing the request body', () => {
  const output = `[500] Internal Server Error\nReproduce with:\n curl -X POST -H 'Cookie: private' -d '{"name":"\\u0000","password":"private"}' http://127.0.0.1:60576/backend/auth/login`;
  const summary = summarizeSchemaFuzzFailure(output, 1);
  assert.match(summary, /POST \/auth\/login returned HTTP 500/);
  assert.match(summary, /NUL character/);
  assert.doesNotMatch(summary, /private|Cookie|password/);
});

test('Schemathesis no-case aggregate cannot pass or be routed to source repair', () => {
  assert.equal(schemathesisNoCases('API Operations:\n  Selected: 11/11\n  Tested: 0\n\nTest cases:\n  No test cases were generated'), true);
  assert.equal(schemathesisNoCases('API Operations:\n  Selected: 11/11\n  Tested: 11\n\nTest cases:\n  48 generated, 48 passed'), false);
});

test('Schemathesis exercises a live loopback OpenAPI service', { timeout: 120_000 }, async t => {
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/backend/openapi.json') {
      response.end(JSON.stringify({ openapi: '3.0.3', info: { title: 'Fixture', version: '1' }, paths: { '/health': { get: { responses: { 200: { description: 'OK', content: { 'application/json': { schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } } } } } } } } }));
      return;
    }
    if (request.url === '/backend/health') {
      response.end('{"ok":true}');
      return;
    }
    response.statusCode = 404;
    response.end('{"detail":"not found"}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const result = await runSchemaFuzz({ origin: `http://127.0.0.1:${address.port}`, signal: new AbortController().signal, maxTimeSeconds: 5 });
    if (result.classification === 'infrastructure' && /Cached Schemathesis CLI could not start/.test(result.summary)) return t.skip(result.summary);
    assert.equal(result.ok, true, result.summary);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
