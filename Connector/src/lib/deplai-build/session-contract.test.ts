import assert from 'node:assert/strict';
import test from 'node:test';
import { compileAppSpec } from './app-spec';
import { compileArchitecture } from './architecture-spec';
import { compileDesignSpec } from './design-spec';
import { compileContracts, renderPostgresSchema } from './contract-compiler';
import { compileImplementationPlan, specialistBriefing } from './task-compiler';

const REQUEST = 'Build a project management application for small software teams. Use Next.js for the frontend, FastAPI for the backend, PostgreSQL for persistence, and authentication with admin and member roles. Users should be able to create projects, create and assign tasks, change task status, filter tasks, and view a simple project dashboard. Make the UI responsive and production-quality.';

test('session auth compiles credential storage, executable routes, and an integrated specialist', () => {
  const app = compileAppSpec({ request: REQUEST, decisions: [] });
  const architecture = compileArchitecture(app);
  const contracts = compileContracts(app, architecture, compileDesignSpec(app, architecture));
  assert.equal(contracts.auth.session?.identityField, 'name');
  assert.equal(contracts.auth.session?.securityScheme, 'sessionCookie');
  assert.deepEqual(contracts.openapi.components?.securitySchemes?.sessionCookie?.name, contracts.auth.session?.cookieName);
  assert.deepEqual(contracts.openapi.paths['/auth/login']?.post?.security, []);
  assert.deepEqual(contracts.openapi.paths['/health']?.get?.security, []);
  for (const operation of [contracts.openapi.paths['/auth/me']?.get, contracts.openapi.paths['/projects']?.get, contracts.openapi.paths['/users']?.get]) {
    assert.deepEqual(operation?.security, [{ sessionCookie: [] }]);
  }
  const sql = renderPostgresSchema(contracts.database);
  assert.match(sql, /password_hash text NOT NULL/);
  assert.match(sql, /CREATE TABLE auth_sessions/);
  assert.match(sql, /token_hash text PRIMARY KEY/);
  assert.ok(contracts.openapi.paths['/auth/login']?.post?.requestBody);
  assert.ok(contracts.openapi.paths['/auth/logout']?.post);
  assert.ok(contracts.openapi.paths['/auth/me']?.get);
  assert.ok(contracts.openapi.paths['/users']?.get);
  assert.ok(contracts.openapi.paths['/projects']?.get);
  assert.equal(contracts.openapi.components?.schemas.Task?.properties?.assignment?.properties?.user_id?.type, 'integer');
  const dashboard = contracts.openapi.paths['/dashboard']?.get?.responses['200']?.content?.['application/json'].schema;
  assert.ok(dashboard?.required?.includes('total_projects'));
  assert.ok(dashboard?.required?.includes('total_tasks'));
  assert.ok(dashboard?.required?.includes('todo'));
  assert.equal(contracts.openapi.components?.schemas.User?.properties?.password_hash, undefined);
  assert.equal(contracts.openapi.components?.schemas.UserCreate?.properties?.password_hash, undefined);
  const plan = compileImplementationPlan(app);
  const auth = plan.tasks.find(task => task.id === 'task-auth');
  assert.deepEqual(auth?.write_paths, ['apps/auth', 'apps/api']);
  assert.deepEqual(auth?.expected_artifacts, ['apps/api/main.py']);
  assert.ok(auth?.verification_commands.some(command => command[0] === 'openapi-check'));
  const briefing = specialistBriefing(auth!, plan);
  assert.match(briefing, /decode the salt and key fields with base64\.urlsafe_b64decode/);
  assert.match(briefing, /never the Base64 text encoded again/);
  assert.match(briefing, /Import Security from fastapi \(from fastapi import Security\)/);
});
