# Ants (experimental)

Ants are small background checks. Each one starts a short Claude session, looks
at one area and reports to one of your agents. The agent checks the finding,
decides what to do, and speaks to you in its own voice if it is worth your time.

**Off by default.** Without `~/.ours-fleet/ants/config.yaml`, or with
`enabled: false` in it, no round starts and nothing is handed over. All
settings are on the host. The App shows nothing about ants.

## Switch on

Needed: the `claude` program on the host (a version with `--safe-mode`), signed
in to a Claude subscription through Fleet, and a receiving agent that runs this
Fleet version or later.

```sh
ours-fleet ants init      # writes the file, switched off
# edit ~/.ours-fleet/ants/config.yaml
ours-fleet ants enable
ours-fleet ants status
```

Running agents notice a change within a minute. No restart is needed, also not
for a later change of model, interval or limits. An invalid file switches
everything off; `status` and the agent's log say why.

## What they look at

Most checks exist once for each agent or mission. They appear and disappear with
them; you do not list names anywhere. A host with 4 agents and 1 open mission
has 27 of them, counting `scout`.

| Ant | One for each | Looks for | Reports to |
|---|---|---|---|
| `agent` | agent | promises not kept, instructions not followed, ignored errors, loops, stuck work | that agent |
| `context` | agent | a large or fast growing context, many compactions, large startup files. Script only | that agent |
| `memory-files` | agent | its own notes: wrong, outdated, contradictory, or a lesson that was not saved | that agent |
| `corrections` | agent | what you had to repeat, correct or complain about | that agent |
| `questions` | agent | its questions to you that have no answer, as cards or in the chat | that agent |
| `mission` | open mission | blockers, standstill, loops, failed checks reported as passed, dropped requirements; each member's session, errors, context and work log | `recipient` |
| `waiting` | host | members of missions and permission requests that wait for you, blocked missions and missions in Review that have no open question to you. Script only | `recipient` |
| `fleet` | host | Fleet's own errors: agents that cannot start, lost deliveries, failing services, bugs | `recipient` |
| `ours` | host | errors and bugs of the ours services and of the ours tools in agents | `recipient` |
| `memory` | host | forgotten promises and dropped topics in the recipient's chat with you | `recipient` |
| `health` | host | failed services, full disks, red CI | `recipient` |
| `scout` | host | news that matches `interests`; starts only when they are set | `recipient` |

"Script only" means that no model is asked, so looking costs no subscription and
goes on while rounds are paused. So does the part of `questions` that looks at
cards. Handing over what was found is a turn of the agent and does use the
subscription, also during a pause. Whether you answered a question in the chat is
for a model to tell, so that part pauses.

**Questions to you.** After `owner_questions.after` the agent is told that a
question is still open and may ask you again, and then every
`owner_questions.every` until you answer. It asks again with a new question
status that replaces the old one, so only one stays open. `waiting` also reports a
mission in Review, or blocked, that has no open question to you. This has nothing to do with
`repeat_after`. Right before the hand-over Fleet checks once more that the
question is still open. If the agent says it is no longer needed, it stays quiet
for the longer of `every` and `repeat_after`. A question in the chat is no longer
raised a week after it first could have been. A card is, until it is closed.

**Logs.** `fleet` and `ours` read what was written since the last look:

| Check | Reads |
|---|---|
| `fleet` | the supervisor logs of agents and of members of open missions; on Linux everything the services `ours-fleet*` print, including the web service and native Codex; on macOS the files in `~/.ours-fleet/logs`; the error logs of the Codex server in `~/.codex/app-server-daemon` |
| `ours` | state, restarts, health and logs of the containers that the ours installer made, in Docker or Podman: daemon, messenger, gateway, cowork, telegram; errors that Claude Code noted about the ours tools of Fleet's agents |

A script picks the lines that look like problems and counts those that differ only
in numbers. Credentials are removed first. Nothing new means no round. The same
problem is looked at again after a day, or as soon as it returns after a quiet
look. Containers of other software are never read: a container must carry the
installer's labels or stand in its record. Of Claude Code's notes only those about
the ours tools are read, and only for the work folders of Fleet's agents. If you
run `claude` yourself in such a folder, its notes about the ours tools are included.

