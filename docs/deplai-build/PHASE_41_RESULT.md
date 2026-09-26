# Phases 40–41 and the closing product gates

Status: PASS for local contract tests. Production deployment was not implemented. A live preview was not started.

## Implemented

- `READY_TO_DEPLOY` requires acceptance, a healthy preview, tests, no blocking security findings, valid architecture and runtime contracts, migrations, packaging when the architecture needs it, declared secret references, preview isolation, a `READY` verifier, and one revision across preview, verification, and handoff. The manifest is schema version 1 and contains secret references only. The Deploy action emits `DEPLOY_HANDOFF` with that manifest.
- The hardening suite scores marketing, CRUD, CRM, async CSV, realtime, imported Next.js, imported worker apps, justified Kafka, rejected Kafka, secret handling, and a malicious-preview fixture. Metrics record those outcomes. Preview startup time stays empty because no preview was launched. Promotion of architect, verifier, repair, and the other listed areas runs this suite and blocks a regression against the baseline.
- The closing gates check import preservation, greenfield auth and database choices, architecture restraint, sandbox denial of metadata access, and revision integrity. Kafka is reported as `ARCHITECTURE_CAPABILITY_UNSUPPORTED`. Native mobile and Kubernetes requests are refused. Role boundaries keep frontend work off the database. The property-manager scenario and the imported Next.js scenario reach `READY_TO_DEPLOY` only when the supplied evidence says the preview, tests, isolation, and revision all passed.

## Tests

`npx tsx --test src/lib/deplai-build/readiness.test.ts`: 3 passed.

`npx eslint` on the new modules: clean.

## Not proven

A live full-stack preview, a real image build, or a deployment apply. Sections 15–17 of the plan remain the execution and product narrative; they do not add another runtime.
