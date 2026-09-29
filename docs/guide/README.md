# DeplAI Client Documentation

This directory contains the customer-facing documentation embedded directly in the DeplAI application dashboard at **Dashboard → Documentation** (`/dashboard/documentation`).

It explains DeplAI from the user's perspective: describing an application, the autonomous build experience, working with previews, automatic quality checks, requesting modifications, inspecting files, downloading codebases, and managing workspace billing and organizations.

Internal engineering implementation details, container runtimes, model routing internals, database schemas, and service credentials belong exclusively in the engineering handbook under [docs/internal/](../internal/README.md) and must not be mixed into this guide.

---

## Information Architecture

The client documentation is structured into the following sections:

### Getting Started
1. [What is DeplAI?](introduction.md)
2. [Create your first application](getting-started.md)
3. [Understanding your workspace](workspace.md)
4. [Preview your application](preview.md)
5. [Why DeplAI](why-deplai.md)

### Building Applications
6. [Writing a good request](writing-a-good-request.md)
7. [How DeplAI builds applications](how-it-works.md)
8. [Application data and demo content](application-data.md)
9. [Authentication and roles](authentication-and-roles.md)
10. [Automatic application improvement](automatic-improvement.md)

### Working With Your Application
11. [Files](files.md)
12. [Application versions](versions.md)
13. [Checks](checks.md)
14. [Activity](activity.md)
15. [Download code](download-code.md)

### Improving an Application
16. [Request changes](request-changes.md)
17. [Retry a build](retry-a-build.md)
18. [Ask DeplAI to fix](ask-deplai-to-fix.md)
19. [Modify an existing application](modify.md)

### Application Quality
20. [Application quality](application-quality.md)

### Projects and History
21. [Projects, conversations, and history](projects-and-history.md)

### Troubleshooting
22. [Troubleshooting](troubleshooting.md)

### FAQ and Reference
23. [Terminology and concepts](concepts.md)
24. [Frequently asked questions](glossary.md)

### Account and Governance
25. [Plans and billing](billing.md)
26. [Organizations](organizations.md)
27. [Security and data handling](security-and-data.md)

---

## Publishing Guide Changes

The dashboard reads a statically embedded bundle rather than raw Markdown at runtime. After editing any documentation file in `docs/guide/`:

1. Run the embedding script from the `Connector/` directory:
   ```bash
   cd Connector
   npm run docs:embed
   ```
2. Verify tests:
   ```bash
   npm run test:docs
   ```
3. Commit both the modified Markdown files and the generated bundle at `Connector/src/features/docs/guide-pages.ts`.
