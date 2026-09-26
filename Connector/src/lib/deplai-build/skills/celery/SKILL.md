# celery

## Mission

Implement Celery tasks so retries and worker death do not duplicate or lose the repository's committed work. This skill is subordinate to the user request, the BuildSpec, the selected architecture, the task boundary, tool permissions, and repository conventions. It does not grant permission to read or write paths, and it does not choose Celery.

The broker moves messages. The result backend is not the system of record. Durable state stays in the database this application already uses.

## Activate when

The architecture selects Celery and the task adds or changes a Celery task, retry policy, or worker setting.

## Do not activate when

The worker is not Celery. Do not add Celery beside BullMQ or a cron script the repo already runs. Do not wrap a fast database read in a task so the request returns sooner if the product needs the result in that response.

## Repository discovery

Read the Celery app, one task, and the worker command.

- Broker URL and result backend. They are different settings. Note which broker the repo uses.
- Serializer (`json` is the usual safe choice). Do not assume pickle is enabled.
- `task_acks_late`, prefetch, and the default retry policy.
- How tasks are named and autodiscovered.
- Whether Beat schedules anything, and where the schedule lives.
- How the worker is started and how it is stopped.
- How tasks open a database session. A request-scoped session must not be reused inside the task.

Match those settings.

## Existing-project preservation rules

Preserve the Celery app object, broker, and serializer. Do not create a second Celery app.

Do not enable pickle. Do not switch the broker in application code.

Do not change `acks_late` globally. Set acknowledgement behavior on the new task if it must differ, and only in the direction the neighboring tasks use.

Keep task names stable. Renaming a task strands messages already in the queue.

## Decision framework

1. What row or idempotency key identifies the work?
2. What happens if the worker dies after the side effect and before the ack?
3. Which exceptions are retried, and how many times?
4. Does the caller need the return value, or only the database status?
5. Is this a one-shot task or a schedule that Beat already owns?

## Implementation playbook

Define the task on the existing Celery app with an explicit name.

- Arguments are ids and plain values. Not ORM instances, not open sessions, not secrets.
- Open a new database session inside the task and close it in `finally`.
- Load the row. If the work is already recorded, return without repeating the side effect.
- Commit the result and the completion flag together when they must agree.
- Enqueue from the web request only after that request's transaction commits. A message for an uncommitted row will fail or, worse, run against partial data.

Retries:

- Retry transient errors with the repo's retry helper, a max retry count, and backoff.
- Do not retry validation errors or missing rows forever.
- A retry must be safe if the previous attempt committed the side effect and crashed before returning. That is the idempotency flag.

Acknowledgements:

- If the repo uses early ack, a crash after ack and before the write loses the message. Do not choose that for a job the user must not lose unless the database row is already the queue and a sweep re-enqueues it.
- If the repo uses late ack, a crash redelivers the message. The task must tolerate two runs.
- Do not ack before the commit. With late ack, returning from the task acks. Commit first.

Timeouts:

- Set a time limit consistent with neighboring tasks so a stuck task does not hold a worker forever.
- A hard timeout kills the process. The idempotency flag still has to make the retry safe. Do not start an external side effect you cannot reconcile if you also set a short hard limit.

Results:

- Ignore the result backend for product state. Write status to the database.
- Do not call `get()` on an `AsyncResult` inside a request or inside another task. That blocks a worker and can deadlock. Enqueue and let the client read a status row, unless a neighbor task truly waits and the timeout is short.

Beat:

- Add a schedule in the place the repo defines Beat entries. Do not decorate a new periodic task and also register it elsewhere.
- A periodic task is also at least once. It needs the same idempotency, especially if two Beat instances could run. The repo should run one scheduler. Do not start a second.

Canvas:

- Use `group` or `chord` only when the repo already uses them for this kind of fan-out. They are easy to deadlock and hard to retry partially.
- Prefer a task that enqueues the next task after commit for a simple sequence.

Shutdown:

- Handle SIGTERM by letting the worker finish the current task up to the grace period the process manager uses. Do not kill the process in a signal handler mid-commit.
- The broker visibility timeout, if Redis is the broker, must be longer than the task time limit. Otherwise the message is redelivered while the first worker is still running. Copy the repo's visibility timeout rather than inventing one.

## Architecture patterns

Web process enqueues. Worker process executes. They share the Celery app configuration and not the request session.

Status is a database column the product reads. The result backend is for debugging if it is enabled, not for the user interface.

## Security / correctness rules

