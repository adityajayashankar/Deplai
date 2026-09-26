# Phases 24–27: Analytics, runtime mutation, browser QA, and visual QA

Status: PASS for local contract tests. These specialists were not run against a live preview or a real browser.

## Implemented

- Analytics writes `.deplai/analytics/kpis.yaml` and `.deplai/analytics/events.yaml` from the product. Studio, subscription, CRM, report, and operations products get different events. A KPI is a query over `analytics_events`. With no rows the result is unavailable. The recorder does not embed a placeholder number.
- Runtime mutation diffs service, route, resource, environment, secret, and health changes. Adding Redis and a worker provisions that resource and starts the worker. Existing database rows and the preview session stay. A failed provision restores the previous revision and manifest. The mutation requires a checkpoint, worktree, and new revision.
- Browser QA builds flows from acceptance-criteria IDs, including the organization invite flow. Each run gets its own browser context and must target the frozen HTTPS preview revision. A seeded failure records the step, expected value, actual value, console text, and a redacted network excerpt. The report contains no source writes. Cookie values are redacted.
- Visual QA checks hierarchy-related layout evidence: overflow, spacing against the design scale, contrast, mobile layout, and generic stat-card repetition. Findings name the route, viewport, rule, expected behavior, and frontend owner. A normal review does not replace the design system.

## Tests

`npx tsx --test src/lib/deplai-build/quality-loop.test.ts`: 4 passed.

`npx eslint` on the new modules: clean.

## Not proven

A live preview mutation, Playwright against the preview origin, or a screenshot review of a rendered page.
