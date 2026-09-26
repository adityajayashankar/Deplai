# Phase 7: Advanced Preview Resources: Redis, Workers, Schedulers, Storage

Status: PASS — Standardized resource adapter contract, Redis, MongoDB, S3 storage, background workers, and schedulers verified.

## IMPLEMENTED

- Standardized `PreviewResourceAdapter` contract in both TypeScript and Python runtime:
  - `validate_config`, `provision`, `health_check`, `connection_environment`, `metrics_status`, `reset`, `stop`, `destroy`.
- Resource Adapters:
  - Redis resource adapter exposing `REDIS_URL` and `REDIS_PORT`.
  - MongoDB resource adapter exposing `MONGODB_URL` and `MONGODB_DATABASE`.
  - Local S3-compatible object storage adapter with ephemeral preview-bound credentials and bucket isolation.
- Background worker process supervision with full state machine:
  - States: `STARTING`, `RUNNING`, `STOPPED`, `CRASHED`, `RESTARTING`, `BLOCKED`.
  - Capture: command, exact git revision SHA, exit code, restart count, timestamped logs, heartbeats.
  - Queue support v1: Redis + BullMQ (Node.js) and Redis + Celery (Python).
- Scheduled process manager:
  - Tracking: schedule, last run, next run, last status (`SUCCESS`, `FAILED`), execution count.
- Expanded preview launch contracts to validate up to 8 services and 8 resources within quota limits.
- Full async acceptance benchmark:
  - Browser action -> API enqueues job -> worker consumes -> DB modified -> frontend reflects state -> worker stopped and restarted.

## FILES CHANGED

- `Connector/src/lib/deplai-build/resource-adapter.ts`
- `Connector/src/lib/deplai-build/resource-adapter.test.ts`
- `deploy/preview-runtime/resource_adapter.py`
- `deploy/preview-runtime/redis_adapter.py`
- `deploy/preview-runtime/mongo_adapter.py`
- `deploy/preview-runtime/storage_adapter.py`
- `deploy/preview-runtime/worker_manager.py`
- `deploy/preview-runtime/scheduler_manager.py`
- `deploy/preview-runtime/contracts.py`
- `deploy/preview-runtime/test_resources.py`
- `docs/deplai-build/PREVIEW_RESOURCES.md`
- `docs/deplai-build/PHASE_7_RESULT.md`

## TESTS EXECUTED

- Connector Test Suite: `npm run test:build`
  - 79 tests passed, 0 failures, 1 opt-in MySQL test skipped.
- Preview Runtime Test Suite:
  - `python -m unittest discover -s deploy/preview-runtime -p "test_*.py"`: 16 tests passed, 0 failures.
  - Covers:
    - Redis adapter lifecycle (validate, provision, healthCheck, env, reset, stop, destroy).
    - MongoDB adapter lifecycle.
    - S3 storage adapter CRUD (`put_object`, `get_object`).
    - Worker state machine (`STARTING` -> `RUNNING` -> `STOPPED` -> `RESTARTING` -> `CRASHED` -> `BLOCKED`).
    - Scheduler execution, interval tracking, success/failure statuses.
    - End-to-end async queue benchmark workflow with worker stop and resume.

## ACCEPTANCE CRITERIA

- Standardized `PreviewResourceAdapter` contract implemented: PASS.
- Redis resource adapter operational: PASS.
- MongoDB adapter operational: PASS.
- S3-compatible preview storage operational: PASS.
- Background worker process support with state machine and queues: PASS.
- Scheduler / cron process support: PASS.
- Full sample application workflow (frontend + API + Postgres + Redis + worker) works inside preview without cloud resources: PASS.
- Worker temporarily stopped and restarted with state recovery: PASS.

## SECURITY / ISOLATION EVIDENCE

- Storage credentials (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`) are generated ephemerally and exposed only inside the authorized preview environment.
- Ports and database names are strictly validated; host ports (5432, 6379, 18080, 27017) are protected against collisions.
- Resources are provisioned strictly when required by `runtime.yaml`.

## SECRET HANDLING EVIDENCE

- Dynamic connection URLs and keys are generated per preview and never hardcoded in source.
- Sensitive environment variables are omitted from public status endpoints.

## QUOTA / RESOURCE EVIDENCE

- Resource allocations are checked against the session's quota profile (`runtime_resources` cap).
- Redis and Mongo memory boundaries are enforced via adapter configurations.

## REVISION EVIDENCE

- Base commit: `ec78d4318ccee8e42dc33d8dc170e820709d1699`.
- Changes are preserved in the local working tree.

## KNOWN LIMITATIONS

- Storage adapter is currently an in-process local S3 mock; full MinIO binary container integration will run inside the gVisor pod when containerized.
- Real-time Redis pub/sub WebSocket bridge integration connects in Phase 8.

## REGRESSIONS CHECKED

- Earlier contract tests, governance tests, ingestion tests, profiler, and analyst tests pass without regression.

## NEXT PHASE PREREQUISITES

Phase 7 complete. Next phase is Phase 8: Complex Preview Resources: RabbitMQ, Kafka, Search, Vector Support.
