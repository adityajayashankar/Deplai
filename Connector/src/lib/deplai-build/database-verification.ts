import type { DatabaseColumn, DatabaseContract } from './contract-compiler';

export type DatabaseCheck = { id: string; sql: string; expect: 'pass' | 'reject'; marker?: string };

const identifier = /^[a-z_][a-z0-9_]*$/i;
const literal = /^[a-zA-Z0-9_ %.-]{1,120}$/;

function ident(value: string): string {
  if (!identifier.test(value)) throw new Error(`Unsafe database contract identifier: ${value.slice(0, 80)}`);
  return `"${value}"`;
}

function quote(value: string): string {
  if (!literal.test(value)) throw new Error('Unsafe database contract value.');
  return `'${value.replaceAll("'", "''")}'`;
}

function orderedTables(contract: DatabaseContract): DatabaseContract['tables'] {
  const pending = [...contract.tables];
  const ordered: DatabaseContract['tables'] = [];
  while (pending.length) {
    const index = pending.findIndex(table => table.columns.every(column => {
      const parent = column.references?.split('.')[0];
      return !parent || !pending.some(item => item.name === parent);
    }));
    if (index < 0) throw new Error('Database contract has a circular foreign key dependency.');
    ordered.push(pending.splice(index, 1)[0]);
  }
  return ordered;
}

function valueFor(column: DatabaseColumn, table: string, suffix: string): string {
  if (column.references) {
    const [parent, key] = column.references.split('.');
    return `(SELECT ${ident(key)} FROM ${ident(parent)} ORDER BY ${ident(key)} LIMIT 1)`;
  }
  if (column.enumValues?.length) return quote(column.enumValues[0]);
  if (/^(bigint|integer|int|smallint)$/i.test(column.type)) return '41';
  if (column.type === 'boolean') return 'TRUE';
  if (column.type === 'timestamptz') return "CURRENT_TIMESTAMP + INTERVAL '1 day'";
  return quote(`${table}_${column.name}_${suffix}`);
}

function insert(table: DatabaseContract['tables'][number], suffix: string, override?: { name: string; value: string }): string {
  const columns = table.columns.filter(column => column.generation !== 'identity' && (!column.nullable && !column.default || column.primaryKey || column.name === override?.name));
  if (override && !columns.some(column => column.name === override.name)) {
    const column = table.columns.find(item => item.name === override.name);
    if (!column) throw new Error('Database contract override column is missing.');
    columns.push(column);
  }
  const names = columns.map(column => ident(column.name));
  const values = columns.map(column => column.name === override?.name ? override.value : valueFor(column, table.name, suffix));
  const key = table.columns.find(column => column.primaryKey);
  if (!key) throw new Error(`Database contract table ${table.name} has no primary key.`);
  return `INSERT INTO ${ident(table.name)} (${names.join(', ')}) VALUES (${values.join(', ')}) RETURNING ${ident(key.name)};`;
}

/** Compiles executable SQL from the database contract; no generated test source is trusted. */
export function compileDatabaseChecks(contract: DatabaseContract): DatabaseCheck[] {
  if (!Array.isArray(contract.tables) || !contract.tables.length) throw new Error('Database contract has no tables.');
  const checks: DatabaseCheck[] = [];
  for (const table of orderedTables(contract)) {
    const key = table.columns.find(column => column.primaryKey);
    if (!key) throw new Error(`Database contract table ${table.name} has no primary key.`);
    const metadata = table.columns.map(column => {
      const expected = column.type === 'enum' ? 'text' : column.type === 'int' ? 'integer' : column.type === 'timestamptz' ? 'timestamp with time zone' : column.type;
      return `EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ${quote(table.name)} AND column_name = ${quote(column.name)} AND data_type = ${quote(expected)} AND is_nullable = ${quote(column.nullable && !column.primaryKey ? 'YES' : 'NO')}${column.generation === 'identity' ? " AND is_identity = 'YES'" : ''})`;
    });
    const primary = `EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = ${quote(table.name)}::regclass AND contype = 'p')`;
    const assertions = [...metadata, primary].map((condition, index) => `IF NOT (${condition}) THEN RAISE EXCEPTION 'contract metadata ${table.name} ${index}'; END IF;`).join(' ');
    checks.push({ id: `${table.name}.metadata`, sql: `DO $$ BEGIN ${assertions} END $$;`, expect: 'pass' });
    for (const column of table.columns.filter(item => item.references)) {
      const [parent, parentKey] = column.references!.split('.');
      const fk = `EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = ${quote(table.name)}::regclass AND confrelid = ${quote(parent)}::regclass AND contype = 'f' AND pg_get_constraintdef(oid) ILIKE ${quote(`%${column.name}%${parentKey}%`)})`;
      checks.push({ id: `${table.name}.${column.name}.foreign-key`, sql: `DO $$ BEGIN IF NOT (${fk}) THEN RAISE EXCEPTION 'missing foreign key'; END IF; END $$;`, expect: 'pass' });
    }
    checks.push({ id: `${table.name}.insert`, sql: insert(table, 'valid'), expect: 'pass', marker: key.generation === 'identity' ? 'generated-id' : 'client-id' });
    for (const column of table.columns.filter(item => item.references)) {
      const invalid = /^(bigint|integer|int|smallint)$/i.test(column.type) ? '-1' : quote('deplai_missing_parent');
      checks.push({ id: `${table.name}.${column.name}.reject-foreign-key`, sql: insert(table, 'bad_fk', { name: column.name, value: invalid }), expect: 'reject' });
    }
    for (const column of table.columns.filter(item => item.enumValues?.length)) {
      checks.push({ id: `${table.name}.${column.name}.reject-enum`, sql: insert(table, 'bad_enum', { name: column.name, value: quote('deplai_invalid_enum') }), expect: 'reject' });
    }
    const required = table.columns.find(column => !column.nullable && !column.primaryKey && !column.references && !column.default);
    if (required) checks.push({ id: `${table.name}.${required.name}.reject-null`, sql: insert(table, 'bad_null', { name: required.name, value: 'NULL' }), expect: 'reject' });
    const unique = table.columns.find(column => column.unique) ?? table.indexes.map(index => /^unique\s+\w+_(\w+)$/i.exec(index)?.[1]).filter(Boolean).map(name => table.columns.find(column => column.name === name))[0];
    if (unique) checks.push({ id: `${table.name}.${unique.name}.reject-duplicate`, sql: insert(table, 'duplicate', { name: unique.name, value: valueFor(unique, table.name, 'valid') }), expect: 'reject' });
    for (const column of table.columns.filter(item => item.default)) {
      checks.push({ id: `${table.name}.${column.name}.default`, sql: `SELECT ${ident(column.name)} FROM ${ident(table.name)} ORDER BY ${ident(key.name)} LIMIT 1;`, expect: 'pass', marker: column.default });
    }
  }
  return checks;
}
