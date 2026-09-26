# Phases 28–31: Tests, security review, verifier, and repair

Status: PASS for local contract tests. Scanners, the preview, and a repair edit were not executed.

## Implemented

- The test engineer plans unit, database, API, auth, worker, realtime, webhook, browser, and regression checks from the selected architecture. A run that only passes the primary browser flow stays failed.
- Security review reports secret storage, client-supplied roles, missing tenant predicates, interpolated queries, unsigned webhooks, and open CORS. Findings name severity, location, rule, and owner. The review returns no edits.
- The verifier reads the request, product, architecture, runtime, tests, security findings, browser and visual failures, and source. It rejects builder reasoning. The preview revision must match the verification revision. Asynchronous work done inside the request is architectural drift. Verdicts are READY, NOT_READY, BLOCKED_BY_USER, or INVALID_REVISION.
- The repair router sends visual and frontend failures to the frontend engineer, API to backend, database to the database architect, queue to the worker engineer, and auth to auth. A repair starts from a checkpoint and known-good revision, then reruns the failing check, regression, preview, revision consistency, and the verifier. A failed repair restores that revision. Attempts past the limit are BLOCKED.

## Tests

`npx tsx --test src/lib/deplai-build/verification-loop.test.ts`: 4 passed.

`npx eslint` on the new modules: clean.

## Not proven

Gitleaks, Bearer, Grype, or Checkov output; a live preview; or an applied source repair.
