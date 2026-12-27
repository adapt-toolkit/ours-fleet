# YAML Room Layouts

Room Layout describes room goals, participants and their shared or independent
sessions. Rooms and agents have independent lifecycles.

## Empty mission layout

`POST /api/v1/tasks` may omit `layout`. Fleet then assigns the reserved built-in
`builtin-empty` layout: one `mission` room and no agent participants. It is a real
task layout with the usual pinned definition, private run snapshot, room ownership,
and finish/cancel/delete cleanup. The built-in source cannot be edited or deleted;
explicit saved-layout names select their configured rooms and participants.

Starting this default mission creates its native room and admits the configured
Owner CID before reporting Active. Starting a saved layout likewise initializes all
its rooms and required agents automatically, in definition order. Shared
participants are reused across their rooms. The HTTP request accepts startup
promptly and a detached worker completes it; the task remains Provisioning until
all rooms are ready. No agents are spawned. Owner attachment must be
enabled and an Owner invite configured; an empty ownerless room is rejected.
Saving with `backlog: true` creates no native room or agents until Start. Unknown
native mutation outcomes retain the existing reconciliation marker and are not
blindly replayed. Repeated requests with the same idempotency key reuse the task.

An active built-in empty mission accepts agents later. To add one from the App:

1. Read `revision` from `GET /api/v1/configuration?includeDefinitions=true`.
2. Send `configurationRevision` with that value, `slot`, `role`, `agentTemplate`
   and optional `brain` to `POST /api/v1/tasks/:id/members/preview`. A Brain can be
   a saved name or an inline selection. Omit it to use the template default.
   Show the returned harness, session, model, ordered fallbacks and effort.
3. On explicit confirmation, send the same fields plus the returned `previewHash`
   and a unique `requestId` to `POST /api/v1/tasks/:id/members`. A preview does
   not reserve a seat or launch an agent.

A definite refusal (`409`, `member_not_accepted`, `accepted: false`) allows a
fresh preview and explicit retry. The Assistant uses `config.get`, `member.preview`
and `member.add`. After a definite refusal it may correct the revision for the
same approved choices. Naming the mission, participant, Role, Agent Template
and saved Brain (or selecting the template default) approves the Brain's current
settings. The Owner need not repeat a technical summary. The first preview for
that command pins the effective choices. A change to the model, ordered fallbacks
or effort requires fresh approval. A revision change alone does not.
For an Assistant proposal, preview the chosen member **before** sending the
proposal. A reply is checked against the last preview completed before that
proposal for the same role, template and Brain from the preceding Owner
request in the same channel. A direct command keeps its first preview.
An unknown model ID is checked like any other ID. A preview made after the
reply cannot stand in for the earlier one. If the link is missing or the model
chain changed, show the current settings and request confirmation once.

A new request without an active room returns `room_unavailable`. Other refusal
reasons distinguish a missing Role, Brain or template and permission conflicts.
If acceptance is unknown, inspect the original receipt with
`GET /api/v1/tasks/:id/member-additions/:requestId` or `member.get`. Keep the
accepted request ID and payload unchanged.

For both built-in Empty and existing ordinary rooms, Fleet checks live access,
the reservation, configuration and profile again immediately before starting
the agent. The catalog check expires after 15 seconds. Only a matching receipt
with `state: failed`, `retryable: true` and reason `check_expired` or
`check_failed` confirms that the agent never started and cleanup succeeded.
Refresh the preview. An explicit retry creates a new request ID and keeps the
selected choices. No extra confirmation is needed for unchanged choices.
If a launch may have started, the reservation changed or cleanup is unresolved,
inspect the existing member before recovery. Never retry a running or uncertain
request automatically.

Replaying `member.add` with the original payload reads the current member
receipt. Changing its payload under the same command is a conflict. After a
confirmed failure, a new Owner command starts a separate request.

An interruption while preparing an Empty mission can leave the room in
`provisioning`. Start the existing task or reopen the mission room to check
the reservation. Fleet restores the previous membership only if the task,
room, request and agent name still match, no launch was attempted and no
membership or runtime evidence conflicts. The original receipt then records
a retryable failure. Recovery never starts the missing member.

Older Apps without these fields must update before adding a new member to this
Fleet. Existing receipts remain readable. A newer App can still use an older
Fleet when it reports the preview route missing. The App warns that such a host
cannot verify whether the model choices changed.

These explicit additions retain their own launch snapshots alongside the
original empty definition. They use the mission workspace and existing agent
ownership, admission, assignment and retirement checks. The retained room-opening
endpoint remains available for recovery of older
active tasks whose rooms were declared but never initialized. New missions do not
require a separate room-opening action.

Layout YAML may also describe a single Owner room using `participants: {}` and
`members: []`. Other layouts continue to require valid participant references.

## Starting a room from a legacy template

The CLI commands `task create`, `task start`, `task work` and `room create`
and the corresponding Owner commands can still use room templates. When
there is no matching approved choice, Fleet lists each slot, count, role,
agent template, harness, session, model chain, effort and effective approval
and filesystem permissions (including inherited defaults) before it creates
the room. To accept, repeat the same command with the displayed
`--confirm-members=<code>` on its first line. Keep the same brief and options.

