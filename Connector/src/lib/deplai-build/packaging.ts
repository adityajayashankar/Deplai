import type { ArchitectureArtifact, RuntimeArtifact } from './architect';

export function packageApplication(input: { architecture: ArchitectureArtifact; runtime: RuntimeArtifact }) {
  const services = input.runtime.services;
  const files: Array<{ path: string; contents: string }> = [];
  for (const service of services) {
    const name = service.type === 'worker' ? 'worker' : service.type === 'backend' ? 'api' : 'web';
    files.push({ path: `Dockerfile.${name}`, contents: dockerfile(service) });
  }
  files.push({ path: 'docker-compose.yml', contents: compose(input.runtime) }, { path: '.env.example', contents: exampleEnv(input.runtime) }, { path: '.dockerignore', contents: '.git\n.env\nnode_modules\n' });
  const validation = validatePackage(files, input.runtime);
  return { files, validation, preview: 'dev-server' as const, sbom: services.map(service => ({ name: service.framework, version: 'template' })) };
}

export function validatePackage(files: Array<{ path: string; contents: string }>, runtime: RuntimeArtifact) {
  const dockerfiles = files.filter(file => file.path.startsWith('Dockerfile.'));
  const problems: string[] = [];
  for (const file of dockerfiles) {
    if (!/USER node/.test(file.contents)) problems.push(`${file.path} must run as a non-root user`);
    if (!/HEALTHCHECK/.test(file.contents)) problems.push(`${file.path} needs a health check`);
    if (/sk_live|AKIA|PASSWORD=\S+/i.test(file.contents)) problems.push(`${file.path} bakes in a secret`);
  }
  const ignore = files.find(file => file.path === '.dockerignore')?.contents ?? '';
  if (!ignore.includes('.env')) problems.push('.dockerignore must exclude secrets');
  const example = files.find(file => file.path === '.env.example')?.contents ?? '';
  if (/=.+$/m.test(example.replace(/=\s*$/gm, ''))) problems.push('.env.example must not contain values');
  for (const service of runtime.services) if (service.port && !files.some(file => file.contents.includes(String(service.port)))) problems.push(`port ${service.port} is missing`);
  return { ok: problems.length === 0, problems };
}

function dockerfile(service: RuntimeArtifact['services'][number]) {
  const port = service.port ?? 3000;
  const start = (service.production ?? ['npm', 'start']).join(' ');
  return `FROM node:22\nWORKDIR /app\nCOPY package.json ./\nRUN npm ci\nCOPY . .\nUSER node\nEXPOSE ${port}\nHEALTHCHECK CMD node health.js\nCMD ${start}\n`;
}

function compose(runtime: RuntimeArtifact) {
  const services = runtime.services.map(service => `  ${service.id}:\n    build:\n      dockerfile: Dockerfile.${service.type === 'worker' ? 'worker' : service.type === 'backend' ? 'api' : 'web'}`).join('\n');
  return `services:\n${services}\n`;
}

function exampleEnv(runtime: RuntimeArtifact) {
  const keys = runtime.services.flatMap(service => service.required_environment_keys);
  return keys.map(key => `${key}=\n`).join('');
}
