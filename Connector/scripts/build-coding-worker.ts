import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

/**
 * Bundles the coding worker entry and builds the nextjs-v1 images.
 *   npx tsx scripts/build-coding-worker.ts           bundle + both docker images
 *   npx tsx scripts/build-coding-worker.ts --bundle  bundle only
 */

const root = path.resolve(__dirname, '..');
const outfile = path.join(root, 'docker', 'coding-worker', 'dist', 'entry.mjs');
const image = process.env.DEPLAI_CODING_WORKER_IMAGE || 'deplai-coding-worker:1.0.0';
const runtimeImage = 'deplai-nextjs-runtime:1.0.0';

async function main() {
  await build({
    entryPoints: [path.join(root, 'src', 'lib', 'deplai-build', 'worker', 'entry.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    sourcemap: false,
    legalComments: 'none',
    external: ['@earendil-works/pi-agent-core', '@earendil-works/pi-ai', '@earendil-works/pi-coding-agent', 'typebox'],
    banner: { js: "import { createRequire as __deplaiCreateRequire } from 'node:module'; const require = __deplaiCreateRequire(import.meta.url);" },
    logLevel: 'info',
  });
  if (!process.argv.includes('--bundle')) {
    const env = { ...process.env, DOCKER_BUILDKIT: '1' };
    execFileSync('docker', ['build', '-f', 'docker/coding-worker/Dockerfile', '--target', 'nextjs-runtime', '-t', runtimeImage, '.'], { cwd: root, stdio: 'inherit', env });
    execFileSync('docker', ['build', '-f', 'docker/coding-worker/Dockerfile', '--target', 'worker', '-t', image, '.'], { cwd: root, stdio: 'inherit', env });
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
