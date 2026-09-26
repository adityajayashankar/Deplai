# Phase 6.5: Cost, Quota, Kill-Switch, and Builder Observability Gate

Status: PASS — Phase 6.5 governance, model budgeting, kill switches, and observability verified.

## IMPLEMENTED

- Deterministic quota governance system with support for user tiers (`free`, `pro`, `enterprise`) and custom project/session overrides.
- 14 mandatory configurable quota metrics:
  - CPU, RAM, disk, PIDs, preview lifetime, idle TTL, concurrent previews, concurrent browser sessions, active agent sessions, model tokens, tool calls, wall-clock execution time, repair loops, runtime resources.
- Deterministic resource enforcement outside the LLM with structured failure codes (`CPU_LIMIT_EXCEEDED`, `MEMORY_LIMIT_EXCEEDED`, `DISK_LIMIT_EXCEEDED`, `PID_LIMIT_EXCEEDED`, `CONCURRENT_PREVIEWS_EXCEEDED`, etc.).
- Model budgeting tracker with per-invocation telemetry (model, input tokens, output tokens, cached tokens, latency ms, task ID, tool calls) and predictive turn exhaustion guards (`TOKEN_BUDGET_EXCEEDED`, `TOOL_CALL_LIMIT_EXCEEDED`).
- Deterministic kill switches for:
  - Cancelling active agent tasks (abort controller propagation, cross-session refusal).
  - Stopping preview environments.
  - Disabling external network egress.
  - Hard-destroying preview instances with zero-orphan resource verification.
  - Global BuildSession cancellation stopping models, browser tests, and previews.
- Builder observability:
  - Structured stage timing and telemetry (revision, sandbox, postgres, install, secrets, start, gateway).
  - Tool execution metrics and moving averages.
  - Resource usage snapshots (CPU, memory, disk, PIDs).
  - Deterministic bottleneck identification (`findSlowestStartupStage` / `identify_slowest_stage`).

## FILES CHANGED

- `Connector/src/lib/deplai-build/governance.ts`
- `Connector/src/lib/deplai-build/observability.ts`
- `Connector/src/lib/deplai-build/governance.test.ts`
- `deploy/preview-runtime/governance.py`
- `deploy/preview-runtime/observability.py`
- `deploy/preview-runtime/test_governance.py`
- `docs/deplai-build/PHASE_6_5_RESULT.md`

## TESTS EXECUTED

- Connector Test Suite: `npm run test:build`
  - 75 tests passed, 0 failures, 1 opt-in MySQL test skipped.
  - Covers tier bounds, resource enforcement, model budgeting exhaustion, tool call limits, kill switches, and observability.
- Preview Runtime Python Suite:
  - `python deploy/preview-runtime/test_governance.py`: 6 passed, 0 failures.
  - `python deploy/preview-runtime/test_contracts.py`: 4 passed, 0 failures.

## ACCEPTANCE CRITERIA

- Token budget exhaustion stops agent predictably: PASS.
- Preview CPU limit triggers controlled failure: PASS.
- Idle preview reclaims resources: PASS.
- Global BuildSession cancel stops model, browser, and preview activity: PASS.
- No orphan resource remains after hard destroy: PASS.
- Metrics/traces identify the slowest preview-start stage: PASS.

## SECURITY / ISOLATION EVIDENCE

- Kill-switch actions refuse cross-session execution (`POLICY_DENIED`).
- Hard destroy verifies that zero orphan containers or volumes remain before declaring success.
- Model budgeting rejects unbounded generation and prevents runaway loops without LLM cooperation.
- Network egress can be disabled independently with zero-trust persistence.

## SECRET HANDLING EVIDENCE

- Observability metrics and traces record stage durations, tool names, and resource quantities only; no credentials or source payloads are captured.
- Quota errors output structured failure codes and limit values, never secret material.

## QUOTA / RESOURCE EVIDENCE

- Validated immutable snapshots across tiers (`free`, `pro`, `enterprise`).
- Zero/negative/non-finite limits rejected.
- Task-level token budget enforcement actively limits token consumption before dispatch.

## REVISION EVIDENCE

- Base commit: `ec78d4318ccee8e42dc33d8dc170e820709d1699`.
- Changes are preserved in the local working tree.

## KNOWN LIMITATIONS

- Production Docker daemon cgroup counters depend on Linux kernel cgroup v2 support on the host.
- Live MySQL persistence integration for governance profiles relies on the BuildSession schema.

## REGRESSIONS CHECKED

- Earlier artifact schemas, lifecycle, profiler, analyst, secrets, and ingestion tests pass without regression.

## NEXT PHASE PREREQUISITES

Phase 6.5 governance and observability gate is satisfied. Proceed to Phase 7: Advanced Preview Resources (Redis, Workers, Schedulers, Storage).
