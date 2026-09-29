import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { compileDatabaseChecks } from './database-verification';
import { openApiContractGaps } from './openapi-verification';
import { compileImplementationPlanFromRequest } from './task-compiler';
import { renderPostgresSchema } from './contract-compiler';
import { runPostgresSchema } from './verification-runners';

const request = 'Build a project management application for small software teams. Use Next.js for the frontend, FastAPI for the backend, PostgreSQL for persistence, and authentication with admin and member roles. Users should be able to create projects, create and assign tasks, change task status, filter tasks, and view a simple project dashboard. Make the UI responsive and production-quality.';

test('greenfield verification is derived from contracts and requires executable artifacts', () => {
  const plan = compileImplementationPlanFromRequest(request);
  assert.equal(plan.verification.database.required, true);
  assert.equal(plan.verification.backend.required, true);
  assert.equal(plan.verification.browser.required, true);
  assert.ok(plan.verification.browser.steps.some(step => step.id === 'mobile'));
  assert.deepEqual(plan.tasks.map(task => task.id), ['task-database', 'task-backend', 'task-auth', 'task-frontend']);
  assert.equal(plan.tasks.some(task => task.expected_artifacts.some(file => /(?:test_api\.py|\.test\.|\.spec\.)/.test(file))), false);
  assert.equal(plan.tasks.some(task => task.verification_commands.some(command => command.includes('pytest'))), false);
});

test('database checks cover contract metadata, generated IDs, relationships, enum, null, and unique constraints', () => {
  const plan = compileImplementationPlanFromRequest(request);
  const checks = compileDatabaseChecks(plan.contracts.database);
  assert.ok(checks.some(check => check.marker === 'generated-id'));
  assert.ok(checks.some(check => check.id.endsWith('foreign-key')));
  assert.ok(checks.some(check => check.id.endsWith('reject-foreign-key')));
  assert.ok(checks.some(check => check.id.endsWith('reject-enum')));
  assert.ok(checks.some(check => check.id.endsWith('reject-null')));
  assert.ok(checks.some(check => check.id.endsWith('reject-duplicate')));
});

