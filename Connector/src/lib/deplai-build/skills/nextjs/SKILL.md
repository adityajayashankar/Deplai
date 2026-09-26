# nextjs

## Mission

Implement the task inside the Next.js router and data patterns this repository already uses. This skill is subordinate to the user request, the BuildSpec, the selected architecture, the task boundary, tool permissions, and repository conventions. It does not grant permission to read or write paths, and it does not choose Next.js.

Visual styling comes from the BuildSpec and design direction. This skill governs routing, server and client boundaries, data fetching, and the loading, error, and empty states those fetches require.

## Activate when

The selected frontend is Next.js and the task adds or changes routes, layouts, server data, route handlers, or client boundaries.

## Do not activate when

The app is not Next.js. Do not migrate a Vite, Remix, or React Router app to Next.js because this skill is loaded. Do not start a router migration that the user did not request.

## Repository discovery

Read `package.json`, `next.config.*`, `tsconfig.json`, and the route tree before writing a file.

- Next.js version. App Router, `cookies()`, `headers()`, caching, and metadata APIs differ by major version. Match the installed version, not a newer tutorial.
- Router in use. `app/` means App Router. `pages/` means Pages Router. Some repos have both during a partial migration. Stay in the tree the feature already uses.
- Package manager and scripts (`dev`, `lint`, `test`, `typecheck`).
- Path alias in `tsconfig`. Import the way neighboring files import.
- Data pattern: server components, route handlers, `getServerSideProps`, `getStaticProps`, server actions, or a client fetch helper.
- Where `"use client"` already appears. Do not mark a new file client because a nearby page is client.
- Styling, auth helper, and image or font setup.
- Existing loading, error, and not-found UI, or the Pages Router equivalent.
- Environment variables the repo reads, and which names are `NEXT_PUBLIC_`.

## Existing-project preservation rules

If the repository uses the Pages Router, preserve it unless the user requested a migration or the requested feature cannot reasonably be implemented within it. Do not add an `app/` tree beside `pages/` for a single screen.

If the repository uses the App Router, do not add a Pages Router page for the same URL.

Do not replace the existing data library, auth helper, or CSS system. Do not enable experimental flags that this config does not already set.

Do not change `output`, `basePath`, `trailingSlash`, or image domains to make a local preview convenient.

Preserve route groups and private folders. Put a new file next to the feature it belongs to.

## Decision framework

1. Which router owns the URL today? Implement there.
2. Does this module need state, effects, or browser events? Only then does it need a client boundary.
3. Can the server read the data with the existing auth and database helpers? Keep that read on the server.
4. Is the response user-specific? Do not cache it as public.
5. Is this navigation or a mutation?
6. What does the installed version call the API? Copy the shape from a working file in this repo.

## Implementation playbook

Inspect version and router, then implement in the existing tree.

Do not add `"use client"` by default. Add it when the module uses state, effects, refs, or browser-only APIs. Leave data access in a server component, server action, route handler, or Pages data function that this repo already uses.

Do not move a server-capable query into a client effect. That drops the existing auth context and adds a loading waterfall.

Router:

- Dynamic segments use the param style already in the tree.
- Layouts wrap shared chrome. Do not put page-specific data in the root layout.
- A new data-backed view needs a loading outcome and an error outcome. Empty data still needs a view.

Navigation and mutations:

- Use `next/link` for internal navigation and `<a>` for external URLs.
- Prefer the existing mutation path (server action or API route) over a click handler that duplicates it.
- After a successful write, use the repo's revalidation or router refresh. Do not invent a second cache.

Caching:

- Read the installed version's fetch defaults. Do not assume `fetch` is cached.
- User-specific pages opt out of static caching the way neighboring authenticated pages do.
- Revalidation tags and paths must match helpers the repo already calls.

Request APIs:

- On the App Router, `cookies()` and `headers()` are async in current Next.js. Await them the way existing server files do.
- Do not read request headers in a client component.

