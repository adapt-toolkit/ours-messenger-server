# @ours.network/messenger-server

A self-hosted web messenger for ours.network. It attaches to the same shared
ours daemon used by the CLI and peer services, leases one configured identity,
and exposes a same-origin REST/SSE web application. Messenger never starts,
stops, embeds, or owns the daemon, and `/mcp` always returns 404.

Message and file history is persisted by the shared daemon outside MUFL packets.
Messenger reads the daemon's external history API and selectively consumes only
the unread messages for the active conversation. SSE carries metadata-only
invalidations; the browser rebuilds durable truth from REST snapshots.

## Shared daemon and identity

For V1, set all three variables: `OURS_DAEMON_URL` (HTTP endpoint),
`OURS_DAEMON_ID` (expected daemon instance ID), and
`OURS_DAEMON_CREDENTIAL_PATH` (protected current API-token file).
The same SDK client handles identity operations and complete notification pages.
It checks daemon selection, refuses redirects and rereads the token file on
each request, including after an official CLI token update. Partial selection
fails before attachment; API errors never activate legacy selection.

One opaque process owner survives ordinary reconnect and daemon restart.
Messenger binds exactly `OURS_MESSENGER_IDENTITY`, preserving its existing
permanent identity; it never implicitly provisions or forces takeover.
When all three V1 inputs are absent, the existing SDK local configuration
selection remains temporary compatibility. Its removal is post-V1 work.

Example against an already provisioned V1 daemon (use the endpoint, instance ID
and protected credential path supplied by your deployment):

```bash
OURS_DAEMON_URL=http://127.0.0.1:38351 \
OURS_DAEMON_ID='<daemon-instance-id>' \
OURS_DAEMON_CREDENTIAL_PATH=/srv/messenger/daemon-token \
OURS_MESSENGER_IDENTITY='Ada@server' \
OURS_MESSENGER_PUBLIC_ORIGIN=http://127.0.0.1:8420 \
node dist/cli.js serve
```

The shared daemon owns identity keys, MUFL protocol state, message/file history,
and file blobs. Messenger owns only its public HTTP server and application state
under `OURS_MESSENGER_STATE_DIR`, including WebPush subscriptions, delivery
queue metadata, and VAPID keys. Shutting down messenger releases its SDK lease
but does not stop the daemon.

Startup is transactional: a daemon-attach, identity-bind, application-store,
watcher, or listener failure closes the public server if present, stops the
watcher, releases the lease, and preserves existing state. Normal `close()` is
idempotent and follows the same ordered path. It waits for admitted HTTP work,
notification watching and delivery before retiring the owner and closing the
SDK transport. An incomplete owner release rejects close and makes CLI shutdown
exit unsuccessfully; repeated close calls retain that result.

## Running

Install and start the shared daemon with `@ours.network/daemon`, create the identity
there, then start messenger with the same daemon selection. The following
example uses the temporary local configuration path:

```bash
npm install
npm run build

# One-time host setup: daemon lifecycle is separate from API client commands.
ours-daemon config setup --port 3070 --state-dir /srv/ours
ours-daemon start
ours identity create-root --name 'Ada@server'

OURS_MESSENGER_STATE_DIR=/srv/ours-messenger \
  OURS_STATE_DIR=/srv/ours \
  OURS_PORT=3070 \
  OURS_MESSENGER_IDENTITY='Ada@server' \
  OURS_MESSENGER_PUBLIC_ORIGIN=http://127.0.0.1:8420 \
  node dist/cli.js serve
```

`serve` is the only messenger command. Daemon lifecycle, identity provisioning,
and daemon-state reset belong to the ours CLI. This storage epoch intentionally
has no migration: remove old daemon state before installing it, as documented by
the SDK/CLI release. Messenger-specific `push.json` remains separate and is not
daemon identity storage.

Open `http://127.0.0.1:8420/`. Useful configuration:

