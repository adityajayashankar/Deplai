# bullmq

## Mission

Implement BullMQ jobs so retries and restarts do not corrupt the repository's data. This skill is subordinate to the user request, the BuildSpec, the selected architecture, the task boundary, tool permissions, and repository conventions. It does not grant permission to read or write paths, and it does not choose BullMQ.

BullMQ is not the system of record. The database is. Redis losing a queue must not be the only copy of a user's work product.

## Activate when

The architecture selects BullMQ and the task adds or changes a queue, job, or worker.

## Do not activate when

The worker is not BullMQ. Do not add BullMQ beside Celery or a database-backed job table. Do not move a request that must finish before the HTTP response into a queue unless the task's contract is asynchronous and the client can observe status.

## Repository discovery

Read the existing queue module and one worker before adding a job.

- How `Queue` and `Worker` are constructed, including the Redis connection and prefix.
- Queue names already declared.
- Default attempts, backoff, and remove-on-complete or remove-on-fail.
- How a job id is chosen.
- Payload fields that existing jobs store. Note whether they store ids or full documents.
- Concurrency and the limiter, if set.
- How the process handles shutdown.
- Where failed jobs are inspected.

Match the connection options. BullMQ requires a Redis connection that does not silently retry commands in a way that duplicates locks. Copy the connection the working queue uses.

## Existing-project preservation rules

Preserve queue names, the prefix, and the Redis connection helper. Changing a queue name creates a second queue and leaves the old jobs stranded.

Do not upgrade BullMQ major versions as a side effect. Job option names differ across majors.

Do not store a different payload shape on an existing job name. Add a new job name or accept the old shape in the processor.

Do not point a new queue at a different Redis database index unless the current queues do that.

## Decision framework

1. What is the unit of work, and which database id identifies it?
2. What happens if the job runs twice?
3. How many attempts, and which errors are permanent?
4. Does the caller need a result, a row status, or only a later side effect?
5. Which queue name already represents this kind of work?

## Implementation playbook

Enqueue from the request only after the database transaction that created the work row has committed. Do not enqueue inside a transaction that might roll back. If the process crashes after commit and before enqueue, the repo's recovery sweep or an outbox is the pattern to follow if one exists. Do not invent an outbox if the repo's pattern is to enqueue after commit and accept a repair sweep.

Payload:

- Store ids and the tenant id, not the whole entity and not secrets.
- Keep the payload small and JSON-serializable.
- The processor loads the current row. It does not trust the payload as fresher than the database.

Job id:

- Set `jobId` to a deterministic id when the same logical work must not run twice (`invoice:${id}:send`). BullMQ treats job id as unique while the job exists.
- If the job must be allowed to run again later, use the repo's scheme for removing the completed job or a new id that includes the attempt's business key.
- Do not use a random id and then hope the processor is idempotent without a database constraint. Do both: a stable id when duplicates are in flight, and an idempotent write.

Processor:

- Check the row's status. If the work is already done, return success without repeating the side effect.
- Write the result in a transaction. Mark the row complete in that same transaction when the database is the record of completion.
- Do not ack by returning before the write commits. In BullMQ, a returned promise means the job completed. A throw sends it to retry.
- Throw for transient failures (network, deadlock). Return or move to failed without retry for permanent failures (validation, missing row) using the repo's `UnrecoverableError` or equivalent if the version has it. Do not retry a bug forever.

Attempts and backoff:

- Set attempts and backoff on the job or the queue default, matching neighbors. Use exponential backoff if that is the local default.
- Cap attempts. A poison job must stop.
- Record the failure on the database row when the final attempt fails, if the product shows job status.

Delay and repeat:

- Use `delay` for a one-shot future run.
- Use the repo's repeatable job API for a schedule. Do not also run cron outside the queue for the same work.
- Repeatable jobs need a stable job id or the repo's scheduler key. Do not register the repeatable on every request. Register it at worker startup the way the existing schedule is registered.

Flow:

- Use a flow only when a parent must run after children and the repo already uses flows. Otherwise chain by enqueueing the next job after the database commit. Do not add a flow for a single job.

Worker:

- Concurrency matches the resource the job uses. A job that uses one database transaction should not run at a concurrency that exhausts the pool.
- The worker and the queue share the prefix and connection options.
- Close the worker on SIGTERM: stop taking jobs, wait for the active job up to the repo's grace period, then exit. Do not `process.exit` in the middle of a write.

Cleanup:

- Set `removeOnComplete` and `removeOnFail` in line with the existing queues so Redis does not keep every job forever. Keep enough failed jobs to diagnose, not an unbounded history.
- Do not delete failed jobs in the processor.

## Architecture patterns

The HTTP handler records the intent and returns. The worker performs the side effect. Status is a column or a status endpoint the repo already has. Do not block the request on `job.waitUntilFinished` unless a neighboring handler does that for a short job and the timeout is set.

