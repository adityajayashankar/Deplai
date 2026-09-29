import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { renderPostgresSchema, type AuthContract, type DatabaseContract } from './contract-compiler';
import { preparePythonVerificationEnvironment } from './python-verification-env';
import { compileImplementationPlanFromRequest, specialistBriefing } from './task-compiler';
import { deriveVerificationPrincipal, verificationInsertColumns } from './verification-principal';
import { contractDivergenceSummary, executePostgresProof, resolvePython, runTypedVerification } from './verification-runners';
import { finishVerificationRun, type VerificationRecord } from './verification-state';

const REQUIREMENTS = 'fastapi==0.115.0\npydantic==2.9.2\npsycopg2-binary==2.9.10\nhttpx==0.27.2\n';

function auth(partial: Partial<AuthContract> = {}): AuthContract {
  return { version: 2, identity: 'account', strategy: 'Session roles', roles: ['editor', 'viewer'], permissions: [], login: true, logout: true, protected: ['/notes'], adminOnly: [], ...partial };
}

function database(partial: Partial<DatabaseContract> = {}): DatabaseContract {
  return {
    version: 2,
    engine: 'postgres',
    entities: ['Account', 'Note'],
    tables: [
      { name: 'notes', columns: [{ name: 'id', type: 'bigint', nullable: false, primaryKey: true, generation: 'identity' }, { name: 'body', type: 'text', nullable: false }], checks: [], indexes: [] },
      {
        name: 'accounts',
        columns: [
          { name: 'id', type: 'bigint', nullable: false, primaryKey: true, generation: 'identity' },
          { name: 'tier', type: 'text', nullable: false },
          { name: 'email', type: 'text', nullable: false },
        ],
        checks: ['tier in (editor, viewer)'],
        indexes: ['unique accounts_email'],
      },
    ],
    migrationStrategy: 'forward-only',
    ...partial,
  };
}

test('the verification role comes from the AuthContract and the identity table from the DatabaseContract', () => {
  const principal = deriveVerificationPrincipal(auth(), database(), 'abc123');
  assert.ok(principal);
  assert.equal(principal.table, 'accounts');
  assert.equal(principal.roleColumn, 'tier');
  assert.equal(principal.role, 'editor');
  assert.equal(principal.identityColumn, 'email');
  assert.equal(principal.identity, 'verifier-abc123@example.test');
  assert.deepEqual(principal.identityTokens, ['account', 'accounts']);
  assert.ok(principal.roleTokens.includes('tier'));
});

test('a contract role the database does not accept is not selected', () => {
  const principal = deriveVerificationPrincipal(auth({ roles: ['owner', 'viewer'] }), database(), 'abc123');
  assert.equal(principal?.role, 'viewer');
  assert.equal(deriveVerificationPrincipal(auth({ roles: ['owner'] }), database(), 'abc123'), null);
});

test('no verification principal is derived without an identity table', () => {
  const tables = database().tables.filter(table => table.name !== 'accounts');
  assert.equal(deriveVerificationPrincipal(auth(), database({ tables }), 'abc123'), null);
  assert.equal(deriveVerificationPrincipal(null, database(), 'abc123'), null);
});

test('the verification insert omits a database-generated primary key', () => {
  const stored = database();
  const principal = deriveVerificationPrincipal(auth(), stored, 'abc123');
  const accounts = stored.tables.find(table => table.name === 'accounts');
  assert.ok(principal && accounts);
  assert.deepEqual(principal.generatedColumns, ['id']);
  assert.equal(principal.clientColumns.includes('id'), false);
  const columns = verificationInsertColumns(accounts, principal);
  assert.deepEqual(columns, ['email', 'tier']);
});