```text
OURS_MESSENGER_HOST              default 127.0.0.1
OURS_MESSENGER_PORT              default 8420; 0 selects a dynamic public port
OURS_MESSENGER_PUBLIC_ORIGIN     required exact external http(s) origin
OURS_MESSENGER_STATE_DIR         default ~/.ours-messenger
OURS_MESSENGER_FORCE             default false
OURS_MESSENGER_TYPED_COMMANDS    default true; false disables typed-command REST operations
OURS_MESSENGER_VAPID_PUBLIC_KEY  optional; must be paired with the private key
OURS_MESSENGER_VAPID_PRIVATE_KEY optional secret; never expose to the browser
OURS_MESSENGER_VAPID_SUBJECT     default mailto:admin@localhost
```

The browser application is built in the standalone `ours-web` repository. Set
`OURS_MESSENGER_WEB_DIR` to its `dist/web` directory if this server should host
that artifact; without it the API remains available and frontend routes report
503. Static hosting keeps `index.html` uncached and hashed assets immutable.
Use `npm run dev:server` for backend development.

Every state-changing HTTP request must carry `Content-Type: application/json`,
an exact single `Origin` equal to `OURS_MESSENGER_PUBLIC_ORIGIN`, and
`X-Ours-Messenger-CSRF: 1`. The check runs before body parsing and route handlers;
the server supplies no permissive CORS or successful preflight path. Browser file
sends accept bounded inline base64 only and reject the `path` key.

The public messenger REST surface has no built-in user authentication. Keep the
default loopback bind or put an authenticated reverse proxy in front of a
non-loopback bind. The shared daemon token protects only its private SDK HTTP
surface and is never returned by `/api/state` or written to messenger logs.

## Receipts and live updates

Delivered and read are distinct. The daemon records delivered after accepted
storage; browser snapshot reads are non-consuming. The web read gate calls
`POST /api/conversations/:contact/read` only when that exact dialog is visible.
That route filters the non-consuming unread index by the selected peer CID and
selectively consumes only those wire IDs. The general consuming `getMessages`
operation is intentionally absent from the REST surface. Duplicate calls are
harmless because only unread-to-read transitions produce receipt wire IDs.

Passive `GET /api/conversations/:contact/page` callers that do not display a chat-list
preview may pass `preview=none`. The response keeps `preview: ''` and all rows, counts,
receipts and cursors; older pages avoid the extra newest-message lookup. Omit the option
for the existing latest-message preview. Contact name/CID resolution is unchanged.
This opt-in applies to unbound REST pages; resource-bound reads keep their descriptor shape.

Contacts snapshots advertise `capabilities.canonicalPeerReads: 1`. Clients with an
authoritative CID can opt into `GET /api/peers/:cid/page`, `GET /api/peers/:cid/files`
and `POST /api/peers/:cid/read`. These paths validate an exact 64-character hexadecimal
CID and bypass name/contact enumeration, even after contact removal. Passive replies
include `peer: {kind: "cid", cid}`; page previews are omitted. The read command retains
the existing mutation-intent checks and consumes only unread wire IDs from that exact CID.
Messages/files resource descriptors opt in with `addressing: "cid"`; their bound reads
must use the matching peer path, with no change to legacy descriptor/query matching.
An older server's missing route must not trigger a legacy read fallback. Existing
name-based/default routes and send/file/command semantics remain unchanged.

`GET /api/events` is a bounded SSE invalidation stream:

- every connection begins with `sync_required(reason=connected)`;
- message and receipt events carry authenticated IDs and wire IDs, never bodies;
- watcher reconnect emits `sync_required(reason=daemon_reconnected)`;
- backpressure overflow collapses details to one `sync_required(reason=overflow)`;
- there is no replay ID; REST snapshots recover all durable state.

The focused client does not persist messages, identities, receipts, or API
responses in browser storage. Its service worker caches only the application
shell and static assets for offline launch; all `/api/*` requests bypass it.

