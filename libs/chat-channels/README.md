# Kody in chat

People talk to Kody in Discord (Slack is next) and do there what they can do in Kodus. This lib only carries messages: the conversation itself is `ChatWithMemberUseCase` (`libs/agents`), the same one behind `POST /agent/chat`.

```mermaid
flowchart LR
  D[Discord] <-->|connection opened by us| G[discord/]
  G --> C[ChatConversationService]
  W[Kodus settings] --> L[ChatConnectionsService]
  L <-->|sign-in| D
  C -->|who is this?| R[(connections, members)]
  L --> R
  C --> A[ChatWithMember / AnswerPendingAction]
  A -->|as the member| API
```

- **Where it runs:** in the API, where Kody's operations exist. `DiscordGatewayService` holds the connection; with several API processes one has it (distributed lock) and another takes over when it stops. On shutdown the connection goes first, the answers being written get 20 s to finish, and whoever is still waiting is told to ask again. A process that is killed tells nobody, and a message sent while none is connected is not read later.
- **Setup:** `DISCORD_BOT_TOKEN` and `DISCORD_CLIENT_SECRET`, of the same Discord application. In Discord's portal the bot needs Message Content Intent, the OAuth2 page needs the redirect `<web address>/chat/discord`, and Interactions Endpoint URL must be empty, or clicks go there instead. The bot connects out and the redirect opens in the person's browser, so self-hosted installs need no public address. Without the token nothing runs.
- **The SDK** (`chat`, `@chat-adapter/*`) is imported only in `discord/discord-chat.ts`. It ships ESM only: `webpack.config.js` keeps its `import()`. Its tables come from a migration (`CreateChatStateTables`); compare the two when upgrading it.
- **Connecting** starts in Kodus (Settings, Discord). An owner picks the server in Discord and comes back with it connected, their own account included. Everyone else connects only their account, from the same page or from the button Kody shows in Discord. Discord's sign-in says who they are and which server they manage. Only the member who started it can finish it, once, within 15 minutes.
- **One server, one Kodus workspace:** a server connected elsewhere is refused.
- **In a thread,** Kody answers whoever mentioned it there, without a new mention. Each person has their own conversation, answered in order and without waiting for the others': what Kody read for one is not there for another to ask.
- **Rate limits:** the SDK drops what Discord refuses, so `discord-retry.ts` sends it again after the wait Discord asks for.
- **Changes to confirm** come in one card, in words the server writes from the call itself (`proposal-text.ts`), never the model's: what is read is what runs.
