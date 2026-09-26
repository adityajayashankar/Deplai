# Phase 10: Agent runtime and deny-by-default tool permissions

Status: PASS for the local contract tests. Live GLM-5.3 was not called.

## Implemented

- `AgentRuntime` with create, execute, steer, follow-up, cancel, subscribe, compact, fork, and destroy.
- `createStubAgentRuntime()` for interface tests and `createPiAgentRuntime()` for the executable loop.
- GLM-5.3 gateway model adapter with timeout, one retry, cancellation, usage records, and no fallback.
- Worktree tools and an outside-the-model policy gate. Risks are READ, WRITE, DESTRUCTIVE, EXTERNAL, and SECRET_RELATED.
- Product events: AGENT_STARTED, MESSAGE_DELTA, TOOL_STARTED, TOOL_COMPLETED, FILE_CHANGED, AGENT_COMPLETED, AGENT_FAILED, AGENT_CANCELLED.

## Acceptance

- Health-route task inspected, edited, ran `node --test`, and produced a diff: PASS.
- Frontend-scoped agent received `DENIED_BY_POLICY` for `db/schema.sql` and still wrote the frontend file: PASS.
- Raw `.env` read and a non-allowlisted shell command were denied without revealing the secret: PASS.
- Stub runtime completes the same session contract without a provider: PASS.

## Not proven

Live provider availability, streaming from the gateway socket, production sandbox execution, and a browser chat surface. The Pi npm package is intentionally not installed; its tools would skip this policy gate.