What these checks do not see:

- A look goes back to the last one, but never more than a day; the first one 6
  hours. For a log without times the first look only notes where it ends.
- At most 3000 lines of each container, 5000 of the journal, 512 KB of each file,
  and the 60 newest of Claude Code's files. Older lines are left out.
- Containers, if your user may not use Docker or Podman. If they were readable
  before, that is reported. If they never were, it is not.
- Codex keeps no log of the ours tools. Only what reaches the supervisor log is seen.

**Context numbers** are what the agent's harness reports to Fleet. Native Codex
sessions do not report them, so they are read from the end of the Codex session
file, and the finding says so. A compaction is inferred from a context that
suddenly became much smaller. Growth is measured over at most the last 3 hours
and never across a compaction or a new session.

## Configure

```yaml
enabled: true
model: claude-haiku-5-5      # any model your claude program accepts
effort: low                  # low, medium, high, xhigh, max
recipient: Assistant         # gets what concerns missions and the host
min_severity: medium         # low, medium, high, critical; weaker ones are only journaled
repeat_after: 7d             # the same finding is not sent again sooner, unless it got worse
owner_questions:
  after: 3h                  # how long a question to you may stay open before the agent is reminded
  every: 1d                  # and how often after that
limits:
  rounds_per_day: 150        # rounds that ask the model, all ants together, rolling 24 hours
  findings_per_round: 3
  findings_per_day: 20       # rolling 24 hours; critical ones may use the same number again
  handover_interval: 1h      # an agent gets ordinary notes at most this often, several together
  round_timeout: 10m
  pause_at:                  # percent of the subscription window
    five_hour: 70
    weekly: 85
built_in: all                # every built-in ant; the entries below only adjust them
ants:
  mission: {interval: 2h}
  corrections: {enabled: false}
  health: {repositories: [acme/app]}
  scout: {interests: New Rust releases; open-source database conferences in Europe.}
  backups:                   # your own
    interval: 12h
    task: Check that last night's backup in /srv/backup exists and is not empty.
```

Every ant takes `enabled`, `interval`, `recipient`, `model`, `effort` and
`task`. For a built-in ant, `task` is extra guidance; those that are script only
do not take one. The shortest interval is 5 minutes.

**Files from Fleet 3.2** keep their meaning. Without `built_in: all`, only the
ants under `ants:` run, or `memory`, `health` and `scout` if there is no list,
with the earlier limits: 80 rounds and 10 findings a day, `memory` every hour,
and no waiting time between hand-overs (`handover_interval: 1m`). An ant of your
own that is now called like a new built-in one stays your own as long as it has
a `task`. Add `built_in: all` to switch the new ones on, and remove the ants of
your own that they replace.

`recipient` on a check for each agent sends all of its findings to one agent
instead. That agent then gets nothing from the others' private conversations
with you: their chats and the turns that belong to them are left out.

## How a round works

1. The receiving agent's own Fleet runner starts it. When that agent is
   stopped, its ants do not run. One round runs at a time on the host.
2. A script collects the input, for Claude, Codex and other agents alike, from
   the record Fleet keeps of each session. It reads only the recent end, and
   removes text that looks like credentials before it shortens anything. If
   nothing relevant changed, the round ends there. Some checks look again after
   a day even then.
3. A fresh `claude` session runs without saved history, without your plugins,
   hooks and connectors, and without the agent's tokens. An administrator's
   managed Claude settings still apply. It uses your active subscription, and
   does not start if `claude` is signed in any other way.
4. Fleet removes such text from the findings too, and applies `min_severity` and
   the limits. It drops repeats, also when another ant found the same, and
   findings about these checks themselves. It remembers up to 5000 findings. If
   that is ever full, new ones are only journaled until old ones expire.
