import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertIdentifier } from './contracts';

const connectorRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

export function writeUserCodebase(userId: string, codebaseId: string, files: Record<string, string>): string[] {
  assertIdentifier(userId);
  if (!/^[0-9a-f-]{36}$/.test(codebaseId)) throw new Error('Invalid codebase');
  const root = codebaseRoot(userId, codebaseId);
  for (const [relativePath, contents] of Object.entries(files)) {
    const target = contained(root, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents, 'utf8');
  }
  return Object.keys(files);
}

export function readUserCodebase(userId: string, codebaseId: string): Array<{ path: string; contents: string }> {
  assertIdentifier(userId);
  if (!/^[0-9a-f-]{36}$/i.test(codebaseId)) return [];
  const root = codebaseRoot(userId, codebaseId);
  if (!fs.existsSync(root)) return [];
  const files: Array<{ path: string; contents: string }> = [];
  walkCodebase(root, root, files);
  return files;
}

export function hasUserCodebase(userId: string, codebaseId: string): boolean {
  assertIdentifier(userId);
  if (!/^[0-9a-f-]{36}$/i.test(codebaseId)) return false;
  return fs.existsSync(codebaseRoot(userId, codebaseId));
}

function walkCodebase(root: string, dir: string, files: Array<{ path: string; contents: string }>) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (files.length >= 200) return;
    if (entry.isSymbolicLink()) continue;
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkCodebase(root, absolute, files);
      continue;
    }
    if (!entry.isFile()) continue;
    const relative = path.relative(root, absolute).split(path.sep).join('/');
    if (!relative || relative.startsWith('..') || relative.includes('\\')) continue;
    const stat = fs.statSync(absolute);
    if (!stat.isFile() || stat.size > 400_000) continue;
    files.push({ path: relative, contents: fs.readFileSync(absolute, 'utf8') });
  }
}

export function deleteUserCodebase(userId: string, codebaseId: string) {
  assertIdentifier(userId);
  if (!/^[0-9a-f-]{36}$/i.test(codebaseId)) return false;
  const root = codebaseRoot(userId, codebaseId);
  if (!fs.existsSync(root)) return false;
  const info = fs.lstatSync(root);
  if (info.isSymbolicLink() || !info.isDirectory()) return false;
  fs.rmSync(root, { recursive: true, force: true });
  return true;
}

export function codebaseRoot(userId: string, codebaseId: string) {
  assertIdentifier(userId);
  const owner = path.resolve(connectorRoot, '.build-codebases', userId);
  const root = path.resolve(owner, codebaseId);
  const relative = path.relative(owner, root);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Invalid codebase path');
  return root;
}

function contained(root: string, relativePath: string) {
  if (relativePath.includes('..') || path.isAbsolute(relativePath)) throw new Error('Invalid codebase file');
  const target = path.resolve(root, relativePath);
  const relative = path.relative(root, target);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Invalid codebase file');
  return target;
}