- Do not pass secrets as task arguments. Pass an id and load the secret inside the worker from the same store the web process uses, or do not log arguments.
- Serializers stay JSON. Pickle on a broker is remote code execution if an attacker can publish.
- The task checks the tenant on the loaded row. Arguments are not trusted as authorization.
- Do not log task arguments that contain personal data.
- Broker URLs stay in the existing settings. Do not print them.

## Performance considerations

- Prefetch and concurrency come from the worker command the repo uses. A task that holds a database connection should not be prefetched in large batches if the repo has already lowered prefetch for that worker.
- Do not open a new broker connection per task. Use the app's pool.
- Keep arguments small. Large files stay in object storage and the task receives the key.
- Rate-limit a task that calls a third party if neighboring tasks set `rate_limit`.

## Common failure modes

- Passing a detached ORM object into `delay` and failing in the worker, or worse, reading stale state.
- Enqueue before commit.
- A side effect that runs again on every retry because completion is recorded after the effect and the process dies in between. Record a "started" or use a provider idempotency key, and skip when the completed flag is set.
- `acks_late` false for a payment capture, so a crash drops the message.
- `result.get()` inside the request, blocking the web worker.
- Two Beat schedulers sending the periodic task twice. Still must be idempotent, and the deployment should run one Beat.
- Visibility timeout shorter than the task, so two workers run it.
- Retry with countdown and no max, filling the broker.

## Debugging strategy

- The task never runs: the worker is not consuming that queue, or the name does not match. Compare `-Q` and the task's queue routing.
- It runs twice: late ack or Beat. Check the idempotency flag before looking for a framework bug.
- It retries forever: the exception is in the retry list. Remove it or cap retries.
- It hangs: a `get()` deadlock or a call with no timeout. Add the timeout the neighboring client uses.
- Worker memory grows: the task leaks a session. Close it in `finally`.
- Messages reappear after success: the ack did not happen. Confirm the task returned instead of killing the process.

Read the worker log for the task id. Do not only read the web log.

## Verification

Run the repo's task test with the eager mode or test broker the suite uses. Eager mode does not prove ack behavior. If the suite has an integration worker test, run that for the new task.

Cover:

- The task loads a committed row and writes its result.
- Running it twice does not duplicate the side effect.
- A transient error retries a bounded number of times.
- A permanent error does not.
- The session is closed when the task raises.
- Arguments contain ids, not a secret.

State clearly if ack timing was not exercised by the test harness.

## Completion criteria

- The task is registered on the existing Celery app with a stable name.
- Arguments are ids. The database session is opened and closed inside the task.
- Retries are bounded. Redelivery is idempotent.
- Acknowledgement matches the repo's loss behavior for this kind of work.
- Beat, if used, is registered once.
- Tests cover a duplicate run, or the task states why they could not.

## References

- Celery docs for retries, acknowledgements, and Beat, matching the installed major version.
- This repository's Celery app overrides those docs.

## Tasks and idempotency

Assume the broker delivers at least once. The first lines of the task are: open a session, load the row, return if the completion flag is set.

Do not use the task id as the only idempotency key unless you store it. Celery task ids are unique per message, and a retry is a new delivery of the same task. A business key on the row is the reliable marker.

Enqueue the next step at the end, after commit, not before.

During deploys, workers may run old code. Ignore unknown argument names and do not require a new argument without a default until old messages are gone, if the repo's deploy overlaps workers and queues.

## Retries and acks

`retry(exc, countdown, max_retries)` or the decorator form the file already uses. Backoff should not be a tight loop.

Late ack plus idempotency is the usual pair when losing a message is worse than running twice. Early ack is only acceptable when the database row is recovered by a sweep you also implemented or the repo already has.

Do not set `task_reject_on_worker_lost` differently from the other tasks without reading its effect on this broker. Copy the app default unless the task's comment explains the exception.

Redis broker visibility timeout stays greater than the longest task. RabbitMQ ack behavior follows the app's current flags. Do not mix advice for the other broker.

## Workers and beat

The worker command in the runtime manifest is the concurrency and queue list. Change it only when the new task must run on a different queue, and add that queue to the worker that should consume it. A task routed to a queue nobody consumes will sit forever.

Beat:

- One scheduler process.
- Schedule entries are in the repo's beat config or database scheduler, not both for the same task.
- The scheduled task itself skips work that was done for that interval if a run can overlap.

Chords and groups:

- Use them only if a fan-out in this codebase already does.
- The callback must tolerate a partial failure the way the existing chord does.
- Do not chord a chain that also retries. You will not be able to see which header task needs to run again.

Shutdown: the process manager's stop timeout should exceed the task time limit so the worker can ack. If you add a long task, the stop grace must still cover it or the task must be idempotent under kill. Prefer idempotency. Do not lengthen the grace without bound.
