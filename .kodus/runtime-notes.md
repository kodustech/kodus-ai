# Kody Runtime environment of kodus-ai

Booted by `.kodus/workspace.runtime.yaml` and `.kodus/runtime/compose.yml`.

## Services

- `kodus-api` port 3001: the REST API, routes at the root (`/auth/login`, `/team`, `/kody-rules/...`). Most routes need `Authorization: Bearer <token>`.
- `web` port 3000: the Next.js app. Screens need a signed-in session (a cookie). The browser calls the API through `/api/proxy/api/<api route>` on the web app, never port 3001.
- `webhooks` port 3332: Git provider webhooks (`/github/webhook`, ...). They act only for a connected repository, and this environment has none.
- `worker`: no port. It consumes RabbitMQ messages the API and webhooks publish; it runs only after a request that enqueues work.
- Not running: the Runtime's own services, MCP manager, analytics and security-scan workers, billing.

## Test account (test-only, seeded at boot)

- email `kody-proof@kodus.test`, password `KodyProof-TestOnly-1`: owner of its own organization, onboarding done, team active, no Git provider.
- Sign in with given requests, then send the token:
  1. `POST /auth/login` with `Content-Type: application/json` and `{"email":"kody-proof@kodus.test","password":"KodyProof-TestOnly-1"}`; capture `"token":"$.json.data.accessToken"`.
  2. `GET /team` with `Authorization: Bearer {{token}}`; capture `"teamId":"$.json.data[0].uuid"`. The organization id is in the token's claims.
  3. The probe sends `Authorization: Bearer {{token}}` and `teamId` where the route reads it (a query parameter, or `organizationAndTeamData.teamId` in the body).
- A new account also works: `POST /auth/signUp` with `{"name","email","password"}` creates its own organization and that owner is ACTIVE at once (no email confirmation; the PENDING status in `signup.use-case.ts` is only for a user joining an existing organization). The password needs 8+ characters with an uppercase letter, a number and a symbol. Disposable email domains are refused; `example.com` is accepted.

## What fails closed

- LLM calls (no model key), Git provider calls (no integration), billing and email. A route that calls one answers the same error on base and PR; probe the part of the change that runs before that call.
- Code that runs only in a code review (the review pipeline, approval, skip notices) needs a Git webhook of a connected repository: no probe reaches it here.
