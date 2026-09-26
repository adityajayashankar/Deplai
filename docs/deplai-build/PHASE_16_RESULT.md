# Phase 16: Task graph and dynamic engineering team

Status: PASS for local graph tests.

## Implemented

`buildTaskGraph()` turns an approved product and architecture into `.deplai/task-graph.json`. Each task has a stable id, title, objective, specialist, dependencies, input artifacts, read and write paths, tools, skills, expected artifacts, acceptance ids, verification commands, a rollback path, a checkpoint requirement, and whether it may run in parallel. Runtime-affecting tasks name `.deplai/runtime.yaml`.

The graph is acyclic. A task is ready only after its dependencies pass. Parallel tasks cannot share write paths. The database schema is a dependency of the API, and the API is a dependency of the frontend.

Specialists are created only when the architecture selects that work. A brochure uses product, UX, frontend, and browser/visual QA. CRUD adds architect, database, backend, auth, test, and verifier. An async report also adds storage, queue/worker, and runtime. An AI systems engineer appears only when the AI component is selected.

## Tests

`npx tsx --test src/lib/deplai-build/task-graph.test.ts`: 2 passed. Existing artifact fixture tests still pass.

## Not proven

Executing the tasks with the agent runtime, or scheduling them across real worktrees.
