# Preview Resources Architecture (Phase 7)

## 1. Overview

Phase 7 expands Deplai Build's full-stack preview runtime to support common asynchronous, distributed, and storage architectures without making these resources default or mandatory.

Resources and background services are provisioned **only** when declared in `runtime.yaml`.

## 2. Standardized `PreviewResourceAdapter` Contract

Every preview resource conforms to a uniform lifecycle interface:

| Method | Role |
| --- | --- |
| `validate_config(config)` | Validates port ranges, names, and parameters before launch. |
| `provision(context)` | Allocates isolated sandbox resource/database/directory. |
| `health_check(context)` | Deterministic probe verifying responsiveness. |
| `connection_environment(context)` | Exposes connection variables only inside authorized preview scope. |
| `metrics_status(context)` | Reports memory, key count, object count, and status. |
| `reset(context)` | Flushes data / clears state between test runs. |
| `stop(context)` | Gracefully terminates the resource process. |
| `destroy(context)` | Hard destroys all temporary mounts and verifies zero resource leaks. |

## 3. Supported Resources

### 3.1 Redis (`redis`)
- Ephemeral in-memory store for caching and queue backings.
- Health check: ping.
- Environment injection: `REDIS_URL`, `REDIS_HOST`, `REDIS_PORT`.

### 3.2 MongoDB (`mongodb`)
- Document store for applications declaring Mongo dependencies.
- Health check: connection probe.
- Environment injection: `MONGODB_URL`, `MONGODB_DATABASE`.

### 3.3 S3-Compatible Object Storage (`s3`)
- Local storage provider for file uploads, avatars, assets.
- Ephemeral credentials generated per preview session.
- Environment injection: `S3_ENDPOINT_URL`, `AWS_ENDPOINT_URL_S3`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `S3_BUCKET`, `AWS_REGION`.

## 4. Background Workers & Queues

### 4.1 Worker State Machine
Workers transition through strict observable states:
```text
[STARTING] -> [RUNNING] <-> [RESTARTING]
                  |
         +--------+--------+
         v                 v
     [STOPPED]         [CRASHED]
         |                 |
         +--------+--------+
                  v
              [BLOCKED]
```

Each worker captures:
- Exact command and source revision SHA
- Exit code and restart count
- Redacted timestamped logs
- Periodic heartbeats

### 4.2 Queue Support V1
Supported queue frameworks:
- **BullMQ**: Redis + Node.js
- **Celery**: Redis + Python

## 5. Schedulers / Cron

Scheduled jobs run without requiring production crontab or cloud event rules.
The runtime tracks:
- `schedule`: Cron expression or interval
- `last_run` / `next_run`
- `last_status`: `PENDING`, `SUCCESS`, `FAILED`
- `run_count`
