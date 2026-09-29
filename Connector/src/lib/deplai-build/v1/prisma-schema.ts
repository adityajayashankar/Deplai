import type { ProductEntity, ProductField, ProductSpec } from './product-spec';

/**
 * Logical DatabaseContract (the AppSpec entities) rendered as a Prisma schema.
 * The contract is product truth; this schema is its reference implementation, handed to
 * the data-model task as a verified starting point it may refine.
 */

const RESERVED = new Set(['User']);

function cap(value: string) { return value.charAt(0).toUpperCase() + value.slice(1); }
function lower(value: string) { return value.charAt(0).toLowerCase() + value.slice(1); }
function plural(value: string) { return /s$/.test(value) ? `${value}es` : /[^aeiou]y$/.test(value) ? `${value.slice(0, -1)}ies` : `${value}s`; }

function enumName(entity: string, field: ProductField) { return `${entity}${cap(field.name)}`; }

function scalar(entity: string, field: ProductField): string {
  const optional = field.required ? '' : '?';
  const attrs: string[] = [];
  let type: string;
  switch (field.type) {
    case 'text': type = 'String'; attrs.push('@db.Text'); break;
    case 'int': type = 'Int'; break;
    case 'decimal': type = 'Decimal'; attrs.push('@db.Decimal(10, 2)'); break;
    case 'boolean': type = 'Boolean'; break;
    case 'datetime': type = 'DateTime'; break;
    case 'enum': type = enumName(entity, field); break;
    default: type = 'String';
  }
  if (field.unique) attrs.push('@unique');
  const value = field.default?.trim();
  if (value) {
    if (field.type === 'int' && /^-?\d+$/.test(value)) attrs.push(`@default(${value})`);
    else if (field.type === 'decimal' && /^-?\d+(?:\.\d+)?$/.test(value)) attrs.push(`@default(${value})`);
    else if (field.type === 'boolean' && /^(true|false)$/.test(value)) attrs.push(`@default(${value})`);
    else if (field.type === 'enum' && field.enumValues?.includes(value)) attrs.push(`@default(${value})`);
    else if (field.type === 'datetime' && /^now(\(\))?$/i.test(value)) attrs.push('@default(now())');
    else if (field.type === 'string' || field.type === 'text' || field.type === 'url') attrs.push(`@default(${JSON.stringify(value)})`);
  }
  return `  ${field.name} ${type}${optional}${attrs.length ? ` ${attrs.join(' ')}` : ''}`;
}

type Line = { entity: string; text: string };

