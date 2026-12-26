# Self-reminders

Every managed Claude or Codex agent, including temporary agents and task
members, schedules its own wakes on its fixed-identity Fleet MCP endpoint.
The tools require no recipient or setup. Every configured loop is an interval
reminder in this same list. The App shows schedule metadata only.

- `fleet_reminder_create` takes a stable `request_key`, `title`, optional
  private `note` (up to 16 KiB UTF-8) and a `rule`. An identical retry returns
  the same schedule. Reusing the key with other input fails.
- `fleet_reminder_list` supports `state` (open, closed or all), `limit` and `after`.
- `fleet_reminder_update` and `fleet_reminder_cancel` require `id` and
  `expected_revision`. A changed revision voids outstanding wakes. Editing the
  note alone keeps the next run. Changes to a template persist across restarts
  until its definition changes. Removing the definition disables the schedule.
- `fleet_reminder_inspect` takes an `event_id`. Read the full instruction and
  check current eligibility for each event before acting. Inspect also gives
  recent history, deferred reasons, slot counts and any interruption outcome.
- `fleet_reminder_ack` takes `event_id` and `expected_revision`. It records
  handling once. It sends nothing and leaves repeating schedules in place.

Choose one rule. These are examples only.

- `{"kind":"once","local_time":"2027-01-20T16:00","time_zone":"Europe/London"}`.
  You can also give the same fields directly without a rule. Use a wall time
  without an offset. Specify fold 0 or 1 for an overlap. Gaps are rejected.
  Only explicit `late_window_seconds` (60 through 604800) sets an expiry.
- `{"kind":"interval","interval_ms":21600000}` runs every six hours.
  The range is one minute to 30 days. Optional `initial_delay_ms` defaults to
  one interval. Optional deterministic `jitter_ms` must be below the interval
  and at most one hour. Runs stay on the original UTC grid even after delays.
  After a backward clock jump the planner returns to the nearest future slot
  and skips slots already dispatched. A combined wake issues the final slot
  and reports earlier missed slots. Disabled templates accrue no backlog.
- `{"kind":"calendar","time":"15:00","time_zone":"Europe/Prague"}` runs daily.
  Optionally select ISO `weekdays` (1 Monday through 7 Sunday) or `month_day`
  and filter by `months` (1 through 12). Use the first occurrence of a repeated
  time and the first valid instant after a gap on that date. Skip absent dates
  including the 31st of a shorter month and February 29 in a common year.
  After a time zone update Fleet recalculates a changed wall-clock slot and
  records the previous due time and reason in the schedule's adjustment. If a
  wall time can no longer be resolved, Fleet closes that schedule with
  `zone_rules_unresolvable` and leaves older closed records unchanged.

Interval and calendar schedules track up to 200 ranges of issued slots.
If more are needed, Fleet merges old ranges. A large clock rollback may
then skip old gaps between those ranges to prevent duplicate dispatch.

A `[fleet-reminder]` turn is internal. It grants no new authority and sends no
mail. Never recreate the schedule on each run. After startup, downtime or busy
work, the next idle turn combines due schedules with one event per schedule.
Each event reports the range and number of slots. Use `interrupt: true` only
for time-bound work. Fleet may request one interruption per event and protects
owner work, startup, pending permissions and other reminders. An interruption
does not guarantee timely delivery.

Admission, dispatch, turn completion, acknowledgement and external effects are
separate. Fleet retries unreleased admissions with their existing event ids.
Only a recorded completed turn prevents automatic redelivery without acknowledgement.
Cancelled, failed and interrupted turns follow the same recovery as unknown outcomes.
When dispatch is uncertain after restart, a one-off can be delivered once more
with the same id and a warning. A second uncertainty remains visible without
another retry. A recurring schedule reports uncertainty on its next wake.
Check existing effects before acting. Never repeat uncertain work. Removing
an agent or retiring a temporary runtime removes its schedules.

## Offline replacement of Fleet v1 state

Use the exported offline functions in `dist/reminders/convert.js` from the
reviewed build. They do not enumerate users or read identity settings.
Run only within a separately authorized maintenance window. Rehearse on
protected copies first.

1. Fence every earlier writer, timer and supervisor. Inventory both
   `.self-reminders.json` and `.scheduled-loops.json` for each agent.
   Recount the records at cutover. No file means no conversion for that agent.
   The new runner refuses to dispatch from either file or a pending conversion.
2. Supply a verified `ConversionSource` per affected identity. Use absolute,
   canonical paths for the private state directory `dir` and a fresh external
   `backup` directory. Supply the verified `owner` (role, CID in `cid`, lifetime,
   instance and action), positive generation and resolved role `definitions`
   from the same trusted launch snapshot. Use an empty array when there are
   no configured templates. Never derive identity from the file being moved.
