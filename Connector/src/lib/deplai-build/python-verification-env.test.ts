import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { classifyPipFailure, harnessPackagesFor, parseRequirementNames, preparePythonVerificationEnvironment, requirementDeclares } from './python-verification-env';
import { affectedPaths, failureDigest } from './specialist-lifecycle';
import { describeNodeTestOutcome, describePytestOutcome, pytestRelevantSource, resolvePython, retainPytestOutput, runTypedVerification, workspacePathsToPosix } from './verification-runners';

test('Windows runner paths reach the repair prompt as workspace paths the agent tools accept', () => {
  const ruff = 'F821 Undefined name `Header` --> apps\\api\\main.py:148:43 | Found 1 error.';
  const normalized = workspacePathsToPosix(ruff, 'win32');
  assert.match(normalized, /--> apps\/api\/main\.py:148:43/);
  assert.deepEqual(affectedPaths(normalized), ['apps/api/main.py']);
  assert.equal(workspacePathsToPosix('File "C:\\Users\\dev\\x\\main.py", line 3', 'win32'), 'File "C:\\Users\\dev\\x\\main.py", line 3');
  assert.equal(workspacePathsToPosix(ruff, 'linux'), ruff);
});

test('a version floor is installable and a shell marker is not', () => {
  const allowed = parseRequirementNames('fastapi>=0.110\npsycopg2-binary==2.9.10\nuvicorn[standard]>=0.30,<1\n');
  assert.equal(allowed.ok, true);
  if (allowed.ok) assert.deepEqual(allowed.names, ['fastapi', 'psycopg2-binary', 'uvicorn']);
  const rejected = parseRequirementNames('fastapi>=0.110; python_version>="3.11"\n');
  assert.equal(rejected.ok, false);
  const injected = parseRequirementNames('fastapi>=$(id)\n');
  assert.equal(injected.ok, false);
});

test('a generated pin replaces the harness copy of the same package', () => {
  assert.deepEqual(harnessPackagesFor(['fastapi', 'httpx']), ['pytest', 'ruff==0.13.2']);
  assert.deepEqual(harnessPackagesFor(['PyTest', 'fastapi']), ['ruff==0.13.2', 'httpx==0.28.1']);
  assert.deepEqual(harnessPackagesFor([]), ['pytest', 'ruff==0.13.2', 'httpx==0.28.1']);
});

test('pytest exit 5 is reported as tests not collected', () => {
  const described = describePytestOutcome({
    text: [
      '============================= test session starts =============================',
      'platform win32 -- Python 3.13.12, pytest-9.0.3, pluggy-1.6.0',
      'collected 0 items / 1 skipped',
      '============================= 1 skipped in 0.30s =============================',
    ].join('\n'),
    exitCode: 5,
    target: 'apps/api',
    testFiles: ['apps/api/test_api.py'],
  });
  assert.equal(described.ok, false);
  assert.equal(described.code, 'TESTS_NOT_COLLECTED');
  assert.match(described.summary, /target: apps\/api/);
  assert.match(described.summary, /test files discovered: apps\/api\/test_api.py/);
  assert.match(described.summary, /collected: 0/);
  assert.match(described.summary, /skipped: 1/);
  assert.match(described.summary, /pytest exit: 5/);
});

test('a generated test that references a missing backend symbol names the symbol and the module', () => {
  const described = describePytestOutcome({
    text: [
      'collected 8 items',
      '',
      'apps/api/test_api.py ..EEEEEE                                             [100%]',
      '',
      '==================================== ERRORS ====================================',
      '_________________ ERROR at setup of test_create_project_persists _________________',
      'apps/api/test_api.py:27: in client',
      '    main.get_conn = lambda: main.get_conn_url(TEST_DATABASE_URL)  # type: ignore',
      "E   AttributeError: module 'main' has no attribute 'get_conn_url'",
      '=========================== short test summary info ============================',
      "ERROR apps/api/test_api.py::test_create_project_persists - AttributeError: module 'main' has no attribute 'get_conn_url'",
      "ERROR apps/api/test_api.py::test_dashboard - AttributeError: module 'main' has no attribute 'get_conn_url'",
      '=================== 2 passed, 1 warning, 6 errors in 0.62s ====================',
    ].join('\n'),
    exitCode: 1,
    target: 'apps/api',
    testFiles: ['apps/api/test_api.py'],
  });
  assert.equal(described.ok, false);
  assert.equal(described.code, 'PYTEST_FAILED');
  const first = described.summary.split('\n')[0];
  assert.equal(first, 'MISSING_BACKEND_SYMBOL: the tests reference main.get_conn_url, but apps/api/main.py does not define get_conn_url.');
  assert.match(described.summary, /Define get_conn_url in apps\/api\/main\.py, or change the tests to use a symbol apps\/api\/main\.py already defines\./);
  assert.equal((described.summary.match(/MISSING_BACKEND_SYMBOL/g) ?? []).length, 1);
  const digest = failureDigest(described.summary, 400);
  assert.match(digest, /MISSING_BACKEND_SYMBOL: the tests reference main\.get_conn_url/);
});

