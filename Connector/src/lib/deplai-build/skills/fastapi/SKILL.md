# fastapi

## Mission

Implement the task inside this repository's FastAPI application structure. This skill is subordinate to the user request, the BuildSpec, the selected architecture, the task boundary, tool permissions, and repository conventions. It does not grant permission to read or write paths, and it does not choose FastAPI or replace an existing Python web framework.

## Activate when

The selected backend is FastAPI and the task changes routes, dependencies, schemas, or request-scoped database work.

## Do not activate when

The API is not FastAPI. Do not add FastAPI beside Flask, Django, or a Node server. Do not move background jobs into request handlers because a FastAPI process is running.

## Repository discovery

Read the application factory, one router, and the settings module before adding a route.

- How `FastAPI()` is constructed and where routers are included, including prefixes and tags.
- Pydantic major version. v1 and v2 validators, `orm_mode` versus `from_attributes`, and `Config` differ.
- The dependency that yields a database session, and whether routes are `async def` or `def`.
- The auth dependency (`current_user` or equivalent) and how 401 is raised.
- The exception handlers and the error JSON they emit.
- Settings: pydantic settings or a local module. Environment names already used.
- Lifespan or startup hooks.
- How tests build a client and override dependencies.

Match those patterns.

## Existing-project preservation rules

Preserve router layout, dependency names, and the error handler. Do not create a second application object or a second session factory.

Do not upgrade Pydantic or FastAPI as a side effect. Write models in the style of the existing models.

If routes are synchronous and use a sync ORM session, keep new database routes synchronous. Do not mark them `async def` and then call blocking ORM code.

Do not introduce a new ORM. Use the session and model base already imported.

## Decision framework

1. Which router owns this resource?
2. Is the handler async only because it awaits a non-blocking client the repo already uses?
3. Which dependency yields the session, the user, and the settings?
4. Which Pydantic models are the request and the response? They are not the ORM class.
5. Where does this repo raise HTTPException versus a domain error the handler maps?
6. Does this write need one transaction around several statements?

## Implementation playbook

Add the route on the existing router. Include it the way other routers are included.

- Declare request and response models. Set `response_model` so undeclared fields are not returned.
- Validate with the model. Do not reparse the raw dict in the handler.
- Take the session and the current user as dependencies. Do not create a global session or a session at import time.
- Authorize with the existing permission dependency before the write.
- Call the existing service or query helpers. Keep SQL out of the router when the repo keeps SQL in a data module.
- For several writes that must succeed together, use one transaction on that session. Commit at the boundary the repo already uses. Roll back on failure. Do not commit inside a loop of related rows.
- Return the response model, not the ORM instance, unless the repo's response model is configured from attributes and the handler already returns the ORM object through that model.
- Do not start `BackgroundTasks` for work that must finish before the response is true, or for work that needs the request session after the response. A background task gets its own session.

Async:

- `async def` routes must not call blocking database drivers, `requests`, or `time.sleep`. Use the async client the repo uses, or make the route `def` so FastAPI runs it in a thread, matching neighboring sync routes.
- Do not mix an async route with a sync session dependency unless that is the existing, working pattern. Copy a working route of the same kind.

Errors:

- Raise the repo's not-found and forbidden errors. Do not return a 200 body for a failure.
- Map integrity errors to the conflict response the API skill and this repo agree on. Do not leak the database message.

Settings and lifespan:

- Read configuration from the existing settings object. Do not call `os.environ` in a route for a value settings already expose.
- Open and close clients in the existing lifespan. Do not start a client per request that the lifespan already owns.

## Architecture patterns

Routers are thin. Dependencies construct request-scoped values. Services own rules. Models at the edge are Pydantic. Persistence models stay in the data layer.

Share a dependency for "current tenant" if one exists. Do not reimplement tenant parsing in each route.

Override dependencies in tests. Do not monkeypatch the session factory if the suite already uses `app.dependency_overrides`.

## Security / correctness rules

