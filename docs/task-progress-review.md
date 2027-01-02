# Task Progress and To review

Every task can carry two optional sections next to its description. Tasks created
before this feature, or that never use it, have neither and behave as before.

- **Progress** is an append-only, chronological milestone log: free-form text
  entries, each with a stable ID, the time it was recorded and its author. The
  browser response also includes `unread` per entry from the same task snapshot,
  based on persisted entry-ID acknowledgments. Legacy records without read state
  report all existing entries as read; retry keys remain private. Each
  new entry is shown to the Owner as a status: a Feed card, one notification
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
- **To review** holds the *current* result for acceptance, or the long material
  for one specific Owner decision. It asks the Owner nothing by itself: every
  question or decision is its own `question` status (see
  [Questions to the Owner](#questions-to-the-owner)). It is not ongoing agent review, an evidence archive or a growing list
  of materials. Markdown plus retained files gather everything needed for that
  decision in one place. The final package lets the Owner review without reading
  the room or the task description: concise outcome, clickable PR and
  specification links, attached documents, validation and required-CI results
  for the exact heads, the independent verdict where one applies, material limits
  and any Owner decision. Research and document tasks attach their documents and
  need no PR.

### Progress examples

| Instead of | Write |
| --- | --- |
| "Started looking into the flaky test, will report back." | Nothing: routine status. |
| "After a lot of investigation we think the cache might be the cause." | "Developer found the root cause: the cache key omits the workspace ID." |
| "Critic reviewed PR #42 and asked for two changes, then approved." | "Critic approved PR #42 after the review rounds." (only the outcome) |
| A 900-character summary of three results | Three entries, one result each. |
| "Owner clarified that the button must stay as it is." | Nothing in Progress: send it to the team by direct message. |
| An `update` status that repeats a Progress entry | Nothing: the entry is already shown as a status. |
| "Owner review required: choose the deployment option in To review." | Nothing: ask with a `question` status. |

### Questions to the Owner

The Owner may read only statuses. So where a mission needs their decision, there
is always an open question status, and Fleet publishes it where it can tell:

| Step of an agent | What Fleet does |
| --- | --- |
| Moves the mission to Review (`task review`, `task.review`) | Publishes the question whether the Owner accepts the result, with the package text on the card (up to 6,000 characters). `--question` / `question` sets its title. The question is about exactly this revision of the package: any change closes it, and running the command again asks about the new one. Without a change it returns the question that is open or answered. |
| Blocks the mission (`task block`, `task.block`) | The agent must say who it waits for: `--waits-for owner` / `waitsFor: owner` publishes the reason as a question, `other` asks nobody. Without it the call is refused and nothing changes. |
| Writes a decision into To review (`fleet_task_review_set` with `decision`) | Checks the question first, then writes the package and publishes the question. A package has one open decision: another one replaces it, a new text or a clear closes it, and attaching files leaves it. Equal words after a clear are a new question. If somebody else changed the package in between, nothing is asked and the call says so. A decision without any material is refused. Without `decision` the result says whether any question about the mission is open. |

The question belongs to the agent that took the step, and the answer arrives in
its session. A member that asks this way says so in the room and posts the answer
there, so the agent that speaks to the Owner does not ask again. An agent whose identity is not verified yet is refused. The same
steps taken by the Owner in the App, or by the local operator, ask nothing.

An open question stays in the Feed until it is answered or closed. Fleet closes it
when the mission settles it another way: it is unblocked or blocked for another
reason, it ends or is deleted, or the package changes. Such a question, and one that
was replaced, leaves the list of what waits for the Owner at once. Deleting the
mission deletes the questions about it. An
answered question is never touched. A question that was answered or closed can no
longer be superseded, so a late reminder cannot bring it back.

Permission requests are statuses already. They are decided only through the
request itself, and nothing here answers them. Questions that a Codex app-server
session asks its user get no answer there and become statuses, one each; a
request for a secret becomes an alert, never a text question.

### To review lifecycle

1. **Request.** The responsible agent writes the package
   (`fleet_task_review_set`, with `decision` for an interim decision; attachments
   with the CLI). Fleet shows it in the Feed and notifies the Owner once. Final acceptance also uses the Review
   lifecycle; an interim decision never marks unfinished work done.
2. **Answer.** Opening To review marks it read but does not resolve it. The
   Owner's answer does, on the question or in the room.
3. **Clear.** The agent that owns the request reads the package `revision` with `fleet_task_review_show`, and
   calls `fleet_task_review_clear` with that `expected_revision` (CLI:
   `ours-fleet task review-package TASK --clear --expected-revision N`). The next
   request replaces the cleared one, in the same change when `markdown` (CLI:
   `--markdown-file`) is given; requests do not accumulate.

A clear removes the Markdown and every attached file in one change and only when
the package revision is still the one the writer read. Any Markdown edit, attach
or detach since then, including an edit back to the same Markdown, makes it a
conflict and nothing is removed. A file attached after the clear committed is
kept. Clearing an empty package at its current revision changes nothing. Like
every package change, a clear gets the next revision, so read markers stay valid.
A cleared package asks nothing: it does not count as unread and does not notify.

A package appears to the Owner once per mission: when it first holds text or a file,
as one Feed card, one unread item and one notification (or one Telegram message).
Everything later is quiet: edits, files, a clear, and a package written after a
clear. It keeps its place in the Feed. A package the Owner has read stays read, and
reading it while an edit arrives counts for the edited one too. One they have not
opened yet stays unread and shows the current text. Changing the channel for
statuses does not show it again. What needs the Owner after that is a question, and
each question is its own status; reading the package never answers or hides it.

So write the package once, when the result is final: nothing left to change,
required CI finished and the verdict given. Keep drafts in a task-workspace file,
and CI states and verdict rounds in the room.

The web App shows both as compact **Progress** and **To review** buttons with
counts on the task screen, each opening its own view. Review links use the same
safe Markdown and link rules as the task description.

## Who writes them

The packaged default roles divide the work so milestones are not duplicated:

| Role | Progress | To review |
| --- | --- | --- |
| LocalCoordinator | The only writer when present: extracts Owner-relevant facts from room discussion during turns it already takes. Its 15-minute continuity pass never writes Progress. | Makes sure members prepare the package before a Review handoff; hands it to the Assistant. Asks an interim decision as a question status and clears its material after the answer. |
| Developer, Engineer | Writer only in a room without a LocalCoordinator; otherwise posts such facts in the room. | Write the package once, when the result is final, before reporting completion or asking for Review; clear a request they wrote once the Owner answered. |
| Critic | Never; posts findings in the room. | Check the draft in the task workspace against what was verified, and give the verdict in the room; withhold sign-off while it is missing, stale or misleading. Review rounds stay in the room. |
| Coordinator (Assistant) | Not by default. Passes the Owner's commands, corrections and clarifications to the team by direct message and never records them here. `fleet_assistant_task` `clarify` adds an entry like any other. | Before `task review`, check that the package is one current acceptance request and attaches the original description; if not, ask the room to complete it instead of writing it. Then replace the description with only the PR links (or deliverable links when there are no PRs). Finish only when the Owner accepts or asks. |

This is default instruction policy, not an access rule: any agent bound to the
task, and the local operator, can use the surfaces below. Preparing a package
grants no lifecycle authority. A role moves a task to Review only when its
instructions grant that; otherwise it hands the complete package to its
authorized coordinator. Nothing here merges, deploys or marks a task done.

At Review, the task description and the To review package have separate jobs.
The description is replaced with only the clickable Markdown PR links, one per
line, with no status or evidence. A research or document task without PRs links
its actual deliverables instead; it never invents a PR. The package holds everything the Owner needs
to review, including the original task description as an attached file. Package
authors save and attach that file before the handoff, the Critic checks it, and
the Coordinator replaces the description only once the package has it.

## Updating an existing installation

Fresh installations get the current instructions (preset revision 20). They reach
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
| `fleet_task_progress_append` | Append one entry (`text`, optional `request_key`). |
| `fleet_task_review_show` | Read the package Markdown and file list. |
| `fleet_task_review_set` | Replace the Markdown; pass the Markdown you last read as `expected_markdown` (`""` when empty). Attached files are kept. `decision` (`title`, `body`, `interaction`) publishes the question in the package. |
| `fleet_task_review_clear` | Clear the resolved request: Markdown and every file, only if `expected_revision` is still current. Optional `markdown` writes the next request in the same change. Returns the package and the removed files. |
| `fleet_task_review_detach` | Remove one file by `artifact_id`. |

Files are attached with the CLI below. It runs in the agent's own process, so the
harness's command approval and sandbox decide what it may read.

## CLI

```sh
ours-fleet task progress TASK [--json]
ours-fleet task progress TASK --text "PR opened: https://..." [--request-key KEY]
ours-fleet task progress TASK --text-file milestone.md [--request-key KEY]
ours-fleet task review-package TASK [--json]
ours-fleet task review-package TASK --markdown-file review.md
ours-fleet task review-package TASK --attach docs/spec.md [--request-key KEY]
ours-fleet task review-package TASK --detach ARTIFACT_ID
ours-fleet task review-package TASK --clear --expected-revision N [--markdown-file next.md]
```

Run inside a managed agent, the supervisor-verified caller is recorded as the
author (with its identity CID); otherwise the author is the local operator.
`--text`, `--text-file`, `--markdown`, `--markdown-file` and `--attach` values are
redacted from the supervisor's command ledger. `--markdown-file` replaces the
Markdown current at the time of the call; use `fleet_task_review_set` when a
concurrent change must be refused. The text output shows the package revision.
`--clear` is fenced by `--expected-revision`; with `--markdown` or
`--markdown-file` the same locked change writes the next request, so no other
writer can land in between. `--clear` cannot be combined with `--attach`: attach
the next request's files afterwards.

## HTTP API

Authenticated like the rest of `/api/v1`; writes need the CSRF token or a
workspace-device bearer. `GET /api/v1/meta` reports API minor version 1.

| Route | Result |
| --- | --- |
| `GET /tasks`, `GET /tasks/:id` and other task payloads | `progress_count` and `review: {has_markdown, artifact_count, revision, updated_at?}`; `revision` grows with every package change (0 without a package). Bodies are not inlined. |
| `GET /tasks/:id/progress` | `{progress: [{id, at, author, text, unread}]}`, oldest first. |
| `POST /tasks/:id/progress` | `{text, requestKey?}` (or an `Idempotency-Key` header): 201 new, 200 replay, 409 conflicting replay. |
| `GET /tasks/:id/review` | `{review: {revision, markdown, updated_at, updated_by, artifacts: [{id, name, mime, size, sha256, added_at, added_by}]}}` or `{review: null}`. |
| `PUT /tasks/:id/review` | `{markdown, expectedMarkdown}`; 409 when the Markdown changed meanwhile. |
| `GET /tasks/:id/review/artifacts/:artifactId` | The retained bytes as `application/octet-stream` attachment with `Content-Security-Policy: default-src 'none'; sandbox`, `nosniff` and `no-store`. Another task's artifact ID is 404. |
| `GET /contributions?limit=1-100&before=&unread=true` | Every task's Progress entries and current To review revision for the notification list, newest first: `{items: [{id, kind, task_id, mission_key?, task_title, task_state, at, excerpt, unread, entry_id? \| revision?}], next_cursor, unread_total, unavailable}`. The cursor is a position, valid after its item is read or deleted. Tasks pending deletion are left out; `unavailable` counts unreadable task records. The first page also has `cutoff: [{task_id, progress, progress_last, review}]` for every task with unread items, each captured from that task's own read (per task, not one instant across tasks). |
| `POST /contributions/read` | `{cutoff}` with at most 200 distinct tasks from a first page: reads each task's first `progress` entries and review revision `review`, never later ones, one task change each. `{results: [{task_id, status}]}` in request order, `status` `read` (with `read`: items that were unread and are read now), `changed` (the task no longer matches its cutoff; nothing written), `gone`, `deleting` or `failed`. |

The HTTP API has no upload route: the browser never submits a file path.

## Limits, retries and concurrency

- Progress text: 1-400 characters, kept exactly as written; whitespace-only text
  is rejected. Characters are Unicode code points of the exact submitted text,
  without normalization or trimming: `😀` counts as 1 (although it is two UTF-16
  units), while `é` written as `e` plus a combining accent counts as 2, and a
  joined emoji such as `👩‍💻` counts as 3. Longer text is refused with
  `invalid_request` on every surface (HTTP 400): nothing is saved, cut or split.
  Entries written before this limit keep their text and still display. At most
  200 entries per task.
- Review Markdown: up to 50,000 characters. At most 20 files of 20 MiB each per
  task, and 200 MiB stored per task including unreferenced copies.
- Every change is a read-modify-write under the task's cross-process lock, so
  concurrent appends and attachments are never lost.
- `request_key` (1-128 of letters, digits, `.`, `_`, `:` and `-`) makes a retry
  safe. Keys are scoped to the author: an agent by its identity CID (the same
  through MCP and the CLI), or by role name when no CID is known; the operator by
  surface. Repeating a key with the same text, or the same file name and content,
  returns the original; different content is a conflict. A keyed file retry is
  compared by content without storing another copy. Without a key, an interrupted
  call may or may not have taken effect: read the log or package before retrying.
- Writes are refused once deletion is accepted or a terminal settlement is pending.

## Files and their lifetime

An attached file must be one regular, singly linked file inside the task's owned
workspace. Each path component below the workspace is opened without following
symlinks, so symlinks, hard links, any `..` component and paths outside the
workspace (including sibling folders with a common name prefix) are refused.
The file must not change while it is copied. The copy goes to Fleet's private
store at `.ours-fleet/task-review-artifacts/<task-id>/`, outside the
agent-writable workspace, with owner-only permissions. It is made durable before
the package references it and is integrity-checked (size and SHA-256) on every
download. Nothing is uploaded automatically.

Retained files survive later edits or deletion of the workspace copy, review,
return to work and service restarts. Detaching removes a file. Deleting the task
removes all of them together with the workspace. Copies left by an interrupted
attach are removed after ten minutes by the next attach and count toward the
quota until then.
