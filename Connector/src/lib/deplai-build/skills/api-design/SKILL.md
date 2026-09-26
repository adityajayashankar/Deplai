# api-design

## Mission

Design and implement HTTP changes that match this repository's resource shape, status codes, and error envelope. This skill is subordinate to the user request, the BuildSpec, the selected architecture, the task boundary, tool permissions, and repository conventions. It does not grant permission to read or write paths, and it does not choose the API style or the framework.

## Activate when

The task adds or changes an HTTP endpoint, request or response contract, or error behavior, and the architecture already includes an API.

## Do not activate when

The change is an internal function with no contract change. Do not introduce a public API, GraphQL, or a second protocol because this skill is loaded. Do not redesign resources the task did not name.

## Repository discovery

Read the nearest handler and the shared error helper before adding a route.

- Path prefix, version segment, and pluralization.
- How bodies are validated and which status invalid input returns.
- The error JSON: code, message, field errors, request id.
- How the handler reads the session and the tenant.
- Pagination, filter, and sort parameter names.
- Idempotency keys or ETags, if any handler uses them.
- OpenAPI or schema generation, if the repo publishes one.
- The test style for handlers.

Copy those conventions. A response callers cannot parse is a break.

## Existing-project preservation rules

Preserve path names, casing, and the error envelope. Do not rename a field a client already reads unless the task is an explicit break with a migration note.

Do not switch REST to RPC, or change the JSON wrapper, for one endpoint.

If the repo uses offset pagination, keep it for that collection. Cursor pagination is preferable for a large feed that inserts at the head, but only when this task changes that contract or the collection is new and no client depends on page numbers.

Do not add a version prefix the other routes do not use.

## Decision framework

1. Is this a resource or an action, and how does the closest route model that?
2. Which method matches the effect? GET reads. POST creates or runs an action. PUT replaces. PATCH updates. DELETE removes.
3. Who can call it, and which tenant owns the row?
4. Which success status do neighboring writes use?
5. Which statuses does this repo use for validation, conflict, and permission?
6. Which fields must stay stable for current clients?

## Implementation playbook

Follow the existing router, validator, and error helper.

Resources and methods:

- Use plural collections and id path segments unless this repo uses a different scheme.
- Create returns the representation and the status neighbors use for creates. Do not invent 201 in a codebase that returns 200 with the body.
- Delete returns the status other deletes use, usually 204 with no body.
- GET must not write.

Validation and status:

- Validate body, query, and path before any write.
- Field errors use the field path the client already reads.
- 401 means the caller is unauthenticated. 403 means the caller is authenticated but not allowed to perform this action.
- 404 is for a missing resource the caller is allowed to know about. If this repo hides unauthorized ids as 404, do that consistently for the resource. Do not mix 403 and 404 for the same kind of secret.
- 409 is a conflict: duplicate unique key, version mismatch, or an illegal transition. Do not use 500 for a unique violation.
- Use 422 for semantic validation only when this repo already uses 422. If invalid input is 400, return 400.
- Do not return 200 with a success flag when this repo uses HTTP status for failure.

Auth and writes:

- Resolve the actor on the server. Do not take the tenant id or role from the body as authority.
- Scope every read and write by the tenant or owner column.
- A write across several records uses one transaction in the repository's database layer.
- PATCH changes only fields present in the payload. Omitted fields stay. Null clears a field only if the contract says so.
- Return the GET resource shape, not a storage row and not internal columns.
- Propagate the request id the other handlers log. Do not log bodies that may contain secrets.

## Architecture patterns

Keep HTTP in the handler. Keep rules in the existing service. The handler validates, authorizes, calls one operation, and maps the result to a status.

Return 202 with a job id only when a worker and a status route already exist. Do not return 202 and finish the work inline with nothing to poll.

List responses use the same pagination envelope as the existing list endpoint.

## Security / correctness rules

- Authenticate before authorizing. Do not return a body that reveals a record to an anonymous caller if the repo would use 401.
- Authorize the action and the record, not only a role string on an unverified token.
- Enforce the repo's max page size. An omitted limit must not return the whole table.
- Do not put stack traces, SQL, or secret headers in the error body.
- Use the existing rate-limit middleware. Do not add a limiter that blocks health checks.
- Webhooks verify a signature over the raw body and reject replays the way the current webhook does.

## Performance considerations

Avoid N+1 queries on a list. Load related rows the way the existing list does. Select only columns the response needs.