test('pytest evidence keeps the first database exception when the tail is only a failed transaction', () => {
  const first = [
    'collected 12 items',
    '',
    '==================================== ERRORS ====================================',
    '_________________ ERROR at setup of test_create_task_defaults_to_todo _________________',
    'apps/api/test_api.py:71: in admin_user',
    '    cur.execute("INSERT INTO users (role, name) VALUES (\'admin\', \'Test Admin\')")',
    'E   psycopg2.errors.UniqueViolation: duplicate key value violates unique constraint "users_name"',
    'E   DETAIL:  Key (name)=(Test Admin) already exists.',
    'apps/api/main.py:48: in get_db',
    '    conn.rollback()',
  ].join('\n');
  const cascade = Array.from({ length: 12 }, (_, index) => [
    `_________________ ERROR at setup of test_cascade_${index} _________________`,
    'apps/api/test_api.py:90: in client',
    '    cur.execute("SELECT 1")',
    'E   psycopg2.errors.InFailedSqlTransaction: current transaction is aborted, commands ignored until end of transaction block',
    `ERROR apps/api/test_api.py::test_cascade_${index} - psycopg2.errors.InFailedSqlTransaction: current transaction is aborted, commands ignored until end of transaction block`,
  ].join('\n')).join('\n');
  const ending = [
    '=========================== short test summary info ============================',
    cascade,
    '======================== 4 passed, 8 errors in 0.51s ========================',
  ].join('\n');
  const text = `${first}\n${ending}`;
  const tail = text.slice(-800);
  assert.match(tail, /InFailedSqlTransaction/);
  assert.equal(tail.includes('UniqueViolation'), false);
  const described = describePytestOutcome({ text, exitCode: 1, target: 'apps/api', testFiles: ['apps/api/test_api.py'] });
  assert.equal(described.code, 'PYTEST_FAILED');
  assert.match(described.summary, /FIRST FAILURE: test_create_task_defaults_to_todo/);
  assert.match(described.summary, /ROOT EXCEPTION: psycopg2\.errors\.UniqueViolation: duplicate key value violates unique constraint "users_name"/);
  assert.match(described.summary, /SQL:.*INSERT INTO users \(role, name\) VALUES \('admin', 'Test Admin'\)/);
  assert.match(described.summary, /SECONDARY FAILURES: \d+ later errors are InFailedSqlTransaction because the transaction stayed aborted/);
  assert.match(described.summary, /SUMMARY: 4 passed \/ 8 errors/);
  assert.match(described.summary, /RELEVANT SOURCE: apps\/api\/test_api\.py:71, apps\/api\/main\.py:48/);
  const digest = failureDigest(described.summary, 900);
  assert.match(digest, /UniqueViolation/);
  assert.match(digest, /FIRST FAILURE: test_create_task_defaults_to_todo/);
  const retained = retainPytestOutput([text.slice(0, 400), text.slice(400), `${'InFailedSqlTransaction cascade line\n'.repeat(2_000)}`, ending]);
  assert.ok(retained.length < text.length + 8_000);
  const fromTail = describePytestOutcome({ text: retained, exitCode: 1, target: 'apps/api', testFiles: ['apps/api/test_api.py'] });
  assert.match(fromTail.summary, /ROOT EXCEPTION: psycopg2\.errors\.UniqueViolation/);
  assert.match(fromTail.summary, /FIRST FAILURE: test_create_task_defaults_to_todo/);
});

test('a long traceback in one pytest chunk still names the first test and its exception', () => {
  const frame = '    starlette/middleware/errors.py:187: in __call__\n';
  const traceback = frame.repeat(400);
  const root = 'E   RuntimeError: DATABASE_URL is not set. PostgreSQL persistence is required; refusing to start without a database.';
  const later = 'E   RuntimeError: later test also missing DATABASE_URL';
  const text = [
    'collected 3 items',
    '',
    '================================== FAILURES ===================================',
    '_____________________________ test_create_project _____________________________',
    'apps/api/test_api.py:39: in test_create_project',
    traceback,
    root,
    '_________________________ test_create_task_and_filter _________________________',
    'apps/api/test_api.py:46: in test_create_task_and_filter',
    traceback,
    later,
    'x'.repeat(20_000),
    '=========================== short test summary info ============================',
    'FAILED apps/api/test_api.py::test_create_project - RuntimeError: DATABASE_URL is not set',
    'FAILED apps/api/test_api.py::test_create_task_and_filter - RuntimeError: later test also missing DATABASE_URL',
    '========================= 1 passed, 2 failed in 1.20s =========================',
  ].join('\n');
  assert.ok(text.length > 24_000);
  const retained = retainPytestOutput([text]);
  assert.equal(retained.includes('test_create_project'), true);
  assert.equal(retained.includes(root), true);
  const described = describePytestOutcome({ text: retained, exitCode: 1, target: 'apps/api', testFiles: ['apps/api/test_api.py'] });
  assert.match(described.summary, /FIRST FAILURE: test_create_project/);
  assert.match(described.summary, /ROOT EXCEPTION: RuntimeError: DATABASE_URL is not set/);
  assert.match(described.summary, /TEST_DATABASE_OVERRIDE: pytest sets TEST_DATABASE_URL/);
  assert.equal(described.summary.includes('later test also missing'), false);
  const digest = failureDigest(described.summary, 900);
  assert.match(digest, /TEST_DATABASE_OVERRIDE/);
  assert.match(digest, /ROOT EXCEPTION: RuntimeError: DATABASE_URL is not set/);
});

