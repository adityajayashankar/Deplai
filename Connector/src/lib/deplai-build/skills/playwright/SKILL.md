# playwright

## Mission

Prove the user-visible flow in a real browser against the running app, using this repository's Playwright setup. This skill is subordinate to the user request, the BuildSpec, the selected architecture, the task boundary, tool permissions, and repository conventions. It does not grant permission to read or write paths, and it does not choose the test runner.

A test that only finds DOM nodes is not evidence the flow works.

## Activate when

The task is browser verification of a running interface: navigation, forms, auth, dialogs, or visual evidence. The architecture has already selected a browser check.

## Do not activate when

The change is a pure function with no browser. Do not add Playwright as the unit-test runner. Do not point tests at a production URL the task did not authorize.

## Repository discovery

Read the existing Playwright config and one passing spec before writing a test.

- Config file, test directory, and the script that runs Playwright.
- `baseURL`, `webServer`, and whether the suite starts the app or expects it running.
- Projects and viewports already defined.
- How auth state is created: storageState, a setup project, or a login helper.
- Locator style in existing specs: role, label, or test id.
- Whether traces or screenshots are already captured on failure.
- Timeout defaults. Do not raise the global timeout to hide a wait.
- The screen's readiness signal: a heading, a test id, or a response the current specs wait for.

Use that setup. Do not create a second config.

## Existing-project preservation rules

Keep the repo's runner, folder, and fixture style. If the suite uses Playwright Test, do not add another browser runner beside it.

Do not rewrite unrelated specs. Match the file you are extending.

Do not disable retries, traces, or the webServer block to make one spec pass. Do not point baseURL at a different origin than the config.

A new authenticated spec uses the existing storageState or setup project.

## Decision framework

1. Which baseURL does the config use? Target that.
2. What can the user perceive when the task is done: visible text, a URL, or a downloaded file?
3. Which locator survives a CSS change: role and name, label, or an existing test id?
4. What readiness condition must be true before the first assertion?
5. Does this flow need authenticated storage state?
6. Which viewports do the acceptance criteria name?

## Implementation playbook

Start the browser through the repo's Playwright command. Do not assume a browser is already open.

Build URLs from the configured baseURL. Do not hard-code a host when baseURL exists.

Locators, in this order:

- getByRole with an accessible name for buttons, links, headings, and dialogs.
- getByLabel for fields.
- getByPlaceholder only when the control has no label and the placeholder is the product's name. Prefer a label when the UI task is in scope.
- getByTestId only when the repo already uses test ids and the node has no stable role or name.
- CSS only inside a third-party widget, scoped under a role locator.

Do not bind tests to utility-class names or nth-child.

Waiting:

- Do not use a fixed sleep. If you cannot name the condition, the assertion is not ready.
- Prefer web-first assertions such as toBeVisible, toHaveText, and toHaveURL so the runner retries the condition.
- Wait for navigation with the click's navigation promise or waitForURL.
- Treat the app as ready when that screen's heading or ready flag is visible. The first paint of an empty shell is not ready.
- After a mutation, wait for the resulting text, then assert. A fired request is not the outcome.

Flows:

- Fill, click, and use the keyboard the way a person does. Do not skip the screen by calling the API unless the spec is an API test.
- Cover the success path in the acceptance criteria, plus validation and permission failures when those are required.
- For a dialog, assert the dialog's name, then the result of confirming or dismissing it.
- When keyboard behavior is required, tab to the control and press Enter or Escape. Assert focus or the closed dialog.

Do not treat a passing DOM query as evidence the flow works. Assert the outcome the user can perceive.

Screenshots, when required, are taken after readiness, at the desktop and mobile viewports the criteria name, and stored with this execution or revision. Do not reuse a screenshot from an earlier run.

## Architecture patterns

Put login in the existing fixture or setup project. Specs should start from a known state.

One file per user flow. Tests must run alone. Do not depend on order.

Add a page object only if this repo already uses page objects. Otherwise keep locators next to the steps.

## Security / correctness rules

- Do not put real passwords, tokens, or customer data in specs. Use the repo's test credentials.
- Do not log storageState or Authorization headers.
- Do not ignore HTTPS errors to reach an environment.
- Call only origins the config allows.
- Screenshot files from this run are the evidence. An older image is not a result for this revision.

## Performance considerations

Reuse storageState instead of logging in through the UI in every test. Do not launch a browser per assertion.

Do not block the app's own API. Parallel tests must not mutate the same user. Give each worker its own rows.

## Common failure modes

- A fixed timeout hiding a missing ready condition.
- A class-name selector that breaks when styles change.
- Asserting that a test id exists while the visible error text is wrong.
- Clicking before the control is enabled, so the click is lost.
- Comparing a screenshot from another execution.
- Reusing expired auth state.
- Waiting for network idle on a page that polls or holds a websocket.
- A dialog locator that matches two dialogs.
- Leaving a context open so a local run keeps a browser process.

## Debugging strategy

Open the trace for the failed action and the last screenshot in that trace.