The code is single-use and bound to this command, target and brief.
A fresh explicit command from the same operator in the same configuration
can reuse the approved team across task and room commands. The effective
loop schedule must match even if it came from a different source. This also applies
when you retry Start after room creation failed. Changing a role, permission,
model, fallback order, effort or subscription requires review of the new choice.
Each command still verifies its own task, room and membership before launch.
A background worker cannot approve a choice or use a saved choice to launch.
Starting an active task checks its running members without replacing them.
New App missions use layouts and keep their existing Start action.

## Saved layouts

Place a layout at `fleet/room_layouts/<name>.yaml` beside the split configuration
for `fleet.yaml`. Agent Templates remain in `fleet/agent_templates/`.

```yaml
version: 1
participants:
  product: {agent_template: Product}
  developer: {agent_template: Developer}
  qa: {agent_template: QA}
rooms:
  discovery:
    goal: Clarify the problem and acceptance criteria
    members: [product, developer, qa]
  design:
    goal: Review implementation choices
    members: [developer, qa]
  amigos:
    goal: Resolve a concrete acceptance question
    members: [product, developer, qa]
    roles: {product: product, developer: developer, qa: qa}
```

Participant `instance_scope` controls instance reuse:

- `layout` (default): repeating a participant key reuses its exact running instance
  and session within this layout run.
- `room`: each room using the key gets its own identity and session, lazily created
  when that room opens. Repeated opens of the same active room reuse that instance.

For example, one shared process doctor and one independent critic per room:

```yaml
version: 1
participants:
  doctor: {agent_template: ProcessDoctor, instance_scope: layout}
  critic: {agent_template: Critic, instance_scope: room}
rooms:
  discovery:
    goal: Agree on the problem
    members: [doctor, critic]
  design:
    goal: Review the design
    members: [doctor, critic]
```

Different keys using the same Agent Template still create independent instances.
See the [shared](../examples/room-layouts/shared.yaml) and
[fresh](../examples/room-layouts/fresh.yaml) examples, and the mixed
[scoped](../examples/room-layouts/scoped.yaml) example. All choices can coexist.
Fresh agents receive their room context. Supply relevant evidence through ordinary
room messages or existing project documents when needed.

A participant without `agent_template` requires a binding. `layout instance`
returns a local exact reference (supervisor, agent, launch, CID and session).
Pass participant-to-reference YAML to `create --bindings`. A stopped or replaced instance is rejected. Cross-Fleet bindings require
an explicit owner grant, as described below.
Room-scoped participants require `agent_template`; an explicit binding for them
is rejected before creating resources. Bindings for layout-scoped participants
keep their existing behavior.

```sh
ours-fleet layout validate work
ours-fleet layout create work --id example
ours-fleet layout open example design
ours-fleet layout open example discovery
ours-fleet layout open example amigos
ours-fleet layout close-room example amigos
ours-fleet layout status example
ours-fleet layout close example
```

Any declared room may open first. `create` only saves the definition and resolved
Agent Templates; `open` lazily starts missing participants and admits all members
before sending their room context. The membership notification is informational. Existing room rules govern when
an agent contributes. Each room opens through an explicit command.

`close-room` archives a room and keeps agents available to other rooms. `close`
archives opened rooms and stops only temporary participants created by this layout
instance. Explicitly bound participants survive. Cleanup processes existing resources. A 3-Amigos room is an ordinary room with
complementary members.
Room-scoped instances follow the same cleanup rules: closing a room does not
retire them, and a closed room cannot reopen. A new layout run creates new instances.

Private state keeps the authorable definition unchanged. Its `participants` map
uses the original key for shared instances and `<room>:<participant>` for
room-scoped instances, with `participant` and `room` metadata. Declared but unopened
rooms have no running instance. Status and task read models distinguish these
entries and resolve their original Agent Template. Existing snapshots without
`instance_scope` retain their original keys and require no migration. Snapshots
using `room` require a Fleet version that supports this field; they are not a
downgrade format for older Fleet versions.

Supported room fields: `goal`, `members`, optional `roles`, `contract`,
`quiet_membership`, `anonymous`. `contract` is briefing text.
Top-level fields: `version: 1`, optional `description`, `participants`, `rooms`.
Participant fields: optional `agent_template`, `instance_scope: layout|room`.
Unknown fields, ambiguous YAML and invalid member references are rejected.
Existing templates and tasks keep their behavior.

Local Fleet control uses the existing authenticated control socket,
agent runtime, `spawnTemp` and session queue. Cross-Fleet bindings delegate
membership operations to their owning Fleet as described below. Private state
snapshots template definitions; public status hides their environment values.
Existing owner settings apply; owner CID/invite fingerprint are pinned. Unknown
mutation outcomes stop new work for inspection rather than blindly replaying a
spawn or room creation. `close` and `close-room` can still clean known resources.
Cleanup continues after individual errors and does not stop replacement or borrowed
instances. Confirmed stopped workers need no live control socket. An unknown
original outcome remains recorded, and cleanup reports incomplete until inspected;
it never claims that unknown resources were found or removed. Retrying cleanup
checks known resources and skips completed cleanup. Reopening an active layout room
checks its native state, CID and required seats and reports drift without repairing it.


