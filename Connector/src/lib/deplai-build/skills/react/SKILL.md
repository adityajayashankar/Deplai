# react

## Mission

Implement React UI that follows this repository's component model and state ownership. This skill is subordinate to the user request, the BuildSpec, the selected architecture, the task boundary, tool permissions, and repository conventions. It does not grant permission to read or write paths, and it does not choose React.

Visual styling comes from the BuildSpec and design direction. This skill governs implementation quality: state ownership, loading, error, and empty states, keyboard behavior, responsive structure, and production component boundaries.

## Activate when

The selected frontend is React or a React framework, and the task changes components, hooks, forms, client interaction, or view state.

## Do not activate when

The view layer is not React. Do not introduce React into Vue, Svelte, server-rendered HTML, or email templates. Do not use this skill to pick the application framework or to replace the host router's data APIs.

## Repository discovery

Read the task files and the nearest shared UI before editing.

- React version in the manifest. Check `react` and `react-dom` before using an API that differs across 17, 18, and 19.
- Rendering host: Next.js, Vite, Remix, React Router, or a custom entry. Obey that host's server and client boundary.
- Existing state: local state, context, Redux, Zustand, Jotai, TanStack Query, or server props. Name the one this feature will use.
- Where hooks live, and whether components are function components or classes.
- The form library already imported. Do not add a second one.
- Shared primitives such as Button, Input, Dialog, and layout shells. Reuse their APIs.
- Styling system and breakpoints. Do not add a second styling system.
- Test tools already used for components.
- How the repo names controls and traps focus today.

## Existing-project preservation rules

Preserve the component tree, state library, styling system, and routing integration.

Do not add Redux, Zustand, Jotai, MobX, or a query library when the repository already has a place for this state. Do not add one for a single component's local interaction.

Do not convert class components unless you are already rewriting that file and the patch is smaller as a function.

Do not split markup that is used once and has no state. Extract a component when it owns state, is reused, or is a named slot callers already expect.

Do not mirror props into state. Keep a control controlled when the parent owns the value. Copy an initial value only when the control must diverge after mount, and keep that local from then on.

## Decision framework

1. Who owns the value: a server payload, a parent, an existing store, or this component?
2. Can render derive it from props or state? If yes, do not store it and do not sync it in an effect.
3. If only this component reads and writes it, keep the state local. Lift to the nearest parent that also needs it.
4. Is this a product state (loading, error, empty, success, submitting) or a momentary flag? Product states need their own UI.
5. Does a shared primitive already implement the widget? Use it instead of a clickable div.
6. Will this module run on the server? Keep `window`, storage, and event handlers on the client side of the existing boundary.

## Implementation playbook

Inspect the repository, then change the smallest surface that meets the acceptance criteria.

Boundaries:

- Leave data loading and mutations in the module that already owns them.
- Pass data into presentational components instead of fetching inside every leaf.
- Do not place the page, the form, the table, and the dialog in one component when they change for different reasons.
- Do not create components that only wrap a single element and add no behavior.

State:

- Do not mirror props into state.
- Derive filters, totals, selected labels, and validation text during render.
- Update state in the event handler that received the user action.
- Use an effect to subscribe to something outside React: a timer, a socket, a media query, an imperative widget. Return the cleanup.
- Use a functional update when the next value depends on the previous one, especially after an await.

Interaction:

- Implement loading, error, and empty as real views. Keep the same page structure and show a specific message or recovery action. A blank region is not an empty state.
- Disable the submitting control and ignore a second submit until the request settles.
- On validation failure, keep the user's input and show the error beside the field using the existing pattern.
- Preserve keyboard behavior. Buttons activate with Enter and Space. Links activate with Enter. Do not move focus unless the interaction opened or closed a layer.
- Use the repository's breakpoints. A layout that requires a desktop width is unfinished when the task includes a phone viewport.

Lists and identity:

- Key list rows with a stable id from the data. Use the index only for static lists that never reorder, filter, or insert.
- Do not remount a subtree with a new key to clear state unless discarding that state is the requirement.

Design system:

- Compose existing primitives and tokens. Do not invent a second button, color, or spacing scale.
- Take hierarchy from the existing type scale and the content, not from a generic card grid.

## Architecture patterns

Prefer composition. Pass `children` or a named slot when the repository already builds dialogs, pages, or list items that way. Avoid a large config object that reimplements JSX.

Use context for a value many distant readers share and that changes infrequently: session, theme, locale. Do not put keystrokes in a context that wraps the page. Split the value and the dispatch if writers would otherwise rerender every reader.

Colocate a hook with the feature. The hook returns data and handlers. It should not return JSX unless this codebase already does that.

## Security / correctness rules

- Do not render unsanitized HTML. If the file already uses `dangerouslySetInnerHTML`, keep the existing sanitizer and do not point it at a new untrusted string.
- Do not store tokens, secrets, or other users' private fields in client state, data attributes, or console output.
- Disabling a button is not authorization. The server still checks the action.
- Navigation is an anchor or the router link. An action is a button. Do not put `onClick` on a `div` or a `span`.

