# accessibility

## Mission

Make the changed UI operable and understandable without a pointer, using the semantics and primitives this repository already has. This skill is subordinate to the user request, the BuildSpec, the selected architecture, the task boundary, tool permissions, and repository conventions. It does not grant permission to read or write paths.

Visual styling comes from the BuildSpec and design direction. This skill governs structure, keyboard behavior, focus, names, and form and dialog behavior. Do not restyle the product to satisfy a generic theme.

## Activate when

The task changes screens, controls, dialogs, navigation, or forms that a person operates.

## Do not activate when

The task is a backend-only change with no user-visible control. Do not add ARIA to API responses. Do not treat accessibility as a reason to replace the design system.

## Repository discovery

Before editing, find the primitives the screen should use.

- Buttons, links, inputs, dialogs, menus, and tabs that already exist. Use their props for labels, focus, and keyboard behavior.
- How forms associate labels and errors today.
- Whether a skip link, landmarks, or a heading order is already established in the layout.
- Any axe, eslint-plugin-jsx-a11y, or Playwright accessibility check the repo runs.
- The target viewports. A control that only appears on hover must have a keyboard path.
- Reduced-motion handling, if a stylesheet already has it.

Do not add a second dialog or menu implementation.

## Existing-project preservation rules

Preserve the component library's semantics. If the design system button renders a button element, use it. Do not rebuild it as a div with a role.

Do not add an accessibility overlay, a widget plugin, or a new headless library when the repo has the primitive.

Do not change copy or visual hierarchy beyond the task and the design direction. Accessibility fixes name and behavior. They do not invent a new layout.

If the repo's primitive is inaccessible, fix that primitive when the write boundary includes it. Otherwise use it correctly and record the gap. Do not fork a private copy.

## Decision framework

1. Is there a native element for this interaction? Use it.
2. If a primitive wraps that element, use the primitive.
3. What is the accessible name, and is it visible text, a label, or an existing label prop?
4. Where does focus start, and where does it return when this layer closes?
5. What happens on Escape, Tab, and Shift+Tab?
6. How is a new error or status announced without moving focus unexpectedly?

## Implementation playbook

Prefer native interactive elements before ARIA abstractions. For an action use a button. For navigation use a link. Do not make a div keyboard-interactive unless the existing primitive already encapsulates that behavior and you are using the primitive.

Names:

- Every control has an accessible name. Visible text is the name. Icon-only buttons use the primitive's label prop or `aria-label` with a specific verb, not "button" or "icon".
- Do not repeat the visible text in `aria-label`. That replaces the visible name.
- Placeholder text is not a label. Keep a visible label associated with the input.
- Informative images have alt text. Decorative images have empty alt or the repo's decorative prop.

Structure:

- One h1 for the page. Do not skip heading levels to get a font size. Use the type style on the correct heading.
- Use existing landmarks: header, nav, main, footer. Do not nest a second main.
- Tabular data uses the repo's table primitive or a real table with header cells. Do not fake a table with divs.

Keyboard and focus:

- Tab order follows the visual order. Do not use a positive tabIndex.
- Keep a visible focus ring. Do not remove outlines unless the design system already has a visible focus-visible style on that surface.
- When a dialog opens, move focus into it and keep Tab inside it using the existing dialog. On close, return focus to the control that opened it.
- Escape closes the topmost dialog or menu and nothing else.
- Do not invent arrow-key behavior on ordinary links. Use the keyboard pattern the existing menu or tabs primitive implements.
- A control shown on hover is also shown on focus.

Forms and errors:

- Tie the error to the field with the form component's error prop or aria-describedby.
- Mark the field invalid through the component's prop when it has one.
- Do not clear the field when validation fails.
- A form-level error uses the repo's error region. Move focus to the first invalid field only if existing forms do that.
- Required state is in the label or required prop, not color alone.

States:

- A loading button keeps its accessible name and uses the primitive's loading or busy state. Do not replace the button with an unnamed spinner.
- Loading, error, and empty regions include text.
- Disabled is not a substitute for an error message when the user needs to know why the action is unavailable.
- Do not shrink an icon button below the design-system hit area.

Responsive and motion:

- A mobile menu and a desktop nav both open, take focus, and close from the keyboard.
- The main task at about 390px wide does not require horizontal scrolling.
- New animation honors prefers-reduced-motion using the repo's existing mixin. State changes still apply immediately.

Do not add ARIA roles that duplicate a native element.

## Architecture patterns

Put name, focus return, and Escape behavior inside the shared primitive. Callers pass a label and children. They do not reimplement a focus trap on each screen.

Announce status through the layout's existing polite live region when one exists. Do not mount a second live region per toast.

## Security / correctness rules

- Accessible names must not include secrets, tokens, or another user's private data.
- Hiding a control is not authorization. Removing it from the accessibility tree does not enforce the rule.
- Do not put the only copy of an error in a title attribute or a placeholder.
- aria-hidden must not hide a focused element or an ancestor of the focused element.

## Performance considerations

A virtualized list must keep a keyboard path through the items, using the virtualizer the repo already has. Do not add virtualization as part of an accessibility fix.

Infinite loading needs a named control the keyboard can reach, not only a scroll listener.

## Common failure modes

- A div with onClick and no key handler, role, or name.
- An icon button named "icon" or not named.
- Focus moved into a dialog and never returned.
- A dialog that ignores Escape, or Escape that closes a parent route.
- An outline removed with no visible replacement.
- Placeholder-only inputs.
- Errors shown by a red border without text.
- A toast that disappears before it can be read and is not announced.
- Heading levels chosen for font size.
- A mobile dialog that never receives focus.
- A positive tab index used to patch source order.

