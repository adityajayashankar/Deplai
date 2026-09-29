import { pbkdf2Sync, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { AuthContract, DatabaseContract } from './contract-compiler';
import { runDocker } from './preview-docker';
import type { RuntimeRecord } from './preview-runtime-types';
import type { SeedAccount } from './production-acceptance';

const IDENT = /^[a-z_][a-z0-9_]{0,62}$/i;
const ROLE = /^[a-z][a-z0-9_]{0,31}$/i;

function literal(value: string): string { return `'${value.replaceAll("'", "''")}'`; }

function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const derived = pbkdf2Sync(password, salt, 260_000, 32, 'sha256');
  const encode = (bytes: Buffer) => bytes.toString('base64').replaceAll('+', '-').replaceAll('/', '_');
  return `pbkdf2_sha256$260000$${encode(salt)}$${encode(derived)}`;
}

/** Provision verifier-only identities after migration; never writes seed credentials into generated source. */
export async function provisionRuntimeAccounts(root: string, record: RuntimeRecord, signal?: AbortSignal): Promise<{ accounts: SeedAccount[]; reason: string | null }> {
  let auth: AuthContract;
  let database: DatabaseContract;
  try {
    auth = JSON.parse(await readFile(path.join(root, '.deplai', 'contracts', 'auth.json'), 'utf8')) as AuthContract;
    database = JSON.parse(await readFile(path.join(root, '.deplai', 'contracts', 'database.json'), 'utf8')) as DatabaseContract;
  } catch { return { accounts: [], reason: 'Auth or database contract is unavailable for runtime account provisioning.' }; }
  if (!auth.session || !IDENT.test(auth.session.identityField) || !Array.isArray(auth.roles) || !auth.roles.length || !auth.roles.every(role => ROLE.test(role))) {
    return { accounts: [], reason: 'Auth contract does not define valid session principals.' };
  }
  const table = database.tables.find(item => item.name === 'users');
  const required = ['id', auth.session.identityField, 'role', 'password_hash'];
  if (!table || required.some(name => !table.columns.some(column => column.name === name))) {
    return { accounts: [], reason: 'Database contract lacks a persistent user credential table.' };
  }
  const accounts: SeedAccount[] = [];
  for (const role of [...new Set(auth.roles)]) {
    const identity = `verify_${role}_${randomBytes(5).toString('hex')}`;
    const password = randomBytes(24).toString('base64url');
    const hash = hashPassword(password);
    const sql = `INSERT INTO users (${auth.session.identityField}, role, password_hash) VALUES (${literal(identity)}, ${literal(role)}, ${literal(hash)}) RETURNING id;`;
    const inserted = await runDocker(['exec', record.names.postgres, 'psql', '-U', 'preview', '-d', 'preview', '-tA', '-v', 'ON_ERROR_STOP=1', '-c', sql], { timeoutMs: 15_000, signal, secrets: [hash, password] });
    if (!inserted.ok) return { accounts: [], reason: `Runtime ${role} account could not be provisioned in PostgreSQL (psql exit ${inserted.exitCode ?? 'unknown'}).` };
    const id = inserted.text.split(/\r?\n/).map(line => line.trim()).find(line => /^\d+$/.test(line));
    if (!id) return { accounts: [], reason: `Runtime ${role} account insert returned no generated identity.` };
    accounts.push({ id, identity, identityField: auth.session.identityField, role, password });
  }
  return { accounts, reason: null };
}
