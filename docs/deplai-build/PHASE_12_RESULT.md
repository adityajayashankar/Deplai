# Phase 12: Git checkpoints, worktrees, and revision truth

Status: PASS for local Git worktree tests.

## Implemented

- Checkpoint, task branch, task worktree, diff, verified commit, verified merge, discard, and restore.
- Each task records its base revision, branch, worktree, and resulting revision.
- Preview of an unmerged task sets `active_preview_revision` to that worktree revision and revalidates the preview checkout.
- A verified merge updates the known-good revision and the preview. A failed task discards its branch and returns preview to the previous known-good revision.
- Parallel tasks with overlapping write paths are refused. Coordinated tasks that edit the same lines fail the merge with `MERGE_CONFLICT` and do not replace the verified revision.
- Task history records the checkpoint, role, task id, summary, changed files, verification, and revision.

## Tests

`npx tsx --test src/lib/deplai-build/revision.test.ts`: 3 passed.

- Two non-overlapping worktrees both merge.
- Overlapping ownership is refused, and a same-line merge conflict is explicit.
- A failed task restores the previous preview revision and cannot merge.

## Not proven

Live MySQL `bindPreviewWorktree` persistence, preview process restart against the restored revision, and hosted Git remotes.
