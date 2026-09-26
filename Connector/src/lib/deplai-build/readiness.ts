import type { RuntimeArtifact } from './architect';
import type { SecurityFinding } from './security-review';

export const READINESS_SCHEMA_VERSION = 1;
export type SecretClass = 'GENERATED_PREVIEW' | 'USER_PROVIDED' | 'DEPLOYMENT_ONLY';
export type ReadinessSecret = { id: string; classification: SecretClass; reference: string };
export type BuildReadinessManifest = {
  schema_version: 1;
  project_id: string;
  build_id: string;
  session_id: string;
  source_revision: string;
  verified_revision: string;
  previewed_revision: string;
  architecture_version: 1;
  runtime_version: 1;
  services: string[];
  resources: string[];
  workers: string[];
  queues: string[];
  schedulers: string[];
  routes: string[];
  migrations: string[];
  secrets: ReadinessSecret[];
  health_checks: string[];
  images: string[];
  sbom_ref: string | null;
  test_report: string;
  security_report: string;
  verification_report: string;
  environment: string[];
};

const sha = /^[a-f0-9]{40}$/;
const secretRef = /^secret:\/\/(?:session|project|integration|deployment)\/[a-zA-Z0-9_-]{1,64}$/;

export function assessReadiness(input: { projectId: string; buildId: string; sessionId: string; sourceRevision: string; previewRevision: string; verifiedRevision: string; handoffRevision: string; acceptanceVerified: boolean; servicesHealthy: boolean; testsPassed: boolean; security: SecurityFinding[]; architectureValid: boolean; runtimeValid: boolean; migrationsValid: boolean; packagingRequired: boolean; packagingValid: boolean; secrets: ReadinessSecret[]; previewIsolationValid: boolean; verifier: 'READY' | 'NOT_READY' | 'BLOCKED_BY_USER' | 'INVALID_REVISION'; runtime: RuntimeArtifact; migrations: string[]; images: string[]; sbomRef: string | null; reports: { tests: string; security: string; verification: string } }) {
  const gates = {
    acceptance: input.acceptanceVerified,
    preview: input.servicesHealthy,
    tests: input.testsPassed,
    security: !input.security.some(finding => finding.severity === 'critical' || finding.severity === 'high'),
    contracts: input.architectureValid && input.runtimeValid,
    migrations: input.migrationsValid,
    packaging: !input.packagingRequired || input.packagingValid,
    secrets: input.secrets.length > 0 && input.secrets.every(secret => secretRef.test(secret.reference) && !('value' in secret)),
    isolation: input.previewIsolationValid,
    revision: sha.test(input.sourceRevision) && input.previewRevision === input.verifiedRevision && input.handoffRevision === input.verifiedRevision,
    verifier: input.verifier === 'READY',
  };
  const ready = Object.values(gates).every(Boolean);
  const manifest: BuildReadinessManifest | null = ready ? {
    schema_version: READINESS_SCHEMA_VERSION, project_id: input.projectId, build_id: input.buildId, session_id: input.sessionId, source_revision: input.sourceRevision, verified_revision: input.verifiedRevision, previewed_revision: input.previewRevision, architecture_version: 1, runtime_version: 1,
    services: input.runtime.services.map(service => service.id), resources: input.runtime.resources.map(resource => resource.id), workers: input.runtime.services.filter(service => service.type === 'worker').map(service => service.id), queues: input.runtime.resources.filter(resource => resource.type === 'queue').map(resource => resource.id), schedulers: input.runtime.services.filter(service => service.type === 'scheduler').map(service => service.id), routes: input.runtime.routes.map(route => route.path), migrations: input.migrations, secrets: input.secrets, health_checks: input.runtime.services.filter(service => service.health_check).map(service => service.id), images: input.images, sbom_ref: input.sbomRef, test_report: input.reports.tests, security_report: input.reports.security, verification_report: input.reports.verification, environment: input.runtime.services.flatMap(service => service.required_environment_keys),
  } : null;
  return { status: ready ? 'READY_TO_DEPLOY' as const : 'NOT_READY' as const, gates, manifest };
}

export function readinessView(result: ReturnType<typeof assessReadiness>) {
  if (result.status !== 'READY_TO_DEPLOY') return { title: 'NOT READY', lines: Object.entries(result.gates).filter(([, passed]) => !passed).map(([gate]) => gate), deploy: false };
  return { title: 'APPLICATION READY', lines: ['Requirements verified', 'Full-stack preview verified', 'Tests', 'Security gate', 'Runtime contract', 'Revision integrity'], deploy: true };
}

export function requestDeploy(result: ReturnType<typeof assessReadiness>) {
  if (!result.manifest) throw new Error('Deploy handoff requires READY_TO_DEPLOY');
  return { event: 'DEPLOY_HANDOFF' as const, manifest: result.manifest };
}
