import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { LIMITS, listFiles } from './files';
import { WorkspaceToolError, isProbablyText, normalizeRelative, type WorkspacePolicy } from './paths';

export type SearchRequest = {
  queries: string[];
  /** Treat queries as regular expressions. Default: literal, case-insensitive. */
  regex?: boolean;
  caseSensitive?: boolean;
  /** Relative directory or file prefixes to search. Default: whole workspace. */
  paths?: string[];
  /** File extensions to include, e.g. ["tsx", "ts"]. */
  extensions?: string[];
  maxResults?: number;
};

export type SearchHit = { path: string; line: number; text: string };
export type SearchResult = { query: string; hits: SearchHit[]; truncated: boolean };

const MAX_QUERIES = 12;
const MAX_FILE_BYTES = 512 * 1024;

function matcher(query: string, regex: boolean, caseSensitive: boolean): (line: string) => boolean {
  if (regex) {
    if (query.length > 300) throw new WorkspaceToolError('INVALID_ARGUMENT', 'regular expression is too long');
    let compiled: RegExp;
    try {
      compiled = new RegExp(query, caseSensitive ? '' : 'i');
    } catch {
      throw new WorkspaceToolError('INVALID_ARGUMENT', `invalid regular expression: ${query}`);
    }
    return line => compiled.test(line);
  }
  const needle = caseSensitive ? query : query.toLowerCase();
  return line => (caseSensitive ? line : line.toLowerCase()).includes(needle);
}

/** Batched, bounded content search over workspace text files. Deterministic ordering by path then line. */
export async function searchFiles(policy: WorkspacePolicy, request: SearchRequest): Promise<SearchResult[]> {
  const queries = Array.isArray(request?.queries) ? request.queries.filter(item => typeof item === 'string' && item.trim()).map(item => item.slice(0, 300)) : [];
  if (!queries.length) throw new WorkspaceToolError('INVALID_ARGUMENT', 'queries must contain at least one search string');
  if (queries.length > MAX_QUERIES) throw new WorkspaceToolError('INVALID_ARGUMENT', `at most ${MAX_QUERIES} queries per call`);
  const maxResults = Math.min(Math.max(request.maxResults ?? 40, 1), LIMITS.searchResults);
  const prefixes = (request.paths ?? []).map(item => normalizeRelative(item));
  const extensions = new Set((request.extensions ?? []).map(item => item.replace(/^\./, '').toLowerCase()));
  const matchers = queries.map(query => matcher(query, Boolean(request.regex), Boolean(request.caseSensitive)));
  const results: SearchResult[] = queries.map(query => ({ query, hits: [], truncated: false }));
  const files = (await listFiles(policy)).filter(file => {
    if (prefixes.length && !prefixes.some(prefix => file === prefix || file.startsWith(`${prefix}/`))) return false;
    if (extensions.size && !extensions.has(path.posix.extname(file).slice(1).toLowerCase())) return false;
    return true;
  });
  for (const file of files) {
    if (results.every(result => result.truncated)) break;
    const full = path.resolve(policy.root, ...file.split('/'));
    const info = await lstat(full).catch(() => null);
    if (!info?.isFile() || info.size > MAX_FILE_BYTES) continue;
    const bytes = await readFile(full);
    if (!isProbablyText(bytes)) continue;
    const lines = bytes.toString('utf8').split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      for (let q = 0; q < matchers.length; q += 1) {
        const result = results[q];
        if (result.truncated || !matchers[q](lines[index])) continue;
        if (result.hits.length >= maxResults) { result.truncated = true; continue; }
        result.hits.push({ path: file, line: index + 1, text: lines[index].trim().slice(0, 240) });
      }
    }
  }
  return results;
}

export function renderSearch(results: SearchResult[]): string {
  return results.map(result => {
    const body = result.hits.length ? result.hits.map(hit => `${hit.path}:${hit.line}: ${hit.text}`).join('\n') : '(no matches)';
    return `# ${result.query}${result.truncated ? ' (truncated)' : ''}\n${body}`;
  }).join('\n\n');
}
