# Assistant operation coverage

The [App inventory](assistant-operations.md) names 106 distinct actions. The table counts a name once even if two screens use it. It excludes the separate help and receipt utilities, existing chat and task tools, and flows without an action name.

The integration registers all 105 App actions. The remaining name, `binding.control`, is an internal Fleet transport with no App caller. Registration measures dispatch coverage only. Each registered action has a handler and parameter help. The registration check does not exercise the handler. Direct evidence comes from the relevant `test/owner-*.test.ts` suites and `test/web/subscription-routes.test.ts`. Handler checks use service doubles to check arguments and errors. A dash means no dedicated evidence recorded for that layer. The transport test for restart uses a stub command. A full end-to-end pass requires a real request from the client through the Assistant tool to a verified domain result. The isolated mission test calls the real MCP client, supervisor bridge, Web control server, task store and deletion worker. It excludes browser input and model interpretation. The isolated chat test uses the same transport, synthetic registered roles, the real conversation store and chat policy. No row claims live validation.

| Action | Registered | Direct test evidence | End-to-end | Live |
|---|---|---|---|---|
| `agent.apply` | Yes | Handler and service refusal | — | — |
| `agent.create` | Yes | Authenticated permanent and mission MCP, creation service, local stubs, both lifetimes | — | — |
| `agent.delete` | Yes | Handler, dependent agents and target mismatch | — | — |
| `agent.cancelFresh` | Yes | Exact pending request and service refusal | — | — |
| `agent.fresh` | Yes | Handler and service refusal | — | — |
| `agent.preview` | Yes | Authenticated permanent and mission MCP, creation service, both lifetimes | — | — |
| `agent.removal` | Yes | Handler and service refusal | — | — |
| `agent.rename` | Yes | Rename by saved agent ID with a daemon double, name rules, chat and role unchanged | — | — |
| `agent.restart` | Yes | MCP to stub command, retry and acknowledgement | — | — |
| `agent.save` | Yes | Handler and service refusal | — | — |
| `agent.settings` | Yes | Handler and service refusal | — | — |
| `agent.start` | Yes | Handler and service refusal | — | — |
| `agent.stop` | Yes | Handler and service refusal | — | — |
| `agents` | Yes | Handler and service refusal | — | — |
| `binding.control` | Internal | Machine-only verify, join and assign over authenticated loopback. No App grant endpoint. | — | — |
| `bot.delete` | Yes | Synthetic connector and shared App services | — | — |
| `bot.edit` | Yes | Synthetic browser and service doubles | — | — |
| `card.answer` | Yes | Stored text answer, delivery double | — | — |
| `chat.inspect` | Yes | Synthetic private scope | Isolated MCP to chat store | — |
| `chat.seen` | Yes | Synthetic private scope | Isolated MCP to chat store | — |
| `privacy.get` | Yes | Synthetic private scope | Isolated MCP to chat store | — |
| `channel.clear` | Yes | Synthetic connector and shared App services | — | — |
| `channel.set` | Yes | Synthetic connector and shared App services | — | — |
| `choices` | Yes | Handler and service refusal | — | — |
| `config.get` | Yes | Isolated task settings | — | — |
| `config.preview` | Yes | Isolated task settings | — | — |
| `config.save` | Yes | Isolated task settings | — | — |
| `contact.accept` | Yes | Synthetic browser and service doubles | — | — |
| `contact.invite` | Yes | Synthetic browser and service doubles | — | — |
| `contact.list` | Yes | Synthetic named agent, supervisor double | — | — |
| `contact.remove` | Yes | Synthetic named agent, supervisor double | — | — |
| `contact.send` | Yes | Synthetic named agent, supervisor double | — | — |
| `device.logout` | Yes | Synthetic bound browser and service double | — | — |
| `device.revoke` | Yes | Service double | — | — |
| `devices` | Yes | Service double | — | — |
| `layout.delete` | Yes | Handler and service refusal | — | — |
| `layout.save` | Yes | Handler and service refusal | — | — |
| `layout.validate` | Yes | Handler and service refusal | — | — |
| `layouts` | Yes | Handler and service refusal | — | — |
| `list.create` | Yes | Task service | Isolated MCP to task store | — |
| `list.delete` | Yes | Handler and service refusal | — | — |
| `list.prefix` | Yes | Handler and service refusal | — | — |
| `list.rename` | Yes | Handler and service refusal | — | — |
| `list.suggest` | Yes | Handler and service refusal | — | — |
| `lists` | Yes | Handler and service refusal | — | — |
| `live.change` | Yes | Handler and service refusal | — | — |
| `live.settings` | Yes | Handler and service refusal | — | — |
| `login.cancel` | Yes | Bound browser and service double | HTTP messages, two sessions and fake CLI | — |
| `login.start` | Yes | Bound browser and service double | HTTP messages, two sessions and fake CLI | — |
| `login.status` | Yes | Bound browser and service double | HTTP messages, two sessions and fake CLI | — |
| `member.preview` | Yes | Resolved models and fallbacks | Isolated task and fake supervisor | — |
| `member.add` | Yes | Duplicate IDs, revoked access, stale choices | Isolated task, corrected request and fake supervisor | — |
| `member.get` | Yes | Refused, unknown and foreign request IDs | Isolated task and fake supervisor | — |
| `member.remove` | Yes | Ambiguous, unknown and removed members, lost replies | Isolated task and fake supervisor | — |
| `privacy.change` | Yes | Mode service double | Isolated MCP to pause policy | — |
| `profile.check` | Yes | Service double | — | — |
| `profile.delete` | Yes | Service double | — | — |
| `profile.probe` | Yes | Service double | — | — |
| `profile.rename` | Yes | Service double | — | — |
| `profile.use` | Yes | Service double | — | — |
| `profiles` | Yes | Service double | — | — |
| `room.cleanup` | Yes | Handler and service refusal | — | — |
| `room.close` | Yes | Handler and service refusal | — | — |
| `room.open` | Yes | Handler and service refusal | — | — |
| `route.delete` | Yes | Synthetic connector and shared App services | — | — |
| `route.edit` | Yes | Synthetic connector and shared App services | — | — |
| `session.attach` | Yes | Handler and service refusal | — | — |
| `session.command` | Yes | Handler and service refusal | — | — |
| `session.detach` | Yes | Handler and service refusal | — | — |
| `session.hide` | Yes | Handler and service refusal | — | — |
| `session.hideNative` | Yes | Handler and service refusal | — | — |
| `session.interrupt` | Yes | Handler and service refusal | — | — |
| `session.linkStatus` | Yes | Handler and service refusal | — | — |
| `session.native` | Yes | Handler and service refusal | — | — |
| `session.permission` | Yes | Handler, refusal and receipt separation | — | — |
| `session.removed` | Yes | Handler and service refusal | — | — |
| `session.restore` | Yes | Handler and service refusal | — | — |
| `session.resume` | Yes | Handler and service refusal | — | — |
| `session.send` | Yes | Text only, service double | — | — |
| `session.update` | Yes | Handler and service refusal | — | — |
| `setup.begin` | Yes | Synthetic browser and service doubles | — | — |
| `setup.cancel` | Yes | Synthetic browser and service doubles | — | — |
| `setup.status` | Yes | Synthetic browser and service doubles | — | — |
| `task.block` | Yes | Handler and service refusal | Isolated MCP to task store | — |
| `task.cancel` | Yes | Handler and service refusal | — | — |
| `task.create` | Yes | Task service and replay | Isolated MCP to task store | — |
| `task.delete` | Yes | Deletion worker and refusal | Isolated MCP to task store | — |
| `task.edit` | Yes | Task service with expected brief | — | — |
| `task.files` | Yes | Handler and service refusal | — | — |
| `task.finish` | Yes | Handler and service refusal | — | — |
| `task.get` | Yes | Handler and service refusal | — | — |
| `task.layout` | Yes | Handler and service refusal | — | — |
| `task.move` | Yes | Task service, key retained | Isolated MCP to task store | — |
| `task.progress` | Yes | Task service, Assistant attribution | — | — |
| `task.report` | Yes | Handler and service refusal | — | — |
| `task.review` | Yes | Handler and service refusal | — | — |
| `task.rooms` | Yes | Handler and service refusal | — | — |
| `task.start` | Yes | Handler and service refusal | — | — |
| `task.unblock` | Yes | Handler and service refusal | Isolated MCP to task store | — |
| `tasks` | Yes | Handler and service refusal | — | — |
| `telegram.get` | Yes | Synthetic connector and shared App services | — | — |
| `telegram.status` | Yes | Synthetic connector and shared App services | — | — |
| `templates` | Yes | Handler and service refusal | — | — |
| `topology.draft` | Yes | Isolated loop sketch | — | — |
| `topology.get` | Yes | Isolated loop sketch | — | — |
| `topology.preview` | Yes | Isolated loop sketch | — | — |
| `topology.promote` | Yes | Isolated loop sketch | — | — |

## Actions that need an Owner gesture

Credentials and signatures stay on the selected authenticated client. The Assistant can initiate the handoff and report safe status. Private content requires a verified personal App result channel. No credentials, enrollment links or chat bodies belong in the operation journal.
