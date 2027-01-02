# Task Progress and the result

Every task can carry a **Progress** log next to its description. Tasks that never
use it have none and behave as before.

- **Progress** is an append-only, chronological milestone log: free-form text
  entries, each with a stable ID, the time it was recorded and its author. The
  browser response also includes `unread` per entry from the same task snapshot,
  based on persisted entry-ID acknowledgments. Legacy records without read state
  report all existing entries as read; retry keys remain private. Each
  new entry is shown to the Owner as a status: a card in the Feed and in the
  mission's room, one notification
  (or a Telegram message, when statuses go there) and one unread item until
  viewed. No status or message may repeat it, and it never replaces asking the
  Owner. It is only for milestones from the agents' side: delivered behavior, a
  concrete root cause, a measured improvement with a valid comparison, a PR or
  publication milestone or an important blocker. The Owner's commands,
  corrections and clarifications are never recorded in it; they reach the team
  by direct message, in the mission's room or to the member they concern. It is not for room chat, routine status, handoffs or internal
  review rounds. Each entry holds one fact in at most 400 characters (see
  [Limits](#limits-retries-and-concurrency)), leads with the result, names the actor and uses the task's language. Entries cannot
  be edited or removed.
- The **result** of the mission is an entry with `result` set: what was delivered,
  its clickable links and what is still open. Before it, the room holds the
  evidence: validation and required-CI results for the exact heads, the
  independent verdict where one applies and material limits.
- An entry can carry **files**: a document, or anything longer than one entry. The
  Owner opens them from the entry, also after the mission is closed. They go only
  to the Owner, not to the members of the room.

### Progress examples

| Instead of | Write |
| --- | --- |
| "Started looking into the flaky test, will report back." | Nothing: routine status. |
| "After a lot of investigation we think the cache might be the cause." | "Developer found the root cause: the cache key omits the workspace ID." |
| "Critic reviewed PR #42 and asked for two changes, then approved." | "Critic approved PR #42 after the review rounds." (only the outcome) |
| A 900-character summary of three results | Three entries, one result each. |
| "Owner clarified that the button must stay as it is." | Nothing in Progress: send it to the team by direct message. |
| An `update` status that repeats a Progress entry | Nothing: the entry is already shown as a status. |
| "Owner decision required: choose the deployment option." | Nothing: ask with a `question` status. |
| A 900-character final report | One result entry with the links, and the report as its file. |

### Questions to the Owner

Where a mission needs a decision of the Owner, there is always an open question
status, and Fleet publishes it where it can tell:

| Step of an agent | What Fleet does |
| --- | --- |
| Blocks the mission (`task block`, `task.block`) | The agent must say who it waits for: `--waits-for owner` / `waitsFor: owner` publishes the reason as a question, `other` asks nobody. Without it the call is refused and nothing changes. |
| The Assistant asks about a mission (`fleet_owner` `task.ask`) | Checks that the agent may act on that mission, sets the mission itself and publishes the question in the agent's name. Repeating the call with the same `requestId` returns the same question. A publish request (`fleet_status_publish`) can never name a mission. |

The question belongs to the agent that took the step, and the answer arrives in
its session. It is listed in the Feed and in the room of that mission. An agent whose identity is not verified yet is refused. The same
steps taken by the Owner in the App, or by the local operator, ask nothing.

An open question stays in the Feed until it is answered or closed. Fleet closes it
when the mission settles it another way: it is unblocked or blocked for another
reason, or it ends or is deleted. Such a question, and one that
was replaced, leaves the list of what waits for the Owner at once. Deleting the
mission deletes the questions about it. An
answered question is never touched. A question that was answered or closed can no
longer be superseded, so a late reminder cannot bring it back.

Permission requests are statuses already. They are decided only through the
request itself, and nothing here answers them. Questions that a Codex app-server
session asks its user get no answer there and become statuses, one each; a
request for a secret becomes an alert, never a text question.

### In the mission's room

The App shows the statuses, questions and Progress entries of a mission between the
messages of its room, by time, and only to the Owner. Nothing is posted into the
room, so its members do not see the Owner's questions and answers and are not
woken. Only what belongs to exactly this mission is shown; what a member publishes
outside it stays in that agent's own chat.

## Who writes it

The packaged default roles divide the work so milestones are not duplicated:

| Role | Progress |
| --- | --- |
| LocalCoordinator | The only writer when present, also of the result: extracts Owner-relevant facts from room discussion during turns it already takes. Its 15-minute continuity pass never writes Progress. |
| Developer, Engineer | Writer only in a room without a LocalCoordinator; otherwise posts such facts in the room. |
| Critic | Never; posts findings and its verdict in the room and withholds sign-off while the result is missing, stale or misleading. |
| Coordinator (Assistant) | Not by default. Passes the Owner's commands, corrections and clarifications to the team by direct message and never records them here. `fleet_assistant_task` `clarify` adds an entry like any other. Before `task review`, checks that the result entry has the links or files the Owner needs; if not, asks the room to add it. Finishes only when the Owner accepts or asks. |

This is default instruction policy, not an access rule: any agent bound to the
task, and the local operator, can use the surfaces below. Reporting the result
grants no lifecycle authority. A role moves a task to Review only when its
instructions grant that. Nothing here merges, deploys or marks a task done. The
task description keeps the original requirements.

## To review packages of an earlier Fleet

Earlier versions delivered the result in a separate To review package. It no longer
exists: no agent can write one, and none is shown, counted or announced. Packages
that were already stored stay with the task, text and files uncut, until the task is
deleted:

```sh
ours-fleet task review-package --open [--json]
ours-fleet task review-package TASK [--json]
ours-fleet task review-package TASK --save DIRECTORY
```

`--open` lists unfinished missions that still hold a package. What one of them asks
must be asked again as a question, best before the update. `--save` writes the text
(`review.md`) and every file, integrity-checked, into an existing directory and
never replaces a file. An agent that still uses an old option of the command is
told what to use instead.

An App from before the change finds no package and no unread item.

## Updating an existing installation

Fresh installations get the current instructions (preset revision 21). They reach
an existing installation in three parts:

1. **Fleet itself** (Feed, notifications, duplicate handling, tool descriptions and
   the generated part of every briefing) changes with the package. Restart Fleet's
   manager and web service, then the agents, so supervisors run the new version.
2. **Role files** in the configuration keep their installed copies until you run
   `ours-fleet migrate-role-defaults -c FILE` (a zero-write plan) and then with
   `--write`. Untouched packaged copies of the Developer, Critic, Engineer,
   LocalCoordinator and Coordinator roles, of the LocalCoordinator Agent Template
   and of the Room Templates and Room Layouts adopt the new text. Edited copies are preserved byte-for-byte and
   reported; copy the rules from "When agents write to the Owner" in
   `ours-fleet docs` into them by hand.
3. **Briefing files** are generated: never edit them. Each agent's `briefing.md` is
   written again when it starts. An agent that resumes its conversation has read
   the old one, so tell it once to reread its briefing, or use
   `ours-fleet force-restart <Agent>` for a fresh conversation. Members of a running
   mission keep the role text saved with that mission; new missions use the new one.

Progress entries written while Progress was kept out of the Feed appear there with
the update if they were not viewed on their mission.

## Agent tools

Every managed agent launched for a task gets these tools on its own MCP endpoint.
The task and the author come from the agent's supervisor launch records, never from
tool arguments, so an agent can only read and write the task it belongs to. An
agent that is a listed task member must match that member's identity CID.

| Tool | Purpose |
| --- | --- |
| `fleet_task_progress_list` | Read the log oldest first, in pages; pass `after` = the previous page's `next_after`. |
| `fleet_task_progress_append` | Append one entry (`text`, optional `result` and `request_key`). |

An entry with files is added with the CLI below. It runs in the agent's own process,
so the harness's command approval and sandbox decide what it may read.

## CLI

```sh
ours-fleet task progress TASK [--json]
ours-fleet task progress TASK --text "PR opened: https://..." [--request-key KEY]
ours-fleet task progress TASK --text-file milestone.md [--request-key KEY]
ours-fleet task progress TASK --result --text "Delivered: https://..." --attach docs/report.md
```

Run inside a managed agent, the supervisor-verified caller is recorded as the
author (with its identity CID); otherwise the author is the local operator.
`--text`, `--text-file` and `--attach` values are redacted from the supervisor's
command ledger.

## HTTP API

Authenticated like the rest of `/api/v1`; writes need the CSRF token or a
workspace-device bearer. `GET /api/v1/meta` reports API minor version 1.

| Route | Result |
| --- | --- |
| `GET /tasks`, `GET /tasks/:id` and other task payloads | `progress_count` and `progress_unread`. Bodies are not inlined. `review` and `review_unread` describe an empty package, for an App from before the change. |
| `GET /tasks/:id/progress` | `{progress: [{id, at, author, text, result?, files?: [{id, name, mime, size, sha256, added_at, added_by}], unread}]}`, oldest first. |
| `GET /tasks/:id/progress/files/:fileId` | The stored bytes as `application/octet-stream` attachment with `Content-Security-Policy: default-src 'none'; sandbox`, `nosniff` and `no-store`. Another task's file ID is 404. |
| `GET /statuses?scope=room&task=ID` | What the App shows in the mission's room: exactly the statuses, questions and Progress of this mission, newest first. `after` continues with older ones. |
| `POST /tasks/:id/progress` | `{text, requestKey?}` (or an `Idempotency-Key` header): 201 new, 200 replay, 409 conflicting replay. |
| `GET /tasks/:id/review` | Always `{review: null}`, for an App from before the change. |
| `GET /contributions?limit=1-100&before=&unread=true` | Every task's Progress entries for the notification list, newest first: `{items: [{id, kind, task_id, mission_key?, task_title, task_state, at, excerpt, unread, entry_id, result?, file_count?}], next_cursor, unread_total, unavailable}`. The cursor is a position, valid after its item is read or deleted. Tasks pending deletion are left out; `unavailable` counts unreadable task records. The first page also has `cutoff: [{task_id, progress, progress_last, review}]` for every task with unread entries (`review` is always 0), each captured from that task's own read (per task, not one instant across tasks). |
| `POST /contributions/read` | `{cutoff}` with at most 200 distinct tasks from a first page: reads each task's first `progress` entries, never later ones, one task change each. `{results: [{task_id, status}]}` in request order, `status` `read` (with `read`: items that were unread and are read now), `changed` (the task no longer matches its cutoff; nothing written), `gone`, `deleting` or `failed`. |

The HTTP API has no upload route: the browser never submits a file path.

## Limits, retries and concurrency

- Progress text: 1-400 characters, kept exactly as written; whitespace-only text
  is rejected. Characters are Unicode code points of the exact submitted text,
  without normalization or trimming: `😀` counts as 1 (although it is two UTF-16
  units), while `é` written as `e` plus a combining accent counts as 2, and a
  joined emoji such as `👩‍💻` counts as 3. Longer text is refused with
  `invalid_request` on every surface (HTTP 400): nothing is saved, cut or split.
  Entries written before this limit keep their text and still display. At most
  200 entries per task, and 20 more that only result entries can use, so a full log
  never stops a mission from reporting its outcome.
- Files: at most 10 per entry and 20 MiB each. At most 40 files and 200 MiB stored
  per task, including unreferenced copies.
- Every change is a read-modify-write under the task's cross-process lock, so
  concurrent appends and attachments are never lost.
- `request_key` (1-128 of letters, digits, `.`, `_`, `:` and `-`) makes a retry
  safe. Keys are scoped to the author: an agent by its identity CID (the same
  through MCP and the CLI), or by role name when no CID is known; the operator by
  surface. Repeating a key with the same text, the same `result` and the same file names and content,
  returns the original; different content is a conflict. A keyed file retry is
  compared by content without storing another copy. Without a key, an interrupted
  call may or may not have taken effect: read the log before retrying.
- Writes are refused once deletion is accepted or a terminal settlement is pending.

## Files and their lifetime

An attached file must be one regular, singly linked file inside the task's owned
workspace. Each path component below the workspace is opened without following
symlinks, so symlinks, hard links, any `..` component and paths outside the
workspace (including sibling folders with a common name prefix) are refused.
The file must not change while it is copied. The copy goes to Fleet's private
store at `.ours-fleet/task-review-artifacts/<task-id>/`, outside the
agent-writable workspace, with owner-only permissions. It is made durable before
an entry references it and is integrity-checked (size and SHA-256) on every
download. Nothing is uploaded automatically.

Stored files survive later edits or deletion of the workspace copy, review,
return to work and service restarts. Deleting the task
removes all of them together with the workspace. Copies left by an interrupted
append are removed after ten minutes by the next append with files and count toward the
quota until then.
