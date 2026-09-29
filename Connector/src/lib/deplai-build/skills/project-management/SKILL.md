# project-management

## Mission

Deliver a lightweight project management tool: projects containing tasks that move across a status board, with assignees, due dates and a clear view of what is overdue.

## Repository discovery

- Read the Prisma schema for Project, Task and Comment models, the task status and priority enums, and the relation to User for assignees.
- Read the spec journeys to learn which create, move and assign actions Deplai will verify.

## Implementation playbook

Pages:
- `/` dashboard (signed-in): my open tasks, overdue tasks (due date before today and not done), project progress bars (done / total via `_count` or `groupBy`).
- `/projects`: project cards with description, task counts and a "New project" form.
- `/projects/[id]`: board with one column per status enum value (for example TODO, IN_PROGRESS, DONE). Task cards show title, assignee initials, priority badge and due date (red when overdue). Each card has an accessible "Move to <status>" form; do not rely on drag and drop alone.
- `/projects/[id]/tasks/[taskId]` or an inline detail: description, assignee select, due date input, priority select and a comment thread.
- "New task" form on the board with title, assignee, priority and due date.

Rules:
- Validate titles and dates with zod; due dates are optional.
- Status and priority badges use consistent colours across pages.
- Revalidate the board and dashboard paths after every mutation.

## Verification

- Creating a task makes it appear in the correct column.
- Moving a task changes its column and the project progress after reload.
- Assigning a task shows it under that user's open tasks on the dashboard.
- Overdue tasks are highlighted.

## Completion criteria

Project and task journeys complete against persisted data, the board and dashboard stay consistent, and the board is usable on mobile (columns stack vertically).