test('a list_iterator database override is named as a generator fixture', () => {
  const text = [
    '_____________________________ test_create_project _____________________________',
    'apps/api/test_api.py:56: in test_create_project',
    'E   AttributeError: \'list_iterator\' object has no attribute \'cursor\'',
    '=========================== short test summary info ============================',
    'FAILED apps/api/test_api.py::test_create_project - AttributeError: \'list_iterator\' object has no attribute \'cursor\'',
    '========================= 2 passed, 8 failed in 1.20s =========================',
  ].join('\n');
  const described = describePytestOutcome({ text, exitCode: 1, target: 'apps/api', testFiles: ['apps/api/test_api.py'] });
  assert.match(described.summary, /FIRST FAILURE: test_create_project/);
  assert.match(described.summary, /ROOT EXCEPTION: AttributeError: 'list_iterator' object has no attribute 'cursor'/);
  assert.match(described.summary, /DB_OVERRIDE_GENERATOR: dependency_overrides\[get_db\] must be a generator function/);
});

test('a node test that forbids every setValues reset names the success-path form reset', () => {
  const text = [
    '✔ page exists (0.4ms)',
    '✖ error state keeps typed values (form not reset on failure) (0.8ms)',
    '  AssertionError [ERR_ASSERTION]: form must not clear values on submit failure',
    '      at TestContext.<anonymous> (apps/web/app/page.test.js:62:10)',
    '      at Test.run (node:internal/test_runner/test:1118:25)',
    'ℹ tests 6',
    'ℹ pass 5',
    'ℹ fail 1',
  ].join('\n');
  const described = describeNodeTestOutcome(text, 1);
  assert.match(described, /FIRST FAILURE: error state keeps typed values/);
  assert.match(described, /ROOT ASSERTION: form must not clear values on submit failure/);
  assert.match(described, /FORM_VALUES_KEPT: setValues\(\{\}\) after a successful await onSubmit/);
  const digest = failureDigest(described, 900);
  assert.match(digest, /ROOT ASSERTION: form must not clear values on submit failure/);
  assert.match(digest, /FORM_VALUES_KEPT/);
});

test('Node 22 TAP errors preserve quoted and multiline verifier evidence', () => {
  const quoted = describeNodeTestOutcome("not ok 1 - api\n  error: 'MISSING_DEPENDENCY_MARKER'\n", 1);
  assert.match(quoted, /ROOT ERROR: MISSING_DEPENDENCY_MARKER/);
  const multiline = describeNodeTestOutcome('not ok 1 - required\n  error: |-\n    schema check failed\n    1 !== 2\n', 1);
  assert.match(multiline, /ROOT ERROR: schema check failed/);
  const symbol = describeNodeTestOutcome("not ok 1 - fixture\n  error: \"AttributeError: module 'main' has no attribute 'get_conn_url'\"\n", 1);
  assert.match(symbol, /module 'main' has no attribute 'get_conn_url'/);
});

test('an aborted transaction is the root when no earlier database exception exists', () => {
  const text = [
    'collected 1 item',
    '==================================== ERRORS ====================================',
    '_________________ ERROR at setup of test_later_query _________________',
    'apps/api/test_api.py:20: in conn',
    '    cur.execute("SELECT 1")',
    'E   psycopg2.errors.InFailedSqlTransaction: current transaction is aborted, commands ignored until end of transaction block',
    '=========================== short test summary info ============================',
    'ERROR apps/api/test_api.py::test_later_query - psycopg2.errors.InFailedSqlTransaction: current transaction is aborted, commands ignored until end of transaction block',
    '============================== 1 error in 0.20s ===============================',
  ].join('\n');
  const described = describePytestOutcome({ text, exitCode: 1, target: 'apps/api', testFiles: ['apps/api/test_api.py'] });
  assert.match(described.summary, /FIRST FAILURE: test_later_query/);
  assert.match(described.summary, /ROOT EXCEPTION: psycopg2\.errors\.InFailedSqlTransaction: current transaction is aborted/);
  assert.match(described.summary, /SECONDARY FAILURES: none/);
  assert.equal(/UniqueViolation|IntegrityError|NotNullViolation|ForeignKeyViolation|UndefinedColumn|InvalidTextRepresentation/.test(described.summary), false);
});