The web UI and its same-origin transport adapter now live in the standalone `ours-web` repository. This repository builds only the Messenger backend. To optionally serve a separately built frontend, set `OURS_MESSENGER_WEB_DIR` to its `dist/web` directory; otherwise deploy the API behind the same-origin frontend gateway. The interface
includes grouped identity-root contacts; contact add, approval, rename and
removal; one-time/public invite creation and revocation; public bio editing;
message and attachment replies; drag/drop/paste and picker uploads with bounded
progress/error states; per-dialog file and version history; photo/audio/Markdown
previews; voice recording and transcript display. Conversations open on the newest 50 messages and load older
history with an exclusive cursor while preserving the visible scroll position.
Incoming files are fetched only after an explicit user action. HTML previews run
in a sandboxed frame with a deny-by-default CSP, and Markdown is rendered to
React nodes without raw HTML execution. Direct media responses allowlist only
raster image/audio/video MIME types for inline use; HTML, SVG, XML, PDF, scripts,
and unknown formats are opaque attachments with `nosniff` and a sandboxing CSP.

### Recipient-scoped typed commands

The command button in a conversation discovers the selected contact's
authenticated SDK catalog and binds the returned fingerprint to that exact
recipient CID. A submission carries the recipient CID, catalog fingerprint, and
a browser-generated invocation ID; the server rechecks all three immediately
before calling the SDK. Every command requires an explicit confirmation. The
Messenger server never registers handlers or executes recipient code locally.

The generated form deliberately supports a bounded JSON Schema subset:
`type`, `title`, `description`, `default`, `enum`, `const`, `minimum`, `maximum`,
`minLength`, `maxLength`, `pattern`, `properties`, `required`, `items`,
`minItems`, `maxItems`, `uniqueItems`, `additionalProperties: false`, and `anyOf`.
Supported types are object, array, string, number, integer, boolean, and null.
Every `anyOf` branch must be supported; validation requires at least one matching
branch **and** all sibling constraints. Homogeneous scalar unions use ordinary
controls; mixed or object unions use a JSON editor that preserves invalid source
and blocks submission until corrected. `uniqueItems` compares JSON values
structurally, and string length counts Unicode code points.

Patterns use a bounded interpreter over Unicode ECMAScript syntax parsed by
`@eslint-community/regexpp`, never native execution of the advertised expression.
Character atoms are tested against one code point; sequences, alternatives,
groups, forward lookahead, and repetitions share a 100,000-operation budget
across one complete argument validation, including all `anyOf` branches and
array items. Patterns require textual `^`/`$` anchors, at most 256 characters,
at most 256 for explicit repetition bounds, and an AST depth of at most 24.
Backreferences and lookbehind are unsupported. Exhausting the work budget is an
explicit validation-safety error, distinct from a format mismatch; even a valid
input can exceed this limit. No schema constraints are removed or weakened.

Catalogs are capped at 64 commands, schemas/arguments at 64 KiB, argument JSON
nesting at 12 levels and 2,048 values, and schema traversal at depth 6 and 64 nodes
(including union branches). Type-specific constraints require an explicit type;
boolean schemas and type arrays remain unsupported. Unsupported keywords or
shapes are refused visibly. Names, documentation, values, errors, and results
render only as escaped React text or JSON.

Invocation reservations are written atomically under
`OURS_MESSENGER_STATE_DIR` before network transmission. Repeating an identical
ID returns its durable accepted, pending, failed, or indeterminate outcome
without retransmission, including after restart or catalog removal; reusing an
ID for another CID or payload is rejected. At the fixed store limit, new sends
fail closed instead of discarding earlier mutation keys. An interrupted send
stays indeterminate and the UI tells the user to inspect conversation history,
never to retry blindly. Before transmission, the browser also saves the current
attempt under an identity-and-recipient-scoped local key. A reload exposes that
attempt and can reconcile it by replaying the same invocation ID through the
server dedupe store; starting another attempt requires an explicit reset after
the user verifies the outcome. Optional schema properties remain omitted until
added and can be removed again, while explicit empty strings, zero, false, null,
arrays, and empty-string keys are preserved. Invalid raw array input remains
visible, is announced, and blocks submission.

