# auth-rbac

## Mission

Enforce who the caller is and what they may do, on the server, using this repository's identity model. This skill is subordinate to the user request, the BuildSpec, the selected architecture, the task boundary, tool permissions, and repository conventions. It does not grant permission to read or write paths, and it does not choose an identity provider.

Hiding a control is not authorization.

## Activate when

The task changes login, sessions, registration, invites, roles, or permission checks, and the architecture already includes authentication or authorization.

## Do not activate when

The product is public and the task does not mention identity. Do not add a provider, a user table, or SSO because this skill is loaded. Do not replace the repo's identity provider.

## Repository discovery

Read the session middleware and one protected handler before adding a check.

- Identity source: session cookie, access token, OAuth or OIDC, or a proxy header the app already trusts.
- Where the session is stored and how it is revoked.
- Role and permission storage, or the policy the code already evaluates.
- How tenant or organization membership is loaded.
- The helper protected routes already call.
- Cookie flags and CSRF on mutations.
- How invites are created and accepted.
- Which actions write an audit event.

Use that helper. A one-off check in a new handler will be missed by the next route.

## Existing-project preservation rules

Preserve the session mechanism and the provider. Do not add a second user table or a parallel token beside a working session.

Do not rename roles that stored rows and clients already use. Add a permission if the model is permission-based, or map the action onto an existing role if that is the model.

Do not weaken cookie flags, CSRF, or password hashing to make a local client easier.

If checks are roles, do not add a policy engine for one route. If checks are policies, do not add scattered role string comparisons.

## Decision framework

1. Is there an authenticated principal? If not, return the repo's unauthenticated response.
2. Which tenant or owner owns the resource?
3. Which existing permission or role allows this action?
4. Is the check on the read and the write, or only in the UI?
5. Does the neighbor action write an audit event?
6. How does revocation work, and does this change need to call it?

## Implementation playbook

Authenticate, then authorize, then read or write.

- Resolve the user in the existing middleware or dependency. Do not parse a token in the handler.
- Load membership for the resource's tenant. A client-supplied tenant id is only a selector after membership is confirmed.
- Call the permission helper with the action and the resource. No grant means deny.
- Apply the same check on every new route that reads or writes the resource, including exports and nested routes.
- The UI may hide a control. The server still checks. A hidden route that returns the data is a failure.
- Invites use the existing invite record. Accepting one checks expiry and single use, then creates membership and consumes the invite in one transaction.
- Admin actions use the existing admin boundary. Do not treat an editable profile flag as admin.

Sessions:

- Login creates the session the repo creates. Cookie flags match the working cookie: HttpOnly, Secure in production, the same SameSite, and a path that is not broader than the app.
- Logout deletes a server session and clears the cookie.
- Password changes and membership removal call the existing revoke path.

Do not store plaintext passwords. Use the hash function already in the repo. Do not lower its cost.

## Architecture patterns

One module loads the principal. One module answers whether that principal may perform the action on the resource. Handlers call both.

Frontend guards are not the security boundary. API clients still handle unauthenticated and forbidden responses.

A valid user in tenant A must fail when they request tenant B's id, even if the role name matches.

## Security / correctness rules

- Missing principal: the repo's 401 behavior. Authenticated but refused: the repo's 403 behavior. If the repo hides some ids as 404, do that for every id of that resource, not only for some routes.
- Do not trust role, user id, or tenant id from the body, the query, or an unverified token.
- Cookie-authenticated mutations use the repo's CSRF token or SameSite policy. Do not add a POST that skips it.
- Do not log authorization headers, session ids, or passwords.
- OAuth state and PKCE stay as the current callback implements them. Allowlist redirect URIs.
- Login redirects allowlist relative paths. Reject protocol-relative URLs.
- User sessions and service credentials are different dependencies. Do not accept one on the other's routes unless that bridge already exists.
- The check runs on the server that holds the data.

## Performance considerations

Load the principal and the membership once per request. For a list, check the action once and constrain the query by tenant. Do not query permissions once per row.