test('pytest traceback frames identify the implicated API files', async () => {
  const text = [
    'collected 1 item',
    '=================================== FAILURES ===================================',
    '______________________________ test_create_project ______________________________',
    'apps/api/test_api.py:71: in test_create_project',
    '    main.create_project()',
    'apps/api/main.py:48: in create_project',
    '    cur.execute("INSERT INTO projects (name) VALUES (%s)", (name,))',
    'E   psycopg2.errors.NotNullViolation: null value in column "name" of relation "projects" violates not-null constraint',
    '=========================== short test summary info ============================',
    'FAILED apps/api/test_api.py::test_create_project - psycopg2.errors.NotNullViolation: null value in column "name"',
    '============================== 1 failed in 0.12s ===============================',
  ].join('\n');
  const described = describePytestOutcome({ text, exitCode: 1, target: 'apps/api', testFiles: ['apps/api/test_api.py'] });
  assert.deepEqual(affectedPaths(described.summary).sort(), ['apps/api/main.py', 'apps/api/test_api.py']);
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-py-frames-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    const testLines = Array.from({ length: 80 }, () => '');
    testLines[70] = 'UNIQUE_FIXTURE_MARKER = "admin"';
    const mainLines = Array.from({ length: 60 }, () => '');
    mainLines[47] = 'PRODUCTION_ROLLBACK_MARKER = True';
    await writeFile(path.join(root, 'apps', 'api', 'test_api.py'), testLines.join('\n'));
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), mainLines.join('\n'));
    const snippets = await pytestRelevantSource(root, text);
    assert.match(snippets, /apps\/api\/test_api\.py:71/);
    assert.match(snippets, /UNIQUE_FIXTURE_MARKER/);
    assert.match(snippets, /apps\/api\/main\.py:48/);
    assert.match(snippets, /PRODUCTION_ROLLBACK_MARKER/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('an undeclared database driver is a generated-code failure', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-py-missing-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), 'import psycopg2\napp = "api"\n');
    await writeFile(path.join(root, 'apps', 'api', 'requirements.txt'), 'fastapi\n');
    await writeFile(path.join(root, 'apps', 'api', 'test_api.py'), 'def test_placeholder():\n    assert True\n');
    const result = await runTypedVerification(root, ['python', '-m', 'pytest', 'apps/api'], new AbortController().signal);
    assert.equal(result?.ok, false);
    assert.equal(result?.failureClass, 'generated_code');
    assert.match(result?.summary ?? '', /RUNTIME_DEPENDENCY_MISSING/);
    assert.match(result?.summary ?? '', /Module: psycopg2/);
    assert.match(result?.summary ?? '', /Imported from: apps\/api\/main.py/);
    assert.match(result?.summary ?? '', /Dependency manifest: apps\/api\/requirements.txt/);
    assert.equal((result?.summary ?? '').includes('exit 5'), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('an undeclared importorskip is a generated-code failure', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-py-skip-missing-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), 'print("api")\n');
    await writeFile(path.join(root, 'apps', 'api', 'requirements.txt'), 'fastapi\n');
    await writeFile(path.join(root, 'apps', 'api', 'test_api.py'), 'import pytest\npytest.importorskip("psycopg2")\n\ndef test_api():\n    assert True\n');
    const result = await runTypedVerification(root, ['python', '-m', 'pytest', 'apps/api'], new AbortController().signal);
    assert.equal(result?.ok, false);
    assert.equal(result?.failureClass, 'generated_code');
    assert.match(result?.summary ?? '', /RUNTIME_DEPENDENCY_MISSING/);
    assert.match(result?.summary ?? '', /Module: psycopg2/);
    assert.match(result?.summary ?? '', /Imported from: apps\/api\/test_api.py/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a declared driver is installed and imported from the isolated environment', { timeout: 180_000 }, async () => {
  const python = await resolvePython();
  if (!python) return;
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-py-driver-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'requirements.txt'), 'psycopg2-binary\n');
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), 'import psycopg2\n\ndef connect():\n    return psycopg2\n');
    await writeFile(path.join(root, 'apps', 'api', 'test_api.py'), 'import pytest\npytest.importorskip("psycopg2")\nimport main\n\ndef test_driver_imports():\n    assert main.connect() is not None\n');
    const result = await runTypedVerification(root, ['python', '-m', 'pytest', 'apps/api'], new AbortController().signal);
    assert.equal(result?.ok, true, result?.summary);
    assert.equal(result?.failureClass, undefined);
    assert.equal((result?.summary ?? '').includes('RUNTIME_DEPENDENCY_MISSING'), false);
    assert.match(result?.summary ?? '', /passed/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the dependency environment is reused until the manifest changes', { timeout: 180_000 }, async () => {
  const python = await resolvePython();
  if (!python) return;
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-py-cache-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    const requirements = path.join(root, 'apps', 'api', 'requirements.txt');
    const manifest = `typing-extensions==4.12.2\n# cache probe ${path.basename(root)}\n`;
    await writeFile(requirements, manifest);
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), 'import typing_extensions\n');
    const signal = new AbortController().signal;
    const first = await preparePythonVerificationEnvironment({ root, target: 'apps/api', basePython: python, signal });
    assert.equal(first.ok, true, first.ok ? '' : first.summary);
    if (!first.ok) return;
    assert.equal(first.cacheHit, false);
    const second = await preparePythonVerificationEnvironment({ root, target: 'apps/api', basePython: python, signal });
    assert.equal(second.ok, true);
    if (!second.ok) return;
    assert.equal(second.cacheHit, true);
    assert.equal(second.python, first.python);
    await writeFile(requirements, `${manifest}# manifest changed\n`);
    const third = await preparePythonVerificationEnvironment({ root, target: 'apps/api', basePython: python, signal });
    assert.equal(third.ok, true, third.ok ? '' : third.summary);
    if (!third.ok) return;
    assert.equal(third.cacheHit, false);
    assert.notEqual(third.manifestHash, first.manifestHash);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a test module with no runnable tests blocks completion', async () => {
  const python = await resolvePython();
  if (!python) return;
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-py-empty-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), 'print("api")\n');
    await writeFile(path.join(root, 'apps', 'api', 'test_api.py'), '# no tests\n');
    const result = await runTypedVerification(root, ['python', '-m', 'pytest', 'apps/api'], new AbortController().signal);
    assert.equal(result?.ok, false);
    assert.equal(result?.failureClass, 'generated_code');
    assert.match(result?.summary ?? '', /TESTS_NOT_COLLECTED/);
    assert.match(result?.summary ?? '', /collected: 0/);
    assert.match(result?.summary ?? '', /apps\/api\/test_api.py/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a suite that skips every test does not pass', async () => {
  const python = await resolvePython();
  if (!python) return;
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-py-skip-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'test_api.py'), 'import pytest\n\n@pytest.mark.skip(reason="not ready")\ndef test_api():\n    assert True\n');
    const result = await runTypedVerification(root, ['python', '-m', 'pytest', 'apps/api'], new AbortController().signal);
    assert.equal(result?.ok, false);
    assert.match(result?.summary ?? '', /TESTS_ALL_SKIPPED/);
    assert.match(result?.summary ?? '', /skipped: 1/);
    assert.match(result?.summary ?? '', /not ready/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('cancelling dependency installation does not keep a partial environment', { timeout: 60_000 }, async () => {
  const python = await resolvePython();
  if (!python) return;
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-py-cancel-'));
  const controller = new AbortController();
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'requirements.txt'), 'typing-extensions==4.12.2\n# cancel-token\n');
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), 'import typing_extensions\n');
    const pending = preparePythonVerificationEnvironment({ root, target: 'apps/api', basePython: python, signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(pending, (error: { code?: string }) => error.code === 'CANCELLED');
  } finally {
    controller.abort();
    await rm(root, { recursive: true, force: true });
  }
});

