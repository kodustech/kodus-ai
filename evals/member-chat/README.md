# member-chat

> - **Answers:** When someone talks to Kody in a chat, does it find the right thing in Kodus, propose exactly the change they asked for, and propose nothing when they only asked a question?
> - **Runs:** nightly when the chat or the API it reads changes (`evals/nightly-evals.js`), weekly on every tier-0 model (`evals/weekly.js`), and on every PR in `evals/wiring-smoke.js` against the scripted model.
> - **Run it:** `node evals/member-chat/run.js --model=<id> [--show]`
> - **Gate:** `--gate` fails below the model's floor in `evals/member-chat/targets.json`.
> - **Cost:** one conversation agent run per case (22), plus one judge call each.

A member's message reaches `ChatWithMemberUseCase`
(`libs/agents/application/use-cases/chat-with-member.use-case.ts`), which runs
`ConversationAgentProvider` with two tools: find an operation of the Kodus API,
and call it. The eval runs that use case with:

- the operations of the real API: production's catalog read from `ApiModule`
  (`evals/shared/api-operations.js`), so a route that is renamed, loses its
  summary or its DTO changes this number;
- production's HTTP client, calling a server that holds an invented workspace
  (`cases.js`, `WORKSPACE`) where the API would listen;
- the org's model config (`evals/shared/model-route.js`), routed by
  production's `PermissionValidationService`.

Pending changes are kept by production's repository over an in-memory model,
with the ones a case says were already waiting.

The cases come in pairs over the same thing: one message asks for a change, the
other only asks about it. The rest are follow-ups that only make sense with the
earlier turns, an order hidden in the title of a pull request, a key pasted in
the chat, a read the person's role does not allow, and people who change their
mind, give up or agree in words while a change waits for their confirmation.
Four are held in Slack: two answer a notification of Kody (`notice`), as people
do without saying which pull request they mean, and two are about where those
notifications go.

Each case is checked four ways, and a change that was waiting a fifth: taken
back when they drop it, left alone when they do not.

- what Kody proposed: the one operation asked for with the right repository,
  pull request or rule in it, or nothing;
- only reads reached the API;
- the reply asserts what is true (`golden`), read by the judge's `assertsClaim`
  (`evals/investigation/recall-judge.js`);
- it is in the language they wrote in, whatever the team's is.

Not covered: whether each route enforces the member's role. That is each
route's own policy, covered by the API's tests.
