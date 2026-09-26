# Phases 17–19: Workspace, design director, and frontend engineer

Status: PASS for local contract tests. The running workspace was not clicked through in a browser.

## Implemented

- Workspace presentation lists build-graph states, greenfield stages, architecture decisions, and task controls. Activity events can show role, title, status, tool, files, tests, and errors. A reasoning field is rejected.
- The Build workspace status and architecture panels show those stages, the imported revision, and disabled pause, resume, and retry controls until a task status is observed. Preview stop and wake still use the existing control request.
- The design director writes system, route, page, and interaction artifacts. Financial, developer, CRM, and yoga systems use different layout, type, and color. An existing system is kept unless a redesign is requested.
- The frontend engineer writes only under its task paths. Database, queue, secret, and runtime paths are refused. A passing build does not complete a page that still has a mock. Completion also requires the preview revision to match the task worktree and no console errors.

## Tests

`npx tsx --test src/lib/deplai-build/product-experience.test.ts`: 3 passed.

## Not proven

A signed-in browser session, a live preview route, or a screenshot of the changed panels.