5. What is left waits until the agent is idle and reaches it as an internal
   turn. It never interrupts work. A note that cannot be handed over in 24
   hours is dropped. If the turn breaks off, it is repeated once. A note is also
   dropped when the agent was deleted and made again under the same name. The
   agent works under its own permissions: if those make it ask you before
   running a command, checking a note can raise such a request.

`memory` sees up to 14 days of the chat, the work log, finished missions with
their review cards, and updates agents published. Each part has a size limit.
What does not fit is cut at the old end, and the chat is then shown only from
where all parts are complete. If the work log is cut and has no dates, findings
are only journaled.

Rounds that ask a model pause while a subscription window is at `pause_at`;
those that are script only go on. A round that
discovers this itself ends at once. If the use of one of the windows is unknown,
and a round does not report it either, the next one waits six hours. After an
error the wait doubles, up to a day.

**Permissions.** `agent`, `memory-files`, `corrections`, `questions`, `mission`,
`fleet` and `ours` have no tools at all: they see what the script collected and can
change nothing. `memory`, `health` and your own ants can run shell commands as
your user with all permission prompts bypassed. They are told only to look, but
nothing technical stops a command that changes something. `scout` has web tools
only. What a round reads is sent to the model provider.

## What it costs

Measured with Haiku 5.5 at low effort on a busy host with 4 agents, new input
tokens for each round: `questions` 7k to 17k, `agent` 12k to 23k, `mission` 4k to
20k, `corrections` 18k, `memory-files` 14k, `memory` 50k, each with 1k to 4k
output. The script ends most rounds before that.

On a very busy day with many short missions, the activity there would have
called for about 150 rounds and 2.5 million new input tokens. This is an estimate
from when something changed, not a measured day. A quiet agent or mission costs
nothing. In a short test, 9 rounds in a row and everything else on the account
moved the 5-hour window by about 1 point and the weekly one by less than 1.

The hand-overs can cost more than the rounds. Each one is a turn of the receiving
agent, and each call to its model in that turn reads the whole context again,
mostly from the cache. With a context of 155k tokens and 3 calls that is about
465k tokens for one hand-over. At most 20 ordinary findings a day are sent to all
agents together. If each came alone and none had to be repeated, that is 20 such
turns or about 9 million tokens, plus critical ones. A turn that breaks off is
repeated once. In practice several notes share a turn because of
`handover_interval`. This part is not paused by `pause_at`.

`ours-fleet ants status` shows how many rounds are possible in a day and the
tokens of the last 24 hours. To spend less, raise `interval` of `agent` and
`mission`, or `handover_interval`. `rounds_per_day` is the hard limit, and
`pause_at` leaves the rest of each window to your agents.

## See whether it helps

```sh
ours-fleet ants report                 # last 7 days
ours-fleet ants report --since 24h --all
ours-fleet ants report --json
ours-fleet ants status                 # every ant that exists now
ours-fleet ants run mission:MSN-7      # one round now, while ants are on
ours-fleet ants run agent:Assistant
```

The report shows rounds, findings, hand-overs per agent, what the agents did
with them, how many reached you, critical ones, tokens, and how far the
subscription windows were seen to move during rounds. That includes other
agents working at the same time, and it says in how many rounds the movement
could be seen at all. A hand-over is a whole turn of the receiving agent, which
reads its context again for each call to its model. The report adds that up
where the harness reports it; it is an estimate from the reported context sizes,
not a bill. "Reached the Owner", "useful" and "confirmed
critical" are what the receiving agent said.

The journal behind it is `~/.ours-fleet/ants/journal-YYYY-MM.jsonl`, one JSON
object per line: `start`, `round`, `skip`, `finding`, `held`, `delivery`, `turn`,
`outcome`. Fleet never deletes it. It contains what the findings say, so treat it
as private.

## Switch off

```sh
ours-fleet ants disable
```

A running round is ended within a minute and waiting notes are not handed over.
To remove the settings, journal and state, disable first and then delete
`~/.ours-fleet/ants`.

One small effect stays: once an agent's Claude session has received such a note,
Fleet no longer records the title that Claude generates for that session, also
after a restart. A new session starts clean.
