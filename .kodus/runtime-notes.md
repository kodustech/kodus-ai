# Kody Runtime environment of kodus-ai

Booted by `.kodus/workspace.runtime.yaml` and `.kodus/runtime/compose.yml`.

## Services

- `kodus-api` port 3001: the REST API, routes at the root (`/auth/login`, `/team`, `/kody-rules/...`). Most routes need `Authorization: Bearer <token>`.
- `web` port 3000: the Next.js app. Screens need a signed-in session (a cookie). The browser calls the API through `/api/proxy/api/<api route>` on the web app, never port 3001.
- `webhooks` port 3332: Git provider webhooks (`/github/webhook`, ...). They act only for a connected repository, and this environment has none.
- `worker`: no port. It consumes RabbitMQ messages the API and webhooks publish; it runs only after a request that enqueues work.
- Not running: the Runtime's own services, MCP manager, analytics and security-scan workers, billing.

## Signing in

- API probes make their own account in their given requests, the same on both sides, so a PR that breaks sign-up or sign-in shows as its own given requests failing on the PR:
  1. `POST /auth/signUp` with `Content-Type: application/json` and `{"name":"Proof User","email":"proof-<probe id>@example.com","password":"ProofUser-1!"}`. It creates the account's own organization, and that owner is ACTIVE at once (no email confirmation). The password needs 8+ characters with an uppercase letter, a number and a symbol; disposable email domains are refused, `example.com` is accepted.
  2. `POST /auth/login` with `Content-Type: application/json` and `{"email","password"}` of that account; capture `"token":"$.data.accessToken"` (the path starts at the answer's JSON body: `$.json...` finds nothing).
  3. `GET /team` with `Authorization: Bearer {{token}}`; capture `"teamId":"$.data[0].uuid"`. The organization id is in the token's claims.
  4. The probe sends `Authorization: Bearer {{token}}` and `teamId` where the route reads it (a query parameter, or `organizationAndTeamData.teamId` in a JSON body, sent with `Content-Type: application/json`).
- Every round starts from the same data, so the same email signs up again each round; ids and the organization name it gets differ per round and are set aside by the comparison.
- Browser probes sign in as the environment's test account `kody-proof@kodus.test` (seeded, onboarding done, team active, organization "Kody Proof"); the web app sends an account whose onboarding is not done to `/setup`. Do not use it in API probes.

## What fails closed

- LLM calls (no model key), Git provider calls (no integration), billing and email. A route that calls one answers the same error on base and PR; probe the part of the change that runs before that call.
- Every other outside service (Slack, Discord, Teams, any third-party API) has an empty credential, so a route that needs one refuses as not configured. Probe such a route only up to the outside call (validation, auth, a missing-field refusal).
- Code that runs only in a code review (the review pipeline, approval, skip notices) needs a Git webhook of a connected repository: no probe reaches it here.