test('two verification principals can be provisioned without a shared primary key', { timeout: 180_000 }, async () => {
  const stored = database();
  const first = deriveVerificationPrincipal(auth(), stored, 'aaaa1111');
  const second = deriveVerificationPrincipal(auth(), stored, 'bbbb2222');
  const accounts = stored.tables.find(table => table.name === 'accounts');
  assert.ok(first && second && accounts);
  const insert = (principal: NonNullable<typeof first>) => {
    const columns = verificationInsertColumns(accounts, principal);
    assert.equal(columns.includes('id'), false);
    const values = columns.map(column => column === principal.identityColumn ? principal.identity : principal.role ?? 'value');
    assert.equal(values.every(value => /^[A-Za-z0-9_@.-]+$/.test(value)), true);
    return `INSERT INTO accounts (${columns.join(', ')}) VALUES (${values.map(value => `'${value}'`).join(', ')}) RETURNING id;`;
  };
  const result = await executePostgresProof(`${renderPostgresSchema(stored)}\n${insert(first)}\n${insert(second)}\n`);
  if (result.disposition === 'unavailable') return;
  assert.equal(result.ok, true, result.summary);
  const ids = [...result.summary.matchAll(/^\s*(\d+)\s*$/gm)].map(match => Number(match[1]));
  assert.ok(ids.length >= 2, result.summary);
  assert.notEqual(ids[0], ids[1]);
  assert.equal(result.summary.includes('duplicate key'), false);
});

test('the backend briefing requires published role enums and verifier-owned database identities', () => {
  const plan = compileImplementationPlanFromRequest('Build a project management application for small software teams. Use Next.js for the frontend, FastAPI for the backend, PostgreSQL for persistence, and authentication with admin and member roles.');
  const backend = plan.tasks.find(task => task.id === 'task-backend');
  assert.ok(backend);
  const briefing = specialistBriefing(backend, plan);
  assert.match(briefing, /typing\.Literal or an Enum so the live OpenAPI publishes the enum/);
  assert.match(briefing, /inserts one verification user into the isolated database/);
  assert.match(briefing, /reject an identity that is not in the database with 401 or 403/);
  assert.match(briefing, /Generated pytest is optional/);
});

