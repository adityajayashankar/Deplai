# Connector

Path: `Connector/`. Next.js 16 App Router, React 19, TypeScript, Tailwind. This is the only browser-facing backend.

## Responsibilities

- Landing (`/`) and authenticated dashboard (`/dashboard/*`, `/profile`)
- GitHub OAuth + GitHub App (installations, clone, webhooks, PRs)
- Local ZIP projects
- Ownership checks before any source or pipeline action
- Façade to Agentic (`AGENTIC_LAYER_URL`, `agenticHeaders()`)
- AI platform gateway (`/api/ai/*`)
- Razorpay billing
- Workspace sessions
- Customization proxy (`/api/customization/*`)
- Client documentation embed (`/dashboard/documentation`)

## Auth

| Piece | Detail |
| --- | --- |
| Cookie | `deplai_session`, HttpOnly, SameSite=Lax, 7 days, Secure in production (`Connector/src/lib/session.ts`) |
| Secret | `SESSION_SECRET` required in production; local has a dev fallback |
| OAuth | `GET /api/auth/login` scopes `user:email read:user read:org`, `prompt=select_account` |
| Logout | `POST /api/auth/logout`; optional Agentic cleanup if `CLEANUP_SCAN_VOLUMES_ON_LOGOUT=true` |
| Admin | `ADMIN_EMAILS` / `ADMIN_EMAIL`; `requireAdmin()` for workspace-destroy and similar |
| Service key | `requireServiceKey()` accepts `x-deplai-service-key`, `x-api-key`, or `Authorization: Bearer`. Used by `/api/ai` internal calls, `POST /api/billing/credits/consume`, `POST /api/billing/credits/expire` |

## Dashboard routes (App Router)

| Path | App |
| --- | --- |
| `/dashboard` | Home / projects |
| `/dashboard/security-analysis/[projectId]` | Security Agent |
| `/dashboard/deploy` | Deploy |
| `/dashboard/customization` | UI/UX customizer |
| `/dashboard/sessions`, `/dashboard/sessions/[id]` | Sessions |
| `/dashboard/ai/[[...section]]` | BYOK control plane |
| `/dashboard/byok` | Redirects to credentials |
| `/dashboard/subscription`, `/credits`, `/invoices` | Billing |
| `/dashboard/integrations` | GitHub App |
| `/dashboard/settings` | Settings (via DashboardHomeApp tab) |
| `/dashboard/usage` | Year wrap (`UsageWrappedApp`) |
| `/dashboard/documentation/[[...section]]` | Client guide |
| `/dashboard/instances` | Runtime manage |
| `/dashboard/dast` | DAST target configuration |
| `/dashboard/cloud` | Cloud workspace chrome |
| `/dashboard/code-reviewer` | Coming-soon shell (`CodeReviewerComingSoonApp`; nav tag **Soon**) |
| `/dashboard/projects` | Project list |
| `/dashboard/codeview` | Code view helper |
| `/dashboard/agents`, `/dashboard/agents/[conversationId]` | DeplAI Agent conversations. The conversation id in the path is the session. Messages, clarifications, specification versions, and executions are stored for that user; generated files stay in the codebase for the execution. `DELETE /api/build/conversations/:id` permanently removes that user's conversation and its owned records, cancels an active build first, and leaves independent projects in place. |
| `/dashboard/pipeline` | Legacy pipeline chrome (workspace frame hidden) |
| `/profile` | Canonical profile (`/dashboard/profile` redirects here) |

Nav is `Connector/src/features/workspace/WorkspaceNav.tsx`. Visual language: neo-brutalist paper (`app-paper`, 3px black borders). Billing is Razorpay + GST, not Stripe (Stripe routes exist unused).

## DeplAI Agent application verification

> This section and "DeplAI Agent specialist runtime" describe the previous FastAPI/Python builder, which now runs only with `DEPLAI_BUILD_STACK=legacy`. The default builder is described in "DeplAI Agent Next.js builder (nextjs-v1)" below; it never runs py_compile, Ruff, pip, FastAPI startup, Schemathesis, or the PBKDF2 probe.

For greenfield full-stack builds, `src/lib/deplai-build/task-compiler.ts` derives a verification plan from the frozen product, database, API, auth, UI, and acceptance contracts. Generated Python or frontend test files are optional diagnostics; they are not required artifacts or Ready evidence. Existing repository or user tests retain their own authority.

