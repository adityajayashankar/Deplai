import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { AuthContract, DatabaseContract } from './contract-compiler';

/**
 * Identity the PostgreSQL API verifier provisions in its isolated database and
 * presents to protected routes. It is derived from the compiled auth and
 * database contracts, never from production data, and it is exercised through
 * the application's own authorization.
 */
export type VerificationPrincipal = {
  table: string;
  identityColumn: string | null;
  identity: string;
  roleColumn: string | null;
  role: string | null;
  identityTokens: string[];
  roleTokens: string[];
  generatedColumns: string[];
  clientColumns: string[];
  generatedByTable: Record<string, string[]>;
  clientByTable: Record<string, string[]>;
};

const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const VALUE = /^[A-Za-z0-9_.:@-]{1,64}$/;
const LOOKUP_COLUMNS = ['email', 'username', 'user_name', 'login', 'handle', 'name'];

export function deriveVerificationPrincipal(auth: AuthContract | null | undefined, database: DatabaseContract | null | undefined, nonce = randomBytes(4).toString('hex')): VerificationPrincipal | null {
  if (!auth || !database || !Array.isArray(database.tables)) return null;
  const identityName = typeof auth.identity === 'string' ? auth.identity.trim().toLowerCase() : '';
  const roles = (Array.isArray(auth.roles) ? auth.roles : []).filter((role): role is string => typeof role === 'string' && VALUE.test(role));
  const table = identityTable(database, identityName, roles);
  if (!table) return null;
  const roleColumn = roles.length ? roleColumnFor(table, roles) : null;
  if (roles.length && !roleColumn) return null;
  const allowed = roleColumn ? allowedValues(table, roleColumn) : [];
  const role = roleColumn ? roles.find(item => !allowed.length || allowed.includes(item)) ?? null : null;
  if (roleColumn && !role) return null;
  const identityColumn = lookupColumn(table, roleColumn);
  const base = `verifier-${nonce.replace(/[^a-f0-9]/gi, '').slice(0, 12) || '0'}`;
  const identity = identityColumn && /email/i.test(identityColumn) ? `${base}@example.test` : base;
  const singular = table.name.replace(/s$/i, '');
  const identityTokens = [...new Set([identityName, table.name.toLowerCase(), singular.toLowerCase()].filter(token => IDENT.test(token)))];
  const roleTokens = roleColumn ? [...new Set([roleColumn.toLowerCase(), 'role'])] : [];
  const generatedByTable = columnsByGeneration(database, 'identity');
  const clientByTable = columnsByGeneration(database, 'client');
  return {
    table: table.name,
    identityColumn,
    identity,
    roleColumn,
    role,
    identityTokens,
    roleTokens,
    generatedColumns: generatedByTable[table.name] ?? [],
    clientColumns: clientByTable[table.name] ?? [],
    generatedByTable,
    clientByTable,
  };
}

/** Columns a verification insert must supply. Database-owned keys are omitted. */
export function verificationInsertColumns(table: DatabaseContract['tables'][number], principal: VerificationPrincipal): string[] {
  const generated = new Set([...(principal.generatedByTable[table.name] ?? []), ...principal.generatedColumns]);
  const names: string[] = [];
  const add = (name: string | null) => {
    if (!name || generated.has(name) || names.includes(name)) return;
    if (!table.columns.some(column => column.name === name)) return;
    names.push(name);
  };
  add(principal.identityColumn);
  if (principal.role) add(principal.roleColumn);
  for (const column of table.columns) {
    if (generated.has(column.name) || column.generation === 'identity') continue;
    if (column.nullable || column.default) continue;
    if (column.primaryKey && column.generation !== 'client') continue;
    add(column.name);
  }
  return names;
}

export async function loadVerificationPrincipal(root: string): Promise<VerificationPrincipal | null> {
  const auth = await readContract<AuthContract>(root, 'auth.json');
  const database = await readContract<DatabaseContract>(root, 'database.json');
  return deriveVerificationPrincipal(auth, database);
}

async function readContract<T>(root: string, name: string): Promise<T | null> {
  try {
    const raw = await readFile(path.join(root, '.deplai', 'contracts', name), 'utf8');
    if (raw.length > 200_000) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

type Table = DatabaseContract['tables'][number];

function columnsByGeneration(database: DatabaseContract, generation: 'identity' | 'client'): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const table of database.tables ?? []) {
    if (!table || !IDENT.test(table.name) || !Array.isArray(table.columns)) continue;
    const names = table.columns.filter(column => column?.generation === generation && IDENT.test(column.name)).map(column => column.name);
    if (names.length) out[table.name] = names;
  }
  return out;
}

function identityTable(database: DatabaseContract, identity: string, roles: string[]): Table | null {
  const tables = database.tables.filter(table => table && IDENT.test(table.name) && Array.isArray(table.columns));
  if (identity) {
    const named = tables.find(table => {
      const name = table.name.toLowerCase();
      return name === identity || name === `${identity}s` || name === `${identity}es`;
    });
    if (named) return named;
  }
  if (!roles.length) return null;
  return tables.find(table => roleColumnFor(table, roles) !== null) ?? null;
}

function roleColumnFor(table: Table, roles: string[]): string | null {
  for (const column of table.columns) {
    if (!IDENT.test(column.name)) continue;
    const allowed = allowedValues(table, column.name);
    if (allowed.length && roles.some(role => allowed.includes(role))) return column.name;
  }
  const named = table.columns.find(column => IDENT.test(column.name) && /(^|_)role$/i.test(column.name));
  return named?.name ?? null;
}

function allowedValues(table: Table, column: string): string[] {
  const values: string[] = [];
  for (const check of Array.isArray(table.checks) ? table.checks : []) {
    const match = new RegExp(`\\b${column}\\s+in\\s*\\(([^)]*)\\)`, 'i').exec(String(check));
    if (!match?.[1]) continue;
    for (const raw of match[1].split(',')) {
      const value = raw.trim().replace(/^['"]|['"]$/g, '');
      if (VALUE.test(value)) values.push(value);
    }
  }
  return values;
}

function lookupColumn(table: Table, roleColumn: string | null): string | null {
  const candidates = table.columns.filter(column => IDENT.test(column.name) && column.name !== roleColumn && !column.primaryKey && !column.references && /text|char|citext/i.test(column.type));
  const uniqueNames = new Set((Array.isArray(table.indexes) ? table.indexes : [])
    .map(index => /^unique\s+(\S+)$/i.exec(String(index))?.[1] ?? '')
    .filter(Boolean)
    .map(index => index.toLowerCase()));
  const unique = candidates.filter(column => column.unique || uniqueNames.has(`${table.name}_${column.name}`.toLowerCase()));
  for (const pool of [unique, candidates]) {
    for (const preferred of LOOKUP_COLUMNS) {
      const found = pool.find(column => column.name.toLowerCase() === preferred);
      if (found) return found.name;
    }
    if (pool[0]) return pool[0].name;
  }
  return null;
}
