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

## Configure

```yaml
enabled: true
model: claude-haiku-5-5      # any model your claude program accepts
effort: low                  # low, medium, high, xhigh, max
recipient: Assistant         # the agent that receives findings
min_severity: medium         # low, medium, high, critical; weaker ones are only journaled
repeat_after: 7d             # the same finding is not sent again sooner, unless it got worse
limits:
  rounds_per_day: 80         # all ants together, rolling 24 hours
  findings_per_round: 3
  findings_per_day: 10       # rolling 24 hours; critical ones may use the same number again
  round_timeout: 10m
  pause_at:                  # percent of the subscription window
    five_hour: 70
    weekly: 85
ants:
  memory: {interval: 1h}
  health: {interval: 30m, repositories: [acme/app]}
  scout:
    interval: 6h
    interests: New Rust releases; open-source database conferences in Europe.
  backups:                   # your own
    interval: 12h
    task: Check that last night's backup in /srv/backup exists and is not empty.
```

| Ant | Looks for | Input collected by a script |
|---|---|---|
| `memory` | forgotten promises, unanswered questions, ideas that went nowhere | the recipient's own chat with you (14 days), open missions, its reminders and work log |
| `health` | failed services, full disks, red CI, stuck missions, repeating errors | host state, `systemctl --failed`, `gh run list` for `repositories`, agents' logs |
| `scout` | news that matches `interests` | none; it starts only when `interests` is set |

Every ant also takes `enabled`, `recipient`, `model`, `effort` and `task`. For a
built-in ant, `task` is extra guidance. Listing `ants:` replaces the built-in
set, so leave out the ones you do not want. The shortest interval is 5 minutes.

## How a round works

1. The receiving agent's own Fleet runner starts it. When that agent is
   stopped, its ants do not run. One round runs at a time on the host.
2. A script collects the input. If nothing relevant changed, the round ends
   there, at most for a day.
3. A fresh `claude` session runs without saved history, without your plugins,
   hooks and connectors, and without the agent's tokens. An administrator's
   managed Claude settings still apply. It uses your active subscription, and
   does not start if `claude` is signed in any other way.
4. Fleet removes text that looks like credentials, drops repeats, and applies
   `min_severity` and the limits. It remembers up to 5000 findings for
   `repeat_after`. If that is ever full, new ones are only journaled until old
   ones expire.
5. What is left waits until the agent is idle and reaches it as an internal
   turn. It never interrupts work. A note that cannot be handed over in 24
   hours is dropped. If the turn breaks off, it is repeated once. The agent
   works under its own permissions: if those make it ask you before running a
   command, checking a note can raise such a request.

Rounds pause while a subscription window is at `pause_at`. A round that
discovers this itself ends at once. If the use of one of the windows is unknown,
and a round does not report it either, the next one waits six hours. After an
error the wait doubles, up to a day.

**Permissions.** Ants run with all permission prompts bypassed. They are told
only to look, and the built-in ones get no file editing tools, but `memory`,
`health` and your own ants can run shell commands as your user. Nothing
technical stops a command that changes something. What they read is sent to the
model provider. `scout` has web tools only.

## See whether it helps

```sh
ours-fleet ants report                 # last 7 days
ours-fleet ants report --since 24h --all
ours-fleet ants report --json
ours-fleet ants run health             # one round now, while ants are on
```

The report shows rounds, findings, hand-overs per agent, what the agents did
with them, how many reached you, critical ones, tokens, and how far the
subscription windows were seen to move during rounds. That includes other
agents working at the same time, and it says in how many rounds the movement
could be seen at all. "Reached the Owner", "useful" and "confirmed critical" are
what the receiving agent said.

The journal behind it is `~/.ours-fleet/ants/journal-YYYY-MM.jsonl`, one JSON
object per line: `start`, `round`, `skip`, `finding`, `held`, `delivery`, `outcome`.
Fleet never deletes it. It contains what the findings say, so treat it as
private.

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
