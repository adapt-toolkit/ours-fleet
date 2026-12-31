# Workspace enrollment and devices

Build the matching task installer, Messenger and Fleet commits together; published
packages do not contain these features until released. Full setup and the account
server's source selection are documented in ours-app `server/DEPLOYMENT.md`.

Use `ours-fleet workspace-enroll --file /absolute/private/workspace.payload` with an
owned regular file and the supported explicit managed gateway client profile.
Fleet uses the local Messenger identity address for the generated room Owner.
The account server binds the workspace through `workspace-tunnel-configure` when
the host presents the account and workspace challenge, host workspace ID, and port.

Enrollment configures a named tunnel connector. The tunnel leads to one local
address, port 49271 by default, which offers exactly three things:

- `/sealed`, a WebSocket that becomes a sealed channel to a linked device;
- `GET /fleet/api/v1/workspace/identity`, the workspace's public ID, which the
  account server compares when it checks the tunnel;
- `POST /api/v1/layout-bindings/:id/control`, for another Fleet on this computer.
  It requires the binding's own credential and a direct loopback connection, and
  refuses any forwarded request, so it is of no use through a tunnel.

Everything else is refused there, whatever address or credential a request
claims. Fleet, `/daemon`, `/cowork`, `/messenger` and `/notifications` are reached
only inside a sealed channel; their machine credentials stay on this host. There
is no plain local console in this mode. Cloudflare management credentials belong
only to the account server. A usable tunnel requires actual provider
configuration and an active connector, not merely an enrollment receipt.

## Linked devices

Run `ours-fleet link-device` on the enrolled host, or use Devices on a connected
browser. It prints a QR and a copyable code that works once, for five minutes.
The code carries this computer's public key, so treat it as private and copy it
only from this computer or from a device that is already linked: whoever replaces
the code on its way could put another computer in its place.

Linking is between the browser and this computer, inside a sealed channel:

1. The browser makes its own key pair. The bytes of the private key cannot be
   exported. Code running in the App's page, which is trusted, can still use the
   key and pass the key object on.
2. It opens the channel. This computer proves the key named in the code. With any
   other key the handshake fails, and no code or workspace request is sent.
3. It presents the code. This computer stores the device's public key. An answer
   lost on the way is asked for again: the same key and code give the same device.

From then on the device's key is its access. There is no bearer, cookie or
renewal, and the link has no end date. It lasts until someone removes it:

```sh
ours-fleet devices                 # linked devices, with the last use of each
ours-fleet devices --remove <id>   # end one device's access
ours-fleet web revoke-all          # end every device and session
```

Devices in the App does the same. Signing out asks this computer to remove the
browser's own link. If the computer is offline or the browser's storage fails, the
link can remain: the App then says so, and the link is removed on the computer with
the command above. A removal closes that device's open requests, streams and sockets at once;
other devices continue. The account server takes no part and cannot recover,
replace or create a link.

A key nobody linked gets a channel that can only present a code. The key pair of
this computer and the public keys of its devices are in the private web state
directory; restoring a copy of that directory elsewhere copies this computer's
identity too.

### What the tunnel provider can and cannot see

The channel uses Noise through js-libp2p, over the tunnel's WebSocket. Cloudflare
carries it without the keys: it cannot read or change what is inside. It does see
that devices connect, from which network address, when and how much is sent. It
can also cut the connection. The page addresses the App opens are loaded from the
account server and contain identifiers, such as a contact's or mission's ID.

The JavaScript Noise implementation is an established library; we know of no
independent audit of it. The App page itself is trusted: it is served by the
account origin and works with the opened content.

### The connector is watched

The tunnel's target is set in Cloudflare, so whoever controls that account could
point it at another service on this computer. Fleet asks the running connector
every second where it leads. When it is confirmed to lead anywhere else, Fleet
stops the connector and does not start it again by itself. Check the tunnel in
the App or in Cloudflare, then run `ours-fleet web restart`. If the connector does
not answer the question, the tunnel stays open, one line is logged and Fleet keeps
asking. Until the stop, another service on this computer may be reachable: about a
second when the connector answers, and without a limit while it does not. Do not
rely on this check to protect services that listen locally.

### Updating from a version with renewed links

Update this computer and the App in the same window: an App and a Fleet from
before and after this change cannot open a workspace together. The workspace, its
address and its enrollment stay. Every browser and phone needs one new code from
`ours-fleet link-device`; earlier links are not converted. Agents keep running
meanwhile. The earlier device tables are left in place unused, so that returning
to the previous Fleet finds them.

The wizard reads real harness prerequisites, active subscription-profile health and
this Fleet artifact's supported model catalogue. It saves configuration using a
revision guard and starts the Assistant through the ordinary lifecycle. An
accepted start does not establish provider authentication or actual model access.
The local Messenger identity joins new task rooms by its identity address.
The principal CID is case-insensitive, and the identity name is case-sensitive. Existing room defaults remain intact.

The account launcher supports the exact production origin https://app.ours.network
and controlled test origin https://app.ours-tunnel.com. Enrollment persists one
trusted origin; a sealed channel opened by a page of any other origin is refused.
To switch the same account/workspace after moving the account server, obtain a
fresh private setup file and run `ours-fleet workspace-enroll --file /private/new.payload
--migrate-app-origin`. Use the fresh setup challenge to confirm the workspace and configure its tunnel target.
Default enrollment refuses an origin change. The runtime restarts, device records
remain local, and each browser signs in and links a new device on the new account
origin. Follow ours-app/server/DEPLOYMENT.md; do not edit private binding files.

Fleet releases contain no frontend. The App serves every workspace screen and
calls this host's API inside the device's sealed channel; Fleet answers JSON only.

Enrollment stops only its previously recorded managed web service, checks the
recorded/default loopback port, and selects an OS-assigned free replacement when
occupied. A one-minute private enrollment marker permits recovery from a bind
race. The actual bound port is saved in private web metadata and the managed unit;
normal restarts do not silently relocate a retained tunnel. The account server consumes the setup challenge after Cloudflare configures the
target and the account binding is committed.