A new filter should match an existing index, or the task includes the index in the database change. Do not add a leading-wildcard search on a large table.

Outbound calls use the repo's HTTP client and timeout. Do not block a request on an unbounded call.

## Common failure modes

- 200 with a failure flag when neighbors use status codes.
- 500 on a duplicate email instead of 409.
- 404 and 403 mixed for the same secret.
- A list query with no tenant predicate.
- A PATCH that clears omitted fields.
- A renamed JSON field with no compatibility plan.
- Validation that runs after the insert.
- An unbounded list because the table is small today.

## Debugging strategy

Reproduce with one method, path, and a minimal body.

- 401: missing or expired credentials. Inspect the auth dependency.
- 403: the actor is known. Inspect the permission and the tenant predicate.
- 404: confirm the id exists and the tenant scope did not hide it.
- 409: read the unique constraint or the rejected transition.
- 400 or 422: the validator failed before the write. Read the field path.
- 500: read the log line for this request id. Do not catch it and return 200.

Add a test for the status you fixed.

## Verification

Run the repo's test command for the changed handler.

For each changed route:

- Success status and the fields the client uses.
- Validation failure with the error envelope and no write.
- Missing credentials and the 401 behavior.
- An authenticated caller without permission, and the 403 or hidden-404 behavior this repo uses.
- A conflict when a unique key or illegal transition can fail.
- Another tenant's id is not readable or writable.
- For lists: a bounded page size and a stable order.

When a check fails, compare a neighboring handler before changing the status convention.

## Completion criteria

- Paths, methods, and the error envelope match the repo.
- 401, 403, validation, and conflict use this repo's meanings.
- Writes are authorized and tenant-scoped on the server.
- The response is the contract, not the storage row.
- Tests covered success, validation, and permission, or the task states why they could not.

## References

- This repository's handlers, error helper, and OpenAPI document.
- HTTP semantics only where the repo has not defined a local status.

## Resources and methods

Collections are plural nouns and items append an id, unless the tree already differs. Match the tree.

Non-CRUD actions use a subpath verb only when neighboring actions do (`POST /invoices/{id}/send`). Do not invent a parallel RPC name.

PUT replaces the resource. PATCH sends a partial update. Do not implement PUT as a silent patch.

GET stays free of required side effects. If the product must record a view, use the existing pattern and do not cache that GET as public.

Bulk writes follow the existing bulk route: all-or-nothing, or a per-item result list. Do not commit a prefix and return 500.

## Validation and errors

Parse into the repo's schema type at the boundary. Handlers should not revalidate an untyped object field by field.

Malformed input uses the validation status. A domain conflict uses 409 or the service's domain error. An authenticated caller who cannot act gets 403 or the repo's hidden 404.

Error bodies include a stable code and a message. Field paths match the request (`customer.email`), not the database column. Messages are plain text.

## Auth and tenancy

Resolve the caller in the existing auth dependency and pass that caller into the service. Do not trust a client-supplied user id header.

Check the permission neighboring handlers check. Do not invent a second permission vocabulary for one route.

Every query includes the tenant or owner predicate, including get-by-id. Admin routes use the existing admin dependency. Do not trust an isAdmin flag the client sent.

## Pagination and filters

Keep the current parameter names.

- Page and pageSize stay if clients send them, with a max page size.
- A cursor is opaque and ordered by a unique key. Do not hide an offset inside a value you call a cursor.
- The default sort stays the default. A new sort field needs an index or a documented derivation.
- Unknown filter fields are validation errors. Filters combine the way the existing parser combines them.
- The next-page field uses the same name as the other lists.

Changing offset to cursor is a contract change. Do it only when the task asks.

## Idempotency and concurrency

Retries of create must not duplicate rows. Use the repo's idempotency-key header when it exists and return the original response for a replay. Otherwise require a unique natural key and map the violation to 409.

Updates that can race use the existing version column or ETag. A stale version is 409. Do not last-write-wins when the neighbor checks a version.

DELETE follows the other deletes: a second delete returns the same status as the first missing id.

## Compatibility

Adding a JSON field is usually safe. Removing, renaming, or changing a type or success status is a break.

Do not break a released route in place. Add a field or a new route using the repo's versioning. If OpenAPI is generated, regenerate it with the repo's command and read the diff.

Webhook bodies follow the same rule. Do not drop a field in the same change that adds its replacement unless there are no external consumers.