test('cancelling pytest stops the run', async () => {
  const python = await resolvePython();
  if (!python) return;
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-py-pytest-cancel-'));
  const controller = new AbortController();
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'test_api.py'), 'import time\n\ndef test_wait():\n    time.sleep(30)\n');
    const pending = runTypedVerification(root, ['python', '-m', 'pytest', 'apps/api'], controller.signal);
    setTimeout(() => controller.abort(), 200);
    await assert.rejects(pending, (error: { code?: string }) => error.code === 'CANCELLED');
  } finally {
    controller.abort();
    await removeTree(root);
  }
});

test('postgres-api still requires a real PostgreSQL write when the driver is declared', { timeout: 180_000 }, async () => {
  const python = await resolvePython();
  if (!python) return;
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-py-pg-'));
  const controller = new AbortController();
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await mkdir(path.join(root, 'database'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'requirements.txt'), 'psycopg2-binary\n');
    await writeFile(path.join(root, 'database', 'schema.sql'), 'CREATE TABLE projects (id int primary key, name text);\n');
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), [
      'import os',
      'import psycopg2',
      'class PostgresDatabase:',
      '    def __init__(self, dsn=None):',
      '        self.conn = psycopg2.connect(dsn or os.environ["DATABASE_URL"])',
      '        self.conn.autocommit = True',
      '    def create_project(self, name):',
      '        with self.conn.cursor() as cur:',
      '            cur.execute("INSERT INTO projects (id, name) VALUES (1, %s)", (name,))',
      '        return {"name": name}',
      'def get_db():',
      '    return PostgresDatabase()',
      '',
    ].join('\n'));
    const result = await runTypedVerification(root, ['postgres-api', 'apps/api', 'database/schema.sql'], controller.signal);
    if (result?.failureClass === 'infrastructure' && /Docker is not available/.test(result.summary)) return;
    assert.equal(result?.ok, true, result?.summary);
    assert.match(result?.summary ?? '', /PostgreSQL accepted a production write/);
    assert.equal((result?.summary ?? '').includes('RUNTIME_DEPENDENCY_MISSING'), false);
    assert.equal((result?.summary ?? '').includes('No module named'), false);
  } finally {
    controller.abort();
    await rm(root, { recursive: true, force: true });
    await containersGone('deplai-pgapi');
  }
});