Commands and command results remain ordinary encrypted history entries. A
result is accepted as completed only when it has the strict SDK `{ok,result}`
or `{ok:false,error}` shape, comes from the authenticated expected peer CID, and
replies to the exact outgoing typed-command row. Malformed or unmatched results
render as safe failures in normal chronology. Set
`OURS_MESSENGER_TYPED_COMMANDS=false` for immediate rollback without changing
text or file behavior.

## WebPush

Web Push is an explicit per-browser opt-in in Settings. The default `Full`
preview sends the canonical sender and message text or filename; `Private`
sends only a generic message/file/photo/voice label. The payload and safe
same-origin dialog path are encrypted to the browser with the standard Web Push
content-encoding contract and signed with VAPID. The upstream watcher and SSE
stream remain non-consuming and metadata-only, so push delivery cannot mark a
message read. Web Push is separate from the ours end-to-end channel: the push
provider observes endpoint, timing, and payload-size metadata, and the device
may display the decrypted preview on its lock screen. The UI states this before
permission is requested.

The browser state is server-acknowledged: `Off`, `Needs permission`,
`Repairing`, or `On`. A browser is not shown as On until its current
subscription and VAPID generation have been acknowledged by the server. VAPID
rotation makes old bindings repair-required; Repair performs one controlled
unsubscribe/resubscribe. Disable converges both the server binding and browser
subscription. On iOS, install the site to the Home Screen before enabling push.

Delivery jobs are durable, identity-scoped metadata keyed by authenticated
sender CID, wire ID, and event kind. They never persist message text or file
contents. Each attempt re-reads the canonical SDK projection; restart restores
pending or crash-interrupted work, duplicate watcher events converge to one
job, 404/410 responses prune dead bindings, and transient network/429/5xx
responses use bounded backoff with jitter and expiry. A successful delivery
deletes the full job immediately and leaves only a 15-minute dedupe tombstone;
tombstones are capped at 256 and delivery totals live in separate counters.

Messenger persists a byte checkpoint for the daemon's separate durable,
content-free notification log. A new installation primes at the current tip;
after that, restart and reconnect resume from the committed checkpoint. A page
checkpoint stores only bounded start/end, digest, count, and next-index metadata.
It advances with durable admission, so an oversized page can pause at capacity
and resume at the refused event without replaying its admitted prefix after old
tombstones expire. Health/state surfaces expose saturation and cumulative
admission failures. Messenger never scans unread message/file history to
synthesize pushes.

An absent `push.json` is initialized on first run. Version-2 state migrates
atomically: valid pending/retry work is preserved, recent terminal rows are
compacted into the small tombstone budget, and obsolete terminal history is
removed while its totals move to counters. An existing file that is
unreadable, malformed, or schema-invalid aborts startup without rewriting keys,
bindings, or jobs; the error identifies the preserved path and requires the
operator to restore it or explicitly move it aside before a new state is made.
The file is written atomically with mode `0600`. Back up the stable state root;
losing or rotating its VAPID private key requires every browser to repair its
subscription.

Production prerequisites are an accurate system clock, outbound HTTPS access to
browser push services, a stable writable owner-only state directory, an exact
`OURS_MESSENGER_PUBLIC_ORIGIN`, and HTTPS at the public browser origin (localhost
is the development exception). This application enforces same-origin, CSRF,
input bounds, identity isolation, and secret redaction. It does not authenticate
public users: any non-loopback deployment still requires an authenticated
reverse proxy. No nginx or other proxy-specific configuration is assumed.

## Agent statuses (external agents)

Agents that the Owner's Fleet does not run can post statuses to the Owner's
feed. The Messenger server is the canonical store for them; Fleet agents'
statuses stay in Fleet, and the App reads both. When typed commands are
enabled (`OURS_MESSENGER_TYPED_COMMANDS`, on by default), the Owner identity
advertises two typed commands, merged into whatever catalog it already
advertises:

- `ours.status.publish` with `{ kind: update | question | alert, title, body,
  attachments?, interaction?, supersedes?, request_key? }`. The result is
  `{ status_id }` or `{ error: { code, message } }`. The author is the sending
  identity, never an argument, and external statuses have no mission. A
  question needs an `interaction` (`text`, `single` or `multi`). With a
  `request_key`, a retried publish returns the first result.
