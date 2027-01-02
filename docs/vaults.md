# Vaults

One instance can serve zero, one, or many vaults. Declare existing folders in
[configuration](configuration.md#vault-scopes-and-declarations), or create or
adopt them in the app. A fresh instance without a declaration or existing
binding starts with no vaults; it does not scan folders to find them.

The registry stores stable, opaque vault IDs in `<instance metadata>/vaults.json`.
It imports an existing v3 `single-vault.json` binding using the original vault's
configured notes and metadata paths. Import first settles pending identity
recovery and preserves the exact ID and access list.

Two active vaults cannot share a physical notes directory. Inactive
declarations retain their identity and metadata reservations. Nested notes
directories are allowed, as in Obsidian: the parent shows the nested vault's
files according to the parent's access settings. Each vault's metadata stays
separate. `.globnotes` is reserved by name below a vault or matched grant root.
The name of an ancestor above that root does not reserve its contents.
Instance and vault metadata roots cannot overlap one another or a notes folder,
except for the default `.globnotes` below its own vault and visible from an
ancestor vault only as a reserved path. A relocated `GLOBNOTES__METADATA_PATH`
must not contain, equal, or sit inside any notes folder.

Programs on the server that can write to vault folders are trusted. The layout
checks are path-based and compare physical directory identities where
available.

A configured notes root may be a symlink, and bind mounts inside a vault are
supported. Vault reads and writes refuse symlinks below that root. The shared
[vault reader](hub.md#observations) tracks ordinary dotfiles for sync; notes, files
and search additionally exclude dot-prefixed paths and the top-level `_`
namespace. The plugin auxiliary filesystem applies its own grant and link policy.

Plugin grants allow files in the owning vault and explicitly granted external
folders outside the other registered vaults. Other vaults' notes roots are
protected even when inactive or newly registered. A parent vault's grants can
still cover notes inside a nested vault, while the nested vault's external
grants cannot reach the rest of the parent. Metadata remains reserved.

## Browser navigation

Only browser document navigations (`Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`, or `Accept: text/html` when neither fetch header is present) receive the neutral SPA shell at vault roots; non-document requests to those roots return `404`.

The visible vault list and server layout are separate from the accepted route.
The browser can canonicalize a retained route under a new layout using its
known stable ID. Bound requests keep the original target, even when a root-layout
save reaches the server after the layout changes. Instance token storage is
unchanged and account requests do not select a vault.

In named layouts, the instance root reopens the last vault you visited when it
is still active and readable. The browser remembers it separately for each
instance prefix and signed-in account, with a separate choice for guests.
Choose **All vaults** in the vault switcher or visit `/?choose=1`
to open the **Vaults** picker directly.

The picker shows signed-in users their access level on active vaults and marks
unavailable vaults they belong to without offering a link. A signed-in account
with no visible vaults sees **No vault access**. Guests see public readable
vaults and **Sign in**, or go directly to sign-in when no public vaults are
readable. Hidden vault names and counts do not appear.

In a named vault, select `/<vault name>` on Home or in the navbar to switch
vaults, open **All vaults**, or choose **Create vault** when allowed.

Under **Settings -> This vault**, the active vault is named. When you
administer two or more available vaults, select the name to switch to another
vault you administer. Settings settles its own drafts first, then asks about
unsaved note changes if needed. After the switch, Settings reopens on the
same vault page (Plugins, Sync, Branding, or Access). Plugin-specific pages
reopen at Plugins because the selected vault may not have that plugin.

Back and Forward restore the outgoing entry before settling note or settings
work. A rename can update that entry before a successful departure replays the
original traversal. Cancel and an unresolved outcome do not replay it.

### Keeping the address current

Two navigations only bring the address of the open page up to date, and ask
the server nothing (`client/addressUpdates.js`):

| # | What changes | When |
|---|---|---|
| 1 | Only the part after `#` | The caret moves to another line in **Source**, the editor is opened, closed or changes mode, or Back and Forward between two such addresses |
| 2 | The address of the note that was just saved | A new note was created, a note was renamed, or a save became a conflict copy. Each save allows one such update |

They show nothing that isn't on screen already. The live session admits them:
it must still read the open vault, and the address must still mean the open
page, or the saved note, in that vault.
Otherwise they are refused without a message. Anything else, including another
path, query or vault, asks the server each time.

### When a page can't be opened

Before another page opens, the browser asks the server whether it may be
shown. If that check fails (no reply, or an error such as 403, 404 or 503),
the page is not opened: the open page, its address and the history position
stay as they were, and a message says so: **"Backups" can't be opened right
now. Please try again.** for a note, **That page...** for any other page.
Nothing of the refused page is shown.

The code of a page is loaded when it is first opened. If it is missing, as
after an upgrade with an old tab open, the message also offers to reload the
page.

With unsaved work this check comes before the question what to do with it:
nobody saves or discards for a page that can't open, and the work stays as it
is. The vault selector in Settings checks the same way before it asks about
edits in Settings. Once the question is answered, the server is asked again. If
that second check fails after **Discard**, the editor stays open with the saved
text. While only the check runs, a newer navigation replaces it; while the
question is open, another one is cancelled.

`client/appShell.js` decides what the app shows. A full-page message can
appear only before the first page is on screen, or after an explicit logout
whose next page can't be opened, so that nothing of the vault stays visible.
Once a page is shown, no other failure removes it, with any open editor or
Settings form in it.

While the message shows, the wanted page is opened again by itself
(`client/pageRetry.js`, with the delays and outcomes of
[reconnecting](hub.md)):

| # | The check of the page gets | The message |
|---|---|---|
| 1 | No reply, 408, 429 or 5xx, or the code of the page is lost | **globnotes can't be reached right now. Trying again...** until the page opens |
| 2 | Any other refusal, or an error of the client itself | **Loading Failed**. Nothing is asked again |

Each try is an ordinary navigation with fresh checks, so an ended sign-in leads
to the sign-in page and an instance without its set-up to the set-up. After a
logout the wanted page is the sign-in page. A page that was refused while
another one is open is not opened later.

### When the server gives no answer

An open page checks in the background what it may still do. Only an answer of
the server changes that. Without one the page holds the vault back, keeps
unsaved text, and asks again until it has an answer.

| # | The check of the vault's config gets | Meaning |
|---|---|---|
| 1 | The config | What the page may do now |
| 2 | 404 | The vault is not there for this user |
| 3 | 503, and the vault list does not have the vault, or calls it `unavailable` | It can't be opened now; it is held back without asking again |
| 4 | Anything else: no reply, 408, 429, any other 5xx or 503, a proxy's page | No answer |

A lost vault list is no answer either. An ended sign-in leads to the sign-in page.

## Routing

Exactly one active registration named `globnotes` gives root note URLs such
as `P/soup` (`root` layout). All other layouts use named URLs such as
`P/family/soup` (`named` layout), with `P/family/` as that vault's home and
`P/` as the instance landing. `P` is the optional instance prefix, matched
by complete path segments. Hidden and unavailable registrations count toward
layout. Internal note paths are still vault-relative. No redirect is inferred
for an old root note link when the layout changes.

App pages stay under `P/_/`, with the named target in `?vault=family` where
needed. Known app pages return a neutral shell on refresh; unknown API or
static URLs do not. Note shells and raw files use the target's read authority.
Range retains the existing whole-file response. Asset HEAD requests
use the same admission and status as GET, with no body.

Target APIs use `P/_/api/...`, never `P/family/_/api/...`. They require one
valid `vault` query value, except that sole `globnotes` can omit it. Missing
required or malformed targets return 400. Unknown vaults, callers without
access and unverifiable ACLs return the same 404. A verified member gets a
safe 503 when the vault cannot serve requests. A readable relocated ACL can
establish this outcome even if the notes mount is missing.

Sign-in, setup, the caller's own account, health and untargeted config/status
are instance operations. `GET P/_/api/vaults` reports
`layout` (mode and revision), visible `vaults` (ID, name, status and caller
capabilities), and `canCreateVault`. It rechecks visibility and availability
when the body is read, not just at admission. There is no total registration
count or filesystem path in that response. Brand and browser plugin assets
remain under `P/_/brand/` and `P/_/plugins/`; browser plugin modules still
require View and an exact installed-code fingerprint (`v`) for the source
enabled in the target vault.

Account create-and-add and receipt review bind the selected vault's access
list. See also [MCP](mcp.md#multi-vault-transport).

## Service bundles

The registry's service owner opens at most one bundle per registered vault ID.
The bundle borrows the registry ACL and the instance sessions. It owns vault
settings, effects, note and file stores, the FTS index, the hub and its gate,
metadata projection, note operations, plugin manager, actions, private data,
auxiliary filesystem, endpoints, network approvals, the driver supervisor, and
the index and external-fact subscriptions. Bootstrap, provisioning, their
identity transaction, version, instance credentials, static app assets, and the
[shared plugin code and stored source plugin versions](plugin-api.md#shared-installed-code)
remain instance-wide. Each bundle's plugin manager makes the vault's own plugin
list from them. When the service owner is created, before any bundle opens, it
deletes the versions no vault accepted. It keeps each plugin's newest version, and
everything while the choices of one registered vault are not known.

1. `preflight` checks the folder, layout, metadata location, and ACL without
   writing anything. Permission checks do not guarantee a later writable open.
2. The registry publishes durably. Before acquiring writable stores, `open`
   calls `registry.revalidate()`. A layout conflict, such as a vault path
   reappearing as an alias to another vault, causes revalidation to throw.
   Correct the conflicting path before retrying. If a store fails to open,
   status reports the vault as unavailable (`open_failed`). The registration
   and vault note content are retained; nothing is deleted to simulate a
   rollback. Owned metadata stores can keep changes already made, such as
   search index schema and format version initialization. A later `open`
   can retry once all partial handles have been cleanly released. If a
   release fails during cleanup, the retirement fence remains active and
   `open` throws `Vault services are retiring` until the process restarts.
3. `activate` starts followers, scans, subscriptions, background workers and
   writer admission once. Render pools start on demand. RPC reads bind the
   bundle's notes, files, index, URL prefix, and reserved roots.
4. `closeVault` retires admission, joins work such as queued actions and
   background index passes, and releases the bundle's handles. Other vaults
   remain available. If a handle fails to release, the service owner reports the
   failure and refuses to reopen that vault in the same process.

Hub and driver inventories include a nested vault's ordinary files. Globnotes
metadata stays out of those inventories and mediated filesystem grants. Raw
serving excludes dot paths. A plugin with a matching grant can read its vault's
`.obsidian/` files through the auxiliary filesystem. The installed-code loader
does not run `.obsidian/plugins` code.

## Create and adopt

Choose **Create vault** under **Settings -> Your account**, in the navbar vault
switcher, or on the instance landing. Enter a name and choose an **Everybody
else** level (initially **None**). You receive Admin access. If the folder already exists, review
**Adopt an existing folder** and explicitly confirm adoption or choose another
name.

`POST P/_/api/vaults` accepts exactly one of these shapes:

| # | Action   | Additional fields                                          |
| - | -------- | ---------------------------------------------------------- |
| 1 | `create` | `operationId`, `name`, `everybodyElse`                     |
| 2 | `adopt`  | Same fields and `confirmation` from the current inspection |
| 3 | `status` | `operationId` only                                         |

Use a UUID per explicit create operation. Only an unrestricted signed-in account
may create, adopt or review its operation, regardless of current vault
membership. The server chooses `<base>/<name>`; the request never supplies a
path, ACL or vault ID. `everybodyElse` is `none`, `view` or `edit`.

An ordinary existing unregistered folder gives a 409 `adoption_required` with an
opaque confirmation. Inspection writes nothing, including to the operation
journal. If the confirmation expires on restart, the folder changes, or the
registry changes before confirmation, inspect again. The adopt request must use
the same actor, operation ID, name and public level. Choose a new ID to try a
different name. A declared or registered vault is not a claimable folder.
Compatible v3 state keeps its stable ID, files and existing access settings; the
adopter receives a named Admin grant. With no saved ACL, the requested level
is used (the form starts **Everybody else** at **None**). Recognized v2 state
requires the future import tool; foreign or invalid state requires
reconciliation. Neither operation resets it.

The instance's `vault-creation.json` records the actor, payload, exact target
witnesses and completed creation effects. `status` does not resume work. An
explicit same-payload retry validates retained effects and current authority.
After an interruption between exclusive notes directory creation and its durable
receipt, the folder cannot be attributed to the operation: inspect and confirm
it instead of treating its existence as create success. Files are not deleted to
simulate rollback.

Metadata directory creation is witnessed separately before staging the ACL. If
an interruption leaves a metadata directory whose creation was not recorded,
the operation requires reconciliation. After inspecting and preserving the
unverified directory, an operator can move it aside to restore the recorded
absence and retry the same operation.

After durable registration, services open and activate. A failure here is
`registered_unavailable`, not a failed or rolled-back registration; it carries a
safe reason. `pending` flags only observed effects. `available` confirms
activation, not success of browser navigation. Registered results include
`operationId`, `vaultId`, layout revision, canonical URL and effect flags. The
actor may use `status` after a lost reply. Unknown IDs and another actor's IDs
give the same 404.

The browser keeps the form and original request in memory
when a reply is lost. Reviewing the operation does not send another create or
adopt; an explicit retry resends the original request. The controller resolves
pending and dirty note/settings work before creating or adopting. After a
confirmed registration it refreshes the layout, retains the old route by vault
ID, and uses guarded navigation for the new vault if it is available. A vault
that was registered but could not open, or that the browser could not navigate
to, is not offered for creation again.

The create/adopt dialog shows the two name rules independently. A
confirmed folder refusal can be dismissed or returned to the form; a lost
reply keeps the submitted values locked while the user checks its status.
If a registered vault is ready but the browser could not open it, **Open
vault** retries navigation to the saved destination. The full logo includes a
muted `/<vault name>` suffix in named layouts.

The separate instance identity transaction used by create-and-add binds the ACL
of the persisted registry ID. Its journal and shared account publication must
settle before admitting sessions. If its exact vault storage is missing, the
startup error names the vault and folder to restore; the next start settles the
recorded transaction. This exception does not affect ordinary unavailable vaults
without a pending transaction. The offline `vault grant-admin` lookup
uses that same registry and exclusive owner, without creating or adopting a
target.
