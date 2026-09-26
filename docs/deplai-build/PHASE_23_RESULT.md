# Phases 20–23: Database, API and auth, subsystems, and integration playbooks

Status: PASS for local contract tests. These specialists were not executed inside a live preview.

## Implemented

- The database architect follows the approved database technology. PostgreSQL and MongoDB stay on their own migration statements. Imported tables receive additive changes. A destructive reset is refused, and generated statements do not drop or truncate data. Tenant products get an `organization_id` boundary. The schema is `.deplai/database/schema.yaml`, with a runtime migration command.
- The backend engineer writes the API contract before handlers. Routes include health, list pagination, and create calls. Organization checks and the session cookie live in server code. A missing table returns `SCHEMA_CHANGE_REQUEST` and does not write database files.
- Queue, worker, realtime, storage, search, and AI files are added only when that component is selected. BullMQ jobs, RabbitMQ exchanges, and Kafka topics stay distinct. Storage uses the preview endpoint and does not put a credential in the frontend file. Search stays out unless selected. A model API does not become a multi-agent framework. `runtime.yaml` is validated after the added worker or resource.
- Verified playbooks cover Stripe, Razorpay, Supabase, Neon, Resend, S3-compatible storage, Google OAuth, and GitHub OAuth. Each one records version `1.0.0`, server and webhook checks, and a `secret://integration/...` reference. The secrets schema stores that reference and no secret value.

## Tests

`npx tsx --test src/lib/deplai-build/platform-build.test.ts`: 4 passed.

`npx eslint` on the new modules: clean.

## Not proven

A preview Postgres or Mongo migration, a browser call through the generated API, a running worker or websocket, or a live payment or email webhook.
