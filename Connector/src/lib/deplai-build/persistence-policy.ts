import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const TEST_MODULE = /(^|\/)(test_.*\.py|.*_test\.py|conftest\.py|.*\.(?:test|spec)\.[cm]?[jt]sx?)$/i;
const MEMORY_RUNTIME = /\b(MemoryDatabase|InMemoryDatabase|FakeDatabase)\b/;
const MEMORY_RETURN = /\breturn\s+(MemoryDatabase|InMemoryDatabase|FakeDatabase)\s*\(/;
const PRODUCTION_FALLBACK = /else\s*:[\s\S]{0,240}?\b(MemoryDatabase|InMemoryDatabase|FakeDatabase)\s*\(|\belse\s+(MemoryDatabase|InMemoryDatabase|FakeDatabase)\s*\(/;

export function isTestModule(relativePath: string): boolean {
  return TEST_MODULE.test(relativePath.replace(/\\/g, '/'));
}

/** Flags a production startup path that silently selects an in-memory database. Test modules are ignored. */
export function productionPersistenceFallback(relativePath: string, source: string): string | null {
  const relative = relativePath.replace(/\\/g, '/');
  if (isTestModule(relative)) return null;
  if (!MEMORY_RUNTIME.test(source)) return null;
  const returnsMemory = MEMORY_RETURN.test(source) || PRODUCTION_FALLBACK.test(source);
  if (!returnsMemory) return null;
  if (!/DATABASE_URL/.test(source) && !MEMORY_RETURN.test(source)) return null;
  return 'Production runtime selects an in-memory database when DATABASE_URL is absent. PostgreSQL is required production persistence. Keep fakes in tests only.';
}

export async function findProductionPersistenceFallback(root: string, writePaths: readonly string[]): Promise<string | null> {
  const files: string[] = [];
  for (const relative of writePaths) {
    await collectSources(root, relative, files);
    if (files.length >= 30) break;
  }
  for (const relative of files.slice(0, 30)) {
    let source = '';
    try {
      source = await readFile(path.join(root, ...relative.split('/')), 'utf8');
    } catch {
      continue;
    }
    if (source.length > 80_000) source = source.slice(0, 80_000);
    const finding = productionPersistenceFallback(relative, source);
    if (finding) return `${relative}: ${finding}`;
  }
  return null;
}

async function collectSources(root: string, relative: string, files: string[]) {
  if (files.length >= 30 || !relative || relative.includes('..')) return;
  const full = path.join(root, ...relative.split('/'));
  let entries;
  try {
    entries = await readdir(full, { withFileTypes: true });
  } catch {
    if (/\.(?:py|ts|js)$/.test(relative)) files.push(relative);
    return;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
    const next = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) await collectSources(root, next, files);
    else if (/\.(?:py|ts|js)$/.test(entry.name)) files.push(next);
    if (files.length >= 30) return;
  }
}
