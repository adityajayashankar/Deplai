import { dump } from 'js-yaml';
import type { ArchitectureArtifact } from './architect';
import type { ProductArtifact } from './product-analyst';

export const DATABASE_SCHEMA_PATH = '.deplai/database/schema.yaml';
export type DatabaseTable = { name: string; columns: Array<{ name: string; type: string; nullable: boolean; primary?: boolean }>; uniques: string[][]; indexes: string[]; timestamps: boolean; soft_delete: boolean };
export type DatabasePlan = { technology: string; tables: DatabaseTable[]; relationships: Array<{ from: string; to: string; column: string }>; statements: string[]; seed: string[]; destructive: false; runtime_migration: { required: boolean; command: string[] } };

export function designDatabase(input: { product: ProductArtifact; architecture: ArchitectureArtifact; existing?: { technology: string; tables: string[] } | null; destructiveResetAuthorized?: boolean }): DatabasePlan {
  const decision = input.architecture.components.database;
  if (!decision.selected || !decision.technology) throw new Error('Database architect requires a selected database technology');
  const technology = decision.technology;
  if (input.existing && input.existing.technology !== technology) throw new Error('Refusing to switch the imported database technology');
  if (input.destructiveResetAuthorized === true) throw new Error('Destructive database reset is not available from this task');
  const text = JSON.stringify(input.product).toLowerCase();
  const tenant = /organization|tenant|invite/.test(text);
  const softDelete = /soft delete|archive/.test(text);
  const existing = new Set(input.existing?.tables ?? []);
  const tables = input.product.domain_entities.slice(0, 12).map(entity => tableFor(entity.id.replace(/[^a-z0-9]+/gi, '_').toLowerCase() || 'record', tenant, softDelete));
  if (!tables.length) tables.push(tableFor('record', tenant, softDelete));
  if (tenant) tables.push(tableFor('organization', false, false));
  const relationships = tenant ? tables.filter(table => table.name !== 'organization').map(table => ({ from: table.name, to: 'organization', column: 'organization_id' })) : [];
  const statements = tables.flatMap(table => existing.has(table.name) ? incremental(table, technology) : create(table, technology));
  const seed = tables.map(table => seedRow(table, technology));
  if ([...statements, ...seed].some(statement => /\bdrop\b|\btruncate\b/i.test(statement))) throw new Error('Migration contained a destructive statement');
  return { technology, tables, relationships, statements, seed, destructive: false, runtime_migration: { required: true, command: technology === 'MongoDB' ? ['node', 'migrate-mongo.js'] : ['npm', 'run', 'migrate'] } };
}

export function applyMigration(existing: string[], statements: string[]) {
  const tables = new Set(existing);
  for (const statement of statements) {
    if (/\bdrop\b|\btruncate\b/i.test(statement)) throw new Error('Destructive migration refused');
    const created = /create (?:table|collection) if not exists ([a-z0-9_]+)/i.exec(statement);
    if (created) tables.add(created[1]);
  }
  return [...tables];
}

export function schemaYaml(plan: DatabasePlan) {
  return dump({ schema_version: 1, path: DATABASE_SCHEMA_PATH, technology: plan.technology, tables: plan.tables, relationships: plan.relationships, migration: { destructive: false, statements: plan.statements, seed: plan.seed }, runtime_migration: plan.runtime_migration }, { noRefs: true, lineWidth: 100 });
}

function tableFor(name: string, tenant: boolean, softDelete: boolean): DatabaseTable {
  const columns = [{ name: 'id', type: 'uuid', nullable: false, primary: true }, ...(tenant ? [{ name: 'organization_id', type: 'uuid', nullable: false }] : []), { name: 'name', type: 'text', nullable: false }];
  return { name, columns, uniques: tenant ? [['organization_id', 'name']] : [['name']], indexes: tenant ? ['organization_id'] : ['name'], timestamps: true, soft_delete: softDelete };
}

function create(table: DatabaseTable, technology: string) {
  if (technology === 'MongoDB') return [`create collection if not exists ${table.name}`];
  const columns = [...table.columns.map(column => `${column.name} ${column.type}${column.primary ? ' primary key' : ''}${column.nullable ? '' : ' not null'}`), 'created_at timestamptz not null', 'updated_at timestamptz not null'];
  const unique = table.uniques.map(columns => `unique (${columns.join(', ')})`).join(', ');
  return [`create table if not exists ${table.name} (${columns.join(', ')}${unique ? `, ${unique}` : ''})`, ...table.indexes.map(column => `create index if not exists ${table.name}_${column}_idx on ${table.name} (${column})`)];
}

function incremental(table: DatabaseTable, technology: string) {
  if (technology === 'MongoDB') return [`alter collection ${table.name} add field name`];
  return table.columns.filter(column => column.name !== 'id').map(column => `alter table ${table.name} add column if not exists ${column.name} ${column.type}`);
}

function seedRow(table: DatabaseTable, technology: string) {
  if (technology === 'MongoDB') return `insert sample ${table.name}`;
  const values = table.columns.map(column => column.type === 'uuid' ? "'00000000-0000-4000-8000-000000000001'" : "'sample'");
  return `insert into ${table.name} (${table.columns.map(column => column.name).join(', ')}) values (${values.join(', ')})`;
}
