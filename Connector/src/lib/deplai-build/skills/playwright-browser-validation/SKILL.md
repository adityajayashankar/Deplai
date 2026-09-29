# playwright-browser-validation

## Mission

Make the generated product testable by Deplai's browser runtime. Deplai drives the running preview with Playwright: it reads accessibility snapshots, clicks elements by role and name, fills labelled inputs, checks layout, and verifies each core journey against real page state. Code that is semantic and deterministic is code that passes.

## Repository discovery

- Read the product spec journeys in the task context: each journey names the steps and the outcome Deplai will verify.
- Read the page components the journey touches to confirm every step has a reachable, named control.

## Implementation playbook

Semantics the journey agent relies on:
- Use real `<button>`, `<a href>`, `<form>`, `<label htmlFor>` + `<input id>` and `<select>` elements. Never make clickable `<div>`s.
- Give every control an accessible name that says what it does: "Add to cart", "Checkout", "Save product", "Sign in". Icon-only buttons need `aria-label`.
- One `<h1>` per page that names the page ("Products", "Your cart", "Manage products").
- Landmarks: `<header>`, `<nav aria-label="Main">`, `<main>`, `<footer>`.
- Lists of records render as `<ul>`/`<li>` or tables with header cells, so counts can be verified.

Observable outcomes:
- After a mutation, show the new state on the page (cart count in the header, the new product in the admin table, a confirmation message with `role="status"`).
- Keep state server-side (database or httpOnly cookie) so reloads show the same result.
- Empty states contain text such as "Your cart is empty" so the agent can tell empty from broken.

Determinism:
- No random ordering, no time-based content that changes between screenshots, no animations that hide content longer than 300ms.
- Seed data provides at least one record for every list a journey uses.

## Verification

- Every journey step maps to a visible control with a unique accessible name on the page where the step happens.
- Every journey outcome is visible as text or a count after the action, and survives a reload.
- No console errors or failed network requests on the journey pages.
- `npx tsc --noEmit` passes.

## Completion criteria

Every core journey in the spec can be completed by clicking named controls and filling labelled inputs, and its outcome is observable on the page and persisted.
