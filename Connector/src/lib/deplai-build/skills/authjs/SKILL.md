# authjs

## Mission

Integrate the product with the Auth.js (next-auth v5) setup that ships in the Deplai starter. Use framework primitives only: no custom password formats, token schemes, session tables or cookies. Deplai verifies sign-in, protected pages and sign-out in the browser with seeded preview accounts.

## Repository discovery

- Read `auth.ts`, `app/api/auth/[...nextauth]/route.ts`, `prisma/seed.ts` and `app/layout.tsx` together.
- `auth.ts` exports `handlers`, `auth`, `signIn`, `signOut`, uses the Credentials provider with bcrypt against `User.passwordHash`, JWT sessions, and `pages.signIn = '/login'`. `session.user.role` carries the Role enum value.
- Preview accounts come from environment variables in `seedPreviewAccounts()`. Never hardcode credentials.

## Implementation playbook

Sign-in page (`app/login/page.tsx` + Server Action):
```ts
'use server';
import { AuthError } from 'next-auth';
import { signIn } from '@/auth';
export async function login(_state: string | undefined, formData: FormData) {
  try {
    await signIn('credentials', { email: formData.get('email'), password: formData.get('password'), redirectTo: String(formData.get('redirectTo') || '/') });
  } catch (error) {
    if (error instanceof AuthError) return 'Invalid email or password.';
    throw error; // lets the redirect through
  }
}
```
Use a small Client Component with `useActionState(login, undefined)` to show the error. Label the inputs "Email" and "Password" and the button "Sign in".

Protecting pages (server side, in the page or a layout):
```ts
import { auth } from '@/auth';
import { redirect } from 'next/navigation';
const session = await auth();
if (!session?.user) redirect('/login?redirectTo=/admin/products');
if (session.user.role !== 'ADMIN') redirect('/');
```
Protect Server Actions the same way; never trust hidden form fields for roles.

Sign-out: a form in the header with a Server Action that calls `await signOut({ redirectTo: '/' })`. The header shows "Sign in" when signed out and the user's name plus "Sign out" when signed in (read `await auth()` in the Server Component header).

## Verification

- `npx tsc --noEmit` passes.
- `/login` renders an email/password form; submitting a seeded preview account redirects to the protected area.
- Visiting a protected route signed out redirects to `/login`.
- Sign out returns to a public page and the protected route redirects again.

## Completion criteria

Sign-in, protected areas, role checks and sign-out work end to end using only the starter Auth.js configuration, with no custom cryptography or session code.