Assets and env:

- Use `next/image` and `next/font` when the repo already does, or when the task is about images or fonts.
- `NEXT_PUBLIC_` values ship to the browser. Secrets stay in server modules.

## Architecture patterns

The server module loads data. The client child handles interaction. Pass the smallest serializable props across that boundary.

Route handlers and Pages API routes are the HTTP boundary. Do not hide a JSON API inside a page component.

Middleware is for redirects, rewrites, and coarse gates that already live in `middleware.ts`. Record-level authorization stays next to the query.

## Security / correctness rules

- Authenticate in the server module that reads or writes. A hidden link is not a check.
- Do not trust route params, search params, or form fields. Validate them before a query.
- Do not put secrets in `NEXT_PUBLIC_` variables, client props, or logged errors.
- Do not redirect to an open query parameter unless the repo allowlists that path.
- New mutating handlers must use the same origin or CSRF check as the existing ones.

## Performance considerations

- Import heavy client libraries in the leaf that needs them, not in the root layout.
- Do not mark a segment dynamic for one header read if a parent is already dynamic. Read the header there.
- Do not fetch the same record in both the layout and the page.
- Dynamically import a client component only when it is large and rarely shown.
- When using `next/image`, set sizes so the browser does not download the widest file. Do not disable image optimization globally.

## Common failure modes

- `"use client"` on a layout, pulling every child into the client bundle.
- `cookies()` or `headers()` used without `await` on a version where they return a promise.
- A public cache around a per-user query.
- A Pages Router app gaining a parallel App Router file for the same path.
- Hydration mismatch from `window`, locale dates, or random ids on the first render.
- `redirect()` or `notFound()` called during client render.
- A server-only module imported through a client file.

## Debugging strategy

- Read the first server frame. Boundary errors often point at the import.
- `window is not defined` or an invalid hook in a server file means a client module was imported. Move that import into the client leaf.
- If server HTML differs from the client, remove non-deterministic render data.
- If a mutation looks stale, copy the revalidation call from the nearest working mutation.
- If a route 404s, compare the file path with a working route in the same router.
- If caching surprises you, confirm whether the data function runs per request before changing options.

## Verification

Run the repo's lint, typecheck, and test scripts for the route. Do not create a second Next.js app to test one page.

For the changed route:

- Success with the data shape the view expects.
- Empty data and the empty view.
- Unauthenticated and forbidden outcomes using the repo's redirect or status.
- Invalid params rejected without a write.
- The target viewport and a width near 390px.
- A full reload with no new hydration error in the console.
- A mutation that refreshes the visible data when the task includes a write.

When a check fails, confirm the router and the installed version before changing cache options.

## Completion criteria

- The edit stays in the router the repository uses.
- Server-capable reads did not move into a client effect.
- `"use client"` is only on modules that need client features.
- Authenticated data is not cached as public.
- Loading, error, and empty outcomes exist for the new data.
- The relevant check ran, or the task states why it could not.

## References

- The Next.js major version installed in this repository, for the router it actually uses.
- Existing route files in this repo override the guides when they disagree.

## Router selection

Confirm the router from the tree, not from the version number. Next 13 and later can still be a Pages Router application.

Pages Router:

- Pages live in `pages/`. Data loads through `getServerSideProps`, `getStaticProps`, and `getStaticPaths` when the page already uses them.
- HTTP handlers live in `pages/api`.
- Navigation uses `next/link` and the router import already in the tree.
- Global chrome stays in `_app` and `_document`. Do not recreate them under `app/`.

App Router:

- Routes and layouts live in `app/`.
- Do not also add a `pages/` file for the same URL.
- Client navigation uses `next/link` and `next/navigation` as existing files do.

If both trees exist, stay in the tree that already implements the nearest feature. Do not finish a migration as a side effect.

