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
| `POST /pairings/:code/confirm {replace?, expectedRoute}` | Confirms the observed chat. `expectedRoute` is the route the chat goes to now, as the person saw it (`replaces.route`), or `null`; if it differs by then, nothing changes ("This chat changed while you were confirming"). Replacing also requires `replace: true`. A replacement updates the existing route in place, so its Ours identity stays the same. The primary channel's chat is never replaced from a pairing. |
| `POST /pairings/:code/cancel` | Cancels the pairing. |
| `PATCH /connections/:route {target}`, `DELETE /connections/:route` | Moves or disconnects a chat. Disconnecting the primary channel's chat also stops using it as the primary channel. |
| `GET/PUT/DELETE /owner-channel` | Shows, chooses or clears the Owner's primary channel. |

`target` is `{kind: "agent" | "session", id}`. Fleet resolves it to the identity that target has on this host and sends
only that identity to the connector. Any identity in the request is ignored. A running native session delivers to its
own verified participation identity. A saved Claude session that is not running is refused with "Resume it in Ours
first": the App's "Connect to Telegram" on that session resumes it through the usual resume flow, then continues
connecting once it is live. A session that is still joining gets a retryable answer. Fleet never guesses an identity
or substitutes one.

Pairing only records what was observed. A route exists only after the App confirms it. The person who sent the code is
shown as "Connected by" and gains no authority. Senders in Telegram chats are ordinary participants, never Owners.

## Primary channel

`PUT /owner-channel {route}` accepts a chat only when all of these hold:

- it is a private chat;
- it delivers to Assistant;
- it was connected with a pairing code sent from Telegram, not a pasted `/id_json`.

While a chat is the primary channel, a pairing can't replace its binding and "Change agent" can't move it away from
Assistant.

The choice is stored in `~/.ours-fleet/telegram-owner-channel.json` with mode 0600. While it is set, the bot can't be
removed and the chat can't be moved away from Assistant.

Assistant learns about the change at once if it is running. Choosing, clearing or disconnecting the primary channel
sends Assistant an authenticated Owner prompt from the App, on the same admitted and audited path as the App's own chat
input. The response's `assistantNotified` says whether Assistant took it. If Assistant is not running, the choice still
stands, and its briefing names the primary channel from its next start.
