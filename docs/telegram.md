# Telegram in Ours App

Fleet serves the App's Telegram screens from `/api/v1/telegram/*`. Fleet holds no tokens, routes or pairings: the
Telegram connector (`ours-tg-connector-telegram`) owns them and is reached on its loopback control API
(`OURS_TG_CONTROL_URL`, else `OURS_TG_CONTROL_PORT`, else `controlPort` in `~/.ours-telegram/config.json`, else
port 3051). If the connector is not running, every route answers "The Telegram connector is not running on this host."

Every route requires an authenticated App session. Mutations also require the CSRF token.

| Route | What it does |
| --- | --- |
| `GET /bots` | Lists bots, their chats, who connected each one and the agent or session it delivers to. The list never includes a token or any part of one. |
| `POST /bots {name?, token}` | Adds a bot from a BotFather token. The token goes to the connector once and is never returned. |
| `PATCH /bots/:name {token}` | Repairs a bot whose token was revoked or regenerated (`healthy: false` in the list). The new token must belong to the same bot, is checked first, and is never returned. Chats and routes are kept. |
| `DELETE /bots/:name` | Removes a bot. This is refused while the bot carries the primary channel. |
| `POST /pairings {bot, target}` | Starts a one-time pairing (`/connect <code>` in a group, or the `t.me/<bot>?start=<code>` link in a private chat). |
| `POST /pairings/manual {bot, target, idJson}` | The `/id_json` fallback. The chat is recorded as unverified. |
| `GET /pairings/:code` | Shows the pairing status and the chat that was observed. |
| `POST /pairings/:code/confirm {replace?}` | Confirms the observed chat. Replacing an existing route requires `replace: true`. |
| `POST /pairings/:code/cancel` | Cancels the pairing. |
| `PATCH /connections/:route {target}`, `DELETE /connections/:route` | Moves or disconnects a chat. |
| `GET/PUT/DELETE /owner-channel` | Shows, chooses or clears the Owner's primary channel. |

`target` is `{kind: "agent" | "session", id}`. Fleet resolves it to the identity that target has on this host and sends
only that identity to the connector. Any identity in the request is ignored. A native session without a verified
participation identity is refused; Fleet never guesses one.

Pairing only records what was observed. A route exists only after the App confirms it. The person who sent the code is
shown as "Connected by" and gains no authority. Senders in Telegram chats are ordinary participants, never Owners.

## Primary channel

`PUT /owner-channel {route}` accepts a chat only when all of these hold:

- it is a private chat;
- it delivers to Assistant;
- it was connected with a pairing code sent from Telegram, not a pasted `/id_json`.

The choice is stored in `~/.ours-fleet/telegram-owner-channel.json` with mode 0600. While it is set, the bot can't be
removed and the chat can't be moved away from Assistant.

Assistant's briefing names this channel as the Owner's primary channel. **The briefing only takes effect at Assistant's
next start.** A running Assistant keeps its current briefing until it restarts.
