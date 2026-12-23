# Kodus AI

AI-powered code review platform. Monorepo with 4 NestJS/Next.js apps and 20 shared libs.

## Structure

- `apps/api/` - NestJS REST API (auth, code review orchestration, kody rules, integrations, permissions)
- `apps/web/` - Next.js 15 dashboard (App Router, Radix UI, React Query, NextAuth)
- `apps/worker/` - RabbitMQ consumer (webhook processing, code review execution, suggestion checks, monitoring crons)
- `apps/webhooks/` - Webhook ingestion (GitHub, GitLab, Azure Repos, Bitbucket, Forgejo). Fire-and-forget with outbox pattern
- `libs/` - 20 NestJS domain modules (core, code-review, ai-engine, agents, integrations, platform, identity, organization, etc.)
- Kody Runtime (boots the customer's app for a PR's base and head, runs probes, a deterministic gate decides, the result goes to the PR). Read the area's `README.md` before changing it, and its `AGENTS.md` for the rules:
    - `apps/runtime/` - control plane: `runtime-hub` (cell identity, WS + mTLS gateway, claims) and `runtime-worker` (DBOS workflows for Runs and environment setup). To run its dev stack on agent37 hosts: `scripts/runtime/dev-up.sh`, see `apps/runtime/AGENTS.md`
    - `apps/runtime-cell/` - the cell, in Go: agent, drivers (local-docker dev only, docker-gvisor, microvm), egress proxy, resolver, credential injector, observer
    - `libs/runtime/` - contracts, cell protocol (zod; the Go types are generated from it), gate, probes, entry points, run state, and the product-side module (`libs/runtime/api`: PR trigger, LLM gateway, settings)
    - `libs/runtime-publish/` - publishes a Run's result to the PR (one comment per PR, check run)
    - Start any Runtime task with the `kody-runtime` skill (`.claude/skills/kody-runtime/`): the docs index with each doc's status (`docs/runtime/README.md`), a Run step by step with the proof of each step (`docs/runtime/run-path.md`), every knob and its default (`docs/runtime/knobs.md`), and `scripts/runtime/run-trace.sh` to see where a Run stopped
- `libs/llm/` - In-repo LLM/BYOK layer (replaced the old `@kodus/kodus-common/llm` package). One format: a stored `BYOKConfig` routes to one resolved slot (`NormalizedModel`), and every call goes through the single `LLM.run` door. Providers: OpenAI, Anthropic, Gemini, Vertex AI, OpenAI-compatible. Full model in `libs/llm/README.md`

## Stack

- Node.js 24, TypeScript 7 for `tsc` (`@typescript/native`), with `typescript` installed as `@typescript/typescript6` for tools that need the compiler API (Nest CLI, ts-node), pnpm workspaces
- Backend: NestJS with `@golevelup/nestjs-rabbitmq`
- Frontend: Next.js 15 (App Router + Turbopack), Radix UI + TailwindCSS 4, React Query v5
- Databases: PostgreSQL (TypeORM) + MongoDB (Mongoose)
- Queue: RabbitMQ 4.3 (quorum queues); delayed retries wait in TTL quorum queues, no plugin
- Auth: JWT + refresh tokens, OAuth (GitHub/GitLab), SAML SSO, Team CLI keys (`kodus_*` prefix)
- Observability: OpenTelemetry, Pyroscope profiling, BetterStack heartbeats, Sentry
- LLM Providers: Anthropic, OpenAI, Google Gemini, Vertex AI, Novita (with BYOK support)

## Getting Started

- Node.js 24.24.0 required (`.nvmrc` at root). Run `nvm use` if you get version errors
- `pnpm run setup` - First-time project setup

## Commands

Everything runs via Docker (`docker-compose.dev.yml`):