- Every non-public route depends on the auth dependency. A missing dependency is an anonymous route.
- Do not trust a user id in the path without checking it against the current user or the permission service.
- Response models exclude secret fields. Do not return password hashes, session tokens, or internal flags by returning the ORM object without a response model.
- Limit string and list sizes in the Pydantic model when the repo's models set limits.
- CORS and trusted hosts stay in the existing middleware. Do not open `*` to fix a local browser.
- Do not log the Authorization header or the raw body of an auth route.

## Performance considerations

A blocking call inside `async def` stalls the event loop for every request. Move it to a threadpool route (`def`) or an async driver, consistent with the file next to it.

Do not load a relationship list in a loop. Use the repo's loading strategy.

Reuse the HTTP client created in lifespan. Do not construct a new client per call if a shared one exists.

Pagination limits belong on the query parameters' Pydantic model, with a max, not as an uncapped `limit: int`.

## Common failure modes

- `async def` that calls a sync SQLAlchemy session and blocks the worker.
- A session created at import and shared across requests.
- Returning an ORM model so private columns appear in JSON.
- Depending on a session after commit in a background task that uses the closed request session.
- A new router that is never included in the app.
- `HTTPException(status_code=422, detail="...")` for a domain rule. FastAPI documents every 422 as `HTTPValidationError` with a `detail` array, so a string detail contradicts the app's own OpenAPI. Use 400 for an inconsistent request, such as a body ID that differs from the path ID, and 409 for a uniqueness conflict.
- Pydantic v2 syntax in a v1 codebase, or the reverse.
- Catching Exception and returning 200.
- Opening a transaction and committing before the authorization check.

## Debugging strategy

- 422 from FastAPI itself is request validation. Read the `detail` path. Fix the model or the client payload. Do not catch RequestValidationError unless the repo already replaces that envelope.
- Dependency failures often surface as 401 or as an error before the route body. Log the dependency, not a guessed business rule.
- A hang under load with async routes is usually a blocking call. Find the sync driver.
- An integrity error on flush belongs in a handler that maps to 409, with rollback. Confirm the session is not left in a failed state for the next request on that connection.
- If OpenAPI shows the wrong schema, the route's `response_model` or the body's annotation is wrong. Restart and read `/openapi.json` for that path only.

## Verification

Run the repo's pytest for the touched router. Use the existing test client and dependency overrides.

Cover:

- Success status and a response that validates against the response model.
- A body the model rejects, with no write.
- Missing credentials and the auth dependency's status.
- A user without permission.
- A conflict the database or service can raise, including rollback of the earlier statement in the same transaction.
- The router is included and the path matches the app prefix.

Do not start the production server to unit-test a route the test client can call.

## Completion criteria

- The route is on the existing router and included in the app.
- Request and response models are Pydantic, and secrets are not in the response.
- The session is request-scoped and the transaction matches the repo.
- Async routes do not call blocking I/O.
- Auth is a dependency, not a copy-pasted header parse.
- The router tests ran, or the task states why they could not.

## References

- FastAPI docs for dependencies, response models, and lifespan, matching the installed major version.
- This repository's application factory and a neighboring router override those docs.

## Routers and dependencies

Create a new `APIRouter` only when the repo groups routers by resource and this resource does not have one. Include it with the same prefix style.

Dependencies:

- Use `Depends` for the session, user, and settings. Do not instantiate them inside the path function when a dependency exists.
- Yield dependencies must close in `finally`. If the session dependency commits on success, do not also commit in the route unless the repo's routes commit explicitly and the dependency does not.
- A dependency that needs another dependency should declare it as a parameter, which is the pattern already in the auth dependency. Do not use a global lookup.

Path order matters for fixed paths versus parameters (`/invoices/export` before `/invoices/{id}`) if both exist. Register the static path first or use a path that cannot capture it.

## Models and validation

Keep three shapes separate when the repo does: create body, update body, response.