test('pytest does not treat DATABASE_URL_TEST as the test database', async () => {
  const python = await resolvePython();
  if (!python) return;
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-py-old-url-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'test_api.py'), 'import os\nimport pytest\n\ndef test_legacy():\n    if not os.environ.get("DATABASE_URL_TEST"):\n        pytest.skip("DATABASE_URL_TEST not set")\n    assert False\n');
    const result = await runTypedVerification(root, ['python', '-m', 'pytest', 'apps/api'], new AbortController().signal);
    assert.equal(result?.ok, false);
    assert.match(result?.summary ?? '', /TESTS_ALL_SKIPPED/);
    assert.match(result?.summary ?? '', /DATABASE_URL_TEST not set/);
    assert.equal(result?.failureClass, 'generated_code');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('pytest sets TEST_DATABASE_URL on an isolated database and does not set DATABASE_URL_TEST', { timeout: 180_000 }, async () => {
  const python = await resolvePython();
  if (!python) return;
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-py-test-url-'));
  const controller = new AbortController();
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await mkdir(path.join(root, 'database'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'requirements.txt'), 'psycopg2-binary==2.9.10\n');
    await writeFile(path.join(root, 'database', 'schema.sql'), 'CREATE TABLE projects (id int primary key, name text);\n');
    await writeFile(path.join(root, 'apps', 'api', 'test_api.py'), [
      'import os',
      'import psycopg2',
      'def test_isolated_database():',
      '    assert "DATABASE_URL_TEST" not in os.environ',
      '    url = os.environ["TEST_DATABASE_URL"]',
      '    conn = psycopg2.connect(url)',
      '    cur = conn.cursor()',
      '    cur.execute("INSERT INTO projects (id, name) VALUES (1, %s)", ("value",))',
      '    conn.commit()',
      '    cur.execute("SELECT name FROM projects WHERE id = 1")',
      '    assert cur.fetchone()[0] == "value"',
      '    conn.close()',
      '',
    ].join('\n'));
    const result = await runTypedVerification(root, ['python', '-m', 'pytest', 'apps/api'], controller.signal);
    if (result?.failureClass === 'infrastructure' && /Docker is not available/.test(result.summary)) return;
    assert.equal(result?.ok, true, result?.summary);
    assert.equal((result?.summary ?? '').includes('DATABASE_URL_TEST'), false);
  } finally {
    controller.abort();
    await rm(root, { recursive: true, force: true });
    await containersGone('deplai-pgtest');
  }
});

test('a shared PostgreSQL connection reports the original SQL error, and rollback lets the next test run', { timeout: 180_000 }, async () => {
  const python = await resolvePython();
  if (!python) return;
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-py-tx-'));
  const controller = new AbortController();
  const broken = [
    'import os',
    'import psycopg2',
    'import pytest',
    'pytest.importorskip("psycopg2")',
    '@pytest.fixture(scope="module")',
    'def conn():',
    '    connection = psycopg2.connect(os.environ["TEST_DATABASE_URL"])',
    '    try:',
    '        yield connection',
    '    finally:',
    '        connection.close()',
    'def test_invalid_sql(conn):',
    '    with conn.cursor() as cur:',
    '        cur.execute("SELECT * FROM missing_table_deplai")',
    'def test_later_query(conn):',
    '    with conn.cursor() as cur:',
    '        cur.execute("SELECT 1")',
    '        assert cur.fetchone()[0] == 1',
    '',
  ].join('\n');
  const isolated = [
    'import os',
    'import psycopg2',
    'import pytest',
    'pytest.importorskip("psycopg2")',
    '@pytest.fixture(scope="module")',
    'def conn():',
    '    connection = psycopg2.connect(os.environ["TEST_DATABASE_URL"])',
    '    try:',
    '        yield connection',
    '    finally:',
    '        connection.close()',
    'def test_invalid_sql(conn):',
    '    try:',
    '        with conn.cursor() as cur:',
    '            cur.execute("SELECT * FROM missing_table_deplai")',
    '    except Exception:',
    '        conn.rollback()',
    '        raise',
    'def test_later_query(conn):',
    '    with conn.cursor() as cur:',
    '        cur.execute("SELECT 1")',
    '        assert cur.fetchone()[0] == 1',
    '',
  ].join('\n');
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'requirements.txt'), 'psycopg2-binary==2.9.10\n');
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), 'print("api")\n');
    await writeFile(path.join(root, 'apps', 'api', 'test_api.py'), broken);
    const failed = await runTypedVerification(root, ['python', '-m', 'pytest', 'apps/api'], controller.signal);
    if (failed?.failureClass === 'infrastructure' && /Docker is not available/.test(failed.summary)) return;
    assert.equal(failed?.ok, false, failed?.summary);
    assert.match(failed?.summary ?? '', /FIRST FAILURE: test_invalid_sql/);
    assert.match(failed?.summary ?? '', /ROOT EXCEPTION:.*(?:UndefinedTable|does not exist)/);
    assert.match(failed?.summary ?? '', /SECONDARY FAILURES: \d+ later errors are InFailedSqlTransaction because the transaction stayed aborted/);
    await writeFile(path.join(root, 'apps', 'api', 'test_api.py'), isolated);
    const repaired = await runTypedVerification(root, ['python', '-m', 'pytest', 'apps/api'], controller.signal);
    assert.equal(repaired?.ok, false, repaired?.summary);
    assert.match(repaired?.summary ?? '', /FIRST FAILURE: test_invalid_sql/);
    assert.match(repaired?.summary ?? '', /ROOT EXCEPTION:.*(?:UndefinedTable|does not exist)/);
    assert.match(repaired?.summary ?? '', /SECONDARY FAILURES: none/);
    assert.match(repaired?.summary ?? '', /1 passed/);
    assert.equal((repaired?.summary ?? '').includes('InFailedSqlTransaction'), false);
  } finally {
    controller.abort();
    await rm(root, { recursive: true, force: true });
    await containersGone('deplai-pgtest');
  }
});

