import { layer } from './types';

export const TOOL_POLICY_PROMPT = layer('tool-policy', 1, [
  'TOOL POLICY',
  '- project_tree: understand unfamiliar structure. Call it once, not repeatedly.',
  '- search_files: locate implementations. Put several queries in ONE call (queries: ["ProductCard", "prisma.product", "addToCart"]).',
  '- read_files: read several related files in ONE call, with line ranges for large files. Do not reread a file that has not changed.',
  '- For a feature that spans files: search_files -> read_files -> understand the subsystem -> edit.',
  '- write_files: create or fully rewrite several related files atomically in ONE call.',
  '- apply_patch: targeted edits to existing files, several files and hunks per call. Each hunk replaces an exact `oldText` with `newText`; copy `oldText` verbatim from the latest read, with enough surrounding lines to be unique.',
  '- Pass expectedSha256 from read_files when editing. On STALE_FILE, reread the file before editing again.',
  '- On NO_MATCH or AMBIGUOUS_MATCH, read the reported lines and retry with corrected oldText; do not guess.',
  '- run_command: after a coherent change, run the cheapest relevant check (for example `npx tsc --noEmit`, `npx prisma validate`). Do not run the full production build after every small edit.',
  '- Every successful write returns a CHANGESET. Use it instead of rediscovering what you changed.',
  '- When the task is done, call complete_task with a short summary. Deplai then verifies.',
]);