- `ours.status.close` with `{ status_id, reason? }`. An agent can close only
  its own statuses.

A command is applied and recorded durably by its wire ID before it is consumed
and answered, so a crash never applies it twice or loses it. The Owner answers
in the feed or in the chat: the first answer wins. It goes to the agent as the
typed command `ours.status.answer` (`{ status_id, submission_id, question,
selection?, text? }`). If the agent does not advertise that command, it goes
as a readable text reply to the publish message, recorded as
`delivered_as_text`. An attempt that fails is `not_delivered`, and only the
Owner's **Try again** sends it again.

Status pushes require the Notifications producer to be configured
(`OURS_NOTIFICATIONS_ORIGIN` and `OURS_NOTIFICATIONS_PRODUCER_TOKEN`). With it,
each status is pushed with a `status` target, an open question's notification
is resolved when it is answered, closed or superseded, and a status command is
not pushed a second time as a chat message. Push work that the producer's
outbox refuses (full or failing) stays on the status and is handed off by the
server's periodic recovery tick. With only the server's own Web Push (no
Notifications producer), statuses are **not** pushed, and a status command
still arrives as an ordinary chat-message push.

Routes: `GET /api/statuses?scope=global|agent&agent=<cid>&after=&limit=`,
`GET /api/statuses/:id`, `GET /api/statuses/by-wire/:wireId` (the chat card),
`POST /api/statuses/:id/answer`, `POST /api/statuses/:id/answer/deliver`
(Try again), `POST /api/statuses/:id/seen`. The resource view is `statuses`.

## REST surface

Routes live under `/api/`; `src/api.ts` is the executable route list. Principal
routes include identity/contact/invite operations, conversation snapshots,
explicit read, text/file mutations, per-dialog media inventory and explicit
incoming fetch, owner-only media download, WebPush routes, `/api/state`,
`/api/healthz`, `/api/build-info`, and `/api/events`. During startup, build
metadata is available while health returns a fixed `status=starting` 503. After
the readiness transition, health returns 200 only when the shared daemon responds
before its deadline with the startup-bound identity CID; failures use one fixed
503 shape. State excludes the daemon endpoint, token, and broker configuration.
Build metadata is injected by `build.mjs` as
the full Git SHA plus clean/dirty provenance; `OURS_MESSENGER_RELEASE_BUILD=1`
refuses dirty tracked or untracked source. Unknown `/api/*` routes remain JSON
404 responses. `/mcp` is a
plain 404 and never falls through to the SPA.

Legacy browser naming maps as follows:

| old name | messenger route / SDK operation |
| --- | --- |
| `listPendingInvites` | `GET /api/invites` → `listInvites` |
| `listContactRoots` | `GET /api/contacts/roots` → `listContacts().roots` |
| `getProfileName` | `GET /api/identity` → `currentIdentity()` |
| `introduce` | responder-only `respondToIntroduction`; no initiator operation exists |

## Verification

```bash
npm run typecheck
npm run build
npm run test:offline
npm run test:loopback
npm run test:browser
npm test
```

The suite covers mutation intent gates, safe inline-file bounds, health identity
and timeout behavior, response/log redaction, immutable build identity, shared
daemon attachment, exact identity leasing, external history paging, selective
conversation reads, graceful lease release, bundle execution, token redaction,
`/mcp` 404, programmatic shutdown and partial-start rollback, receipt semantics,
REST/WebPush encryption and full payloads, reply correlation, immutable media and
version round-trips, hostile top-level media navigation, exact voice MIME/bytes,
sandboxed preview responses, corrupt push-state preservation/recovery and SSE
backpressure. UI, PWA, browser layout, and client read-gate tests live in `ours-web`.
The optional `tests/v1-live-push.integration.mjs` service integration requires
Firefox, public Autopush egress, and an explicit `OURS_MESSENGER_WEB_DIR` pointing
to a separately built frontend; it is outside the default local test suite.