test('postgres-api writes through a schema-valid OpenAPI request instead of a guessed payload', { timeout: 180_000 }, async () => {
  const python = await resolvePython();
  if (!python) return;
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-py-openapi-'));
  const controller = new AbortController();
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await mkdir(path.join(root, 'database'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'requirements.txt'), 'fastapi==0.115.0\npydantic==2.9.2\npsycopg2-binary==2.9.10\nhttpx==0.27.2\n');
    await writeFile(path.join(root, 'database', 'schema.sql'), [
      'CREATE TABLE users (',
      '  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,',
      '  name text NOT NULL,',
      "  role text NOT NULL CHECK (role IN ('admin', 'member'))",
      ');',
      'CREATE TABLE projects (',
      '  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,',
      '  name text NOT NULL',
      ');',
      '',
    ].join('\n'));
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), [
      'import os',
      'import psycopg2',
      'from fastapi import FastAPI, Header, HTTPException',
      'from pydantic import BaseModel, Field',
      'DATABASE_URL = os.environ.get("DATABASE_URL")',
      'class ProjectCreate(BaseModel):',
      '    name: str = Field(min_length=1, max_length=200)',
      'app = FastAPI()',
      '@app.post("/projects")',
      'def create_project(body: ProjectCreate, x_user_name: str = Header(...)):',
      '    conn = psycopg2.connect(DATABASE_URL)',
      '    try:',
      '        cur = conn.cursor()',
      '        cur.execute("SELECT id FROM users WHERE name = %s", (x_user_name,))',
      '        if not cur.fetchone():',
      '            raise HTTPException(status_code=401, detail="Unauthenticated")',
      '        cur.execute("INSERT INTO projects (name) VALUES (%s)", (body.name,))',
      '        conn.commit()',
      '        return {"name": body.name}',
      '    finally:',
      '        conn.close()',
      '',
    ].join('\n'));
    const result = await runTypedVerification(root, ['postgres-api', 'apps/api', 'database/schema.sql'], controller.signal);
    if (result?.failureClass === 'infrastructure' && /Docker is not available/.test(result.summary)) return;
    assert.equal(result?.ok, true, result?.summary);
    assert.match(result?.summary ?? '', /PostgreSQL accepted a production write/);
    assert.match(result?.summary ?? '', /REQUEST POST \/projects response_status 401/);
    assert.match(result?.summary ?? '', /REQUEST POST \/projects response_status 200/);
    assert.match(result?.summary ?? '', /PROBE_APP_WRITE/);
    assert.equal((result?.summary ?? '').includes('Apollo'), false);
    assert.equal((result?.summary ?? '').includes('/api/projects'), false);
  } finally {
    controller.abort();
    await rm(root, { recursive: true, force: true });
    await containersGone('deplai-pgapi');
  }
});

test('postgres-api writes when the app uses psycopg instead of psycopg2', { timeout: 180_000 }, async () => {
  const python = await resolvePython();
  if (!python) return;
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-py-psycopg3-'));
  const controller = new AbortController();
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await mkdir(path.join(root, 'database'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'requirements.txt'), 'fastapi==0.115.0\npydantic==2.9.2\npsycopg[binary]==3.2.3\nhttpx==0.27.2\n');
    await writeFile(path.join(root, 'database', 'schema.sql'), [
      'CREATE TABLE projects (',
      '  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,',
      '  name text NOT NULL',
      ');',
      '',
    ].join('\n'));
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), [
      'import os',
      'import psycopg',
      'from fastapi import FastAPI',
      'from pydantic import BaseModel, Field',
      'class ProjectCreate(BaseModel):',
      '    name: str = Field(min_length=1, max_length=200)',
      'app = FastAPI()',
      '@app.post("/projects")',
      'def create_project(body: ProjectCreate):',
      '    with psycopg.connect(os.environ["DATABASE_URL"]) as conn:',
      '        conn.execute("INSERT INTO projects (name) VALUES (%s)", (body.name,))',
      '        conn.commit()',
      '        return {"name": body.name}',
      '',
    ].join('\n'));
    const result = await runTypedVerification(root, ['postgres-api', 'apps/api', 'database/schema.sql'], controller.signal);
    if (result?.failureClass === 'infrastructure' && /Docker is not available/.test(result.summary)) return;
    assert.equal(result?.ok, true, result?.summary);
    assert.match(result?.summary ?? '', /PROBE_APP_WRITE/);
    assert.equal((result?.summary ?? '').includes('No module named'), false);
  } finally {
    controller.abort();
    await rm(root, { recursive: true, force: true });
    await containersGone('deplai-pgapi');
  }
});

