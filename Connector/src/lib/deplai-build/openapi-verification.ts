import type { ContractSchema, OpenApiContract, OpenApiOperation, SecurityScheme } from './contract-compiler';

type Json = Record<string, unknown>;
export type LiveOpenApiDocument = { paths?: Record<string, Record<string, unknown>>; components?: { schemas?: Record<string, unknown>; securitySchemes?: Record<string, unknown> }; security?: unknown; [key: string]: unknown };

function object(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
}

function resolveSchema(value: unknown, document: LiveOpenApiDocument): Json {
  const schema = object(value);
  const ref = typeof schema.$ref === 'string' ? schema.$ref : '';
  if (ref.startsWith('#/components/schemas/')) return object(document.components?.schemas?.[ref.slice('#/components/schemas/'.length)]);
  return schema;
}

function normalizedSchema(value: unknown, document: LiveOpenApiDocument): Json {
  const schema = resolveSchema(value, document);
  const variants = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : [];
  return variants.length ? normalizedSchema(variants.find(item => object(item).type !== 'null') ?? variants[0], document) : schema;
}

function compareSchema(label: string, expected: ContractSchema, raw: unknown, document: LiveOpenApiDocument): string[] {
  const live = normalizedSchema(raw, document);
  const issues: string[] = [];
  if (expected.type && live.type !== expected.type) issues.push(`${label} type ${String(live.type ?? 'missing')} differs from ${expected.type}`);
  if (expected.enum?.length) {
    const actual = Array.isArray(live.enum) ? live.enum.map(String) : [];
    if (actual.length !== expected.enum.length || expected.enum.some(value => !actual.includes(value))) issues.push(`${label} enum differs`);
  }
  if (expected.type === 'array' && expected.items) {
    if (!live.items) issues.push(`${label} items are missing`);
    else issues.push(...compareSchema(`${label}[]`, expected.items, live.items, document));
  }
  if (expected.type === 'object') {
    const properties = object(live.properties);
    const required = Array.isArray(live.required) ? live.required.map(String) : [];
    for (const [name, child] of Object.entries(expected.properties ?? {})) {
      if (!(name in properties)) issues.push(`${label}.${name} is missing`);
      else issues.push(...compareSchema(`${label}.${name}`, child, properties[name], document));
    }
    for (const name of expected.required ?? []) if (!required.includes(name)) issues.push(`${label}.${name} is not required`);
  }
  return issues;
}

function liveOperation(document: LiveOpenApiDocument, route: string, method: string): Json | null {
  const direct = object(document.paths?.[route])?.[method];
  if (direct) return object(direct);
  const similar = Object.entries(document.paths ?? {}).find(([path]) => path.replace(/\{[^}]+\}/g, '{id}') === route.replace(/\{[^}]+\}/g, '{id}'));
  return similar ? object(object(similar[1])[method]) : null;
}

function describeScheme(scheme: SecurityScheme): string {
  return `${scheme.type} in ${scheme.in} "${scheme.name}"`;
}

function sameScheme(expected: SecurityScheme, raw: unknown): boolean {
  const live = object(raw);
  return live.type === expected.type && live.in === expected.in && live.name === expected.name;
}

/** Operation-level security overrides the document default, as in OpenAPI 3. */
function effectiveSecurity(live: Json, document: LiveOpenApiDocument): Json[] {
  const declared = Array.isArray(live.security) ? live.security : Array.isArray(document.security) ? document.security : [];
  return declared.map(object);
}

function compareSecurity(label: string, expected: OpenApiOperation, live: Json, document: LiveOpenApiDocument, contractSchemes: Record<string, SecurityScheme>): string[] {
  const requirements = effectiveSecurity(live, document);
  const anonymous = !requirements.length || requirements.some(requirement => !Object.keys(requirement).length);
  if (!expected.security.length) {
    if (anonymous) return [];
    return [`${label} is public in the contract but requires ${requirements.map(requirement => Object.keys(requirement).join('+')).join(' or ')}`];
  }
  const wanted = expected.security.flatMap(requirement => Object.keys(requirement)).map(name => contractSchemes[name]).filter((scheme): scheme is SecurityScheme => Boolean(scheme));
  if (!wanted.length) return anonymous ? [`${label} has no represented auth requirement`] : [];
  const liveSchemes = object(document.components?.securitySchemes);
  const enforced = requirements.some(requirement => {
    const names = Object.keys(requirement);
    return names.length > 0 && names.some(name => wanted.some(scheme => sameScheme(scheme, liveSchemes[name])));
  });
  if (enforced && !anonymous) return [];
  if (enforced) return [`${label} also allows anonymous access alongside ${wanted.map(describeScheme).join(' or ')}`];
  return [`${label} does not require the contracted ${wanted.map(describeScheme).join(' or ')} security scheme`];
}

