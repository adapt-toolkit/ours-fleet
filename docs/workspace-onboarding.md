# Workspace enrollment and devices

Build the matching task installer, Messenger and Fleet commits together; published
packages do not contain these features until released. Full setup and the account
server's source selection are documented in ours-app `server/DEPLOYMENT.md`.

Use `ours-fleet workspace-enroll --file /absolute/private/workspace.payload` with an
owned regular file and the supported explicit managed gateway client profile.
Fleet uses the local Messenger identity address for the generated room Owner.
The account server binds the workspace through `workspace-tunnel-configure` when
the host presents the account and workspace challenge, host workspace ID, and port.

Enrollment configures a named tunnel connector and protects the workspace gateway
at port 49271. `/fleet/api`, `/daemon`, `/cowork` and `/messenger` require per-device
credentials; private machine credentials remain on the host. Cloudflare management
credentials belong only to the account server. A usable tunnel requires actual
provider configuration and an active connector, not merely an enrollment receipt.

Run `ours-fleet link-device` on the enrolled host, or use Devices
on a connected browser. The terminal prints a QR/copyable five-minute single-use
code; consuming it creates a distinct device credential. Treat codes as private.
Devices lists metadata, never raw bearers. Revoking a device invalidates its requests
and open transports while other devices continue. The account server cannot recover
these credentials.

### Browser link credentials

A linked browser holds two credentials with different jobs and lifetimes.

| Credential | Lifetime | Where it lives |
| --- | --- | --- |
| Access | 5 minutes | Page memory only. Sent on each request to this host. |
| Refresh | Single use; lapses after 7 days unused | `HttpOnly` cookie on the account origin. Never readable by a page. |
| Link (the family of refresh credentials) | 7 days without renewal | The device row on this host. |

Each successful rotation issues a new refresh credential and renews that device
link for seven days, including links created under the previous 30-day limit.
Repeating a request for the same successor leaves the deadline unchanged.
The App also checks the other linked workspaces on this browser. Each reachable
host renews its own link. An expired or revoked link needs a new link code.
The five-minute access credential remains short lived.

The cookie belongs to the account origin because this host is a different site
from the App: a cookie set here would be a third-party cookie, which browsers
block or partition. The account server therefore relays `devices/enroll`
(`credential: 2`), `devices/refresh`, `devices/exchange`, `devices/revoke` and
the refresh-proven form of `devices/link` to this host. Those requests are
accepted only without `Origin`, `Sec-Fetch-*` and `Cookie` headers, which every
browser sends, so no page can be handed a refresh credential. The account server
passes refresh credentials through and keeps none; pages keep talking to this
host directly, so workspace content never passes through the account server.
Script running in the App's page can still ask the account server for a fresh
access credential while the owning account is signed in; what it cannot do is
read or keep the refresh credential.

This is the token-mediating backend of RFC 10017 §6.2, not the full
backend-for-frontend that RFC prefers (§6.2.4.4). A full one would hide the
access credential from the page too, but only by carrying every request,
stream, socket, media range and voice session of every workspace through the
account server. Workspace content staying between the browser and its own host
is a property this design keeps; the cost is that an access credential copied
from a page is usable elsewhere until it expires, at most five minutes later.

A refresh credential has exactly one successor. Until the successor is seen in
use (it is presented itself, or an access credential issued with it
authenticates a request), presenting the spent credential again returns the
same successor and extends nothing: a lost answer, a closed tab or a restart all
converge on one value. Once the successor is in use, the spent credential is a
replay: the link, every credential of it and every link issued from it since
the replayed credential was given out are revoked, and their open transports
close. Links issued earlier stay, because that credential did not exist yet. This differs from revoking on the
first repeat; it is deliberate, so that an answer lost on the way does not cost
the user their link.

A browser can lose more than an answer. It writes new cookies to disk with a
delay, so one that is killed soon after a renewal starts again with an earlier
cookie, although it had used the later one. Every answer with a refresh
credential therefore carries a `receipt`, derived on this host from that
credential and not stored here. The App stores it in this browser before it uses
the answer's access credential, and returns it with the next `devices/refresh`.
An unexpired earlier credential together with the receipt of a later credential
of the same link stands in for that later one, under the same rules: unspent, it
rotates; spent with a successor nobody used, that successor is given again or
replaced, without a longer life; anything else is a replay. Neither works alone: a copied spent credential is still a replay, and a
receipt without a cookie of the link is nothing. The stand-in spends the later
credential, so whoever else holds it is a replay on their next refresh.
Receipts are optional. An App or account server that sends none, and a host that
issues none, work as described above without them. A link code still needs the
current credential.

An access credential cannot create a link code: `devices/link` needs the link's
current refresh credential, which the account server sends only after a recent
reauthentication of the owning account. That requirement stops a copied access
credential from becoming a lasting one; it does not stop script that is running
in the page during those minutes. Making a code rotates the refresh credential
and counts its successor as in use at once, so a copy of the spent credential
is a replay on its next refresh, which also ends the link made from that code.
An answer lost while making a code is therefore not retried: the browser links
again.

A stream, socket or socket ticket ends when the access credential that opened
or minted it expires, whatever newer credentials the same link holds; the App
reconnects with its current one. The live-voice stream cannot reconnect without
ending the voice session, so it is renewed instead: the host names the stream to
its reader, and `transports/:id/renew` moves that stream's deadline to that of
a newer access credential of the same device while the stream is still open. A
copied credential cannot renew: once it has expired it has nothing newer to
present. Revocation, replay and sign-out
close everything the link has open at once.

Fixed bearers issued to earlier App versions are exchanged once through
`devices/exchange`: the device keeps its identity, the bearer stops working in
the same transaction, and the link ends no later than the bearer would have.
Fixed bearers are accepted, and issued to earlier App versions, for 30 days
after this host first runs a version with rotating credentials; after that they
are refused and those browsers need a new link code. Update hosts before the
App: an earlier App keeps working against an updated host inside that window,
while the current App needs a host with these routes.

The wizard reads real harness prerequisites, active subscription-profile health and
this Fleet artifact's supported model catalogue. It saves configuration using a
revision guard and starts the Assistant through the ordinary lifecycle. An
accepted start does not establish provider authentication or actual model access.
The local Messenger identity joins new task rooms by its identity address.
The principal CID is case-insensitive, and the identity name is case-sensitive. Existing room defaults remain intact.

The account launcher supports the exact production origin https://app.ours.network
and controlled test origin https://app.ours-tunnel.com. Enrollment persists one
trusted origin; CORS/CSP/bearer checks use it without granting access to the other.
To switch the same account/workspace after moving the account server, obtain a
fresh private setup file and run `ours-fleet workspace-enroll --file /private/new.payload
--migrate-app-origin`. Use the fresh setup challenge to confirm the workspace and configure its tunnel target.
Default enrollment refuses an origin change. The runtime restarts, device records
remain local, and each browser signs in and links a new device on the new account
origin. Follow ours-app/server/DEPLOYMENT.md; do not edit private binding files.

Fleet releases contain no frontend. The App serves every workspace screen and
calls this host's API with the device credential; Fleet answers JSON only.

Enrollment stops only its previously recorded managed web service, checks the
recorded/default loopback port, and selects an OS-assigned free replacement when
occupied. A one-minute private enrollment marker permits recovery from a bind
race. The actual bound port is saved in private web metadata and the managed unit;
normal restarts do not silently relocate a retained tunnel. The account server consumes the setup challenge after Cloudflare configures the
target and the account binding is committed.
