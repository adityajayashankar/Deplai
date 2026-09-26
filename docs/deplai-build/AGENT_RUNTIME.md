# Build agent runtime (Phases 10 and 11)

The coding harness lives in `Connector/src/lib/deplai-build/agent-runtime.ts`.
Product code depends on `AgentRuntime`: `createSession`, `executeTask`, `steer`,
`followUp`, `cancel`, `subscribe`, `compact`, `fork`, `destroy`, and `handoff`.

`createStubAgentRuntime()` exercises that contract without a model provider.
`createPiAgentRuntime()` is the executable adapter. It follows the Pi session
operations from the Build plan (prompt, steer, follow-up, subscribe, compact,
fork, abort). It does not import the Pi coding-agent package. That package's
built-in filesystem tools and credential store would bypass Deplai path policy
and the Connector AI gateway.

## Model

GLM-5.3 is required. `createGatewayAgentModel()` calls the injected Connector
gateway, rejects fallback or model substitution, retries one transient timeout
or provider outage, and reports cancellation separately. Tests use a scripted
model. They do not prove a live GLM-5.3 provider call, catalog pricing, or
paid settlement.

`complete_task` is always offered by the runtime. It does not
read or write the repository. It only proposes completion. The runtime accepts
it when the summary and verification evidence are present, expected artifact
files exist, and no recorded verification failure is still open. A rejection
is returned as a tool result and the task continues. A prose reply, including
one with no tool calls, does not finish the task.

`finish_reason=length` is a truncated turn. The runtime records it, keeps the
partial text, and asks the model to continue. That turn cannot complete the
task. `content_filter` and provider errors fail the task. Recoverable tool
problems, such as a missing file, stay tool results (`PATH_NOT_FOUND` and the
other bounded codes) and do not become `MODEL_ERROR`.

One iteration is one model turn. Tool calls inside the turn count against the
tool budget only. Iteration, timeout, and tool budgets are chosen from the
task class: analysis, small, medium, large, or repair. The whole-task token
budget stays 200,000 input plus output tokens. The per-call output budget is
`min(task request, DEPLAI_MODEL_MAX_OUTPUT_TOKENS, provider max completion)`.
The default internal ceiling is 32,768. A missing provider maximum uses 16,384
and is labeled `fallback`. 4,096 remains only when a caller omits `maxTokens`.

## Permissions

The tool layer, not the prompt, decides access. Approved tools are `read`,
`grep`, `find`, `list`, `edit`, `write`, `git_diff`, `shell`, and
`runtime_status`. Anything else is denied. Shell accepts only `node --test`
inside the worktree. Writes must match a manifest write prefix. Secret-bearing
paths (`.env`, key files, `secrets/`, `.ssh`, `.aws`) are denied even when a
prefix would otherwise include them. Denials return `DENIED_BY_POLICY` and do
not stop a later allowed edit in the same task.

## Context, skills, compaction, handoff

Skills are markdown guides under `src/lib/deplai-build/skills/`. A task loads
only the skill ids on its manifest. `selectContext()` sends task-linked
architecture, symbols, and at most three small focused files. Compaction keeps
the objective, decisions, constraints, files changed, tests, unresolved errors,
revision, runtime status, and next step, then drops the raw transcript.
`resumeFromHandoff()` starts a new session from that artifact and cannot widen
read or write paths.

There is no browser route that executes this harness. The Build workspace still
does not treat typed instructions as completed work.