## SDK lifecycle boundary

Messenger imports only the public client surface of `@ours.network/sdk`.
Bundle-contract tests reject daemon/native/MUFL artifacts and embedded-runtime
imports. Process signals stop the messenger HTTP application and release its
identity lease; daemon lifecycle remains exclusively under the ours CLI.

### Retained messenger session

With complete V1 selection and the available Linux activation primitive, messenger
retains one logical owner in private
`owner-session.json` and holds the stable `owner-session.lock` descriptor for its
entire active lifetime. The existing `flock` utility must support this filesystem;
a competing activation refuses before daemon attachment. Foreground/container
restart with the same state continues the nonterminal owner and permanent identity.
The lock is not process-death evidence, and restart does not replay ambiguous sends.

After existing work drains, normal shutdown saves terminal intent before the
official bounded SDK release. Incomplete acknowledgement preserves that same
intent; ordinary startup completes it before creating a fresh logical owner.
Changed daemon/credential-path/identity selection cannot retarget saved state.
Corrupt or unsafe state is preserved and refused. Keep the lock file and its inode.

This recovery is qualified initially for the tested Linux Docker local-volume
profile. Existing legacy/non-Linux entrypoints without retained V1 state keep their prior
behavior. On Linux, an absent `flock` executable also preserves the original
process-session behavior only when no owner record exists; V1 daemon selection
stays unchanged. Contention, invalid state and other activation errors refuse;
there is no unlocked resume or fallback after a daemon/API failure.
A saved V1 owner cannot resume through an unqualified or legacy path. Native,
bind-mount and other runtime conformance remains required; no utility is installed
automatically. The state contains owner/selection/terminal metadata, not API-token
bytes. Existing push/VAPID/cursor state and live-push requirements remain unchanged.

## Container-runtime checks

After the normal build, `npm run test:offline` includes the existing owner-session
and V1 runtime tests. They exercise lifecycle, explicit selection and notification
behavior with temporary fixtures. For the built server plus installed selected CLI/SDK and local development broker,
run `node tests/v1-messenger.integration.mjs lifecycle` (also supports `crash` and
`incomplete`). `node tests/v1-live-push.integration.mjs` additionally requires
Playwright Firefox and public HTTPS/WSS access to Mozilla Autopush; keep it outside
offline checks. `MESSENGER_V1_DIST` selects an alternative prepared build directory.
Package test results alone do not establish complete Compose or live push acceptance.

### Build with selected SDK and CLI archives

Run in the build container with Node 22+, npm and tar available:

```sh
node scripts/build-selected.mjs --sdk /artifacts/ours.network-sdk-3.7.2.tgz --cli /artifacts/ours.network-cli-2.7.2.tgz --out-dir /artifacts/consumer
```

The recipe validates package names, installs and builds in disposable staging,
then writes one complete portable npm archive. Stdout is a JSON object with its
actual `filename`; build/npm logs go to stderr. Normal source manifests, locks
and installed dependencies are preserved. The installer must install the same
selected SDK and CLI archives alongside this package; its final dependency
versions come from those archives. Existing bundling choices are unchanged.

Git source provenance is captured before staging. For source-only input, supply
`OURS_MESSENGER_BUILD_SHA` (full source commit) and truthful
`OURS_MESSENGER_BUILD_CLEAN=1` for a clean snapshot, as required by `build.mjs`.
`OURS_MESSENGER_RELEASE_BUILD=1` retains the existing clean-source gate.

Focused build/install verification (two real builds, including changed bytes
under identical input names and versions, plus a missing-vendor negative check):

```sh
node scripts/check-build-selected.mjs --sdk /artifacts/ours.network-sdk-3.7.2.tgz --cli /artifacts/ours.network-cli-2.7.2.tgz
```

For development against the selected, unpublished SDK/CLI sources, see [selected-source development](docs/selected-source-development.md).

### Gateway mount path

