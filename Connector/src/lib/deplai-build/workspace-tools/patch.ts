import { applyPatch as applyUnified, parsePatch } from 'diff';
import { commitWrites, currentText, LIMITS, type PlannedWrite } from './files';
import { sha256, type Changeset } from './changeset';
import { WorkspaceToolError, normalizeRelative, resolveWritable, type WorkspacePolicy } from './paths';

export type PatchHunk = { oldText: string; newText: string };
export type FilePatch = {
  path: string;
  expectedSha256?: string;
  /** Replace exact spans. An empty oldText on a missing file creates it with newText. */
  hunks?: PatchHunk[];
  delete?: boolean;
};
export type PatchRequest = { files?: FilePatch[]; unifiedDiff?: string };

const HINT_LINES = 20;

function occurrences(haystack: string, needle: string): number[] {
  const found: number[] = [];
  if (!needle) return found;
  let index = haystack.indexOf(needle);
  while (index !== -1 && found.length < 50) {
    found.push(index);
    index = haystack.indexOf(needle, index + 1);
  }
  return found;
}

function lineOf(text: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset; index += 1) if (text.charCodeAt(index) === 10) line += 1;
  return line;
}

/** Shows the current text where the old text most likely was, so the model can correct the hunk. */
function noMatchHint(current: string, oldText: string): string {
  const lines = current.split('\n');
  const oldLines = oldText.split('\n');
  const anchorIndex = oldLines.findIndex(line => line.trim().length >= 8);
  const anchor = anchorIndex >= 0 ? oldLines[anchorIndex].trim() : '';
  const found = anchor ? lines.findIndex(line => line.trim() === anchor) : -1;
  if (found < 0) return 'The first distinctive line of oldText is not in the file. Read the file again.';
  const start = Math.max(0, found - anchorIndex);
  const span = lines.slice(start, start + Math.min(HINT_LINES, Math.max(oldLines.length, 3))).map((line, index) => `${start + index + 1}: ${line}`).join('\n');
  return `The first distinctive line of oldText is at line ${found + 1}, but other lines differ. Current text (line numbers are not part of the file):\n${span.slice(0, 2_000)}`;
}

/**
 * Trailing-whitespace tolerant fallback for whole-line spans in LF files. Used only when
 * it yields exactly one line-aligned match, so it never guesses between candidates.
 */
function looseReplace(current: string, oldText: string, newText: string): string | null {
  if (current.includes('\r\n')) return null;
  let oldBody = oldText.replace(/\r\n/g, '\n');
  let newBody = newText;
  if (oldBody.endsWith('\n')) {
    if (!newBody.endsWith('\n')) return null;
    oldBody = oldBody.slice(0, -1);
    newBody = newBody.slice(0, -1);
  }
  const trim = (line: string) => line.replace(/[ \t]+$/, '');
  const lines = current.split('\n');
  const trimmed = lines.map(trim);
  const old = oldBody.split('\n').map(trim);
  const matches: number[] = [];
  for (let index = 0; index + old.length <= lines.length && matches.length < 2; index += 1) {
    if (old.every((line, offset) => trimmed[index + offset] === line)) matches.push(index);
  }
  if (matches.length !== 1) return null;
  const start = matches[0];
  return [...lines.slice(0, start), newBody, ...lines.slice(start + old.length)].join('\n');
}

function applyHunks(relative: string, current: string | null, hunks: PatchHunk[]): string {
  if (!Array.isArray(hunks) || !hunks.length) throw new WorkspaceToolError('INVALID_PATCH', `${relative} has no hunks`, { path: relative });
  if (current === null) {
    if (hunks.length === 1 && hunks[0].oldText === '' && typeof hunks[0].newText === 'string') return hunks[0].newText;
    throw new WorkspaceToolError('NO_MATCH', `${relative} does not exist; create it with a single hunk whose oldText is empty, or use write_files`, { path: relative });
  }
  let text = current;
  hunks.forEach((hunk, index) => {
    if (typeof hunk?.oldText !== 'string' || typeof hunk?.newText !== 'string') throw new WorkspaceToolError('INVALID_PATCH', `${relative} hunk ${index + 1} needs string oldText and newText`, { path: relative, hunk: index + 1 });
    if (!hunk.oldText) throw new WorkspaceToolError('INVALID_PATCH', `${relative} hunk ${index + 1} has an empty oldText on an existing file`, { path: relative, hunk: index + 1 });
    const hits = occurrences(text, hunk.oldText);
    if (hits.length > 1) {
      throw new WorkspaceToolError('AMBIGUOUS_MATCH', `${relative} hunk ${index + 1} matches ${hits.length} times (lines ${hits.map(offset => lineOf(text, offset)).join(', ')}). Include more surrounding lines.`, { path: relative, hunk: index + 1, lines: hits.map(offset => lineOf(text, offset)) });
    }
    if (hits.length === 1) {
      text = text.slice(0, hits[0]) + hunk.newText + text.slice(hits[0] + hunk.oldText.length);
      return;
    }
    const loose = looseReplace(text, hunk.oldText, hunk.newText);
    if (loose === null) throw new WorkspaceToolError('NO_MATCH', `${relative} hunk ${index + 1} oldText was not found. ${noMatchHint(text, hunk.oldText)}`, { path: relative, hunk: index + 1 });
    text = loose;
  });
  return text;
}

