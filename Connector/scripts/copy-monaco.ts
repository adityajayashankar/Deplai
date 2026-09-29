import { cp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Serves the pinned Monaco build from Connector's own origin (public/monaco/vs) so the
 * read-only code viewer never loads editor code from a third-party CDN.
 */

const root = path.resolve(__dirname, '..');
const source = path.join(root, 'node_modules', 'monaco-editor', 'min', 'vs');
const target = path.join(root, 'public', 'monaco', 'vs');
const stamp = path.join(root, 'public', 'monaco', 'VERSION');

async function main() {
  const version = (JSON.parse(await readFile(path.join(root, 'node_modules', 'monaco-editor', 'package.json'), 'utf8')) as { version: string }).version;
  const current = await readFile(stamp, 'utf8').catch(() => '');
  if (current.trim() === version && (await stat(path.join(target, 'loader.js')).catch(() => null))) return;
  await rm(target, { recursive: true, force: true });
  await cp(source, target, { recursive: true });
  await writeFile(stamp, `${version}\n`);
  console.log(`monaco-editor ${version} copied to public/monaco/vs`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
