# DeplAI Documentation

DeplAI documentation is organized into two distinct tracks: client-facing product documentation and internal engineering documentation. Do not mix them.

---

## 1. Client Product Documentation

Start here if you are evaluating, onboarding, or using DeplAI:

- **[Client Guide](guide/README.md)** (`docs/guide/`) — Polished, customer-facing product documentation covering:
  - What DeplAI is and what you can build
  - How to create an application and write effective requests
  - How DeplAI autonomously creates, runs, tests, and improves applications
  - Working with live interactive previews
  - Inspecting generated files and downloading codebases
  - Requesting changes, retrying builds, and fixing issues
  - Version history and project management
  - Troubleshooting and frequently asked questions
  - Plans, billing, organizations, and security/data handling

These pages are embedded directly into the application dashboard at **Dashboard → Documentation** (`/dashboard/documentation`). After editing Markdown in `docs/guide/`, compile the bundle:
```bash
cd Connector
npm run docs:embed
npm run test:docs
```

---

## 2. Engineering and Implementation Documentation

Start here for platform architecture, development, and operational details:

- **[Internal Handbook](internal/README.md)** (`docs/internal/`) — Authoritative team handbook covering services, pipelines, data models, environment variables, local Docker Compose configurations, and known gaps.
- **[Product Overview](product-overview.md)** — Architectural background, problem statement, vision, and system boundaries.
- **[Technical Architecture](technical-architecture.md)** — Level-1 system design, frameworks, service responsibilities, persistence, and trust boundaries.
- **[Agent Architecture](agent-architecture.md)** — Workflow orchestration, validation engines, and fallback design.
- **[Architecture and Execution Flows](architecture.md)** — Component communication, authentication tokens, and execution traces.
- **[API Reference](api-reference.md)** — Service endpoints, WebSockets, and payloads.
- **[AI Platform](ai-platform.md)** — Gateway routing, credentials vault, and metering internals.