function stripPrefix(name: string | undefined): string | null {
  if (!name || name === '/dev/null') return null;
  return name.replace(/^[ab]\//, '').replace(/\t.*$/, '').trim();
}

/**
 * Applies a multi-file patch atomically: every file is validated and computed first;
 * nothing is written unless all files apply.
 */
export async function applyPatch(policy: WorkspacePolicy, request: PatchRequest): Promise<Changeset> {
  const plan: PlannedWrite[] = [];
  const seen = new Set<string>();
  const add = async (relativeInput: string, compute: (current: string | null) => string | null, expectedSha256?: string) => {
    const relative = normalizeRelative(relativeInput);
    if (seen.has(relative)) throw new WorkspaceToolError('INVALID_PATCH', `${relative} appears twice in one patch`, { path: relative });
    seen.add(relative);
    const target = await resolveWritable(policy, relative);
    const before = target.exists ? await currentText(policy, relative) : null;
    if (expectedSha256 && (before === null ? null : sha256(before)) !== expectedSha256) {
      throw new WorkspaceToolError('STALE_FILE', `${relative} changed since it was read; read it again before patching`, { path: relative, currentSha256: before === null ? null : sha256(before) });
    }
    const after = compute(before);
    if (after !== null && Buffer.byteLength(after, 'utf8') > LIMITS.writeFileBytes) throw new WorkspaceToolError('FILE_TOO_LARGE', `${relative} would exceed ${LIMITS.writeFileBytes} bytes`, { path: relative });
    if (after !== null && after.includes('\u0000')) throw new WorkspaceToolError('INVALID_ENCODING', `${relative} would contain NUL bytes`, { path: relative });
    if (before === after) return;
    plan.push({ path: relative, full: target.full, before, after });
  };

  if (typeof request?.unifiedDiff === 'string' && request.unifiedDiff.trim()) {
    let parsed;
    try {
      parsed = parsePatch(request.unifiedDiff);
    } catch (error) {
      throw new WorkspaceToolError('INVALID_PATCH', `unified diff could not be parsed: ${(error as Error).message}`);
    }
    if (!parsed.length || parsed.every(item => !item.hunks.length)) throw new WorkspaceToolError('INVALID_PATCH', 'unified diff contains no hunks');
    for (const filePatch of parsed) {
      const oldName = stripPrefix(filePatch.oldFileName);
      const newName = stripPrefix(filePatch.newFileName);
      const target = newName ?? oldName;
      if (!target) throw new WorkspaceToolError('INVALID_PATCH', 'unified diff file header is missing');
      if (oldName && newName && oldName !== newName) throw new WorkspaceToolError('INVALID_PATCH', 'renames are not supported; write the new file and delete the old one');
      await add(target, current => {
        if (!newName) return null;
        if (!oldName && current !== null) throw new WorkspaceToolError('INVALID_PATCH', `${target} already exists`, { path: target });
        const result = applyUnified(current ?? '', filePatch);
        if (result === false) throw new WorkspaceToolError('NO_MATCH', `${target}: unified diff context does not match the current file. Read it again.`, { path: target });
        return result;
      });
    }
  } else {
    const files = request?.files;
    if (!Array.isArray(files) || !files.length) throw new WorkspaceToolError('INVALID_PATCH', 'patch needs files[] or unifiedDiff');
    if (files.length > LIMITS.writeFilesPerCall) throw new WorkspaceToolError('INVALID_PATCH', `patch at most ${LIMITS.writeFilesPerCall} files per call`);
    for (const file of files) {
      await add(file?.path, current => {
        if (file.delete) {
          if (current === null) throw new WorkspaceToolError('NO_MATCH', `${file.path} does not exist`, { path: file.path });
          return null;
        }
        return applyHunks(String(file.path), current, file.hunks ?? []);
      }, file.expectedSha256);
    }
  }
  return commitWrites(plan);
}
