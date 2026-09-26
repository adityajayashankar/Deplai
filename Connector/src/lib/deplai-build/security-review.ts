import type { ArchitectureArtifact } from './architect';
import type { ProductArtifact } from './product-analyst';

export type SecurityFinding = { id: string; severity: 'critical' | 'high' | 'medium'; category: string; evidence: string; location: string; rule: string; owner: string };
type SourceFile = { path: string; contents: string };

const rules: Array<{ id: string; severity: SecurityFinding['severity']; category: string; pattern: RegExp; rule: string; owner: string; when?: (architecture: ArchitectureArtifact, product: ProductArtifact) => boolean }> = [
  { id: 'SEC-SECRET-001', severity: 'critical', category: 'secret', pattern: /sk_live_|sk_test_|AKIA[0-9A-Z]{8,}|localStorage\.setItem\([^)]*token/i, rule: 'Credentials stay in runtime secret references', owner: 'security' },
  { id: 'SEC-AUTH-001', severity: 'high', category: 'auth', pattern: /role\s*[:=]\s*request\.(body|query)/i, rule: 'Role comes from the server session', owner: 'auth', when: architecture => architecture.components.auth_rbac.selected },
  { id: 'SEC-TENANT-001', severity: 'high', category: 'tenant', pattern: /select[\s\S]{0,80}from\s+\w+[\s\S]{0,40}where(?![\s\S]{0,80}organization_id)/i, rule: 'Tenant queries include the organization boundary', owner: 'backend', when: (_architecture, product) => /organization|tenant/.test(JSON.stringify(product).toLowerCase()) },
  { id: 'SEC-SQL-001', severity: 'high', category: 'injection', pattern: /query\(\s*[`'"][^`'"]*\$\{|exec\(\s*[`'"].*\$\{/i, rule: 'Queries and commands use bound parameters', owner: 'backend' },
  { id: 'SEC-WEBHOOK-001', severity: 'high', category: 'webhook', pattern: /export function webhook/, rule: 'Webhook handlers verify a signature', owner: 'integration', when: architecture => architecture.components.integrations.selected },
  { id: 'SEC-CORS-001', severity: 'medium', category: 'cors', pattern: /access-control-allow-origin['"]?\s*[:=]\s*['"]\*/i, rule: 'Browser origin is an explicit allowlist', owner: 'backend' },
];

export function reviewApplication(input: { product: ProductArtifact; architecture: ArchitectureArtifact; files: SourceFile[] }) {
  const findings: SecurityFinding[] = [];
  for (const file of input.files) {
    for (const rule of rules) {
      if (rule.when && !rule.when(input.architecture, input.product)) continue;
      if (!rule.pattern.test(file.contents)) continue;
      if (rule.id === 'SEC-WEBHOOK-001' && /signature/i.test(file.contents)) continue;
      findings.push({ id: rule.id, severity: rule.severity, category: rule.category, evidence: file.contents.match(rule.pattern)?.[0]?.slice(0, 160) ?? rule.category, location: file.path, rule: rule.rule, owner: rule.owner });
    }
  }
  return { findings, edits: [] as string[] };
}
