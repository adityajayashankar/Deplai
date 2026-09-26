# Phases 36–39: Benchmarks, packaging, and Git export

Status: PASS for local contract tests. The reporting workflow was simulated from the architect's decisions. A live preview, an image build, and a GitHub push were not run.

## Implemented

- The reporting benchmark asks the architect for a platform that uploads large CSV files and generates reports asynchronously. The resulting architecture selects a frontend, API, database, S3-compatible storage, BullMQ, and a worker. The simulated flow stores the file, enqueues one job, persists progress, and downloads the artifact. Invalid CSV, worker restart, retry, duplicate submission, a missing file, queue recovery, and preview reset each produce their own status.
- The import benchmark profiles a Next.js application with Postgres, Redis, a worker, Docker, and tests. Organization RBAC stays on that framework, adds no dependencies, and keeps the existing tests passing. The verifier accepts the result only when the preview revision matches the imported revision. An upstream change is `INVALID_REVISION`.
- Packaging writes a Dockerfile per service, Compose, `.env.example`, and `.dockerignore`. Images use a non-root user and a health check, and they do not contain secret values. Iterative preview stays on the dev server.
- Git export plans a push of the verified branch. An imported repository uses a feature branch, refuses a push to the default branch, and refuses a force push. Upstream divergence is returned for review. Secret values cannot enter the export.

## Tests

`npx tsx --test src/lib/deplai-build/release-gate.test.ts`: 4 passed.

`npx eslint` on the new modules: clean.

## Not proven

A live preview of the CSV workflow, `docker build`, or a push to GitHub.
