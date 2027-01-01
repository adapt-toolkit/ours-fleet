# File references in agent messages

The App can open an existing absolute filesystem Markdown link without asking
the agent to export a file or issue another tool call. It reads only on an Owner
click and offers a preview and original-byte download. Nothing is read, uploaded
or appended as a delivered attachment while tokens render.

## Source and transport

A read uses `POST /api/v1/roles/:id/files/read` under ordinary workspace/browser
authentication and CSRF. The App prefix is `/fleet`. Body:

```json
{"path":"/home/agent/My Report.md","sourceBackend":"acp","sourceSessionId":"original-session","expectedSessionGeneration":"current-runner","maxBytes":1048576}
```

In a session chat, the original role/backend/session comes from the message event, not the current
root agent or browser filesystem. ACP events retain `acpSessionId`; native Codex
text events now retain the actual thread as additive `sourceSessionId`. A native
thread is a distinct identity namespace. Old native rows without source metadata
remain unavailable; they are never assigned a later current thread. Native
thread replacement and ACP session replacement cannot reuse the old file context.
A same-session resume can use its original session ID with the current runner
generation. Conflicting source fields are not a usable context.

The role control advertises `file_references_v1`. Web reads go through the selected
role's private authenticated control, then that managed runtime's authenticated
sandbox bridge using `FileCallbacks.readReference`. The bridge opens files in its
own OS context. There is no supervisor filesystem or retained-ID basename
fallback, and no new mode/link/ownership approval rule. Every read gets its own
owner-file call ID and runtime admission; it creates no fake MCP tool execution
or conversation event. Only current capability/generation-authenticated ready
bridges are eligible; the newest live connection is chosen once without retries.
A missing bridge or old supervisor returns unavailable, including for files that
would be readable by the supervisor itself.

## Personal chat

A personal chat has no session to name: its messages outlive session restarts and
the App never receives session IDs. It proves the open conversation instead:

```json
{"path":"/home/agent/My Report.md","scopeToken":"ap_…","maxBytes":1048576}
```

The host accepts this body only while `scopeToken` is the live personal scope of
that agent, and checks it again before the bytes leave. It then reads through the
session that runs now, under the same control and bridge checks as above. Every
other transcript route of a private agent stays closed, and so does this one
without the token or while the chat is paused. A stopped agent returns
`capability_unavailable` with a message for the Owner.

`canOpenFiles` in the personal `capabilities` response advertises this. Without it
the App keeps such links as text.

## Lifetime and limits

The control verifies backend, source session and current runner generation before
open, on every chunk and before returning. Disconnect/abort cancels the private
control request and bridge callbacks. Only one owner read runs per role endpoint
and control at a time; it releases on failure or cancellation. The optional
caller limit is at most 20 MiB. Control replies are base64 with a response bound
based on that limit (and a hard 20 MiB ceiling) before JSON/base64 decode. The HTTP
response is original bytes with no-store/nosniff/sandbox headers and attachment
disposition. Bytes are not copied into an artifact store.

Existing private-state exclusions and ordinary regular-file, symlink, hardlink,
size and change-during-read checks apply. The source reader currently requires a
**Linux backing host**. This says nothing about the browser client's OS or the
Owner laptop's installed runtime. Unsupported backing hosts report unavailable.
The App uses existing preview size limits and a 20 MiB download limit; large or
invalid preview content remains downloadable within that limit.

## Qualification and deployment

Focused tests cover exact bridge bytes, lexical/real private paths, oversize and
changed-size reads, idle HTTP/control/real-stdio bridge reads, authentication,
stale/replaced session/backend, disconnected/no-bridge fallback, control abort,
concurrency release, response bounds and native source persistence/resume.
Scripted fixtures qualify source/transport behavior, not an installed Owner
laptop or external provider inference.

This feature requires a Fleet release with `file_references_v1` and a compatible
App consumer. Older hosts/rows keep a readable unavailable fallback. No SDK or MCP
public API/pin change is required: Fleet/App use their existing workspace/private
control transports. Backend and App releases remain separate from the already
shipped frontend-only Markdown/Mermaid change.
