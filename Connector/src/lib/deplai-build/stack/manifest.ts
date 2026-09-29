import { createHash } from 'node:crypto';
import path from 'node:path';

/**
 * The single authoritative definition of the generated-application stack.
 *
 * Generated applications never choose framework versions. Upgrading the stack means
 * changing this manifest, the starter lockfile, and re-running the starter integration
 * test; every execution records the manifest version and hash it was built with.
 */

export type StackCommand = { executable: 'npm' | 'npx' | 'node'; args: string[] };

export type StackManifest = {
  id: 'nextjs-v1';
  version: string;
  node: { version: string; image: string; imageDigest: string };
  packageManager: 'npm';
  packages: Record<string, string>;
  devPackages: Record<string, string>;
  forbiddenPackages: string[];
  commands: {
    install: StackCommand;
    prismaValidate: StackCommand;
    prismaGenerate: StackCommand;
    typecheck: StackCommand;
    build: StackCommand;
    start: StackCommand;
    dbInit: StackCommand;
    dbMigrate: StackCommand;
    seed: StackCommand;
  };
  preview: {
    port: number;
    healthPath: string;
    databaseImage: string;
    /** `migrate deploy` when prisma/migrations exists, else `db push` against the temporary preview database. */
    databaseInit: 'migrate-deploy-or-push';
  };
  starter: { templateDir: string };
};

export const STACK_MANIFEST: StackManifest = {
  id: 'nextjs-v1',
  version: '1.0.0',
  node: {
    version: '22.23.3',
    image: 'node:22.23.3-bookworm-slim',
    imageDigest: 'sha256:43ac6c60b8f89723f746e8a92ce91abd5017e627ce1ddfe4238355d3a30b772c',
  },
  packageManager: 'npm',
  packages: {
    next: '16.3.6',
    react: '19.2.3',
    'react-dom': '19.2.3',
    '@prisma/client': '6.19.3',
    'next-auth': '5.0.0-beta.32',
    bcryptjs: '3.0.3',
    zod: '4.3.6',
  },
  devPackages: {
    typescript: '5.9.3',
    tailwindcss: '4.3.3',
    '@tailwindcss/postcss': '4.3.3',
    prisma: '6.19.3',
    tsx: '4.23.15',
    '@types/node': '22.20.4',
    '@types/react': '19.2.18',
    '@types/react-dom': '19.2.7',
  },
  forbiddenPackages: ['express', 'fastify', '@nestjs/core', 'drizzle-orm', 'firebase', 'firebase-admin', '@supabase/supabase-js', 'mongoose', 'sequelize', 'typeorm'],
  commands: {
    install: { executable: 'npm', args: ['ci', '--no-audit', '--no-fund'] },
    prismaValidate: { executable: 'npx', args: ['prisma', 'validate'] },
    prismaGenerate: { executable: 'npx', args: ['prisma', 'generate'] },
    typecheck: { executable: 'npx', args: ['tsc', '--noEmit'] },
    build: { executable: 'npm', args: ['run', 'build'] },
    start: { executable: 'npm', args: ['run', 'start', '--', '-p', '3000', '-H', '0.0.0.0'] },
    dbInit: { executable: 'npx', args: ['prisma', 'db', 'push', '--skip-generate', '--accept-data-loss'] },
    dbMigrate: { executable: 'npx', args: ['prisma', 'migrate', 'deploy'] },
    seed: { executable: 'npx', args: ['prisma', 'db', 'seed'] },
  },
  preview: {
    port: 3000,
    healthPath: '/api/health',
    databaseImage: 'postgres:16-alpine',
    databaseInit: 'migrate-deploy-or-push',
  },
  starter: { templateDir: 'templates/nextjs-v1' },
};

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function stackManifestHash(manifest: StackManifest = STACK_MANIFEST): string {
  return createHash('sha256').update(canonical(manifest)).digest('hex');
}

export function stackManifestRef(manifest: StackManifest = STACK_MANIFEST) {
  return { id: manifest.id, version: manifest.version, sha256: stackManifestHash(manifest) };
}

export function starterTemplateRoot(cwd = process.cwd()): string {
  return path.resolve(cwd, STACK_MANIFEST.starter.templateDir);
}

export function commandArgv(command: StackCommand): string[] {
  return [command.executable, ...command.args];
}

export type ManifestViolation = { package: string; reason: 'forbidden' | 'version-drift' | 'unpinned' | 'missing' };

/** Checks a generated package.json against the manifest: pinned stack packages keep their versions and forbidden frameworks never appear. */
export function checkPackageJson(raw: string, manifest: StackManifest = STACK_MANIFEST): ManifestViolation[] {
  let parsed: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    return [{ package: 'package.json', reason: 'unpinned' }];
  }
  const declared = { ...(parsed.dependencies ?? {}), ...(parsed.devDependencies ?? {}) };
  const pinned = { ...manifest.packages, ...manifest.devPackages };
  const violations: ManifestViolation[] = [];
  for (const [name, version] of Object.entries(declared)) {
    if (manifest.forbiddenPackages.includes(name)) violations.push({ package: name, reason: 'forbidden' });
    else if (pinned[name] && version !== pinned[name]) violations.push({ package: name, reason: 'version-drift' });
    else if (/^(?:latest|\*|x)$/i.test(version.trim())) violations.push({ package: name, reason: 'unpinned' });
  }
  for (const name of Object.keys(pinned)) {
    if (!declared[name]) violations.push({ package: name, reason: 'missing' });
  }
  return violations;
}
