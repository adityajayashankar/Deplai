import { createHash } from 'node:crypto';
import { diffLines } from 'diff';

export type FileChange = {
  path: string;
  action: 'created' | 'modified' | 'deleted';
  beforeSha256: string | null;
  afterSha256: string | null;
  additions: number;
  deletions: number;
};

export type Changeset = { files: FileChange[]; additions: number; deletions: number };

export const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

export function describeChange(filePath: string, before: string | null, after: string | null): FileChange {
  let additions = 0;
  let deletions = 0;
  for (const part of diffLines(before ?? '', after ?? '')) {
    if (part.added) additions += part.count ?? 0;
    else if (part.removed) deletions += part.count ?? 0;
  }
  return {
    path: filePath,
    action: before === null ? 'created' : after === null ? 'deleted' : 'modified',
    beforeSha256: before === null ? null : sha256(before),
    afterSha256: after === null ? null : sha256(after),
    additions,
    deletions,
  };
}

export function changeset(files: FileChange[]): Changeset {
  const sorted = [...files].sort((left, right) => left.path.localeCompare(right.path));
  return {
    files: sorted,
    additions: sorted.reduce((sum, item) => sum + item.additions, 0),
    deletions: sorted.reduce((sum, item) => sum + item.deletions, 0),
  };
}

/** Compact text the model sees after a write, so it never has to rediscover what it changed. */
export function renderChangeset(value: Changeset): string {
  const lines = value.files.map(item => `${item.action.padEnd(8)} ${item.path} (+${item.additions} -${item.deletions})${item.afterSha256 ? ` sha256=${item.afterSha256}` : ''}`);
  return `CHANGESET ${value.files.length} file(s), +${value.additions} -${value.deletions}\n${lines.join('\n')}`;
}
