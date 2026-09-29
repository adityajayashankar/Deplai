# How DeplAI builds applications

After you submit a product request (and any follow-up answers), DeplAI builds a real application—not a static mock.

## What happens

1. **Understand the requested product.** DeplAI interprets who the users are, what they need to do, and what the application must remember.
2. **Identify pages, data, and workflows.** It plans the product shape from your description.
3. **Create the application.** Implementation details are chosen and managed for you.
4. **Start a working preview** once the application can run.
5. **Evaluate important user journeys** against the running product.
6. **Review desktop and mobile presentation.**
7. **Identify material problems** such as broken flows, missing required features, or serious layout issues.
8. **Improve the application** when those problems are found, then check again.
9. **Save application versions** during the process so earlier work is not discarded.

```mermaid
flowchart TD
  A[Your request] --> B[Understand the product]
  B --> C[Create the application]
  C --> D[Start preview]
  D --> E[Check journeys and presentation]
  E --> F{Material issue?}
  F -->|Yes| G[Improve and save a new version]
  G --> D
  F -->|Required checks pass| H[Ready]
```

You can inspect a preview as soon as one is available. Required checks continuing in the background do not mean the application is hidden until everything is finished. See [Preview your application](preview.md).

## What DeplAI does not ask you to choose

You are not asked to pick a programming framework, data library, or authentication library. If DeplAI needs a product decision—such as who may administer the app—it asks in the conversation.

## Builds in a conversation

Each submission that starts work is a **build**:

| Kind of build | Starts from |
| --- | --- |
| First build | Your accepted product request |
| Retry | The same accepted request, as a new attempt |
| Fix | The unsuccessful build and its failure information |
| Modify | A **Ready** application version plus your change request |

Previous builds remain in the conversation. See [Retry, Fix, and Modify](retry-a-build.md), [Ask DeplAI to fix](ask-deplai-to-fix.md), and [Modify](modify.md).

## After the builder

Saved source remains available after a temporary preview stops. Download a version when you want to work with the application outside DeplAI.

DeplAI Agent does not currently attach a generated application to production hosting. AWS deployment remains a separate service for a connected repository or ZIP. See [FAQ](glossary.md#can-i-deploy-directly-from-deplai).

Related: [Automatic application improvement](automatic-improvement.md) | [Application data](application-data.md) | [Authentication and roles](authentication-and-roles.md)