/** Each contracted scheme must be declared with the same meaning, not only under the same name. */
function schemeGaps(contractSchemes: Record<string, SecurityScheme>, document: LiveOpenApiDocument): string[] {
  const live = Object.values(object(document.components?.securitySchemes));
  return Object.entries(contractSchemes)
    .filter(([, scheme]) => !live.some(item => sameScheme(scheme, item)))
    .map(([name, scheme]) => `security scheme ${name} (${describeScheme(scheme)}) is not declared in components.securitySchemes`);
}

function compareOperation(route: string, method: string, expected: OpenApiOperation, live: Json, document: LiveOpenApiDocument, contractSchemes: Record<string, SecurityScheme>): string[] {
  const issues: string[] = [];
  const parameters = Array.isArray(live.parameters) ? live.parameters.map(object) : [];
  for (const parameter of expected.parameters ?? []) {
    const found = parameters.find(item => item.name === parameter.name && item.in === parameter.in);
    if (!found) {
      const declared = parameters.filter(item => item.in === parameter.in).map(item => String(item.name));
      issues.push(`${method.toUpperCase()} ${route} parameter ${parameter.name} is missing (live ${parameter.in} parameters: ${declared.join(', ') || 'none'})`);
    }
    else {
      if (parameter.required && found.required !== true) issues.push(`${method.toUpperCase()} ${route} parameter ${parameter.name} is optional`);
      issues.push(...compareSchema(`${method.toUpperCase()} ${route} parameter ${parameter.name}`, parameter.schema, found.schema, document));
    }
  }
  const expectedBody = expected.requestBody?.content['application/json']?.schema;
  if (expectedBody) {
    const body = object(object(object(live.requestBody).content)['application/json']).schema;
    if (!body) issues.push(`${method.toUpperCase()} ${route} JSON request body is missing`);
    else {
      issues.push(...compareSchema(`${method.toUpperCase()} ${route} request`, expectedBody, body, document));
      const id = expectedBody.properties?.id;
      if (!id && object(normalizedSchema(body, document).properties).id && Array.isArray(normalizedSchema(body, document).required) && (normalizedSchema(body, document).required as unknown[]).includes('id')) {
        issues.push(`${method.toUpperCase()} ${route} requires a database-generated id`);
      }
    }
  }
  const expectedResponse = expected.responses['200']?.content?.['application/json']?.schema;
  if (expectedResponse) {
    const responses = object(live.responses);
    const success = object(responses['200'] ?? responses['201']);
    const responseSchema = object(object(success.content)['application/json']).schema;
    if (!responseSchema) issues.push(`${method.toUpperCase()} ${route} JSON response schema is missing`);
    else issues.push(...compareSchema(`${method.toUpperCase()} ${route} response`, expectedResponse, responseSchema, document));
  }
  if (expected.responses['204'] && !object(live.responses)['204']) {
    issues.push(`${method.toUpperCase()} ${route} must document its 204 response`);
  }
  issues.push(...compareSecurity(`${method.toUpperCase()} ${route}`, expected, live, document, contractSchemes));
  return issues;
}

/** Checks the live FastAPI document against the compiled product contract. */
export function openApiContractGaps(contract: OpenApiContract, document: LiveOpenApiDocument): string[] {
  const contractSchemes = contract.components?.securitySchemes ?? {};
  const issues: string[] = schemeGaps(contractSchemes, document);
  for (const [route, methods] of Object.entries(contract.paths)) {
    for (const [method, expected] of Object.entries(methods)) {
      const live = liveOperation(document, route, method);
      if (!live || !Object.keys(live).length) {
        issues.push(`${method.toUpperCase()} ${route} is missing`);
        continue;
      }
      issues.push(...compareOperation(route, method, expected, live, document, contractSchemes));
    }
  }
  return issues;
}
