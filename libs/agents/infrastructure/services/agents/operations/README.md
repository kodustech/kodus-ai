# Kody's chat with a member

What lets Kody read and change Kodus from a conversation outside a pull request (`POST /agent/chat`; Discord comes in through `libs/chat-channels`).

- **What it can do** comes from the API's own OpenAPI document (`apps/api/src/docs/operation-catalog.ts`). A new route is one Kody can use, with nothing to register, when it takes a member's session, has an `@ApiOperation` summary and types its body with a DTO. A route with an inline body type is left out.
- **What it may not reach** is in `operation-policy.ts`: secrets, sign-in, billing, and the agent itself.
- **Two tools** (`operation-tools.ts`): find an operation, call it. A call goes over HTTP to this same API with the member's session (`member-api.client.ts`), so each route's own guards decide.
- **A change is never run by the agent.** It is stored whole (`pending-action.repository.ts`) and shown to the member, who confirms it through `POST /agent/actions/:id`: once, within 15 minutes, only by them, and exactly as shown.
- **Secrets**: a call that carries a field named as one is refused, and answers have theirs hidden.

A summary that says what a route does in the words people use is what makes Kody find it. `evals/member-chat` measures that on real models.