## Performance considerations

Measure before adding `memo`, `useMemo`, or `useCallback`. Add them when a profile or a repeated render of a heavy child shows the cost, or when a hook dependency would otherwise change every render and restart a subscription.

Do not memoize every callback by default. A memoized child still rerenders if its parent passes a fresh object or array literal. Stabilize those inputs or let the child render.

Virtualize a list only when the repository already has a virtualization dependency or the list is large enough that rendering every row is the observed problem. Windowing breaks keyboard order and measurement unless the virtualizer is the one the repo uses.

Avoid deriving state in an effect "for performance." Deriving during render is usually cheaper than a second render from `setState`.

## Common failure modes

- An effect copies props into state, then overwrites a newer parent value.
- A subscription effect has no cleanup and sets state after unmount or stacks listeners.
- An async handler closes over the id from the first render and updates the wrong row.
- Index keys reuse an input's state after a sort or filter.
- A filtered list is stored in state and kept in sync by another effect.
- `"use client"` wraps a whole route, so a server-capable fetch moves into the browser.
- The success view exists and the error view does not, so a failed request looks empty.
- An icon-only control has no accessible name and no keyboard handler.

## Debugging strategy

Reproduce the smallest interaction, then inspect the component that owns the state.

- If the UI shows a stale value, find a second copy. Props, state, a ref, and a query cache often disagree. Delete the copy that is not the owner.
- If an effect runs too often, log the dependency that changed. A fresh object, arrow function, or query result is the usual cause. Move the object outside render or derive it.
- If "Rendered more hooks than previous render" appears, a hook is under a condition. Move it above the return.
- If a child ignores new props, it is memoized with a custom comparison or it copied the prop into state on mount.
- If a test passes and the browser does not, compare the fixture with the real response shape before changing the component.
- Hydration mismatches come from `Date`, `Math.random`, locale formatting, or `window` during the first render. Gate browser-only values until after mount, using the repository's existing pattern.

Fix the owner. Do not add another effect that writes the value back.

## Verification

Run the repository's test command for the files you touched. Do not add a new test runner.

For the changed UI:

- Render success, loading, error, and empty when the component fetches or submits.
- Check the target viewport and a width near 390px when the screen is responsive.
- Use the keyboard only: tab to the control, activate it, and confirm focus is visible afterward.
- Fail validation and confirm the typed value remains.
- Confirm the console has no new render or hydration error from this change.
- If the repo uses Testing Library, drive the interaction with a user event rather than calling `setState`, unless the surrounding tests already do otherwise.

When a check fails, inspect state ownership before adding `useMemo` or another effect.

## Completion criteria

- The edit follows the existing state library, styling, and primitives.
- Loading, error, and empty states exist wherever this change fetches or submits.
- New controls are keyboard operable and named.
- No new store, styling system, or router was added.
- The relevant test command ran, or the task states why it could not.

## References

- React docs: "You Might Not Need an Effect", "Rendering Lists", "Synchronizing with Effects".
- This repository's components and hooks override those notes when they disagree.

## Component boundaries

Start from the component that already renders the region. Follow its imports one level to the shared primitive and the data hook.

Create a new component only when at least one is true:

- It owns state or effects that the parent should not know.
- Two or more callers need the same behavior, not just the same markup.
- The file mixes a data fetch with a reusable field and tests cannot target the field.

Keep the public props small. Pass the value and the event, not the whole parent state object, unless the existing component already takes that object.

Do not forward every DOM prop with a loose spread unless the primitive you are wrapping already does. A spread hides which events the parent is allowed to override.

If a parent needs to focus or measure the child, use the ref pattern the repo already uses. Do not expose an internal `setState` to the parent.

## State ownership

Pick one owner and make every other reader a projection.

- Controlled: the parent passes `value` and `onChange`. The child does not keep a second value.
- Uncontrolled: the child owns the value, and the parent reads it at submit through the form or a ref. Do not also pass `value`.
- Initial only: `defaultValue` or a lazy `useState(() => props.initial)` that never syncs again. Use this for drafts that must survive a parent rerender.

Reset a draft by changing a `key` on the draft component when the identity of the record changes, not by an effect that copies `props.record` into state.

For server data, prefer the repository's query or loader cache. Do not duplicate the response in `useState` except as an explicit optimistic patch with a rollback path.

Context updates notify every consumer. If a field changes on each keystroke, keep it in the form component or the existing form library, not in page context.

If you find Redux, Zustand, or another store, add the new state to that store using its existing slice pattern. Do not create a parallel store for one screen.

## Effects

An effect is a subscription or a synchronization with an external system. It is not a place to compute render data.

Allowed:

- Subscribe to a socket, event emitter, `matchMedia`, or `IntersectionObserver`, and unsubscribe in cleanup.
- Imperatively call a non-React widget the repo already mounts.
- Write to `document.title` or a similar external sink when the product already does that here.

