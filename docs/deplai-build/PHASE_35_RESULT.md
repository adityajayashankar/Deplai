# Phases 32–35: Imported changes, MCP, tool search, and the greenfield loop

Status: PASS for local contract tests. A live import, a live MCP server, and a running preview were not exercised.

## Implemented

- Imported changes start from `repository.yaml` and `PRESERVE_EXISTING`. An organization-role request touches auth, API, backend, database, and tests. Framework, packages, migration history, design, and service topology stay. A frontend rewrite returns `ARCHITECTURE_CHANGE_REQUIRED` and no file list until that migration is approved. Edits wait for a checkpoint and worktree.
- The MCP client configures Context7, GitHub, Supabase, and Figma. Tools are classified, schemas are cached, results are size-limited, and calls are audited. Credentials are `secret://` references. A documentation tool can be called while an unapproved GitHub write is denied.
- A coding task starts with read, search, edit, shell, git diff, runtime status, and tool search. Framework documentation is activated only after search, and GitHub or Supabase schemas stay out of the model context. The session records the active tool count and schema size.
- The greenfield loop connects product, architecture, critic, task graph, design, database, API, subsystems, tests, security, and the verifier. Steering keeps Postgres, protects the login path, redesigns only the UI, and leaves Redis untouched when it was never selected. An async report queue requires approval before the task graph changes. Verification is `READY` only when the frozen revisions match and the planned tests passed.

## Tests

`npx tsx --test src/lib/deplai-build/delivery-loop.test.ts`: 4 passed.

`npx eslint` on the new modules: clean.

## Not proven

A live imported repository, a Context7 or GitHub MCP session, or a preview the user can open.
