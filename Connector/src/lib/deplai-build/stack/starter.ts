import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { starterTemplateRoot } from './manifest';

const SKIP = new Set(['node_modules', '.next', '.git']);

/** Reads the fixed Deplai starter as relative-path to bytes. Binary assets stay byte-exact. */
export async function readStarterFiles(root = starterTemplateRoot()): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  const walk = async (relative: string) => {
    const entries = await readdir(path.join(root, ...relative.split('/').filter(Boolean)), { withFileTypes: true });
    for (const entry of entries) {
      if (SKIP.has(entry.name) || entry.isSymbolicLink()) continue;
      const next = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(next);
      else if (entry.isFile()) files.set(next, await readFile(path.join(root, ...next.split('/'))));
    }
  };
  await walk('');
  if (!files.has('package.json') || !files.has('package-lock.json')) throw new Error('The Deplai starter template is incomplete.');
  return files;
}

/** Writes the starter into an empty workspace. */
export async function materializeStarter(target: string, root = starterTemplateRoot()): Promise<string[]> {
  const existing = await readdir(target).catch(() => [] as string[]);
  if (existing.length) throw new Error('Starter target must be empty.');
  const files = await readStarterFiles(root);
  for (const [relative, bytes] of files) {
    const full = path.join(target, ...relative.split('/'));
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, bytes);
  }
  return [...files.keys()].sort();
}