export function renderPrismaSchema(spec: Pick<ProductSpec, 'entities' | 'roles'>): string {
  const entities = spec.entities.filter(entity => !RESERVED.has(entity.name));
  const userEntity = spec.entities.find(entity => entity.name === 'User');
  const lines = new Map<string, string[]>();
  const used = new Map<string, Set<string>>();
  const models = [...entities.map(entity => entity.name), 'User'];
  for (const name of models) { lines.set(name, []); used.set(name, new Set(['id', 'createdAt', 'updatedAt'])); }
  const claim = (entity: string, field: string) => {
    const taken = used.get(entity)!;
    let candidate = field;
    let index = 2;
    while (taken.has(candidate)) candidate = `${field}${index++}`;
    taken.add(candidate);
    return candidate;
  };
  const push = (item: Line) => lines.get(item.entity)!.push(item.text);
  const enums: string[] = [];
  const all: ProductEntity[] = [...entities, ...(userEntity ? [{ ...userEntity, fields: userEntity.fields.filter(field => !['email', 'name', 'passwordHash', 'role'].includes(field.name)) }] : [])];
  for (const entity of all) {
    for (const field of entity.fields) {
      const name = claim(entity.name, field.name);
      push({ entity: entity.name, text: scalar(entity.name, { ...field, name }) });
      if (field.type === 'enum') enums.push(`enum ${enumName(entity.name, field)} {\n${(field.enumValues ?? []).map(value => `  ${value}`).join('\n')}\n}`);
    }
  }
  const pendingBack = new Map<string, Array<{ entity: string; name: string }>>();
  for (const entity of all) {
    for (const relation of entity.relations) {
      if (relation.kind === 'one-to-many') {
        const list = pendingBack.get(`${relation.target}->${entity.name}`) ?? [];
        list.push({ entity: entity.name, name: relation.name });
        pendingBack.set(`${relation.target}->${entity.name}`, list);
      }
    }
  }
  const manyToOne: Array<{ from: string; name: string; target: string; required: boolean; onDelete?: string }> = [];
  for (const entity of all) {
    for (const relation of entity.relations) {
      if (relation.kind === 'many-to-one') manyToOne.push({ from: entity.name, name: relation.name, target: relation.target, required: relation.required, onDelete: relation.onDelete });
    }
  }
  // A declared one-to-many without a matching many-to-one gets its foreign key on the child.
  for (const [key, backs] of pendingBack) {
    const [child, parent] = key.split('->');
    const declared = manyToOne.filter(item => item.from === child && item.target === parent).length;
    for (let index = declared; index < backs.length; index += 1) manyToOne.push({ from: child, name: lower(parent), target: parent, required: false, onDelete: 'SetNull' });
  }
  for (const relation of manyToOne) {
    if (!lines.has(relation.target) || !lines.has(relation.from)) continue;
    const relationName = `${relation.from}${cap(relation.name)}`;
    const field = claim(relation.from, relation.name);
    const fk = claim(relation.from, `${field}Id`);
    const optional = relation.required ? '' : '?';
    const requested = relation.onDelete ?? (relation.required ? 'Cascade' : 'SetNull');
    const onDelete = relation.required && requested === 'SetNull' ? 'Cascade' : requested;
    push({ entity: relation.from, text: `  ${field} ${relation.target}${optional} @relation("${relationName}", fields: [${fk}], references: [id], onDelete: ${onDelete})` });
    push({ entity: relation.from, text: `  ${fk} String${optional}` });
    const backs = pendingBack.get(`${relation.from}->${relation.target}`) ?? [];
    const back = backs.shift();
    const backName = claim(relation.target, back?.name ?? lower(plural(relation.from)));
    push({ entity: relation.target, text: `  ${backName} ${relation.from}[] @relation("${relationName}")` });
  }
  for (const entity of all) {
    for (const relation of entity.relations) {
      if (relation.kind !== 'many-to-many' || !lines.has(relation.target)) continue;
      const relationName = [entity.name, relation.target].sort().join('To') + cap(relation.name);
      push({ entity: entity.name, text: `  ${claim(entity.name, relation.name)} ${relation.target}[] @relation("${relationName}")` });
      push({ entity: relation.target, text: `  ${claim(relation.target, lower(plural(entity.name)))} ${entity.name}[] @relation("${relationName}")` });
    }
  }
  const roles = [...new Set(['USER', 'ADMIN', ...spec.roles.map(role => role.name)])];
  const blocks = [
    'generator client {\n  provider = "prisma-client-js"\n}',
    'datasource db {\n  provider = "postgresql"\n  url      = env("DATABASE_URL")\n}',
    `enum Role {\n${roles.map(role => `  ${role}`).join('\n')}\n}`,
    ...enums,
    [
      'model User {',
      '  id           String   @id @default(cuid())',
      '  email        String   @unique',
      '  name         String?',
      '  passwordHash String',
      '  role         Role     @default(USER)',
      ...lines.get('User')!,
      '  createdAt    DateTime @default(now())',
      '  updatedAt    DateTime @updatedAt',
      '}',
    ].join('\n'),
    ...entities.map(entity => [
      `model ${entity.name} {`,
      '  id        String   @id @default(cuid())',
      ...lines.get(entity.name)!,
      '  createdAt DateTime @default(now())',
      '  updatedAt DateTime @updatedAt',
      '}',
    ].join('\n')),
  ];
  return `${blocks.join('\n\n')}\n`;
}
