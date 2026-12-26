# Assistant operation coverage

The [App inventory](assistant-operations.md) names 99 distinct actions. The table counts a name once even if two screens use it. It excludes the separate help and receipt utilities, existing chat and task tools, and flows without an action name.

The first integration registers 61 actions. The other 38 need implementation or a consent decision. Each registered action has a handler and parameter help. The registration check does not exercise the handler. Direct evidence below refers to `test/owner-operations.test.ts`. A dash means no dedicated evidence recorded for that layer. The transport test for restart uses a stub command. A full end-to-end pass requires a real request from the client through the Assistant tool to a verified domain result. No row claims live validation.

| Action | Registered | Direct test evidence | End-to-end | Live |
|---|---|---|---|---|
| `agent.apply` | Yes | — | — | — |
| `agent.create` | Yes | Creation service, local stubs, both lifetimes | — | — |
| `agent.delete` | Yes | Consent only | — | — |
| `agent.fresh` | Yes | — | — | — |
| `agent.preview` | Yes | Creation service, both lifetimes | — | — |
| `agent.removal` | Yes | — | — | — |
| `agent.restart` | Yes | MCP to stub command, retry and acknowledgement | — | — |
| `agent.save` | Yes | — | — | — |
| `agent.settings` | Yes | — | — | — |
| `agent.start` | Yes | — | — | — |
| `agent.stop` | Yes | — | — | — |
| `agents` | Yes | — | — | — |
| `binding.control` | No | — | — | — |
| `bot.delete` | No | — | — | — |
| `bot.edit` | No | — | — | — |
| `channel.clear` | No | — | — | — |
| `channel.set` | No | — | — | — |
| `choices` | Yes | — | — | — |
| `config.get` | No | — | — | — |
| `config.preview` | No | — | — | — |
| `config.save` | No | — | — | — |
| `contact.accept` | No | — | — | — |
| `contact.invite` | No | — | — | — |
| `contact.list` | No | — | — | — |
| `contact.remove` | No | — | — | — |
| `contact.send` | No | — | — | — |
| `device.logout` | No | — | — | — |
| `device.revoke` | No | — | — | — |
| `devices` | No | — | — | — |
| `layout.delete` | Yes | — | — | — |
| `layout.save` | Yes | — | — | — |
| `layout.validate` | Yes | — | — | — |
| `layouts` | Yes | — | — | — |
| `list.create` | Yes | Task service | — | — |
| `list.delete` | Yes | — | — | — |
| `list.prefix` | Yes | — | — | — |
| `list.rename` | Yes | — | — | — |
| `list.suggest` | Yes | — | — | — |
| `lists` | Yes | — | — | — |
| `live.change` | Yes | — | — | — |
| `live.settings` | Yes | — | — | — |
| `login.cancel` | No | — | — | — |
| `login.start` | No | — | — | — |
| `login.status` | No | — | — | — |
| `member.add` | Yes | Stub member service, duplicate IDs | — | — |
| `member.get` | Yes | — | — | — |
| `privacy.change` | No | — | — | — |
| `profile.check` | No | — | — | — |
| `profile.delete` | No | — | — | — |
| `profile.probe` | No | — | — | — |
| `profile.rename` | No | — | — | — |
| `profile.use` | No | — | — | — |
| `profiles` | No | — | — | — |
| `room.cleanup` | Yes | — | — | — |
| `room.close` | Yes | — | — | — |
| `room.open` | Yes | — | — | — |
| `route.delete` | No | — | — | — |
| `route.edit` | No | — | — | — |
| `session.attach` | Yes | — | — | — |
| `session.command` | Yes | — | — | — |
| `session.detach` | Yes | — | — | — |
| `session.hide` | Yes | — | — | — |
| `session.hideNative` | Yes | — | — | — |
| `session.interrupt` | Yes | — | — | — |
| `session.linkStatus` | Yes | — | — | — |
| `session.native` | Yes | — | — | — |
| `session.permission` | Yes | Receipt separation only | — | — |
| `session.removed` | Yes | — | — | — |
| `session.restore` | Yes | — | — | — |
| `session.resume` | Yes | — | — | — |
| `session.send` | No | — | — | — |
| `session.update` | Yes | — | — | — |
| `setup.begin` | No | — | — | — |
| `setup.cancel` | No | — | — | — |
| `setup.status` | No | — | — | — |
| `task.block` | Yes | — | — | — |
| `task.cancel` | Yes | — | — | — |
| `task.create` | Yes | Task service and replay | — | — |
| `task.delete` | Yes | Refusal only | — | — |
| `task.edit` | Yes | Task service with expected brief | — | — |
| `task.files` | Yes | — | — | — |
| `task.finish` | Yes | — | — | — |
| `task.get` | Yes | — | — | — |
| `task.layout` | Yes | — | — | — |
| `task.move` | Yes | Task service, key retained | — | — |
| `task.progress` | Yes | Task service, Assistant attribution | — | — |
| `task.report` | Yes | — | — | — |
| `task.review` | Yes | — | — | — |
| `task.rooms` | Yes | — | — | — |
| `task.start` | Yes | — | — | — |
| `task.unblock` | Yes | — | — | — |
| `tasks` | Yes | — | — | — |
| `telegram.get` | No | — | — | — |
| `telegram.status` | No | — | — | — |
| `templates` | Yes | — | — | — |
| `topology.draft` | No | — | — | — |
| `topology.get` | No | — | — | — |
| `topology.preview` | No | — | — | — |
| `topology.promote` | No | — | — | — |

## Actions that need an Owner gesture

Client-held identity, private messages, read receipts and card answers require separate consent for the exact action and target. A request to develop these features gives no such consent. A protected device screen must collect credentials or perform a client signature. The Assistant may guide the transition and report the safe result. No credentials, enrollment links or chat bodies belong in the operation journal.
