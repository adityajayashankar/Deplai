# Phase 11: Skills, context, compaction, and handoffs

Status: PASS for local contract tests.

## Implemented

- On-demand skills for nextjs, react, fastapi, postgres, mongodb, redis, bullmq, celery, kafka, docker, playwright, accessibility, api-design, and auth-rbac.
- Each skill has purpose, when to use, when not to use, architecture patterns, implementation rules, anti-patterns, common failures, verification commands, and references.
- `selectContext()` keeps task-linked project intelligence and omits unrelated file bodies.
- Compaction preserves objective, architectural decisions, user constraints, files changed, tests, unresolved errors, revision, runtime status, and next step.
- `AgentHandoff` resumes a fresh session. The handoff cannot widen read or write paths.

## Acceptance

A multi-step task read a bulky file, compacted before the next model call, forked without that transcript, and a new runtime finished the task from the handoff. The focused context test excluded an unrelated file body. Loading the kafka skill did not load the react skill.

## Not proven

Live GLM-5.3 continuation quality and long-running provider sessions.
