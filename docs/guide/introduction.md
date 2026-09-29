# What is DeplAI?

DeplAI is an autonomous application builder.

You describe the product you want in ordinary language. DeplAI creates the application, runs it, evaluates important behavior, improves material issues it finds, and gives you an interactive preview plus the generated source.

You choose the product. DeplAI manages the implementation.

```mermaid
flowchart LR
  A[Describe the application] --> B[DeplAI builds it]
  B --> C[Preview becomes available]
  C --> D[DeplAI tests and improves]
  D --> E[Review and request changes]
  E --> F[Inspect or download source]
```

You do not need to specify a frontend framework, backend framework, data library, authentication library, or build tooling. Describe who will use the application, what they should be able to do, and how it should feel.

## What you can build

DeplAI is suited to product-shaped applications: stores, booking systems, dashboards, internal tools, membership sites, and similar software with pages, data, and workflows.

Example:

> Build a project management app for a small design agency. I need projects, tasks, due dates, team members, status filters and a dashboard.

DeplAI turns that request into a running application you can open, review, change, and download.

## What DeplAI does

After you submit a request, DeplAI:

1. Understands the requested product.
2. Identifies important pages, data, and workflows.
3. Creates the application.
4. Starts a working preview when the application can run.
5. Checks important user journeys and how the product presents on desktop and mobile.
6. Improves material problems it discovers.
7. Saves application versions as work progresses.

A preview becoming available is not the same as **Ready**. Preview means you can look at the running application. Ready means DeplAI has also completed its required application checks successfully.

## What you keep control of

You review the preview, inspect files, request changes, and decide when the result is good enough to take further. Automated checks improve the generated result; they do not replace your review of important behavior before you launch the product yourself.

DeplAI does not currently publish a generated application to a production host or custom domain from the builder. You can download the source and continue outside DeplAI. Connecting an existing GitHub repository or ZIP and deploying it to AWS is a separate workspace service. See [Can I deploy from DeplAI?](glossary.md#can-i-deploy-directly-from-deplai).

## Where to start

1. [Create your first application](getting-started.md)
2. [Writing a good request](writing-a-good-request.md)
3. [How DeplAI builds applications](how-it-works.md)
4. [Automatic application improvement](automatic-improvement.md)

Related: [Why DeplAI](why-deplai.md) | [Your workspace](workspace.md) | [FAQ](glossary.md)