Set `OURS_MESSENGER_BASE_PATH=/base/messenger/` when a reverse proxy strips that prefix before forwarding to Messenger. `OURS_MESSENGER_PUBLIC_ORIGIN` remains the exact external origin, for example `https://ours.example`, with no path. Assets, API requests, browser routes, service-worker scope and presence WebSockets retain the configured mount. `ours-messenger-server capabilities` reports `messenger.gateway-prefix-v1`.

Messenger still has no application authentication. Use the installer's loopback gateway or an authenticated external proxy/tunnel. A shared gateway origin trusts every hosted application; path prefixes and Cowork's separate server-token prompt do not isolate or authenticate Messenger. Keep backend ports private and use the installer documentation's browser-authenticated entry configuration.

### Fleet web application

The live local Fleet application is available at `/fleet`; Messenger remains at `/chats`.
Use the companion Fleet gateway and its local password/session authentication.
See [Fleet setup and verification](docs/FLEET-PREVIEW.md) for connection requirements,
current coverage and limitations. `npm run test:fleet` runs the current isolated fixture gates.
The older mock walkthrough and its browser tests describe an earlier design stage.


### Dedicated notification service

Set `OURS_NOTIFICATIONS_ORIGIN` and a Messenger-scoped `OURS_NOTIFICATIONS_PRODUCER_TOKEN` to forward incoming messages/files to [ours-notifications](https://github.com/adapt-toolkit/ours-notifications). Both settings must be provided together. The canonical watcher durably queues notifications even without a local push binding, freezes projected content before its first HTTP attempt, and retries the same payload after outages/restarts. Keep the Messenger state directory across restarts. When configured, new events use the dedicated service; legacy pending push jobs may finish. Existing standalone push endpoints remain for compatibility.

Workspace enrollment supports optional `preserveProfile: true` on its protected POST endpoint. This skips human profile creation/replacement (including an absent profile); root checks and the signed binding command remain mandatory. The protected enrollment-identity response advertises `preserveProfile: true` so clients can fail closed against older servers. Omitted/false keeps fresh-host account profile setup.

Messenger may run as the Human root or as a permanent identity under it. For the latter, the enrollment-identity response also carries `rootCid`, the root the daemon describes for the bound identity; `POST /api/identity/profile` accepts both. Only a Messenger bound to the root itself signs the workspace binding on `POST /api/workspace/enroll`; for an identity under the root the caller obtains that signature from the root outside Messenger.

After successful contact removal, the notification producer durably retires that
conversation through the notification service's scoped `/api/v1/delete-target`
route. Pending sends for that contact are removed; cleanup follows any already
inflight send and retries after service outages or restart. Watch replay confirms
absence against a complete contacts/pending inventory before dropping an event.
Inventory errors preserve the queue. The gateway and notification service must
support this producer lifecycle route before source cleanup can be delivered.

Profile-preserving workspace enrollment reuses an already authenticated contact
with the exact pinned enrollment server CID. This permits a fresh signed account
challenge after the one-time invitation was used for registration retirement;
account-side invitation provenance or an exact signed replacement handoff still
controls proof acceptance.

`POST /api/workspace/unregister` carries the first-party retirement command when
Messenger already holds the Human root lease. It requires local API/CSRF
authentication, a permanent root matching `rootCid`, the exact ready enrollment
server contact, and well-formed workspace/host/nonce identifiers. An optional
three-field replacement challenge is forwarded unchanged. The account service
owns retirement authorization and cleanup; this route only sends the signed
command and acknowledges submission.

Conversation notifications use `/fleet/chats/contacts/:contactId`, escaping the ID once and preserving the matching message anchor. Contact retirement matches canonical contact identity independent of filters and anchors. Deploy the app, notification service, and producers together: old query-based conversation links are intentionally unsupported. Previously frozen delivery URLs replay unchanged for idempotency, and unsupported persisted cleanup URLs remain pending without being sent or blocking canonical cleanup. Contact lifecycle authorization and inventory checks still apply.

Full resource SSE delivery and registered initial reads are documented in [docs/resource-delivery.md](docs/resource-delivery.md).
