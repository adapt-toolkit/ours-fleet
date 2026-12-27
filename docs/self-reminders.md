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