test('live OpenAPI comparison catches material request, response, enum, and auth drift', () => {
  const plan = compileImplementationPlanFromRequest(request);
  const contract = plan.contracts.openapi;
  const paths: Record<string, Record<string, unknown>> = {};
  for (const [route, methods] of Object.entries(contract.paths)) {
    paths[route] = {};
    for (const [method, operation] of Object.entries(methods)) {
      paths[route][method] = {
        parameters: operation.parameters,
        ...(operation.security.length ? { security: [{ APIKeyCookie: [] }] } : {}),
        requestBody: operation.requestBody,
        responses: operation.responses,
      };
    }
  }
  const live = { paths, components: { securitySchemes: { APIKeyCookie: { type: 'apiKey', in: 'cookie', name: 'deplai_session' } } } };
  assert.deepEqual(openApiContractGaps(contract, live), []);
  const broken = structuredClone(live);
  const create = Object.entries(contract.paths).find(([, methods]) => methods.post?.requestBody);
  assert.ok(create);
  delete (broken.paths[create[0]].post as { requestBody?: unknown }).requestBody;
  assert.ok(openApiContractGaps(contract, broken).some(issue => issue.includes('request body')));
  const missingLogoutStatus = structuredClone(live);
  delete (missingLogoutStatus.paths['/auth/logout'].post as { responses: Record<string, unknown> }).responses['204'];
  assert.ok(openApiContractGaps(contract, missingLogoutStatus).some(issue => issue.includes('POST /auth/logout must document its 204 response')));
  const renamedFilter = structuredClone(live);
  const listTasks = renamedFilter.paths['/tasks'].get as { parameters?: Array<{ name: string; in: string }> };
  assert.ok(listTasks.parameters?.some(parameter => parameter.name === 'status'));
  listTasks.parameters = listTasks.parameters!.map(parameter => parameter.name === 'status' ? { ...parameter, name: 'status_filter' } : parameter);
  assert.ok(openApiContractGaps(contract, renamedFilter).some(issue => /^GET \/tasks parameter status is missing \(live query parameters: status_filter/.test(issue)));
});

test('live OpenAPI comparison checks session security semantics, not only presence', () => {
  const plan = compileImplementationPlanFromRequest(request);
  const contract = plan.contracts.openapi;
  assert.deepEqual(contract.components?.securitySchemes?.sessionCookie, { type: 'apiKey', in: 'cookie', name: 'deplai_session', description: 'Opaque session token set by POST /auth/login and checked against auth_sessions.' });
  const build = (security: (protectedRoute: boolean) => unknown, extra: Record<string, unknown> = {}) => {
    const paths: Record<string, Record<string, unknown>> = {};
    for (const [route, methods] of Object.entries(contract.paths)) {
      paths[route] = {};
      for (const [method, operation] of Object.entries(methods)) {
        const declared = security(operation.security.length > 0);
        paths[route][method] = { parameters: operation.parameters, ...(declared === undefined ? {} : { security: declared }), requestBody: operation.requestBody, responses: operation.responses };
      }
    }
    return { paths, ...extra };
  };
  const cookie = { components: { securitySchemes: { session: { type: 'apiKey', in: 'cookie', name: 'deplai_session' } } } };

  const documentDefault = build(needed => (needed ? undefined : []), { ...cookie, security: [{ session: [] }] });
  assert.deepEqual(openApiContractGaps(contract, documentDefault), [], 'a document-level requirement with public overrides is equivalent');

  const undeclared = build(() => undefined);
  const gaps = openApiContractGaps(contract, undeclared);
  assert.ok(gaps.includes('security scheme sessionCookie (apiKey in cookie "deplai_session") is not declared in components.securitySchemes'));
  assert.ok(gaps.includes('GET /projects does not require the contracted apiKey in cookie "deplai_session" security scheme'));

  const headerIdentity = build(() => undefined, cookie);
  for (const methods of Object.values(headerIdentity.paths)) {
    for (const operation of Object.values(methods)) (operation as { parameters?: unknown[] }).parameters = [{ name: 'x-user-id', in: 'header', required: true, schema: { type: 'string' } }];
  }
  assert.ok(openApiContractGaps(contract, headerIdentity).some(issue => issue.startsWith('GET /projects does not require')), 'a caller-supplied identity header is not the session contract');

  const wrongCookie = build(needed => (needed ? [{ session: [] }] : undefined), { components: { securitySchemes: { session: { type: 'apiKey', in: 'cookie', name: 'sid' } } } });
  assert.ok(openApiContractGaps(contract, wrongCookie).some(issue => issue.startsWith('security scheme sessionCookie')));
  assert.ok(openApiContractGaps(contract, wrongCookie).some(issue => issue.startsWith('POST /auth/logout does not require')));

  const lockedLogin = build(() => [{ session: [] }], cookie);
  assert.ok(openApiContractGaps(contract, lockedLogin).includes('POST /auth/login is public in the contract but requires session'));
  assert.ok(openApiContractGaps(contract, lockedLogin).includes('GET /health is public in the contract but requires session'));

  const optional = build(needed => (needed ? [{ session: [] }, {}] : undefined), cookie);
  assert.ok(openApiContractGaps(contract, optional).some(issue => issue.startsWith('GET /projects also allows anonymous access')));
});

test('generated PostgreSQL schema passes contract-derived checks', { timeout: 180_000 }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-contract-db-'));
  try {
    const plan = compileImplementationPlanFromRequest(request);
    await mkdir(path.join(root, 'database'), { recursive: true });
    await mkdir(path.join(root, '.deplai', 'contracts'), { recursive: true });
    await writeFile(path.join(root, 'database', 'schema.sql'), renderPostgresSchema(plan.contracts.database));
    await writeFile(path.join(root, '.deplai', 'contracts', 'database.json'), JSON.stringify(plan.contracts.database));
    const result = await runPostgresSchema(root, 'database/schema.sql', new AbortController().signal);
    if (result.disposition === 'unavailable') return t.skip(result.summary);
    assert.equal(result.ok, true, result.summary);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