Do not cache a grant in the browser past revocation. A request-scoped cache is enough.

## Common failure modes

- The POST checks the role and the GET or DELETE does not.
- The button is hidden and the API still returns the record.
- Tenant id from the client is used without a membership check.
- A new long-lived token that cannot be revoked, next to a revocable session store.
- An invite consumed in a different transaction from the membership insert, so it can be accepted twice.
- A session cookie without HttpOnly.
- An admin check on a field the user can edit.
- An OAuth callback that does not verify state.

## Debugging strategy

- Unauthenticated errors: missing cookie, bad signature, or expiry. Inspect the auth dependency. Do not disable it.
- Forbidden errors: the principal loaded. Inspect the action, the resource tenant, and the membership row.
- A user who appears allowed in the UI: confirm the grant in the database. The UI label is not the grant.
- CSRF errors: compare the working mutation's cookie and token header.

Test the route with an unauthorized principal. Do not only test the allowed role.

## Verification

Run the repo's tests for the changed routes.

Cover:

- No credentials, and the unauthenticated status.
- The allowed role in the right tenant, and the action succeeds.
- The same tenant without the role, and the action is refused.
- Another tenant, including a guessed id, with no leak and no write.
- An invite that cannot be accepted twice, when invites changed.
- An old session that fails after logout or revocation, when sessions changed.
- At least one test that calls the API directly, not only the hidden button.

When a test fails, fix the server check. Do not delete the unauthorized case.

## Completion criteria

- New reads and writes call the existing auth and permission path.
- Tenant or owner scope is in the query.
- Hiding a control is not the only enforcement.
- Cookies, CSRF, and password hashing match the repo.
- Tests cover allowed, forbidden, and wrong-tenant callers, or the task states why they could not.

## References

- This repository's session middleware, permission helper, and invite flow.
- The provider's docs only for the protocol this repo already uses.

## Sessions and tokens

Use the store the app already uses.

- Server sessions: the cookie is an opaque id. The server stores user, expiry, and revocation. Logout deletes the row.
- Signed tokens: verify signature, issuer, audience, and expiry with the repo's library. Do not decode without verifying. Do not put a new long-lived grant in a token the repo cannot revoke.
- Refresh rotation stays as implemented. Reuse of an old refresh token follows the repo's detection. Do not issue a second refresh mechanism.

Copy cookie flags from the working login response. Do not put a new session token in local storage if the repo uses cookies.

## Permissions

Follow the stored model.

- A role on a membership: resolve it through the existing role-to-action map.
- Permission rows: use an existing key if one covers the action. Add a key only when none does, and seed it the way other keys are seeded.
- Ownership: if users may act on their own rows without a broader role, encode that in the helper. Do not skip the tenant check.

Resolve inheritance inside the helper. If the model has denies, a deny wins. Do not implement allow-only beside a deny row.

## Tenancy and ownership

Take the tenant from the row when it disagrees with the caller's selected tenant. The caller must be a member of the row's tenant.

On create, set the tenant from the authenticated membership. Do not insert an unchecked tenant id from the body.

Invites bind the tenant and the role. Store the token the way existing invites store it. Single-use is a conditional update or a constraint, inside the same transaction as the membership insert.

Removing a member calls the repo's revoke path for that tenant. The user may still belong to other tenants.

## OAuth and passwords

Use the repo's OAuth client. Validate state. Use PKCE when the current flow uses it. Map the external subject through the existing identity table. Do not key local users only by email if the repo keys by subject.

Allowlist the callback redirect.

Passwords are verified with the existing hash. Do not log them. Reset and registration keep the existing expiry and rate limit. Do not add password login beside SSO unless the task asks.

## Revocation and audit

Call the existing revoke helper when credentials, roles, or membership change. Match its scope: all sessions, or all except the current one.

Audit the way the neighboring admin action audits: actor, action, target, tenant, time. Do not store secrets or raw tokens in the audit row.

The next request loads the new grant. Do not keep an allow decision in a long-lived client cache.