Shared sessions retain available conversation context, not guaranteed perfect
recall or isolation between rooms. Compaction and model judgment still matter.
Rooms keep their existing turn scheduling.

Each layout instance creates distinct native room names, so several instances can
open the same declared room key. Participant roles must differ from the attached
owner role; a collision is rejected before creating resources.

Definitions are loaded for authoring commands. Retained instances use their saved
layout and Agent Templates. Status and cleanup operate on saved resources even
when the source YAML is broken or removed. New agent launches continue to use
Fleet's normal configuration and launch checks.

## Borrowing an instance from another Fleet on the same host

Fleet A can open rooms using standalone temporary or persistent agents supervised
by Fleet B under another OS user. Both must select the same daemon instance and
Cowork gateway. An agent's original Fleet keeps its session, identity and lifecycle
control. This extends layout bindings; it does not add bindings to legacy
`room create` / RoomTemplate provisioning.

On the agent owner's Fleet B, use its existing web server and grant access to an
exact live standalone instance:

```sh
ours-fleet web serve --port 49272 --no-open
# In another terminal belonging to Fleet B's owner:
ours-fleet layout share Architect --temporary --participant architect \
  --server-url http://127.0.0.1:49272 --output ./architect.binding.yaml
```

The command prints the grant ID and output path. It creates a binding YAML and
an adjacent `.token` file, both owner-only. The private owner record stores a
SHA-256 token digest, not the token. `share` never overwrites an existing export.
Transfer both files explicitly to Fleet A's user through your existing secure
file-transfer method, keeping the receiving credential file owned by that user
with mode `0600`. Do not share Fleet B's console session, client profile, daemon
credential, private state directory or supervisor socket. This feature creates
no additional server; Fleet B's existing web server must remain available.

Export each specialist under its logical layout participant key, then merge the
YAML mappings into one bindings document. Keep every adjacent token filename
unique. Relative credential paths resolve against the bindings file's directory.
The reusable layout contains participant factories or empty participant mappings,
never concrete credentials or running-instance references:

```yaml
version: 1
participants:
  architect: {}
  developer: {}
  doctor: {}
rooms:
  product: {goal: Scope, members: [architect, doctor]}
  design: {goal: Design, members: [architect, developer, doctor]}
  delivery: {goal: Delivery, members: [developer, doctor]}
```

On Fleet A:

```sh
ours-fleet layout create project --id project-run --bindings ./bindings.yaml
ours-fleet layout open project-run product
ours-fleet layout open project-run design
ours-fleet layout open project-run delivery
ours-fleet layout close-room project-run product
ours-fleet layout close project-run
```

The exact CID, launch and harness session are reused. Reopening an active room
checks existing membership without delivering duplicate context. Closing rooms
archives Cowork history and never stops borrowed instances. After acceptance,
the original Fleet B owner explicitly retires its standalone temporary specialists
using the existing lifecycle commands. Persistent specialists keep their ordinary
lifecycle. Mixed local-created and borrowed participants are supported.

An exported reference adds `remote` to the existing instance reference:

```yaml
remote:
  url: http://127.0.0.1:49272
  grant_id: 11111111-1111-4111-8111-111111111111
  credential_file: architect.binding.yaml.token
  daemon_instance_id: 22222222-2222-4222-8222-222222222222
```

The grant authorizes only `verify`, `join`, and `assign` for that exact instance.
Room admission validates the requested room ID and CID against shared Cowork and
uses an invite issued by Cowork on the owner side; caller-supplied contact invites
are rejected before contact mutation. Context delivery also requires its active seat, expected room CID and role in
Cowork. It cannot inspect inventory, spawn, stop, reconfigure, export identities,
or authenticate browser console routes. It grants the holder room admission and
room-context delivery, so transfer it only to the intended room creator.

Owner-side revocation does not stop the agent or remove existing memberships:

```sh
ours-fleet layout revoke-binding <grant-id>
```

Stopped/replaced sessions, a different daemon, revoked grants or unavailable
owner transport produce errors; no replacement is spawned. A lost response to a
membership/context mutation retains the existing layout `uncertain` marker.
Inspect the native room and owning Fleet before retrying; no mutation is blindly
replayed. Only direct loopback HTTP origins (`127.0.0.1`) are supported;
redirects, external hosts and forwarded requests are rejected. No cross-host
support, discovery protocol, mission service, or room conversation limits are
introduced.

## Mission-owned runs

Standalone layout commands cannot create or change a run named
`task-<mission-id>` with a canonical mission ID. Use the mission's room
controls to open or archive its rooms. Inspect the mission with
`ours-fleet task show <mission-id>`. Read-only `layout status` remains available.
If the mission record is missing or corrupt, preserve the run and mission
files for manual review before attempting recovery.