The control plane verifies the SQL schema against the database contract in isolated PostgreSQL, checks Python and declared dependencies, probes a real API write and unknown identity, and compares the running FastAPI OpenAPI document with the compiled contract. The preview runs PostgreSQL, FastAPI, a production Next.js build and server, and a loopback router. Schemathesis exercises the live OpenAPI surface. Playwright checks full-stack workflows, persistence, authorization, desktop/mobile behavior, and axe accessibility. Pinned Gitleaks, Bearer, Syft, and Grype scans contribute a critical security baseline. Runtime, browser, accessibility, security, critic, and revision evidence must pass the application Ready gate; a failed or unavailable hard check is not success.

On Windows, Schemathesis runs from the pinned `Connector/docker/schemathesis/Dockerfile` image on the preview's edge network because Application Control can block its native wheel in a local virtual environment. The scanner reaches the DeplAI router, not the private API container, and runs with a read-only filesystem and resource limits. A successful CLI exit with zero generated test cases is retried with a longer time budget; if it still runs no cases, the gate records an infrastructure failure rather than claiming coverage or asking GLM to repair application code.

Generated-code failures are given bounded repair turns with concise observed evidence. A repair creates a new source digest, restarts the isolated runtime, and reruns verification. External tool or infrastructure failures should be diagnosed in the verifier rather than handed to the code generator.

A preview repair whose write boundary includes `apps/api` of a FastAPI build carries Python compile and `python-static` checks. A repair that runs out of iterations is kept only when those checks pass on the edited tree; otherwise the build fails with the repair's evidence rather than booting broken source. The findings that started each preview repair are stored in `runtime-gate.json` as `repairTriggers`. Repair skills follow the failing service: a `PREVIEW_BACKEND_*` or migration failure loads backend skills only, and a `PREVIEW_FRONTEND_*` failure loads frontend skills only. This keeps the repair within the skill context budget; exceeding it blocks the repair with `SKILL_LIMIT`.

## DeplAI Agent specialist runtime

`DEPLAI_AGENT_RUNTIME` selects the loop that drives one build task: `legacy` (default, `createLegacyAgentRuntime` in `agent-runtime.ts`) or `pi` (`pi-specialist-runtime.ts`, `@earendil-works/pi-coding-agent` 0.87.1). Any other value blocks the task with `AGENT_RUNTIME_INVALID`. With `pi`, `DEPLAI_AGENT_RUNTIME_PI_SPECIALISTS` (comma-separated specialist ids, such as `backend-engineer`) limits Pi to those specialists for a canary; unlisted specialists stay on legacy. Each task trace records the runtime that ran it; traces written before this setting existed say `pi-agent`, which was the legacy loop.

The Pi runtime runs in the Connector server process with one `AgentSession` per task attempt and no Pi server. It gets:

- an explicit tool allowlist (the task's Deplai tools plus `verify_task`, `complete_task`, and `report_verification_issue`), with Pi's built-in tools including `bash` disabled; every tool delegates to `executeTool` and its path, secret, and command policy;
- a resource loader that exposes only the task's required skills, no extensions, prompt templates, themes, or AGENTS files; the immutable Deplai task envelope is the whole system prompt;
- an empty temporary agent directory, in-memory settings and session (compaction off), and one keyless model provider (`pi-gateway-provider.ts`) that makes a single gateway attempt per request. The gateway resolves credentials, enforces the GLM route, and records usage; no key enters Pi or the workspace. Pi owns transport retries (`PI_TRANSPORT_RETRY`);
- Deplai budgets: model calls, tool calls, tokens, timeout, and cancellation stop the session with the legacy result codes.

The legacy loop compacts its history into the ledger once messages exceed `compactionBytes` (24,000 characters by default). Compaction drops tool output, but it re-attaches the current body of expected artifacts the task has already read (up to 40,000 characters), and the next compaction threshold grows by that amount. Without this, a task editing a large existing file such as `apps/api/main.py` reread it every turn until its repair turns ran out.

Pi's completion signal never marks a task verified. When the model stops, Deplai checks expected artifacts, runs the task's verification commands, and sends a structured failure digest into the same session for at most `PI_MAX_REPAIR_ROUNDS` repairs. The event bridge forwards visible text, tool, file, verification, and phase activity; reasoning content never leaves the provider turn. Compilers, verifiers, preview, revisions, the Ready gate, and critics are shared by both runtimes. `pi-runtime-migration.test.ts` covers the contract with Pi itself and a scripted gateway model.

## DeplAI Agent build revisions

Generated source belongs to a durable revision, never to the browser, a model session, or a worktree. `src/lib/deplai-build/revision-store.ts` stores each execution's revision chain in MySQL (`migrations/20260928_agent_revision_store.sql`, applied by `npm run migrate:build`): revision rows, a path manifest, and per-user content-addressed gzip blobs. The revision id is the `sourceDigest` of the source files; `.deplai/contracts/*` are source, other `.deplai/*` files are execution artifacts and never change identity.

- **Capture points.** The pipeline captures `contracts`, each completed `task`, `failed` (implementation or preview failure), `repair`, and `ready`. An unchanged digest appends no chain row. `agent_executions.head_revision_id` points at the latest capture. Each task trace records the `sourceRevisionId` it verified, so checks never describe another revision's source.
- **Runtime evidence.** The preview gate stores redacted `runtime-gate.json` (`RuntimeGateEvidence` v1) on success and failure: migration, health, OpenAPI, API robustness, browser (desktop and mobile), accessibility, security, critics, isolation, stages, and service log tails, bound to the revision it verified. A section is null when that gate did not run.
- **Reads.** `GET /api/build/conversations/:id/executions/:executionId/revision[?revision=]` and `.../files?revision=&path=` are read-only, check session ownership and that the build belongs to the conversation, reject revisions outside the build's chain, and validate paths (`revision-http.ts`). The workspace payload carries only a per-build head summary (`workspace.revisions`); file contents load on demand. Pre-revision builds fall back to the legacy `.build-codebases` copy (revision id `legacy`).
- **Retry and fix.** Retry creates a new execution from the accepted specification. "Ask Deplai to fix" (`fixOf`) is allowed for a failed or blocked build of the latest accepted request that has a stored revision; the server composes the failure context from durable records only (`fix-seed.ts`), materializes the failed revision into the new worktree, records lineage (`parent_execution_id`, `seed_revision_id`), reuses unchanged passing tasks with their original verification, and reruns the failed task (or one repair when a runtime gate failed). The old build stays selectable.
- **Worktrees.** Worktrees are disposable checkouts. Failed builds remove theirs immediately; a Ready build keeps its worktree for the preview runtime until the conversation is deleted. Startup (`instrumentation.node.ts`) sweeps untracked `deplai-build-*` directories older than six hours. Deleting a conversation removes its revision rows, artifacts, and blobs no other revision references.
- **Recovery tools.** `scripts/backfill-execution-revisions.ts [--dry-run] [--execution <id>]` stores revisions for older builds that still have a legacy copy. `scripts/replay-production-candidate.ts` and `scripts/resume-production-candidate.ts` accept `--execution <id> [--revision <digest>]` and materialize that exact stored revision. These scripts and `scripts/run-production-application-build.ts` load server modules guarded by `server-only`, so run them with `npx tsx --conditions=react-server <script>`.
- **Benchmark record.** The live build script writes `benchmark-record.json` next to its evidence (`benchmark-record.ts`). The model comes from the stored traces. Token totals come from the gateway usage rows, which also meter planning, critic, and repair calls that no task trace owns. `readyGaps` lists every Ready requirement the record does not prove. A completed task with task-level checks needs a passing verification run. A task that declares no checks, such as the frontend, counts only when the runtime gate passed browser acceptance on the head revision.

Verification: `src/lib/deplai-build/revision-durability.test.ts` proves, against the service and store contracts, that a failed build's exact files, checks, and failure restore after a simulated process restart; that an interrupted build pauses with its captured source; that retry and fix create independent executions while the old build stays intact; that late events do not cross builds; and that the source routes reject missing sessions, other owners, other conversations, foreign revisions, and unsafe paths. `revision-store.mysql.integration.ts` runs the store against local MySQL.

Manual restart proof (local MySQL, September 2026): two failed benchmark builds were materialized from MySQL in fresh processes with `scripts/replay-production-candidate.ts --execution <id>`, which produced the stored digests with no worktree present. After a browser reload, the running dashboard showed the same failed build: its eight-revision chain, 17 read-only files from the head revision, per-revision task checks, the failed runtime gate for the same revision, stored API log lines with the FastAPI traceback, and "No active preview for revision …". The Connector dev server itself was not restarted during this check. The simulated restart in `revision-durability.test.ts` covers that case.

For a finished build, the workspace view takes a task's status from its durable trace when the progress snapshot stopped mid-task, and the preview gate records the runtime task as failed when its failure starts a repair. A runtime-exited backend's last log lines are captured into the failure message, so the repair sees the traceback before cleanup freezes the logs. On a Windows host, runner output rewrites relative workspace paths such as `apps\api\main.py` to forward slashes, because the agent tools reject backslash paths. Each stored task trace keeps its last 40 tool calls as `toolObservations`: turn, tool, workspace target, and result code, with no tool output. An edit whose old text does not match says whether it matched zero or several times and, for zero, shows the current lines where its first distinctive line appears; `grep` accepts a single file path.

The auth task contract sets the session cookie's Secure flag from the request scheme (`secure=(request.url.scheme == "https")`), so HTTPS deployments get Secure cookies while the HTTP preview and the `postgres-api` probe (FastAPI `TestClient` at `http://testserver`) receive the cookie back. When login returns 200 but `/auth/me` rejects the login cookie, the probe reports `AUTH_SESSION_NOT_RETURNED` with whether a cookie was set and whether it was Secure (never the token), instead of `AUTH_LOGIN_FAILED`.

The verifier provisions random role accounts only in isolated PostgreSQL and checks session-backed writes, caller-chosen identity denial, logout revocation, and a malformed login identity containing NUL. The latter must return 4xx before PostgreSQL. Generated handlers commit successful writes before returning 2xx so an immediate browser read sees the durable result. The task response contract includes its current persisted assignment; the browser checks that assignment, project and task lists, filters, and dashboard counts after writes and across reload.

The same probe then checks logout. It keeps the session cookie from before logout, calls `/auth/logout`, clears the client jar, and replays `/auth/me` with the old cookie. A 200 fails the task as `AUTH_SESSION_NOT_REVOKED`, because the contract requires logout to delete the session row, and clearing the cookie is not enough. The probe also writes the OpenAPI document the imported FastAPI app generates to its private temp directory. It compares that document with `.deplai/contracts/api.openapi.json` using the gate's comparator (`openApiContractGaps`) and reports differences as `API_CONTRACT_DIVERGENCE`. The probe runs in the final API task (the auth task when session auth exists), so enum, parameter, required-field, and security drift is repaired inside that task rather than at the gate. Stored verification summaries are cut to 1,200 characters (head plus tail), so the divergence summary lists only as many differences as fit and states how many it left out. Otherwise the middle items would be silently dropped.

A task that edits files that already exist, such as the auth task editing the backend's `main.py`, never sees its expected artifact set go from incomplete to complete. That transition is what normally triggers the first check. The legacy runtime now also runs the task's checks after two material turns on an already complete artifact set without a check (`STABILITY_POLICY.unverifiedEditTurns`). A model that keeps rewriting the file therefore gets compiler and probe feedback instead of spending its token budget blind. If the API module raises while importing, the `postgres-api` probe fails with `API_IMPORT_FAILED`. Rows written by import-time code are not counted as a production write.

A nested action route such as `POST /tasks/{id}/assignment` takes its parent from the path. The contract compiler removes the foreign key that references the path resource (`task_id`) from that route's request body, while the response still returns it. A body that repeated the path ID forced generated apps to reconcile two IDs, and they answered mismatches with an off-schema 422.

The generated-source security baseline (`security-baseline.ts`) runs Bearer with `--network none`. The pinned Bearer image otherwise downloads its rule packs from GitHub on every run, and that download timed out from inside the scanner container. Connector now fetches the rule packs for `BEARER_RULES.version` once over HTTPS, verifies each against its pinned SHA-256, extracts them into `DEPLAI_BEARER_RULES_DIR` (default: the OS temp directory under `deplai-bearer-rules`), and mounts them read-only with `--disable-default-rules --external-rule-dir`. Updating the Bearer image requires updating the rule version and digests with it. If the rules cannot be fetched, the check is `unavailable` and Ready is blocked. An unavailable scanner is not sent to the repair model; only real findings (`failed`) are.

The acceptance browser waits up to ten seconds for UI that renders after a fetch: the sign-in form, the choice between signing in again and an already-restored session after reload, labeled create fields, parent selectors, row status controls, and the status filter. An app that never renders them still fails. The filter step resets through whichever option shows every status: an empty value, or a value or label starting with "all". It names a missing target status or reset option instead of timing out.

Gate repairs are bounded per failure class. Startup and OpenAPI contract repairs share at most two attempts. Browser acceptance, schema fuzzing, and security findings get up to three focused repairs, one observed finding at a time; unavailable scanners are never routed to source repair. Critic findings get one repair. The code critic treats `TODO` or `FIXME` as unfinished work only when they appear in a comment or as `TODO:`, case-sensitively. A task status value `todo` is product data, not a placeholder.

A frontend task has no task-level commands; the preview gate verifies it. Once its expected artifacts exist, the working set says so and asks for `complete_task`. If the task instead stops on non-progress, the iteration limit, the token budget, or an unanswered implementation decision with those artifacts present, the executor hands the source candidate to the gate. The candidate still has to pass the production build, browser, accessibility, and critic checks.

## DeplAI Agent Next.js builder (nextjs-v1)

`buildStack()` in `conversation-build.ts` selects the builder: `nextjs-v1` unless `DEPLAI_BUILD_STACK=legacy`. Each execution records its stack. The generated application is one fixed stack pinned in `stack/manifest.ts` (Next.js App Router, React, TypeScript, Tailwind, Prisma, PostgreSQL, Auth.js, Zod, npm). The manifest hash and the starter in `Connector/templates/nextjs-v1/` are part of every prompt bundle.

- **Spec and plan.** `v1/product-compiler.ts` turns the accepted request into a validated ProductSpec (`v1/product-spec.ts`) with entities, routes, roles, and core journeys. The analyst's model output falls back to a deterministic spec when it is invalid. `renderPrismaSchema` (`v1/prisma-schema.ts`) emits the schema, and `compileFixedStackPlan` (`v1/task-plan.ts`) produces one DAG of data, auth (when required), and application tasks with write boundaries and protected paths. `appendModification` adds a change to the spec history; it does not replace it.
- **Agent OS.** `agent-os/` assembles versioned prompt layers, the task's framework and domain skills, and bounded context into a hashed `PromptBundle`. Generated repository text (AGENTS.md, CLAUDE.md, Pi extensions or skills) is never loaded as instructions; `agent-os` tests cover the injection case.
- **Coding worker.** Each task runs in an ephemeral `deplai-coding-worker:1.0.0` container (`docker/coding-worker/Dockerfile`, override with `DEPLAI_CODING_WORKER_IMAGE`) managed by `worker/coding-worker.ts`. The container runs as user 10001 with `--cap-drop ALL`, `no-new-privileges`, a read-only root, tmpfs, pid/cpu/memory limits, and `--network none`. It gets no Docker socket and no host paths other than the task workspace, a read-only job file, and a per-execution `node_modules` volume. Its environment carries no MySQL, provider, S3, SSH, or deployment secrets. The worker has no network, so model calls go as NDJSON over stdio to the control plane. There, `CapabilityLedger` enforces the task's model (`z-ai/glm-5.3-flash`), call budget, and output ceiling before calling the AI gateway. `POST /api/build/worker/v1/chat` is the optional HTTP transport; it accepts only a short-lived capability signed with `DEPLAI_SERVICE_KEY` and scoped to that execution and task. The container is removed when the task ends; `destroyExecution` removes the volume. Inside the session, 8 read-only tool calls in a row without a file change return a `READ_BUDGET` note, and 16 stop the task as `READ_LOOP`. A live repair once spent all 30 turns reading and never edited. The worker runs the bundle baked into the image, so rebuild it with `npx tsx scripts/build-coding-worker.ts` after changing `worker/` or `workspace-tools/`.
- **Workspace tools.** `workspace-tools/` provides `project_tree`, `search_files`, `read_files` (batched, with ranges and hashes), `write_files` (atomic, stale-file detection), `apply_patch` (multi-file, with precise `INVALID_PATCH`/`STALE_FILE` codes), and `run_command` (exact allowlisted argv, no shell). Each tool event carries a file count; `v1/pipeline.ts` aggregates these into per-task `ToolStats` stored in task telemetry.
- **Revisions.** Every completed task, repair, and ready state is captured into the revision store. The store is binary-safe: a blob keeps its bytes and the Files view shows binaries as such.
- **Preview.** `v1/preview.ts` boots `deplai-nextjs-runtime:1.0.0` and PostgreSQL from a materialized revision, never from a live worktree. It runs Prisma push and seed offline with engines baked into the image, then `tsc`, `next build`, `next start`, `/api/health`, and one loopback router upstream. Preview accounts are random per preview and passed as `DEPLAI_PREVIEW_*` environment variables; they are never written into source.
- **Browser and critics.** `browser/runtime.ts` (Playwright Chromium) takes 1440x900 and 390x844 snapshots with screenshots stored as `<name>.png.b64` artifacts and layout diagnostics: overflow, off-screen, covered or small controls, clipped text, broken images, empty page. Overflow is measured against the layout viewport (`documentElement.clientWidth`), because mobile emulation zooms out to fit wide content and widens `innerWidth` with it. A GLM journey agent drives each core journey within `journeyStepBudget` actions (5 per expected step, from 20 to 30). After 3 identical actions on the same page it is told to say done, change control, or fail; after 6 the journey stops. Deterministic postconditions decide pass or fail: the claim is visible, a write succeeded for mutating journeys, no uncaught errors, and the page status is OK. A failure that comes only from the agent's own judgement (it declared `fail` or ran out of actions) is rerun once and counts only if it fails again. A failed postcondition is not rerun. Both attempts are recorded in the evaluation evidence. The visual evaluator uses `DEPLAI_VISUAL_EVALUATOR_MODEL` (default `gemini:gemini-3.5-flash-lite`) through the gateway; the product critic reviews the spec against the evidence. Coding stays on GLM and is never silently substituted.
- **Self-healing.** `v1/self-heal.ts` runs at most three epochs. Only BLOCKING and MAJOR findings trigger a repair task. Each repair captures a child revision and the preview reboots from it. The loop stops as `clean`, `budget` (three epochs used), `no-change` (a repair that did not change the revision), `repair-failed`, `infrastructure` (the preview or an evaluator could not run), or `cancelled`. Evaluations are stored per epoch in the telemetry tables.
- **Ready gate.** `v1/ready-gate.ts` requires a durable revision, a healthy preview built from exactly that revision, a rendered home page at both viewports, a completed browser evaluation, every core journey passing, and no open BLOCKING finding. Remaining MAJOR findings and an unavailable visual or product evaluator are recorded as advisories. `ready-gate.json` (`{revisionId, stop, gate}`) is written whether or not the build is ready. Axe, the security baseline, and schema fuzzing are not run by the nextjs-v1 gate.
- **Files, Download, Modify.** The Files panel renders the selected revision read-only in Monaco. Monaco is lazy-loaded client-side from `/monaco/vs`, copied from `node_modules` by `scripts/copy-monaco.ts` on predev and prebuild. For a changed file, the DiffEditor compares it with the execution's baseline (`files?base=1`). `GET .../executions/:executionId/download[?revision=]` returns a deterministic ZIP of that revision, with fixed timestamps and one top-level folder. The ZIP excludes secret paths (`.env*` except example/template/sample, keys, `.ssh`, `.aws`) and non-contract `.deplai/` artifacts, and checks ownership like the other revision reads. "Modify" (`modifyOf` on `/api/build/run`, `executeModify`) is available for the newest Ready build with a stored revision and product spec. It appends a `change` message, opens a child execution seeded from the target's head revision, runs only the modify task, and boots a new preview; the original build stays selectable.
- **Benchmark.** `benchmarks/v1-products.json` lists five products (shopping, project management, CRM, booking, inventory), each with a change request. `npx tsx --conditions=react-server scripts/benchmark-v1.ts [--product <id> | --all] [--proofs] [--modify]` runs them through the real conversation and build path. It writes `benchmark-record.json` (`v1/benchmark.ts`) and screenshots per product. The record is derived only from stored telemetry, evaluations, the gate artifact, the revision chain, and gateway usage rows. `--proofs` checks that the worker containers and volume are gone, that Files and Download are served from the revision, and that the preview can be recreated from the stored revision alone. The script exits with code 2 when `OPENROUTER_API_KEY` is missing.

Verification: `npm run test:builder-v1` (unit tests), and `npm run test:builder-v1-integration` plus `src/lib/deplai-build/worker/worker.integration.ts` (Docker required). The live integration tests prove the starter preview boots offline at both viewports; the worker sandbox (uid 10001, no capabilities, read-only root, no network or DNS, no secret-like environment, container removed on exit, cancellation); and the self-healing loop. In that loop test, a mobile-only overflow is found as MAJOR, repaired into a child revision, the preview rebuilt from that revision, and the next epoch verified clean.

Live benchmark (local, September 2026, shopping product, four full runs): every run generated a working storefront. It built from its stored revision, rendered at both viewports, and passed the Gemini visual review. When driven directly, cart and admin sign-in worked on the failed builds. No run reached Preview Ready. The failures were agent reliability, not generated code:

- The journey agent ran out of actions, gave up at an editable intermediate state, or repeated one click (18 times in one run, raising a cart to 7).
- Repair tasks read without editing: 30 read-only turns in one run, and 241 files in 16 calls in another.

The step budget, the confirmation rerun, repetition detection, and `READ_LOOP` came from that evidence. The best run completed every task and both repairs, and passed 3 of 4 core journeys. On that build, the proofs passed: the worker was destroyed, 55 files and a 96,550-byte ZIP were served from the head revision, and the preview was recreated healthy from the stored revision alone. Modify has only unit and pipeline-level coverage, because it requires a Ready build.

Known gap: GLM-5.3-flash as journey and repair agent is not yet reliable enough for the shopping benchmark to reach Preview Ready within three epochs.

Known gap: the worker and preview need a Docker engine that the Connector process can reach. A Connector running inside the production Compose stack has no Docker socket, so nextjs-v1 builds need a host-run Connector or a dedicated build host. Do not mount the Docker socket into Connector to work around this.

## How Connector calls Agentic

1. `requireAuth` + ownership (`verifyProjectOwnership` / `verifyRepositoryOwnership`)
2. Clone or resolve local path
3. `fetch(AGENTIC_URL + path, { headers: agenticHeaders() })` with `DEPLAI_SERVICE_KEY`
4. For live sockets (scan, remediate, pipeline):
   - `GET /api/scan/ws-token?project_id=…` mints a short-lived HMAC token (`WS_TOKEN_SECRET`, 5 min TTL)
   - Browser resolves a WebSocket **base** via `resolveBrowserAgenticWsBase()` in `src/lib/agentic-websocket.ts`
   - Production (public hostname): same-origin `wss://<APP_DOMAIN>/agentic` — never trust a container-internal origin from `/api/pipeline/ws-config`
   - Local (no Caddy): direct Agentic port, e.g. `ws://localhost:8000` → `ws://localhost:8000/ws/scan/{project_id}?token=…`
   - Production path through Caddy: `wss://<APP_DOMAIN>/agentic/ws/scan/{project_id}?token=…` (Caddy strips `/agentic` before proxying to FastAPI `/ws/scan/{project_id}`)
   - Fallback: `GET /api/pipeline/ws-config` returns `{ ws_base }` when mixed-content or host-mismatch blocks the env default
   - Ops diagnostic: `GET /api/scan/ws-health` probes the Docker-network upgrade and echoes the resolved public URL

Do not call Agentic from client components with the service key.

## GitHub

- Listing/clone: installation token (read)
- Remediation PR: `githubService.getInstallationTokenForRemediation(installationId)` with `contents: write`, `pull_requests: write`
- Clones: `Connector/tmp/repos/<owner>/<repo>` (volume `github_repos` in Compose)
- ZIP: `Connector/tmp/local-projects/<user-id>/<project-id>`

## Key libraries

| Area | Code |
| --- | --- |
| Session | `src/lib/session.ts`, `src/lib/auth.ts` |
| GitHub | `src/lib/github.ts` |
| Agentic client | `src/lib/agentic.ts` |
| Agentic WebSocket URLs | `src/lib/agentic-websocket.ts` (`buildAgenticWebSocketUrl`, `resolveBrowserAgenticWsBase`) |
| AI gateway | `src/lib/ai-platform/` |
| Credits | `src/lib/billing/credits.ts`, `credits-policy.ts` |
| Sessions | `src/lib/sessions/` |
| Docs embed | `src/features/docs/`, `scripts/embed-guide-docs.cjs` |

Related: [API reference](../api-reference.md) · [Data model](data-model.md)