3. Call `planConversion(source)`. It prepares private copies, the proposed
   output and a hash manifest. Record its returned seal separately, compare
   counts and deadlines against the inventory, and retain the original files
   as private evidence for historical counters. Do not copy prompts or notes
   into reports. Stop on unknown fields, unresolved ownership, an in-flight
   legacy cycle, invalid dates or a changed definition. If preparation was
   interrupted, leave that backup alone and plan in a fresh directory.
4. Call `changeSchedules(source, seal, 'apply')`. A durable marker fences
   dispatch. Installation verifies the new file before removing old files.
   Repeat with identical arguments to resume. Each completed identity must
   match its manifest and have neither original file nor pending marker.
5. Before any new writer starts, use `changeSchedules(source, seal, 'restore')`
   to roll back. This also resumes an interrupted restore. An altered file,
   including any new runtime checkpoint, prevents automatic rollback. Reconcile
   later activity separately before picking a single writer.

The replacement retains request digests, ids, revisions, deadlines, recorded
events, template disabled flags, nominal slots, jitter and outstanding gaps.
A superseded v1 event has no recorded historical due time. For that event only,
its creation time serves as the historical slot. The original remains in the
protected backup. The scheduler never runs a second engine for these files.

## Operator controls

Trusted YAML `loops` supply interval definitions. CLI enable, disable, reload
and run-now address these same records. A manual run queues once, without
moving the regular grid. A disabled YAML definition cannot be enabled by CLI.
A changed template supersedes a local override. Edits to the instruction alone
retain the grid of an active schedule with the same timing. The App displays
metadata without private notes and exposes no buttons to modify schedules.

## Waiting on a peer

In paired work (Developer and Critic, Engineer and Critic) an agent that stops to
wait for a review, answer, artifact or check schedules **one** idle-only reminder
about 20 minutes out (or at the agreed time), naming the task or room and the
exact expectation:

```json
fleet_reminder_create {
  "request_key": "pr-412-wait-critic-final-1",
  "title": "PR 412: Critic FINAL on head 1a2b3c",
  "note": "Task room for PR 412: waiting for the Critic's FINAL on head 1a2b3c. If it arrived, just ack.",
  "local_time": "2027-01-20T16:20",
  "time_zone": "UTC"
}
```

- The answer arrives, the state changes or the work is finished: `cancel` (or
  `update`) the reminder with its current revision.
- On the wake: `inspect`, re-check the task. Resolved or closed: `ack`, nothing
  else. Still waiting: one concise follow-up in the same room, `ack`, and at most
  one more reminder; if that one finds no progress either, report the
  nonresponse or blocker once through the configured routes and stop reminding.
- Never a short polling interval, a recurring chain of reminders, repeated
  follow-ups or acknowledgements, or a "done" status because a reminder fired.
- A deleted or finished task removes the agent's reminders, so a closed task
  produces no wake.

Operators can see an agent's reminders through the existing supervisor tool
route, which acts as that agent's supervisor:

```sh
ours-fleet ours call DeveloperA fleet_reminder_list
```

## Migrating from the standalone `self-reminders` worker

The standalone skill ran one Python worker, its own SQLite ledger and a user
service per agent. Built-in reminders replace it; the worker is deprecated.
Personal-assistant reminder, source and outbound messaging stores are separate
systems and are not touched by this procedure. Migration is a deliberate,
separately authorized operation per agent; nothing migrates automatically.

Reminder data is handled **by the agent itself** with both tool sets, so its text
never passes through an operator. The operator only fences and later removes the
old service.

### 1. Preconditions

- The agent runs a Fleet release with built-in reminders:
  `ours-fleet ours tools Name` lists `fleet_reminder_create`.
- `fleet_reminder_list {"state": "all"}` (every page) shows each reminder's
  `request_key`. Any key starting with `legacy:` belongs to an earlier attempt:
  reconcile it with the rollback table below before starting again. Keys map
  back to old ids (`legacy:<old id>:r<old revision>`), so an interrupted run
  is always resumable from the two lists.

### 2. Fence the old producer persistently

A `stop` alone is not a fence: an enabled unit starts again at the next login or
boot. The operator records the unit's prior state and its unit file, then
disables it. The old setup enabled a generated unit by absolute path outside the
unit search path, so disabling removes its only link; keep the recorded path and
do not delete that file until step 6:

```sh
systemctl --user is-enabled self-reminders-Name.service   # record: enabled/linked/...
systemctl --user is-active  self-reminders-Name.service   # record: active/inactive
systemctl --user show -p FragmentPath self-reminders-Name.service   # record the absolute unit file
systemctl --user disable --now self-reminders-Name.service
systemctl --user is-enabled self-reminders-Name.service   # must not be enabled
systemctl --user is-active  self-reminders-Name.service   # must be inactive
```