## Debugging strategy

Use the keyboard only before adding attributes.

- If Tab skips a control, it is not a button or link, it is disabled, or it is removed from the tab order.
- If the name is wrong, inspect the accessibility tree. aria-label overrides visible text.
- If focus disappears, the focused node unmounted. Return focus before unmount, or move focus in the same turn as the close.
- If Tab leaves a dialog, the trap is not the one the primitive provides. Use the primitive.
- If a checker reports a duplicate id, fix the id. Do not suppress the rule.
- If contrast fails, switch to an existing text token for that surface. Do not add a one-off color.

## Verification

Run the repo's accessibility lint or axe check when one exists. A missing checker does not replace a keyboard pass.

Keyboard-only pass:

- Reach every new control in visual order.
- Activate it from the keyboard.
- Confirm the focus ring is visible.
- Open and close a dialog or menu with Escape.
- Confirm focus returns to the opener.
- Tab does not leave a modal while it is open.

Also check:

- Accessible names for icon buttons and inputs.
- Labels and text errors for new fields, including a failed submit.
- Heading order on the page.
- The narrow viewport: the same controls are reachable without horizontal scrolling for the main task.
- Reduced motion, when you can emulate it: a new animation does not run.

When Playwright or axe is available, assert the name, the focused element, and the dialog state. Do not treat a present DOM node as a pass.

If a check fails, fix the primitive or the caller. Do not add aria-hidden to silence it.

## Completion criteria

- New actions are buttons and new navigations are links, or the existing primitive that renders those elements.
- Each new control has a specific accessible name.
- Dialogs and menus take focus, contain Tab, close on Escape, and return focus.
- Form fields have labels and text errors.
- Focus remains visible.
- The keyboard pass was done, and the repo's accessibility check ran when it exists.

## References

- WAI-ARIA Authoring Practices for a widget only when no native element and no repository primitive exist.
- The repository's button, dialog, and form primitives override generic ARIA examples.

## Semantics and names

Prefer this name order: visible text inside a native control, a label tied to the input, aria-labelledby pointing at visible text, then aria-label only when there is no visible text.

Icon buttons name the action ("Close dialog", "Delete invoice"), not the glyph. A tooltip is not a substitute for the name.

A link goes to a URL, including a client route. A button submits, changes state, or opens a layer. Do not use a link with an empty href and a click handler.

The layout keeps a single h1. A card title is a lower heading or the design-system text style, not another h1. When two nav landmarks exist, name them ("Primary", "Footer").

Tables use header cells. Sort buttons include the column and the direction in the name. Do not use a table for layout.

Text that should be announced but not shown uses the repo's visually hidden style. Do not use display:none for that text, and do not hide the only label.

## Keyboard and focus

Tab moves between controls. Arrow keys apply only inside a composite widget the existing primitive supports.

Opening a layer moves focus to the first control or to the dialog itself, matching the primitive. Closing returns focus to the opener. Store the opener if it might rerender.

After deleting an item, move focus to the next item or the list, not to the document body.

Do not remove focus on mouse down to hide the ring. Use focus-visible when the stylesheet already has it.

A skip link, when the layout has one, stays the first focusable control and becomes visible on focus. Do not add a second skip link.

tabIndex of 0 is a last resort for a custom widget that already exists as a primitive. Prefer a native control. Never use a positive tabIndex.

## Dialogs and menus

Use the repository dialog.

- Label it by its visible title.
- Move focus inside on open and back on close.
- Keep Tab inside while it is open.
- Close on Escape and on the close button.
- Leave background content inert while it is open.

Do not close the dialog when focus moves into a menu portaled from inside it. Check the primitive before adding a focus-out handler.

Menu buttons open menus. Items match the primitive. Escape closes the menu. A list of navigation links is a nav, not a menu.

A disclosure (mobile nav, accordion) sets expanded state on its button. A sheet that blocks the page is a dialog and follows the dialog focus rules. An off-screen div that never receives focus is not a mobile nav.

## Forms and errors

Each input has one visible label. Group radios or checkboxes with a fieldset and legend, or the form component's group label.

Render the error in the DOM when the field is invalid. Connect it to the input. Do not rely on a red border or an unlabeled icon. A summary at the top is extra; fields still have their own messages.

Set type, name, and autoComplete to real values such as email or current-password. Do not disable autofill for appearance.

Disabled fields are not submitted. Read-only fields are. Use the attribute the task actually needs.

## Status and live regions

Use a polite live region for status that appears away from focus: saved, deleted, disconnected. Use an assertive region only when the repo already does for interrupting errors. For form errors, prefer the field message or the existing error summary.

Do not put a live region on something that changes on every keystroke. Announce a loading transition once, not on a timer.

A toast is not the only place an error lives if the user must act on it. Keep the error in the form or the page until it is resolved.

Do not nest status and alert roles.

## Contrast and motion

Use the text token that already has contrast on that surface. If a token fails, change the token source or pick another existing token. Do not add a one-off color on the component.

Do not communicate selection by hue alone. Pair it with the design system's selected style or text.

New motion stays short and is disabled under prefers-reduced-motion. Do not animate focus.

At 200 percent zoom the main task should not need two-axis scrolling. Fix overflow and long unbreakable strings.
