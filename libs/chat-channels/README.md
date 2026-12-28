# Kody in chat

People talk to Kody in Slack and Discord and do there what they can do in Kodus. This lib only carries messages: the conversation itself is `ChatWithMemberUseCase` (`libs/agents`), the same one behind `POST /agent/chat`.

```mermaid
flowchart LR
  S[Slack] <-->|connection opened by us| B[ChatBridge]
  D[Discord] <-->|connection opened by us| B
  B --> C[ChatConversationService]
  W[Kodus settings] --> L[ChatConnectionsService]
  L <-->|sign-in| S & D
  C -->|who is this?| R[(connections, members)]
  L --> R
  C --> A[ChatWithMember / AnswerPendingAction]
  A -->|as the member| API
  N[notification-chat-queue] --> T[ChatNoticesService]
  T -->|plain HTTP| S & D
  T --> R
```

- **A platform** is a `ChatApp` (`chat-app.ts`): its keys, its sign-in, how it knows people, and the `ChatLine` it opens. All of it lives in `slack/` and `discord/`; everything else is shared. Another platform is another folder and a line in `chat-apps.ts`.
- **Where it runs:** in the API, where Kody's operations exist. `ChatGatewayService` holds one connection per platform; with several API processes one has it (distributed lock) and another takes over when it stops. On shutdown the connections go first, the answers being written get 20 s to finish, and whoever is still waiting is told to ask again. A process that is killed tells nobody, and a message sent while none is connected may not be read later.
- **No public address:** Kody connects out to both (Socket Mode in Slack, the gateway in Discord), and a sign-in comes back through the person's browser. Slack does not list Socket Mode apps in its Marketplace: being listed there takes receiving events over HTTP.
- **Setup in Slack:** `SLACK_APP_TOKEN`, and either `SLACK_BOT_TOKEN` (one Slack workspace, no sign-in) or `SLACK_CLIENT_ID` and `SLACK_CLIENT_SECRET` (any number of workspaces; the web app has to be on https, Slack takes no other redirect). The Plugins page links to Slack's page that creates the application, filled in by `createAppUrl`.
- **Setup in Discord:** `DISCORD_BOT_TOKEN` and `DISCORD_CLIENT_SECRET`, of the same application. In its portal the bot needs Message Content Intent, the OAuth2 page needs the redirect `<web address>/chat/discord`, and Interactions Endpoint URL must be empty, or clicks go there instead.
- **The SDK** (`chat`, `@chat-adapter/*`) ships ESM only: `webpack.config.js` keeps its `import()`. Its tables come from a migration (`CreateChatStateTables`); compare the two when upgrading it.
- **Connecting** starts in Kodus (Plugins, Slack & Discord). An owner picks the workspace or server on the platform's page and comes back with it connected, their own account included. Only the member who started a sign-in can finish it, once, within 15 minutes.
- **Who is who:** an account someone connected comes first. In Slack, whoever has a member's email is that member, looked up on every message; people from other companies in a shared channel are not, since their own Slack sets their email. Whoever can change emails in the Slack workspace can therefore act as a member. Discord tells no emails, so everyone connects there to talk to Kody.
- **Who a notice is for** (`people/`) asks less, since it only sends: an account someone connected, else the one an owner chose in Plugins, under Who is who, else the one with their email (Slack). The author of a pull request is found by their Git account: chosen there, or by an email it confirmed. GitHub shows no email in its events, but the commits we keep have the account and its email. By the name alone it is only a suggestion, and nothing is sent until an owner confirms. None of this lets anyone act as the member.
- **One chat workspace, one Kodus workspace:** one connected elsewhere is refused. Each Slack workspace's token is kept encrypted with its connection, and disconnecting removes Kody from Slack.
- **In a thread,** Kody answers whoever mentioned it there, without a new mention. Each person has their own conversation, answered in order and without waiting for the others': what Kody read for one is not there for another to ask. Other bots are not answered.
- **Notices** (`notices/`): what Kody tells people without being asked. An owner picks one channel (Plugins, or by asking Kody) and until then nothing is sent. Which events go, and whether to that channel or by direct message, comes as `chat` in the notification catalog (`libs/notifications/domain/catalog/defaults.ts`) and can be changed per event (Organization, Notifications, All Roles, in the column of the platform). A channel gets one message however many people it is for, calling at most five of them. Failures are retried like any other delivery.
- **Who sends them:** the worker or the API, whichever takes the message, so both need the Slack and Discord variables. They have a queue of their own (`notification-chat-queue`): the one behind email and in-app is also read by webhooks, which loads no chat, and a notice it took would never arrive. For the same reason the notifications lib only knows the `ChatNotices` contract.
- **Answering a notice:** Kody remembers for 30 days which message was which notice. Whoever writes first under one is talking to Kody without mentioning it, unless they call someone else, and the conversation starts from what the notice says.
- **Rate limits:** Slack's client waits and sends again. The SDK drops what Discord refuses, so `discord-retry.ts` does it there.
- **Changes to confirm** come in one card, in words the server writes from the call itself (`proposal-text.ts`), never the model's: what is read is what runs.