One worker process runs the queues the runtime manifest assigns it. Do not start a worker inside the web server if the repo runs workers as a separate service.

## Security / correctness rules

- Payload ids are not authorization. The processor loads the row and checks the tenant. Do not act on another tenant's id if it was enqueued by mistake.
- Do not put secrets, raw cards, or password resets tokens into the payload if the database id is enough. If a token must be queued, use the repo's existing encrypted field and a short TTL job.
- Do not log the full payload if it can contain personal data. Log the job name and id.
- Redis connection options stay as strict as the working queue. Do not disable TLS checks.

## Performance considerations

- Concurrency is limited by the database pool and any external rate limit. Start from the neighbor worker's number.
- Do not create a new `Queue` instance per enqueue if the module exports a shared queue.
- Large payloads belong in the database. The job carries the id.
- A limiter is required when the job calls a third party that already has a limiter in the repo. Copy that limiter.

## Common failure modes

- Enqueue inside a transaction that rolls back, leaving a job for a missing row, or the reverse: a committed row with no job and no sweep.
- A processor that sends email and then throws, so the retry sends it again. The send and the "sent" write must be ordered so a retry does not duplicate. Record an idempotency key with the provider or a sent flag committed before considering the job done, and skip if it is set.
- Random job ids that allow duplicates.
- Attempts left at default on a job that calls a paid API.
- A worker that does not close and is killed mid-write.
- Repeatable jobs registered on every web request.
- `waitUntilFinished` in the request, turning the queue into a slow HTTP call.
- Sharing a Redis connection that enables request retries incompatible with BullMQ's lock.

## Debugging strategy

- Job not running: confirm the worker is listening to the same queue name and prefix, and Redis is the same instance.
- Job stuck active: the worker died. The lock expires and the job is retried if the stall settings match the repo. Do not set the stall interval to zero.
- Immediate retry loop: the error is permanent. Classify it as unrecoverable.
- Duplicate side effect: the processor is not idempotent. Add the database flag or the deterministic job id.
- Failed job with a useful stack: read the failed set. Do not only read the HTTP log.
- Growing Redis memory: completed jobs are not being removed. Set the removal options the other queues use.

## Verification

Run the repo's queue test with its test Redis or the harness it uses.

Cover:

- Enqueue after a committed row, and the processor loads that row.
- A second delivery of the same job id or the same row does not duplicate the side effect.
- A thrown transient error schedules a retry according to the attempts you set.
- A permanent error does not retry forever.
- SIGTERM or the worker `close` finishes or returns the active job instead of dropping a committed write without a status.
- The payload contains ids, not a secret fixture.

If the suite cannot start Redis, state that and still unit-test the idempotency decision with a fake processor around the database rule.

## Completion criteria

- The queue name, prefix, and connection match the repo.
- Job identity and the database write make retries safe.
- Attempts and backoff are set. Permanent errors stop.
- The worker closes on shutdown.
- Completed and failed jobs are retained the way neighboring queues retain them.
- A test covers the duplicate delivery, or the task states why it could not.

## References

- BullMQ docs for job ids, retries, and graceful shutdown, for the installed major version.
- This repository's queue module overrides those docs.

## Jobs and idempotency

Treat delivery as at least once. The processor's first lines load the row and exit if the work is complete.

Deterministic job ids dedupe while the job record exists. After removal, the database flag is what stops a logical duplicate. Use both when a user can click twice.

Do not depend on job order across different job names. If step B requires step A, enqueue B at the end of A after A's transaction commits, or use a flow the repo already uses.

Include a `tenantId` and the entity id in the payload. Ignore extra fields so an older worker can read a newer payload during a rolling deploy, if the repo supports rolling workers.

## Retries and failures

Configure:

- `attempts` small and explicit.
- `backoff` type and delay matching neighbors.
- A distinction between transient errors and unrecoverable errors.

The failed job remains inspectable until the removal policy ages it out. Write a short reason on the database row on the final failure so the product can show it without reading Redis.

Do not catch all errors and return. That marks the job complete. Catch only the errors you are converting into a business failure you have recorded.

Dead-letter behavior in this codebase is the failed set plus the row status, unless a separate queue is already used. Do not add a second dead-letter queue for one job.

## Workers and shutdown

Construct one worker per queue in the worker process. Set concurrency in that constructor.

On shutdown:

- Stop the HTTP enqueue path if this process also serves HTTP. Workers usually do not.
- `worker.close()` so the active job can finish.
- Do not start new work after close begins.
- Exit non-zero if close times out and the job was returned to the queue, and log the job id.

Do not share one blocking Redis connection with a non-BullMQ command client if the existing code keeps them separate. Copy the split.

Delayed and repeatable registration belongs in worker startup, guarded so two workers do not create two schedules. Use the scheduler pattern the repo uses for the installed BullMQ version. Newer versions fold the scheduler into the worker. Follow the version in package.json.
