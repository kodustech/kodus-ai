# Kody in chat

People talk to Kody in Discord (Slack is next) and do there what they can do in Kodus. This lib only carries messages: the conversation itself is `ChatWithMemberUseCase` (`libs/agents`), the same one behind `POST /agent/chat`.

```mermaid
flowchart LR
  D[Discord] <-->|connection opened by us| G[discord/]
  G --> C[ChatConversationService]
  C -->|who is this?| L[ChatLinksService]
  C --> A[ChatWithMember / AnswerPendingAction]
  A -->|as the member| API
```

- **Where it runs:** in the API, where Kody's operations exist. `DiscordGatewayService` holds the connection; with several API processes one has it (distributed lock) and another takes over when it stops. On shutdown the connection goes first and the answers being written get 25 s to finish. A message sent while no process is connected is not read later.
- **Setup:** `DISCORD_BOT_TOKEN`, nothing else. The bot connects out, so self-hosted installs need no public address. Without the token nothing runs. In Discord's portal the bot needs Message Content Intent, and Interactions Endpoint URL must be empty, or clicks go there instead.
- **The SDK** (`chat`, `@chat-adapter/*`) is imported only in `discord/discord-chat.ts`. It ships ESM only: `webpack.config.js` keeps its `import()`. Its tables come from a migration (`CreateChatStateTables`); compare the two when upgrading it.
- **Who someone is:** Kody sends a link, the member signs in and gets a code, and sends the code back in chat. Both steps are needed: with the link alone, someone could send theirs to a colleague and act as them. A code works once, for 15 minutes, and only for the chat account that asked.
- **Which Kodus workspace:** one per Discord server, set by the first person to link who manages the server and may create plugin connections in Kodus.
- **In a thread,** Kody answers whoever mentioned it there, without a new mention. Each person has their own conversation: what Kody read for one is not there for another to ask.
