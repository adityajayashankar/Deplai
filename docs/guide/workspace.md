# Understanding Your Workspace

The DeplAI workspace is where you create, preview, review, and manage your applications. In-app documentation is always available at **Dashboard → Documentation**. Application building is located under **Services → DeplAI Agent**.

---

## Conversations

A **conversation** is a dedicated product thread in DeplAI. Each conversation encapsulates the complete lifecycle of one product:

- Your initial application description and any follow-up clarification answers.
- The sequence of **builds** DeplAI executed.
- The saved **application versions** generated along the way.
- The live interactive preview, source files, automated checks, and activity logs.

Opening an existing conversation allows you to review its full history, view earlier versions, or continue modifying the application. Starting a new conversation begins a fresh application thread.

---

## Builds

A **build** represents a single execution cycle in a conversation:

- **Initial build:** DeplAI's first attempt to create the application from your product description.
- **Retry:** A fresh build attempt from the same product request when an earlier build failed or was interrupted.
- **Fix:** A targeted build that uses an unsuccessful build and its recorded failure details as the starting point for repairs.
- **Modify:** A build that starts from an existing Ready version to apply a new change request.

Builds are labeled with clear customer statuses such as **Building**, **Starting preview**, **Preview available**, **Checking application**, **Improving application**, **Ready**, or **Needs attention**.

---

## Application versions

Whenever DeplAI creates an initial application, repairs a material issue, or applies a modification, it preserves the resulting codebase as a distinct **application version** (also referenced as a revision in the inspector).

Application versions ensure that:
- Your past working code is never overwritten or lost.
- The code you inspect in **Files** matches the exact application you are viewing in the **Preview**.
- You can compare differences between versions (**Diff**) or download the source code for any specific version.

---

## The Inspector panel

When reviewing a build in your conversation, the inspector provides four dedicated panels:

| Panel | What it provides |
| --- | --- |
| **Preview** | An interactive view of the running application for the selected build. |
| **Files** | A complete source code browser for the selected application version, with support for file diffs and source downloads. |
| **Logs** | Real-time operational activity updates (such as building, updating data, starting preview, and checking workflows). |
| **Checks** | The status of automated product verification checks, including start-up health, workflow tests, and responsive layout evaluations. |

---

## Connected projects and repositories

In addition to building new applications from natural language in DeplAI Agent, your workspace can organize connected GitHub repositories and ZIP projects for security analysis and infrastructure planning. These connected repositories are managed independently from your conversational application builds.

Related: [Create your first application](getting-started.md) | [Projects, conversations, and history](projects-and-history.md) | [FAQ](glossary.md)