test('postgres-api sends optional credential headers declared by the live schema', { timeout: 180_000 }, async () => {
  const python = await resolvePython();
  if (!python) return;
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-py-auth-header-'));
  const controller = new AbortController();
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await mkdir(path.join(root, 'database'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'requirements.txt'), 'fastapi==0.115.0\npydantic==2.9.2\npsycopg2-binary==2.9.10\nhttpx==0.27.2\n');
    await writeFile(path.join(root, 'database', 'schema.sql'), [
      'CREATE TABLE users (',
      '  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,',
      '  name text NOT NULL UNIQUE,',
      "  role text NOT NULL CHECK (role IN ('admin', 'member'))",
      ');',
      'CREATE TABLE projects (',
      '  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,',
      '  name text NOT NULL',
      ');',
      '',
    ].join('\n'));
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), [
      'import os',
      'from typing import Optional',
      'import psycopg2',
      'from fastapi import Depends, FastAPI, Header, HTTPException',
      'from pydantic import BaseModel, Field',
      'class ProjectCreate(BaseModel):',
      '    name: str = Field(min_length=1, max_length=200)',
      '    status: str = Field(pattern="^(todo|in_progress|done)$")',
      'app = FastAPI()',
      'def current_user(authorization: Optional[str] = Header(default=None), x_user_name: Optional[str] = Header(default=None)):',
      '    name = None',
      '    if authorization and authorization.lower().startswith("bearer "):',
      '        name = authorization[7:].strip()',
      '    elif x_user_name:',
      '        name = x_user_name.strip()',
      '    if not name:',
      '        raise HTTPException(status_code=401, detail="Unauthenticated")',
      '    conn = psycopg2.connect(os.environ["DATABASE_URL"])',
      '    try:',
      '        cur = conn.cursor()',
      '        cur.execute("SELECT id FROM users WHERE name = %s", (name,))',
      '        if not cur.fetchone():',
      '            cur.execute("INSERT INTO users (name, role) VALUES (%s, %s)", (name, "member"))',
      '        conn.commit()',
      '    finally:',
      '        conn.close()',
      '    return name',
      '@app.post("/projects")',
      'def create_project(body: ProjectCreate, user: str = Depends(current_user)):',
      '    conn = psycopg2.connect(os.environ["DATABASE_URL"])',
      '    try:',
      '        cur = conn.cursor()',
      '        cur.execute("INSERT INTO projects (name) VALUES (%s)", (body.name,))',
      '        conn.commit()',
      '        return {"name": body.name}',
      '    finally:',
      '        conn.close()',
      '',
    ].join('\n'));
    const result = await runTypedVerification(root, ['postgres-api', 'apps/api', 'database/schema.sql'], controller.signal);
    if (result?.failureClass === 'infrastructure' && /Docker is not available/.test(result.summary)) return;
    assert.equal(result?.ok, true, result?.summary);
    assert.match(result?.summary ?? '', /REQUEST POST \/projects response_status 200/);
    assert.match(result?.summary ?? '', /PROBE_APP_WRITE/);
    assert.equal((result?.summary ?? '').includes('Unauthenticated'), false);
    assert.equal((result?.summary ?? '').includes('string_pattern_mismatch'), false);
  } finally {
    controller.abort();
    await rm(root, { recursive: true, force: true });
    await containersGone('deplai-pgapi');
  }
});

test('a source build failure is a generated manifest failure, not infrastructure', () => {
  const live = "If you prefer to avoid building psycopg2 from source, please install the PyPI 'psycopg2-binary' package instead. ERROR: Failed to build 'psycopg2-binary' when getting requirements to build wheel";
  assert.equal(classifyPipFailure(live), 'generated_code');
  assert.equal(classifyPipFailure('Read timed out while downloading'), 'infrastructure');
});

test('an uninstallable declared pin stays a generated-code failure and is not installed again', { timeout: 120_000 }, async () => {
  const python = await resolvePython();
  if (!python) return;
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-py-unpin-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'requirements.txt'), 'deplai-absent-pkg-zz==9.9.9\n');
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), 'print("api")\n');
    const signal = new AbortController().signal;
    const first = await preparePythonVerificationEnvironment({ root, target: 'apps/api', basePython: python, signal });
    assert.equal(first.ok, false);
    if (first.ok) return;
    assert.equal(first.failureClass, 'generated_code');
    assert.equal(first.code, 'DEPENDENCY_NOT_INSTALLABLE');
    assert.match(first.summary, /Dependency manifest: apps\/api\/requirements.txt/);
    assert.match(first.summary, /deplai-absent-pkg-zz==9\.9\.9/);
    const started = Date.now();
    const second = await preparePythonVerificationEnvironment({ root, target: 'apps/api', basePython: python, signal });
    assert.ok(Date.now() - started < 1000);
    assert.equal(second.ok, false);
    if (second.ok) return;
    assert.equal(second.code, 'DEPENDENCY_NOT_INSTALLABLE');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('requirement names recognize the psycopg2 binary distribution', () => {
  assert.equal(requirementDeclares('psycopg2', ['psycopg2-binary']), true);
  assert.equal(requirementDeclares('psycopg2', ['fastapi']), false);
  assert.equal(requirementDeclares('psycopg', ['psycopg2-binary']), false);
});

async function removeTree(root: string): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      await rm(root, { recursive: true, force: true });
      return;
    } catch {
      await new Promise(resolve => setTimeout(resolve, 150));
    }
  }
}

function containersGone(prefix: string): Promise<void> {
  return new Promise(resolve => {
    const child = spawn('docker', ['ps', '-aq', '--filter', `name=${prefix}`], { shell: false, windowsHide: true });
    let text = '';
    child.stdout.on('data', chunk => { text += String(chunk); });
    child.on('error', () => resolve());
    child.on('close', () => {
      const ids = text.trim().split(/\r?\n/).filter(Boolean);
      if (!ids.length) {
        resolve();
        return;
      }
      const remove = spawn('docker', ['rm', '-f', ...ids], { shell: false, windowsHide: true });
      remove.on('error', () => resolve());
      remove.on('close', () => resolve());
    });
  });
}