- `pnpm run docker:start` - Start full dev environment (API + worker + webhooks + DBs)
- `pnpm run docker:start:api` - Start only API + databases
- `pnpm run docker:start:worker` - Start only worker + databases
- `pnpm run docker:start:webhooks` - Start only webhooks + databases
- `pnpm run docker:start:web` - Start web frontend
- `pnpm run docker:start:all` - Start all services including web
- `pnpm run docker:up:infra` - Start only infra (databases, RabbitMQ)
- `pnpm run docker:down` - Stop all containers
- `pnpm run docker:logs` - Follow logs (API, worker, webhooks)
- `pnpm run docker:logs:api` / `docker:logs:worker` / `docker:logs:webhooks` - Logs per service
- `pnpm run dev:restart` - Stop + rebuild + start
- `pnpm run dev:clean` - Full reset (prune + restart)
- `pnpm run test` - Jest test suite (API_NODE_ENV=test)
- `pnpm run build:apps` - Build all apps in parallel
- `pnpm run migration:generate` - Generate TypeORM migrations
- `pnpm run lint` - oxlint with auto-fix (`.oxlintrc.json`)
- `pnpm run format` - Prettier

## Architecture Patterns

- NestJS modules follow: Module > Controller > UseCase > Service/Repository
- Dependency injection via NestJS tokens (e.g., `JOB_PROCESSOR_SERVICE_TOKEN`)
- Path aliases: `@libs/*` for shared libraries, `@apps/*` for applications
- Apps communicate via RabbitMQ using outbox relay pattern for eventual consistency
- Idempotency via inbox pattern with claim/release mechanism
- Retry with exponential backoff + dead letter queues (max 5 retries)
- Permission system: RBAC with `@CheckPolicies()` decorator + `PolicyGuard`
- The cloud WAF answers 403 before the API to any body that looks like a SQL injection, except on the free-text write routes listed in kodus-infra `stacks/aws/waf/main.tf`. A new route whose body carries user-written text (instructions, prompts, code, YAML, shell commands) needs an entry there, with and without the `/api/proxy/api` prefix

## Key Concepts

- "Kody" is the AI agent that performs automated code reviews
- "Kody Rules" are custom review rules (per org, per repo, or from library)
- "Custom agents" are extra reviewers a team configures in the app (not in `kodus-config.yml`): instructions, files, skills and docs, tools. Skills and docs are read from the PR's target branch, or (custom agents only, never the main review) from another repository at its default branch or a set ref, never a ref the PR controls (`libs/code-review/infrastructure/agents/knowledge/`). User docs: `docs/en/how_to_use/code_review/custom_agents*.mdx`; evals: `evals/custom-agents/`
- Organization > Team > Members hierarchy
- Git integrations: GitHub, GitLab, Bitbucket, Azure Repos, Forgejo
- Project management integrations: Jira, Linear, Azure Boards
- Kody's chat with a member (`POST /agent/chat`) uses the API itself, as that member: any route with a summary and a DTO body is available to it, and a change runs only after they confirm. How it works and what is kept out: `libs/agents/infrastructure/services/agents/operations/README.md`
- "Dry Run" is a preview mode to test code review rules before enabling
- "Business Logic" ("Delivered as asked") checks a PR against the task it names, beside the review; every view (Cockpit, PR page, settings card) reads its run records. How it flows, and where each definition lives, in `libs/agents/business-validation/README.md`
- CLI reviews via team API keys (`x-team-key` header or `Bearer kodus_*`)

## Issues

- Issues are opened with the `bug-report` (defect) or `issue-draft` (everything else) skill, and built after `issue-design` has posted a design comment on them. All three live in the kodus-growth repository and install with `./bin/sync-skills.sh --global`.
- An issue body carries what was observed, measured and read in the code. It is not a specification of the fix. A cause stated in an issue holds only for the version it was read at: confirm it in the current code before changing anything, and correct the issue when it no longer holds. Never ship a fix for a cause you did not confirm yourself.
- The approach is decided in the design comment, not in the issue and not silently in code. Anything the issue or the design left as an open question gets resolved with its author before it is built.
- A PR that touches the review pipeline, the agent harness or Kody Rules carries eval evidence: the run link, and for an improvement, the metric the issue named against its baseline.
- The evals themselves (the rules, how to create one, where to look) are in `evals/README.md`.
- Templates live in `.github/ISSUE_TEMPLATE/`. Blank issues are disabled on the web form, but `gh issue create` bypasses templates, which is why the skills exist.

## PRs and comments

- A PR description fits in 20 lines: what changed, why, how it was verified, with links. An issue comment fits in 25 lines. Design comments carry a Mermaid diagram when the change crosses stages or services.
- No preamble, no restatement of the task, no closing summary. Cite `path/file.ts:line` instead of pasting code. Delete every sentence that does not change what the reader will do next.