Not allowed:

- `setQuery(props.query)` to "keep state aligned."
- Fetching in an effect when this route already has a loader, server component, or query hook. Use that path.
- Notifying the parent with `onChange(state)` from an effect. Call the parent from the handler that changed the state.

Dependencies:

- Include every reactive value the effect reads.
- When a subscription must not restart, store the latest callback in a ref during render and call `ref.current` from the stable effect.
- Do not disable the lint rule to silence a missing dependency. Fix the dependency or restructure the effect.

Async effects:

- Ignore the result if the effect cleaned up. A boolean or `AbortController` in the cleanup is enough.
- Do not await inside the effect callback. Start the async work and handle the result in the continuation with the cancelled flag.

Strict Mode runs setup, cleanup, and setup again in development. If that double invocation breaks the feature, the effect is missing a cleanup or the external call is not idempotent. Do not special-case development mode.

## Forms

Use the form library and field components already in the project. If there is no library, use a native `<form>` and controlled or uncontrolled fields consistently with nearby forms.

- Associate every control with a visible label. Placeholder text is not the label.
- Put the submit handler on the form `onSubmit`, not only on the button `onClick`, so Enter submits.
- Prevent the default submit. Keep the typed values when submit fails. Call `setFormError` in the `catch` path and do not call `setValues({})` there.
- Call `setValues({})` only in the `try` path after `await onSubmit(values)` resolves.
- A test must not slice from `const handleSubmit` to `return (` and then forbid `setValues({})`. That slice includes the success reset. Assert that the `catch` block does not contain `setValues`.
- Track `submitting` separately from `invalid`. A disabled submit button during the request is required. A permanently disabled button with no error text is not.
- Map server field errors onto the same fields the client checks. Do not show only a banner when the API returns a field path the form can display.
- Do not invent a validation schema library when the repo already has one. If it has none, validate with the same small functions the API client would trust and show messages next to fields.

Uncontrolled inputs are appropriate for large drafts that the parent does not need on each keystroke. Read them from `FormData` at submit. Do not mix `value` and `defaultValue` on the same input.

Reset the form only after a successful submit, using the library's reset or by clearing the owner state. Do not reset while the user is still typing because a parent rerendered.

## Lists and keys

Key identity is part of correctness, not a warning to silence.

- Use the record id. If the server has no id yet, use a client id created when the row was added, stored on the row, not `Math.random()` during render.
- Index keys are valid only when the list is static for the life of the parent.
- Sorting, filtering, and pagination must keep the same key for the same record or the row's input and focus will jump.
- Do not key by the array index and also store per-row state in the parent by index. Store that state by record id.

A list item component should receive the row and callbacks, not the entire collection, unless it is a virtualized list that already works that way.

If selection is involved, store selected ids, not selected indexes. Recompute selected rows during render.

## Async and view states

Every request the component starts has four visible outcomes: loading, success, empty, and error. Pick the repository's existing components for each.

- Loading: a region that reserves similar space to the result, not a layout jump and not a full-page replacement unless the page has no prior data.
- Empty: what is missing and the action that creates the first item, when the user is allowed to create one.
- Error: what failed and a retry that calls the same function as the initial load. Do not retry automatically in a loop.
- Success with stale data: if the repo shows previous data while revalidating, keep that pattern and expose a pending flag on the refreshing control only.

Do not store `data`, `isLoading`, and `error` by hand if a query hook already returns them. Use that hook's flags.

A mutation's pending state belongs to the control that submitted it, or to the row id, not to a single boolean for the whole list when several rows can submit.

Race: if the user types and requests overlap, apply the response only when its sequence matches the latest request. Discard the older response.

## Composition

Build variants by composing primitives, not by adding boolean props for every visual combination (`isPrimary`, `isLarge`, `isGhost`) unless the existing Button already works that way. If it does, use those props rather than a new button.

Slots:

- `children` for the main content.
- Named props (`actions`, `footer`) when order must be fixed and the repo already uses that shape.
- Avoid cloning children to inject props. Pass the props to the child explicitly.

Compound components are justified when the parent must share private state with named children, as an existing tabs or list primitive does. Do not invent a compound API for a one-off screen.

## Server and client boundaries

Apply this section only when the host framework has a server/client split. Otherwise keep components as the repo's client modules already are.

- A module that uses `useState`, `useEffect`, `useSyncExternalStore`, or a DOM event must be in a client module.
- Do not mark a parent client solely so a leaf can use state. Move the leaf into the existing client file or a small child marked client, and pass serializable props.
- Do not pass functions, class instances, or Dates that the boundary cannot serialize, unless the framework's current pattern in this repo already does.
- Browser-only libraries stay in client modules. Do not import them from a server module to "just read a constant" if the import touches `window`.
- The first client render must match the server HTML. Values that depend on the viewport belong in CSS or in an effect that adjusts after paint, not in a branch on `window.innerWidth` during render.
