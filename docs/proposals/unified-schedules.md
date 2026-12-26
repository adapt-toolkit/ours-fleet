# Unified agent scheduling

Implementation contract, 26 December 2026. Local development only. This design does
not authorize a migration, a new timer or a change to any running agent.

## Ownership and model

Each supervising runtime owns one private atomic store, one planner, one queue
and one run history. This covers permanent and temporary agents including task
members, on ACP and native Codex. The owner fence includes role, verified CID,
lifetime and durable incarnation. Permanent ownership survives a normal new
runtime in the same identity directory. A temporary owner must also match
instance and action. Retirement removes its schedules. Reusing a name never
grants access. Watchdog and health checks stay separate.

A schedule has a stable id, revision, origin, title, note, rule, enabled flag,
explicit interrupt opt-in and next due instant in UTC. The note limit is
16 KiB in UTF-8 for all origins. Never truncate. Each configuration template
has a stable key and definition hash. Local updates and cancellations survive
a restart with the same definition. A changed definition supersedes the
override with an auditable revision. Removal disables that template. Preserve
LocalCoordinator's 15-minute interval and its complete instruction.

## Rules

* Once uses local date, time and IANA zone. Reject a gap and require an
  explicit fold for an overlap. Expiry requires an explicit deadline and
  leaves a visible history row.
* Interval uses a persisted UTC anchor, initial_delay and deterministic
  jitter. Compute slots from the anchor independent of the last actual start.
* Calendar uses IANA local time, daily or filtered by weekday or day of month
  and optionally month. Use the first occurrence in a fall overlap. In a
  spring gap use the first valid instant on that date. Skip impossible dates
  including a missing calendar day with a recorded reason. Never normalize
  the 31st into the following month.

## Queue and evidence

Record a due event even when busy, stopped or unable to admit. Persist the
reason and range of missed slots. Advance the next slot on the original grid.
After recovery or a forward clock jump, aggregate all due schedules in one
internal wake. Include one event per schedule, with event id, schedule id,
revision, first and last due time, count and reason. A backward clock jump
must never issue a slot twice. Bound the number of schedules so that the
whole list fits one prompt. Require inspect for each event before acting.
Inspect returns the complete note and current eligibility. A wake grants
no authority and never sends an external message by itself.

An urgent event may request at most one interruption, recorded before
cancellation. At the release guard, check all revisions and ownership and
atomically persist dispatch before handing the batch to the model. Rebuild
an invalidated batch from eligible events. A provably unreleased admission
can retry with the same event id. An uncertain one-off gets one internal
redelivery with the same event id and a durable retry marker. Warn the agent
to check previous effects before acting. A second uncertainty remains visible
without automatic retries. Carry periodic uncertainty into the next wake.
Distinguish dispatch, turn completion and acknowledgement in history.

Expose one native fleet_reminder_* family. A repeated create with the same
request key and input returns its original receipt. Changed input conflicts.
Use expected revision for update and cancellation. Invalidate unreleased
events, reject stale inspect and retain evidence of any released work.
Acknowledgement is idempotent. App is read-only and shows one list with
origin, override, rule, zone, next due time and last outcome.

## Transition and verification

Convert offline against protected copies before any rollout. Verify ownership,
back up both sources, record a manifest and validate definitions, receipts,
due times, state, hashes and counts before atomic replacement. Detect interrupted
conversion and resume or restore idempotently. Stop on unknown data. Preserve
existing one-off schedules as well as configured cycles. Remove the old runtime
managers, file formats and alternate admission paths from normal operation.

Use controlled clocks for leap days, 31st, both DST transitions, forward and
backward clock jumps, long downtime, busy admission and coalescing. Inject
failures before and after each durable transition. Cover cancellation races,
idempotency, urgent interruption, template overrides, ownership replacement,
temporary retirement, both adapters, tool visibility and the App projection.

## Rollout boundary

Ship the App and Fleet schedule changes as a pair. With writers fenced, verify
the offline inventory, owner bindings, backup manifest, counts and rollback
before cutover. Check that the upgraded Fleet profile response includes a rule
for every schedule before enabling the App screen. A new App with an old Fleet
is unsupported. Roll back both builds together and restore only an unchanged
pre-start snapshot. Any later activity requires separate reconciliation.
