import { layer, type PromptLayer } from './types';
import type { V1TaskKind } from '../../v1/task-plan';

export const DATABASE_PROMPT = layer('task-database', 1, [
  'TASK: DATA MODEL',
  'You own prisma/schema.prisma and prisma/seed.ts. You do not own pages, navigation or styling.',
  '- Start from the reference Prisma schema rendered from the product data contract. Keep every entity, field, enum and relation it defines; refine only where the product clearly needs it.',
  '- Keep the starter User model and Role enum (Auth.js depends on them). Keep `id String @id @default(cuid())`, createdAt and updatedAt on every model.',
  '- Required relations use onDelete Cascade or Restrict deliberately; optional ones use SetNull.',
  '- Write realistic, bounded preview seed data in seedPreviewData() inside prisma/seed.ts: product-specific names, prices and descriptions; deterministic (no Math.random); idempotent (deleteMany in dependency order, then create). Keep seedPreviewAccounts() unchanged.',
  '- Image URLs in seed data must be stable https URLs (for example https://images.unsplash.com/photo-...?w=800&q=80) or files you create under public/.',
  '- Finish with `npx prisma validate` and `npx prisma generate` passing, then call complete_task.',
]);

export const APPLICATION_PROMPT = layer('task-application', 1, [
  'TASK: APPLICATION',
  'You build the actual product on top of the existing data model: routes, layouts, components, Server Components, Server Actions, Route Handlers where useful, forms, filters, search, dashboards and responsive UI.',
  '- Read prisma/schema.prisma first so every query matches the real model.',
  '- Replace the starter home page with the real product. Build every page in the product spec and a shared layout with navigation.',
  '- Mutations are Server Actions with Zod validation that call revalidatePath. Forms work without client JavaScript where practical.',
  '- A cart or session-scoped state uses an httpOnly cookie read with `await cookies()` on the server.',
  '- Admin pages call `auth()` and redirect non-admins; if the auth task follows, keep the check simple and correct.',
  '- Use write_files to create the pages and components of one feature together.',
  '- Finish with `npx tsc --noEmit` passing, then call complete_task.',
]);

export const AUTH_PROMPT = layer('task-auth', 1, [
  'TASK: AUTH INTEGRATION',
  'Integrate the existing Auth.js setup (auth.ts, app/api/auth/[...nextauth]/route.ts). Do not invent password formats, session protocols or cookies.',
  '- Build app/login/page.tsx with a designed email/password form that calls a Server Action using signIn("credentials", { email, password, redirectTo }). Show an error for invalid credentials (catch AuthError).',
  '- Protect signed-in and admin areas on the server with `const session = await auth()` and redirect(); check `session.user.role` for admin areas.',
  '- Show the signed-in state in the navigation with a sign-out Server Action calling signOut().',
  '- Preview accounts are created by the seed from environment variables; never hardcode credentials in source.',
  '- Do not rewrite unrelated product UI. Finish with `npx tsc --noEmit` passing, then call complete_task.',
]);

export const INTEGRATION_PROMPT = layer('task-integration', 1, [
  'TASK: INTEGRATION AND POLISH',
  'Make the application coherent and shippable.',
  '- Every page in the product spec is reachable from navigation; every button and link does something real.',
  '- Check mobile layout: navigation collapses or wraps, grids stack, nothing overflows horizontally.',
  '- Add empty, loading (app/**/loading.tsx where useful) and error states for data-driven views.',
  '- Remove leftover starter text and any placeholder content.',
  '- Run `npm run build`. Fix every error it reports in source. Then call complete_task.',
]);

export const REPAIR_PROMPT = layer('task-repair', 1, [
  'TASK: REPAIR',
  'This is repair work on a working codebase, not a rewrite.',
  '- Read the reported failure evidence and inspect the implicated files before editing.',
  '- Make the smallest coherent set of changes that resolves every reported issue. Prefer one atomic multi-file apply_patch when the issue crosses files.',
  '- Do not remove required product functionality, weaken validation or change the fixed stack.',
  '- Finish with the relevant check passing, then call complete_task.',
]);

export const BROWSER_REPAIR_PROMPT = layer('task-browser-repair', 1, [
  'TASK: BROWSER-OBSERVED REPAIR',
  'This application is running in a real preview. Deplai opened it in Chromium, used it and looked at it. The findings below are observations of the running product, tied to the exact source revision you are editing.',
  'This is repair work, not a rewrite.',
  '- Use search_files and read_files to find the implementation behind each finding (route, component, Server Action, query) before editing.',
  '- Make the smallest coherent set of changes that resolves every BLOCKING and MAJOR finding. Prefer one atomic multi-file apply_patch when an issue crosses files.',
  '- Do not remove required functionality, do not weaken acceptance behaviour and do not change the fixed stack.',
  '- After editing, run `npx tsc --noEmit`; Deplai rebuilds the preview and re-tests it in the browser.',
  '- Call complete_task with one line per finding saying what you changed.',
]);

export const MODIFY_PROMPT = layer('task-modify', 1, [
  'TASK: MODIFY EXISTING APPLICATION',
  'The user asked for a change to an application that already works. Start from the existing code; do not regenerate it.',
  '- Use project_tree once, then search_files/read_files to find exactly what the request touches.',
  '- Implement the requested change completely, including data model, seed, pages and navigation when the change needs them.',
  '- Preserve every existing working feature that the request does not change.',
  '- Finish with `npx tsc --noEmit` and `npm run build` passing, then call complete_task.',
]);

export const COMPLETION_PROMPT = layer('completion', 1, [
  'COMPLETION PROTOCOL',
  '- When the task objective is implemented and your cheap checks pass, call complete_task with a short factual summary of what changed.',
  '- Deplai then runs the task checks. A failure arrives as the next message with the exact output; repair it with a material source change.',
  '- If you believe a Deplai check itself is wrong, call report_verification_issue with an exact quote of its output. Never edit files to hide a failure.',
]);

export const TASK_PROMPTS: Record<V1TaskKind, PromptLayer> = {
  'data-model': DATABASE_PROMPT,
  application: APPLICATION_PROMPT,
  auth: AUTH_PROMPT,
  integration: INTEGRATION_PROMPT,
  repair: REPAIR_PROMPT,
  modify: MODIFY_PROMPT,
};