- Create does not accept `id` or `owner_id` from the client if the server assigns them.
- Update uses optional fields. Distinguish omitted from null the way existing update models do.
- Response includes the fields clients need and excludes internal ones. Enable attribute loading only on the response model, in the style of the other models (`from_attributes` or `orm_mode`).

Validators live on the model. Cross-field checks use the repo's validator style. Do not raise HTTPException inside a field validator if the repo lets Pydantic produce 422.

`response_model_exclude_none` and similar flags are per-route only when neighbors set them.

## Database sessions

Use the session dependency. Do not store it on `app.state` as a long-lived mutable session.

Transaction:

- One request that creates a parent and its children shares one transaction.
- Roll back if a later statement fails, and assert that in a test by forcing the later statement to fail.
- Do not catch, commit, and continue after a failed flush. The session needs rollback.

Close the session in the dependency's `finally`, including when the route raises. Do not close it at the start of a background task and then use it.

Read-only routes should not commit. Match the dependency: some codebases commit always, which is harmless if there are no changes. Do not add a second commit style.

## Auth dependencies

The existing `get_current_user` (or equivalent) is the only parser of the credential. It returns the user or raises 401. Routes that need a user declare that dependency.

Permission checks are a second dependency that receives the user, or a call in the service the other routes use. Do not compare a raw role string in every path function if a helper exists.

OAuth callbacks and password routes use the existing security helpers. Do not store the access token in a response field the client is not already using. Cookie flags stay as the existing login route sets them.

Public routes are explicit. Do not inherit a user dependency by accident from a router-level dependency you copied from a private router. If the private router has a router-level auth dependency, put public routes on a router without it.

Read the credential through `Security(APIKeyCookie(name=..., auto_error=False))` so OpenAPI publishes the scheme, and raise the 401 yourself.
## Errors and lifespan

Raise `HTTPException` with the repo's status and detail shape, or the domain exception the handlers already map. Add a new exception handler only for a new exception type the app will reuse.

Do not replace the validation handler for one route.

Lifespan:

- Create pool and HTTP clients before serving.
- Close them on shutdown.
- Do not run schema migrations implicitly on startup unless this app already does that. Migrations stay in the repo's migration command.

Middleware that reads the body must not consume it before the route. Copy the existing middleware pattern.

## Background work

`BackgroundTasks` is for a small fire-and-forget step that can fail without changing the response the client already received, such as sending a notification the repo already sends that way.

Do not use it for the write itself. Do not pass the request session into it. Open a new session inside the task.

If the repo uses a queue for this kind of work, enqueue that job instead of `BackgroundTasks`.

## Testing

Use `TestClient` or the async client the suite uses. Override the session and the current user.

PostgreSQL tests call the production adapter with `TEST_DATABASE_URL`. Production reads `DATABASE_URL` only.

Pytest sets `TEST_DATABASE_URL` and does not set `DATABASE_URL`. Override `app.dependency_overrides[get_db]` with a generator function that yields a connection from `connect(os.environ["TEST_DATABASE_URL"])`. Commit on success and call `rollback()` in `except` or `finally`, then close. Do not return `iter([conn])`. FastAPI injects that list iterator and the route fails on `.cursor()`. Leave production `database_url()` reading `DATABASE_URL` only.

When a route requires an identity header such as `X-User-Id`, insert that user on the test connection and send the stored id. Keep the 401 for an unknown identity.

A fixture that executes SQL must roll that connection back in `except` or `finally` before the connection is reused. Prefer a function-scoped connection, or roll the test transaction back, so one failed statement cannot abort later tests. Inserts into uniquely constrained columns need a distinct value per test. Reuse seeded rows on purpose. Do not commit the same natural key from every test.

- Override the user to test 403 without forging a token, and also test one request with no credential if the auth dependency is real in another test.
- Force a statement to fail to prove rollback when the route writes multiple rows.
- Assert the OpenAPI path exists if the suite already snapshots paths.

Do not boot uvicorn in the unit test.