test('a finite role set declared with Literal appears as an enum in the live OpenAPI', { timeout: 180_000 }, async () => {
  const python = await resolvePython();
  if (!python) return;
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-principal-enum-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'requirements.txt'), REQUIREMENTS);
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), [
      'from typing import Literal, Optional',
      'from fastapi import FastAPI, Header',
      'app = FastAPI()',
      '@app.post("/notes")',
      'def create_note(x_session_role: Optional[Literal["admin", "member"]] = Header(default=None)):',
      '    return {"role": x_session_role}',
      '',
    ].join('\n'));
    const env = await preparePythonVerificationEnvironment({ root, target: 'apps/api', basePython: python, signal: new AbortController().signal });
    if (!env.ok && env.failureClass === 'infrastructure') return;
    assert.equal(env.ok, true, env.ok ? '' : env.summary);
    if (!env.ok) return;
    const output = await runPython(env.python, ['-c', 'import json, sys; sys.path.insert(0, "apps/api"); import main; print(json.dumps(main.app.openapi()))'], root);
    const spec = JSON.parse(output) as { paths: Record<string, { post: { parameters: Array<{ name: string; schema: Record<string, unknown> }> } }> };
    const header = spec.paths['/notes'].post.parameters.find(item => item.name === 'x-session-role');
    assert.ok(header);
    assert.match(JSON.stringify(header.schema), /"enum":\["admin","member"\]/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

async function writeAccountsProject(root: string, dependency: string[]): Promise<void> {
  await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
  await mkdir(path.join(root, 'database'), { recursive: true });
  await mkdir(path.join(root, '.deplai', 'contracts'), { recursive: true });
  await writeFile(path.join(root, '.deplai', 'contracts', 'auth.json'), JSON.stringify(auth()));
  await writeFile(path.join(root, '.deplai', 'contracts', 'database.json'), JSON.stringify(database()));
  await writeFile(path.join(root, 'apps', 'api', 'requirements.txt'), REQUIREMENTS);
  await writeFile(path.join(root, 'database', 'schema.sql'), [
    'CREATE TABLE accounts (',
    '  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,',
    '  email text NOT NULL UNIQUE,',
    "  tier text NOT NULL CHECK (tier IN ('editor', 'viewer')),",
    '  display_name text NOT NULL',
    ');',
    'CREATE TABLE notes (',
    '  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,',
    '  body text NOT NULL,',
    '  account_id bigint NOT NULL REFERENCES accounts (id)',
    ');',
    '',
  ].join('\n'));
  await writeFile(path.join(root, 'apps', 'api', 'main.py'), [
    'import os',
    'from typing import Literal, Optional',
    'import psycopg2',
    'from fastapi import Depends, FastAPI, Header, HTTPException',
    'from pydantic import BaseModel, Field',
    'def connect():',
    '    return psycopg2.connect(os.environ["DATABASE_URL"])',
    ...dependency,
    'class NoteCreate(BaseModel):',
    '    body: str = Field(min_length=1, max_length=200)',
    'app = FastAPI()',
    '@app.post("/notes")',
    'def create_note(note: NoteCreate, account: dict = Depends(current_account)):',
    '    conn = connect()',
    '    try:',
    '        cur = conn.cursor()',
    '        cur.execute("INSERT INTO notes (body, account_id) VALUES (%s, %s) RETURNING id", (note.body, account["id"]))',
    '        created = cur.fetchone()[0]',
    '        conn.commit()',
    '        return {"id": created}',
    '    finally:',
    '        conn.close()',
    '',
  ].join('\n'));
}

const ENFORCED_DEPENDENCY = [
  'def current_account(x_account_email: Optional[str] = Header(default=None), x_account_tier: Optional[Literal["editor", "viewer"]] = Header(default=None)):',
  '    if not x_account_email or not x_account_tier:',
  '        raise HTTPException(status_code=401, detail="Unauthenticated")',
  '    conn = connect()',
  '    try:',
  '        cur = conn.cursor()',
  '        cur.execute("SELECT id, tier FROM accounts WHERE email = %s", (x_account_email,))',
  '        row = cur.fetchone()',
  '    finally:',
  '        conn.close()',
  '    if row is None or row[1] != x_account_tier:',
  '        raise HTTPException(status_code=401, detail="Unauthenticated")',
  '    return {"id": row[0], "tier": row[1]}',
];

test('postgres-api provisions the verification principal, writes through protected routes, and rejects an unknown identity', { timeout: 240_000 }, async () => {
  const python = await resolvePython();
  if (!python) return;
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-principal-write-'));
  try {
    await writeAccountsProject(root, ENFORCED_DEPENDENCY);
    const result = await runTypedVerification(root, ['postgres-api', 'apps/api', 'database/schema.sql'], new AbortController().signal);
    if (result?.failureClass === 'infrastructure' && /Docker is not available/.test(result.summary)) return;
    assert.equal(result?.ok, true, result?.summary);
    const summary = result?.summary ?? '';
    assert.match(summary, /PRINCIPAL_PROVISIONED table=accounts id=\d+ role=editor lookup=email/);
    const inserted = /PRINCIPAL_INSERT columns=([^\n]+)/.exec(summary)?.[1] ?? '';
    assert.equal(inserted.split(',').includes('id'), false, summary);
    assert.match(inserted, /email/);
    assert.match(summary, /PostgreSQL accepted a production write/);
    assert.match(summary, /REQUEST POST \/notes response_status 200/);
    assert.match(summary, /INVALID_IDENTITY POST \/notes response_status 401/);
    assert.match(summary, /PROBE_INVALID_IDENTITY_REJECTED/);
    assert.equal(summary.includes('PROBE_AUTH_NOT_ENFORCED'), false);
  } finally {
    await rm(root, { recursive: true, force: true });
    await containersGone('deplai-pgapi');
  }
});

test('postgres-api fails when a protected write accepts an identity that is not in the database', { timeout: 240_000 }, async () => {
  const python = await resolvePython();
  if (!python) return;
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-principal-open-'));
  try {
    await writeAccountsProject(root, [
      'def current_account(x_account_email: Optional[str] = Header(default=None), x_account_tier: Optional[Literal["editor", "viewer"]] = Header(default=None)):',
      '    if not x_account_email:',
      '        raise HTTPException(status_code=401, detail="Unauthenticated")',
      '    conn = connect()',
      '    try:',
      '        cur = conn.cursor()',
      '        cur.execute("SELECT min(id) FROM accounts")',
      '        return {"id": cur.fetchone()[0]}',
      '    finally:',
      '        conn.close()',
    ]);
    const result = await runTypedVerification(root, ['postgres-api', 'apps/api', 'database/schema.sql'], new AbortController().signal);
    if (result?.failureClass === 'infrastructure' && /Docker is not available/.test(result.summary)) return;
    assert.equal(result?.ok, false, result?.summary);
    assert.match(result?.summary ?? '', /AUTH_NOT_ENFORCED/);
    assert.match(result?.summary ?? '', /INVALID_IDENTITY POST \/notes response_status 200/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await containersGone('deplai-pgapi');
  }
});

async function writeSessionProject(root: string, main: string[]) {
  await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
  await mkdir(path.join(root, 'database'), { recursive: true });
  await mkdir(path.join(root, '.deplai', 'contracts'), { recursive: true });
  await writeFile(path.join(root, '.deplai', 'contracts', 'auth.json'), JSON.stringify(auth({ session: { identityField: 'email', cookieName: 'deplai_session' } } as Partial<AuthContract>)));
  const accounts = database().tables[1];
  await writeFile(path.join(root, '.deplai', 'contracts', 'database.json'), JSON.stringify(database({ tables: [database().tables[0], { ...accounts, columns: [...accounts.columns, { name: 'password_hash', type: 'text', nullable: false }] }] })));
  await writeFile(path.join(root, 'apps', 'api', 'requirements.txt'), REQUIREMENTS);
  await writeFile(path.join(root, 'database', 'schema.sql'), [
    'CREATE TABLE accounts (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, email text NOT NULL UNIQUE,',
    "  tier text NOT NULL CHECK (tier IN ('editor', 'viewer')), password_hash text NOT NULL);",
    'CREATE TABLE notes (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, body text NOT NULL);',
    '',
  ].join('\n'));
  await writeFile(path.join(root, 'apps', 'api', 'main.py'), main.join('\n'));
}

function sessionApi(logoutRevokes: boolean): string[] {
  return [
    'import os, secrets',
    'from fastapi import Cookie, FastAPI, HTTPException, Response',
    'DATABASE_URL = os.environ.get("DATABASE_URL")',
    'SESSIONS = set()',
    'app = FastAPI()',
    '@app.post("/auth/login")',
    'def login(body: dict, response: Response):',
    '    if not isinstance(body.get("email"), str) or "\\x00" in body["email"] or not isinstance(body.get("password"), str):',
    '        raise HTTPException(status_code=422, detail="Invalid credentials")',
    '    token = secrets.token_urlsafe(16)',
    '    SESSIONS.add(token)',
    '    response.set_cookie("deplai_session", token, httponly=True, samesite="lax")',
    '    return {"ok": True}',
    '@app.post("/auth/logout", status_code=204)',
    'def logout(response: Response, deplai_session: str | None = Cookie(default=None)):',
    ...(logoutRevokes ? ['    SESSIONS.discard(deplai_session)'] : []),
    '    response.delete_cookie("deplai_session")',
    '    return None',
    '@app.get("/auth/me")',
    'def me(deplai_session: str | None = Cookie(default=None)):',
    '    if deplai_session not in SESSIONS:',
    '        raise HTTPException(status_code=401)',
    '    return {"id": 1}',
    '',
  ];
}

test('a logout that only clears the cookie leaves the session valid and is reported as not revoked', { timeout: 240_000 }, async () => {
  const python = await resolvePython();
  if (!python) return;
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-principal-logout-'));
  try {
    await writeSessionProject(root, sessionApi(false));
    const result = await runTypedVerification(root, ['postgres-api', 'apps/api', 'database/schema.sql'], new AbortController().signal);
    if (result?.failureClass === 'infrastructure' && /Docker is not available/.test(result.summary)) return;
    assert.equal(result?.ok, false, result?.summary);
    const summary = result?.summary ?? '';
    assert.match(summary, /^AUTH_SESSION_NOT_REVOKED\n/);
    assert.match(summary, /POST \/auth\/logout returned 204/);
    assert.match(summary, /PROBE_AUTH_LOGOUT status=204 replay=200/);
    await writeSessionProject(root, sessionApi(true));
    const revoked = await runTypedVerification(root, ['postgres-api', 'apps/api', 'database/schema.sql'], new AbortController().signal);
    assert.match(revoked?.summary ?? '', /PROBE_AUTH_LOGOUT status=204 replay=401/);
    assert.equal((revoked?.summary ?? '').includes('AUTH_SESSION_NOT_REVOKED'), false);
  } finally {
    await rm(root, { recursive: true, force: true });
    await containersGone('deplai-pgapi');
  }
});

test('an API module that writes on import and then raises fails the probe instead of counting as a production write', { timeout: 240_000 }, async () => {
  const python = await resolvePython();
  if (!python) return;
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-principal-import-'));
  try {
    await writeSessionProject(root, [
      'import psycopg2',
      'conn = psycopg2.connect(__import__("os").environ["DATABASE_URL"])',
      'conn.cursor().execute("INSERT INTO notes (body) VALUES (\'written at import\')")',
      'conn.commit()',
      'SETTINGS = os.environ.get("APP_SETTINGS")',
      '',
    ]);
    const result = await runTypedVerification(root, ['postgres-api', 'apps/api', 'database/schema.sql'], new AbortController().signal);
    if (result?.failureClass === 'infrastructure' && /Docker is not available/.test(result.summary)) return;
    assert.equal(result?.ok, false, result?.summary);
    assert.match(result?.summary ?? '', /^API_IMPORT_FAILED\n/);
    assert.match(result?.summary ?? '', /import main: name 'os' is not defined/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await containersGone('deplai-pgapi');
  }
});

test('a long contract divergence list fits the stored summary whole and says how many were left out', () => {
  const divergence = Array.from({ length: 30 }, (_, index) => `GET /tasks parameter filter_${index} is missing`);
  const summary = contractDivergenceSummary(divergence, 'apps/api');
  const record = { state: 'running', summary: '', rerunCount: 0 } as unknown as VerificationRecord;
  finishVerificationRun(record, { ok: false, exitCode: 1, summary }, 'g1', Date.now());
  assert.equal(record.summary, summary);
  const shown = summary.split('\n').filter(line => line.startsWith('- ')).length;
  assert.ok(shown >= 8, summary);
  assert.match(summary, new RegExp(`\\(${30 - shown} more not shown`));
  assert.match(summary, /^API_CONTRACT_DIVERGENCE: 30 differences/);
  assert.match(summary, /RELEVANT SOURCE: apps\/api\/main\.py$/);
  assert.match(summary, /Query\(default=None, alias="<contract name>"\)/);
  assert.equal(summary.includes('no default in the Pydantic request model'), false);
});

test('postgres-api compares the OpenAPI document the app generates with the contract, as the runtime gate does', { timeout: 240_000 }, async () => {
  const python = await resolvePython();
  if (!python) return;
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-principal-contract-'));
  try {
    await writeSessionProject(root, sessionApi(true));
    await writeFile(path.join(root, '.deplai', 'contracts', 'api.openapi.json'), JSON.stringify({
      openapi: '3.0.3',
      info: { title: 'Notes', version: '1' },
      paths: { '/projects': { get: { operationId: 'listProjects', responses: { '200': { description: 'Projects' } } } } },
    }));
    const result = await runTypedVerification(root, ['postgres-api', 'apps/api', 'database/schema.sql'], new AbortController().signal);
    if (result?.failureClass === 'infrastructure' && /Docker is not available/.test(result.summary)) return;
    assert.equal(result?.ok, false, result?.summary);
    assert.match(result?.summary ?? '', /^API_CONTRACT_DIVERGENCE: 1 difference between/);
    assert.match(result?.summary ?? '', /- GET \/projects is missing/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await containersGone('deplai-pgapi');
  }
});

test('a login that sets a Secure cookie over the HTTP verifier is reported as a lost session, not a failed login', { timeout: 240_000 }, async () => {
  const python = await resolvePython();
  if (!python) return;
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-principal-secure-'));
  try {
    await writeSessionProject(root, [
      'import os',
      'from fastapi import Cookie, FastAPI, HTTPException, Response',
      'DATABASE_URL = os.environ.get("DATABASE_URL")',
      'app = FastAPI()',
      '@app.post("/auth/login")',
      'def login(body: dict, response: Response):',
      '    response.set_cookie("deplai_session", "opaque", httponly=True, samesite="lax", secure=True)',
      '    return {"ok": True}',
      '@app.get("/auth/me")',
      'def me(deplai_session: str | None = Cookie(default=None)):',
      '    if not deplai_session:',
      '        raise HTTPException(status_code=401)',
      '    return {"id": 1}',
      '',
    ]);
    const result = await runTypedVerification(root, ['postgres-api', 'apps/api', 'database/schema.sql'], new AbortController().signal);
    if (result?.failureClass === 'infrastructure' && /Docker is not available/.test(result.summary)) return;
    assert.equal(result?.ok, false, result?.summary);
    const summary = result?.summary ?? '';
    assert.match(summary, /^AUTH_SESSION_NOT_RETURNED\n/);
    assert.match(summary, /GET \/auth\/me with the login cookie returned 401/);
    assert.match(summary, /secure=\(request\.url\.scheme == "https"\)/);
    assert.equal(summary.includes('opaque'), false);
  } finally {
    await rm(root, { recursive: true, force: true });
    await containersGone('deplai-pgapi');
  }
});

test('a login handler that raises reports the server exception and its source line, and repair evidence keeps it', { timeout: 240_000 }, async () => {
  const python = await resolvePython();
  if (!python) return;
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-principal-login-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await mkdir(path.join(root, 'database'), { recursive: true });
    await mkdir(path.join(root, '.deplai', 'contracts'), { recursive: true });
    await writeFile(path.join(root, '.deplai', 'contracts', 'auth.json'), JSON.stringify(auth({ session: { identityField: 'email' } } as Partial<AuthContract>)));
    const accounts = database().tables[1];
    await writeFile(path.join(root, '.deplai', 'contracts', 'database.json'), JSON.stringify(database({ tables: [database().tables[0], { ...accounts, columns: [...accounts.columns, { name: 'password_hash', type: 'text', nullable: false }] }] })));
    await writeFile(path.join(root, 'apps', 'api', 'requirements.txt'), REQUIREMENTS);
    await writeFile(path.join(root, 'database', 'schema.sql'), [
      'CREATE TABLE accounts (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, email text NOT NULL UNIQUE,',
      "  tier text NOT NULL CHECK (tier IN ('editor', 'viewer')), password_hash text NOT NULL);",
      'CREATE TABLE notes (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, body text NOT NULL);',
      '',
    ].join('\n'));
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), [
      'import os',
      'from fastapi import FastAPI, Request',
      'DATABASE_URL = os.environ.get("DATABASE_URL")',
      'def cookie_secure(request: Request) -> bool:',
      '    return request.url.scheme == "https"',
      'app = FastAPI()',
      '@app.post("/auth/login")',
      'def login(body: dict):',
      '    return {"secure": cookie_secure()}',
      '',
    ].join('\n'));
    const result = await runTypedVerification(root, ['postgres-api', 'apps/api', 'database/schema.sql'], new AbortController().signal);
    if (result?.failureClass === 'infrastructure' && /Docker is not available/.test(result.summary)) return;
    assert.equal(result?.ok, false, result?.summary);
    const summary = result?.summary ?? '';
    assert.match(summary, /^AUTH_LOGIN_FAILED\n/);
    assert.match(summary, /POST \/auth\/login returned 500/);
    assert.match(summary, /ROOT EXCEPTION: TypeError: [^\n]*cookie_secure\(\) missing 1 required positional argument: 'request' at main\.py:9 in login/);
    const record: VerificationRecord = { id: 'verify-auth', command: ['postgres-api', 'apps/api', 'database/schema.sql'], state: 'pending', rerunCount: 0, skipAllowed: false, invalidated: false, history: [] };
    finishVerificationRun(record, { ok: false, exitCode: 1, summary: `${summary}\n${'probe noise '.repeat(400)}` }, 'g1', Date.now());
    assert.match(record.summary ?? '', /^AUTH_LOGIN_FAILED/);
    assert.match(record.summary ?? '', /ROOT EXCEPTION: TypeError/);
    assert.ok((record.summary ?? '').length <= 1_200);
  } finally {
    await rm(root, { recursive: true, force: true });
    await containersGone('deplai-pgapi');
  }
});

function runPython(executable: string, args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, shell: false, windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.on('data', chunk => { out += String(chunk); });
    child.stderr.on('data', chunk => { err += String(chunk); });
    child.on('error', reject);
    child.on('close', code => (code === 0 ? resolve(out.trim()) : reject(new Error(err || `exit ${code}`))));
  });
}

function containersGone(prefix: string): Promise<void> {
  return new Promise(resolve => {
    const child = spawn('docker', ['ps', '-aq', '--filter', `name=${prefix}`], { shell: false, windowsHide: true });
    let text = '';
    child.stdout.on('data', chunk => { text += String(chunk); });
    child.on('error', () => resolve());
    child.on('close', () => {
      const ids = text.trim().split(/\r?\n/).filter(Boolean);
      if (!ids.length) return resolve();
      const remove = spawn('docker', ['rm', '-f', ...ids], { shell: false, windowsHide: true });
      remove.on('error', () => resolve());
      remove.on('close', () => resolve());
    });
  });
}