A feature that cannot reasonably stay on the Pages Router is one that needs a nested layout or streaming model the user explicitly asked for and the Pages Router cannot host. Record that reason. Otherwise use the Pages data function.

## Server and client components

Default a new App Router module to the server. Add `"use client"` only in the file that uses client hooks, and keep server-only imports out of that file.

Pass serializable props into client components. Load the record on the server.

Do not mark the root layout as a client component to hold one interactive control. Extract the control.

A shared file that calls `useState` forces its server importers onto the client. Split the file.

Pages Router pages do not use `"use client"`. Do not add that directive under `pages/`.

## Layouts and routes

- A layout persists across navigations in its segment. Do not store page-specific state there if it should reset on navigation.
- Route groups organize files without changing the URL. Do not put the group name in links.
- Do not add parallel or intercepting routes unless the repo already uses them for this UI.
- `loading.tsx` covers the segment's first load. The page still handles empty data.
- `error.tsx` is a client boundary. It offers a retry. It does not loop.
- Use `notFound()` for a missing record. Use the repo's forbidden response for authorization failures, not a 404, unless the repo intentionally hides the resource that way.
- `generateStaticParams` is for segments that are already static. Authenticated dashboards stay dynamic.

Use a `template.tsx` only when the repo uses templates to reset state. A layout is the default.

## Data fetching and caching

Copy the cache opt-out from an authenticated page in this repo.

- Public content may use the revalidation interval a neighboring public page uses.
- Per-user content uses the dynamic or no-store signal those pages use.
- Do not cache a fetch that forwards the session cookie unless the cache key includes the user. Prefer the existing uncached server read for account data.
- Load a record once per request and pass it down if you are not sure this version deduplicates the call.

Pages Router data functions return serializable props. Do not read the session inside `getStaticProps`. Return `notFound` or a redirect in the shape existing pages use.

After a write, call the same revalidation helper as the closest mutation.

## Route handlers

Use `app/**/route.ts` or `pages/api`, matching the router. Do not create both for one URL.

- Export only the methods this file implements. A GET must not mutate.
- Validate body and params with the repo's schema. Return its error JSON and status codes.
- Read the session the way other handlers do. Do not trust a user id in the body.
- Match `NextResponse` or `Response` with neighboring handlers.
- Share database code through a server-only module. Do not import it from a client component.

If a handler verifies a signature, read the raw body the way the existing webhook route does. Parsing JSON first breaks the signature.

## Mutations and server actions

Use a server action only when this App Router repo already mutates through server actions. Otherwise post to the existing route handler.

- Mark the action with `"use server"` in the same style as a working action.
- Validate input. Do not trust hidden fields for the user id or role.
- Authorize inside the action even if the form is only rendered for that role.
- Return a field error the form can show. Do not throw for ordinary validation.
- Revalidate the same path or tag the rest of the app uses.
- Keep the action arguments and return value serializable.

Do not export a client component from a file that starts with `"use server"`.

The form `action` should perform the write even if the client bundle is slow. Do not keep the only copy of the mutation in `onClick`.

## Metadata and assets

- Set titles through the metadata API this router already uses (`metadata`, `generateMetadata`, or `next/head`). Do not set the document title from an effect when that API exists.
- User-generated titles are plain text.
- Metadata that reads the database follows the page's auth rules. Public metadata must not include private fields.
- Use the font loader already in the root layout. Do not add a second one.
- Add an image host to `images.remotePatterns` only for a new trusted host, and keep the host specific.

## Middleware and request

Edit `middleware.ts` only for a redirect, rewrite, or gate that already belongs there.

- Keep the matcher as narrow as the existing file, including its asset exclusions.
- Middleware is not the only authorization check. The data access still checks.
- Do not import a database client into middleware if the file is on the edge runtime. Match the declared runtime.
- Preserve `httpOnly`, `secure`, `sameSite`, and `path` from the existing session cookie.
- Allowlist internal redirect paths. Reject protocol-relative URLs.