From here on no old wake can be produced, across worker, Fleet or host
restarts, until someone deliberately re-enables the unit. Do not run the old
`tick` or `serve` commands during the cutover.

### 3. Classify every old reminder

The old CLI lists reminders but not events, and its `cancel` leaves earlier
events in whatever state they had. Classification therefore uses the old
system's own eligibility rule, not raw event states: an event is **live** only
if its reminder is still `active`, the event's revision equals the reminder's
current revision, and its state is `submitting`, `queued` or `uncertain`.
Anything else is historical: superseded by an update or cancellation, or
belonging to a reminder that is already `handled`, `cancelled` or `expired`.

The operator supplies the metadata with a read-only query that selects no
title or context:

```sh
sqlite3 -readonly /path/to/old/ledger.sqlite "
  SELECT r.id, r.revision, r.state,
         datetime(r.due, 'unixepoch'), datetime(r.expires, 'unixepoch'),
         e.id, e.revision, e.state
  FROM self_reminders r LEFT JOIN self_events e
    ON e.reminder_id = r.id AND e.revision = r.revision
  ORDER BY r.due, r.id"
```

Each old reminder falls into exactly one row:

| Old reminder (current revision) | Meaning | Action |
| --- | --- | --- |
| `handled`, `cancelled` or `expired` | finished; its events are historical | nothing |
| `active`, `expires` already passed | lapsed while fenced; the old worker would expire it | old `cancel`, nothing to migrate |
| `active`, due in the future, no event | not yet fired | **migrate** (step 4), then old `cancel` (step 5) |
| `active`, already due, no event or event `pending` | due, never submitted | **decide**: migrate to a new future time, or old `cancel`; never both |
| `active`, event `submitting`, `queued` or `uncertain` | live: may already have reached the agent | **hold**: check the conversation and your own records. If handled and still inside its window, old `complete`. Otherwise old `cancel`, which makes the event historical, and create a new reminder only if one is still useful. Never re-create the old event as-is |
| `active`, event `handled`, `failed` or `invalidated` | finished for this revision | old `cancel` |

**Stop condition:** do not continue to step 6 while any old reminder is still
`active`. When every row above has been applied, nothing is active and no
event is live.

### 4. Re-create the reminders that migrate

For each reminder marked *migrate*, the agent calls `fleet_reminder_create` with:

- `request_key` `legacy:<old id>:r<old revision>`;
- the same title, with the old `context` as `note`;
- the same `local_time`, `timezone` and `fold`;
- the old window (`expires − due`) as `late_window_seconds`.

The key makes this step safe to repeat. A reminder whose time has meanwhile
passed is refused as not in the future. It is then a *decide* row: pick a new
time, using `request_key` `legacy:<old id>:r<old revision>:retimed`, or let it
lapse.

### 5. Verify, then retire the old entries

`fleet_reminder_list` shows exactly one `legacy:` reminder per migrated old id.
The agent then cancels each migrated old reminder with the old `cancel` (`id`,
`expected_revision`). Afterwards the old `list` shows no `active` reminders and
no unsettled events.

### 6. Remove the old service

Only after step 5 is verified, the operator removes the user unit and the
worker's config (it is already disabled and stopped). Keep or delete the old
ledger according to the owner's retention policy; never point Fleet at it.

### Rollback

Rollback is a reconciliation, not a restart. While the old unit stays disabled,
the agent goes through each `legacy:` Fleet reminder:

| Fleet reminder state | Action before the old producer may run again |
| --- | --- |
| open, no event or event `pending` | First check the old reminder named by the key (`legacy:<old id>:…`). Only if it is still `active` in the old system, `fleet_reminder_cancel` the Fleet copy. If the old one is no longer active, the Fleet copy is the only schedule: keep it |
| event `dispatched` or `uncertain`, or `acknowledged` | the wake already happened in Fleet: **cancel the old reminder** so it cannot fire again, and keep the Fleet record |
| `cancelled` or `expired` | nothing; make sure the old reminder is not active either unless that is intended |

Only when every `legacy:` reminder has been reconciled may the operator restore
the unit to its recorded prior state from the recorded unit file, for example
`systemctl --user enable --now /recorded/FragmentPath/self-reminders-Name.service`
if it was enabled and active. Never have both producers active for the same
reminder.

### Instructions to update

Remove instructions that tell the agent to run the worker script, and replace
them with: "Use the `fleet_reminder_*` tools to schedule wakes for yourself. A
due wake is an internal event: inspect it, decide, then acknowledge it. Message
anyone only through your normal configured channels."