- A visibility timeout means the locator matched nothing or matched a hidden node. Fix the role or name before increasing the timeout.
- A strict-mode error means two matches. Add the accessible name or scope to a region.
- A local pass and a CI fail usually differs by baseURL, timezone, or viewport. Do not add a sleep.
- A flaky click means the control was disabled or covered. Wait until it is enabled.
- A screenshot mismatch is a failure until the task accepts a new baseline through the repo's snapshot command.
- Unexpected console errors and failed responses from the app origin fail the run when the criteria require a clean browser.

Reproduce with the repo's command. Keep the default timeout.

## Verification

Run the repo's Playwright command for the changed spec.

The spec must:

- Open the screen through baseURL and a ready condition.
- Perform the user flow, including submit or navigation.
- Assert the visible outcome.
- Fail on a new console error or an unexpected failed app request when the criteria require that.
- Cover the named viewports, including desktop and mobile screenshots when visual evidence is required, associated with this execution or revision.
- Exercise the keyboard path when the flow has a dialog, menu, or form.

A green run that never performed the action is a failure. Replace a container-presence check with the outcome.

If the run fails, fix the wait or the locator from the trace before changing the product.

## Completion criteria

- The spec uses the repo's config and baseURL.
- Locators prefer role and name.
- Waits are web-first assertions or an explicit ready condition, not arbitrary sleeps.
- The flow asserts the user-visible result.
- Required screenshots come from this run and include the required viewports.
- The Playwright command for this spec ran, or the task states why it could not.

## References

- Playwright docs: locators, web-first assertions, and storage state.
- This repository's config and an existing spec override those docs when they disagree.

## Locators

Use the accessibility tree first.

- getByRole('button', { name: 'Save invoice' }) for an action.
- getByRole('link', { name: 'Invoices' }) for navigation.
- getByRole('dialog', { name: 'Delete invoice' }) for a modal.
- getByLabel('Email') for a field.
- getByRole('heading', { name: 'Invoices', level: 1 }) as a ready signal.

Prefer an exact name when several controls share a word. Use a regex only for a dynamic suffix, and anchor it.

Scope with a region: the navigation role, then the link. Filter with hasText or has locator instead of XPath.

A class selector is a last resort inside a widget you do not control. If you add a test id, add one on the widget root using the attribute the config already uses.

## Waiting and readiness

Pair each action with a condition.

- Expect the heading to be visible after navigation.
- waitForURL when the URL is the contract.
- Expect the button to be enabled before click when it starts disabled.

Do not wait for networkidle on an app that polls, uses a websocket, or loads analytics.

Wait for the repo's ready marker or the end of the loading state. DOMContentLoaded is not enough when the data arrives later.

When a request matters, wait for that method and path, then assert the UI. A 200 that renders an error banner is not success.

Do not force a click unless the spec is intentionally testing a covered control. Forcing the click hides the bug.

## Assertions and flows

Write steps a person could follow.

Forms: fill by label, submit with the button or Enter, assert the success text or the field error. On a validation failure, assert the typed value is still present.

Multi-page flows assert the URL and a unique heading on each page. Do not reuse a locator from a page that unmounted.

Iframes use frameLocator for a known frame, then a role locator inside it.

Downloads wait on the download event from the click that starts them. Uploads use the repo's fixture file and assert the name the UI shows.

Dialogs assert the dialog name, then the hidden state after confirm or Escape, and the data change when confirm is the contract.

Do not assert CSS classes, framework state, or private attributes that are not the product contract.

## Auth and storage

Use the setup project or storageState the suite already generates. Create it through the UI login or the test helper. Do not copy a production cookie into the repo.

Anonymous tests use a context without that state. A test that deletes a row creates that row, or uses a worker-specific fixture.

Do not clear storage the auth fixture needs. Do not write document.cookie unless an existing spec does that for a test-only cookie.

## Network and console

When the criteria require a clean browser, listen from the start of the test.

- Fail on console errors that are not in the repo's ignore list, and on page errors.
- Fail on status 500 from the app origin, and on 4xx the scenario did not expect.
- A scenario that expects 422 or 403 asserts that status and the visible message.

Mock a third party only when the config already mocks it. Do not mock the application API and then claim the UI works.

For websockets or server-sent events, wait for the visible update. Do not sleep for the socket.

Unroute any route you added if the context is reused.

## Screenshots and viewports

Capture the viewports the criteria and the config name. When responsive evidence is required, capture desktop and a mobile width the config already has.

Take the image after the ready assertion. Name it with the spec, viewport, and the execution or revision for this run. Do not overwrite an older execution and treat it as current.

Mask dates and other dynamic regions with the repo's mask list. Do not mask the region under test.

Use a locator screenshot for a component and a full-page screenshot only when the criteria ask for the page.

Update baselines only through the repo's snapshot command. A mismatch fails until the task accepts the new appearance.

## Flake diagnosis

A retry that passes is still a defect in the test or the product. Do not raise retries to go green.

- Timing: replace a sleep with a web-first assertion.
- Data: stop depending on another test's row.
- Animation: wait for the dialog's visible state, or use the config's reduced-motion project.
- Shared session: stop mutating one user from parallel workers.
- Server: fix the webServer url check. Do not sleep in the spec.

Keep the default timeout. Raise one assertion's timeout only when that product operation is known to be slower and the condition is correct.

Close contexts with the repo's fixtures so a local run does not leave a browser process behind.
