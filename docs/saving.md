# Saving notes

Each editing session owns a FIFO save queue. **Save** captures the current text
and writes it to the current file. It never leaves edit mode, opens the attachment
chooser or remembers an editor-mode preference. Switching editor modes remembers
the preference instead. A new note's first Save creates its requested name
(`Untitled` / `Untitled N`, or the first heading while its title is untouched).

Save is a no-op outside edit mode or when the buffer equals the latest submitted
snapshot: the last queued job, otherwise the active job, otherwise acknowledged
content. Equal-content clicks produce no request, write, on-save hook or backup,
including when the queue is paused. Different snapshots remain FIFO jobs;
intermediate snapshots are not skipped or replaced. Completed payloads are retired
after receipt and integration; the acknowledged base and unresolved work remain.

You can continue editing and clicking Save while ordinary saving is active.
The Save label stays unchanged; its icon spins while the pipeline is preparing
or sending work. Adjacent status text reports queued work. A response confirms
only the snapshot it saved: it cannot replace newer edits or falsely mark them
clean. Preview uses its retained buffer; an editor still initializing does not
replace that buffer with an empty placeholder.

## Changes made elsewhere (v3)

Each editor session sends the text it started from as `baseContent`. After an
acknowledgement, the next FIFO request uses that session's accepted base, chosen
when the request is sent, not when Save was clicked. The server uses this text
only for that request; the hub stores no note content or previous versions.

If the file changed elsewhere, independent line edits are merged. The editor
adopts the merged result without marking it dirty when its buffer still equals
the submitted snapshot; both editor ports map the caret through their existing
acknowledgement path. Preview also renders the acknowledged text. Newer typing
is kept literally, with the sent snapshot as its next merge base. The notice
says **Merged with changes made elsewhere**.

If edits overlap, the original stays untouched and the submitted text is saved
next to it as `<stem>.conflict-YYYYMMDD-HHMMSS-globnotes.md` (UTC; occupied names
receive `-2`, `-3`, …). The session and URL move to that copy together, replacing
history rather than adding a visit. Newer text is kept in the same editor, and
queued saves follow the copy in FIFO order with the saved snapshot as base.
Normal unsaved/FIFO/departure protection remains until newer work is saved.
With no newer work the copy is clean immediately. A session banner explains
which original changed, with **Open original** through ordinary navigation.
It does not rename the original or rewrite links to point at the copy.

The navigation bar's **Conflicts** button opens `/_/conflicts`. Its adjacent
badge counts readable, unresolved records in this vault; it stays reachable at
zero. **Review conflict** in the editor banner opens the record for the current
copy, or the inbox if that relationship has closed. Both use normal editor
departure protection, including newer typing and pending FIFO saves.

The inbox lists the two real filenames, oldest first. A comparison URL selects
one record and shows Original beside Conflict copy as escaped, read-only source.
Binary, invalid UTF-8 and oversized files show metadata and authenticated Open
file links instead. Opening or refreshing never changes either file. A changed
pair requires **Review current versions**; outside closure stays on the selected
URL and reports that the conflict was resolved elsewhere. A failed list read
keeps its previous count and marks it out of date rather than claiming zero.

### Resolving a conflict

Every decision checks both versions you compared and the relationship's revision.
If either file changes or is renamed, review the current pair, then make a new
explicit choice. Review never resends a previous decision or replaces your merge
text. Read-only sessions can compare files but cannot resolve them.

| # | Choice | What remains |
|---|---|---|
| 1 | **Keep original** | Original is unchanged; the selected conflict copy is deleted after confirmation |
| 2 | **Keep conflict copy** | Copy's exact bytes replace Original at Original's filename; Copy is deleted only after replacement is verified |
| 3 | **Keep both** | Both files keep their existing names and bytes; only this conflict record closes |
| 4 | **Edit a merge**, then **Save merge** | A source textarea starts from Original once. The exact draft saves at Original's filename and removes Copy after verification and confirmation. No autosave, heading rename, attachment move or link rewrite |
| 5 | **Postpone** | Neither file nor metadata changes; the conflict stays in the inbox and count |

Binary files, invalid UTF-8 and Markdown larger than 16 MiB support the keep
choices without lossy decoding. Manual merge is available only when both complete
Markdown sources can be shown. Destructive confirmations name the real files.
Resolving one copy does not remove other copies of the same original.

Merge mode hides competing keep choices. Cancel merge with edited text asks before
discarding it. Navigation, file links, Back/Forward, Postpone, Logout and Access
handoff share Save merge/Discard draft/Cancel protection. Save explicitly resolves
the conflict and removes Copy; Discard removes only the browser draft, never a
vault file. An unchanged seed may close without a discard prompt.

Merge drafts are retained under a separate browser namespace for the deployment,
logical vault and conflict id. Remembered sign-ins use local storage; otherwise
session storage. Resume/Discard is explicit, and a recovered draft requires fresh
review before it can be submitted. The hub never receives or stores an unsent
draft. Only the matching acknowledged merge clears its captured draft; another
resolution cannot silently acknowledge it.

One resolution owns one request. A 60-second observation deadline, network loss,
partial operation or unrecognized reply does not cancel the server operation.
The choice and draft remain retained; unsafe departure and blind resend are
blocked. **Review current versions** reads authoritative state without resending.
An open read does not prove an admitted request stopped. A closed read prevents
further resolution writes, while an unacknowledged draft still needs explicit
Discard/Cancel. Text equality is not proof of acknowledgement. Late receipts
cannot revive an aborted navigation or logout.

The existing in-place sign-in form also preserves conflict work. An unsent read
401 can recover the read. After dispatch, only the exact pre-write middleware
authentication rejection permits retry of the same captured resolution after
sign-in. A bare 401, timeout or unknown result never gains replay permission.

Deleting either member outside globnotes closes the record through the normal
watcher/scan flow. An open comparison stays on its URL, says it was resolved
elsewhere, and keeps any merge text selectable and its browser draft intact until
explicit Discard. It never recreates a deleted file to clear local work. Editing
both files to equal text does not close the relationship automatically.

An open viewing note updates in place when the vault change stream reports a
new version. A clean editor likewise refreshes its text and base. A dirty editor
keeps its text and shows **This note changed elsewhere. Your changes will be
merged when you save.** Own acknowledged versions do not produce outside-change
notices. A deleted viewing note shows the existing not-found view; an editor
retains its text and shows **Deleted elsewhere — saving will re-create it**.
Explicit Save can recreate even an unchanged retained buffer. Successful
recreation is disclosed. Outside renames are treated as deletion of the old path.

The change connection resumes its cursor after reconnect, with polling when
streaming fails, and retries detected failures (errors, and stalls past the
stall limit; `docs/hub.md`). A connection that receives nothing for three
server heartbeats (75 seconds, `CHANGE_STREAM_STALL_MS`) counts as stalled; a
large poll that keeps arriving does not. A tab
hidden for more than 10 seconds closes every long-lived connection, including
plugin-host events, on HTTP and HTTPS. One page lifetime owner
(`client/connectionLifetime.js`) owns the grace period and document lifecycle.
When shown, the vault stream resumes its cursor; the plugin runtime rereads its
catalog and reactivates the browser contributions unloaded on suspension. A gap
invalidates the snapshot and causes a fresh read, still fenced against newer
typing and saves. This is not real-time co-editing or filesystem CAS: a change
during server guard waits can reject a request under the existing
retained-error contract. Every other writer states its base too
([hub.md](hub.md) "Bases"). Delete sends the version the note was loaded with; if
the note changed elsewhere meanwhile, nothing is deleted, a **Changed elsewhere**
message explains why and the note shows its current text. Link updates after a
rename are based on the text they read and leave a note changed since alone.

## Paused saves

A rejected request, cancelled attachment choice or uncertain write pauses the
queue and restores the Save icon. Failed and queued snapshots, current text and
filename intent remain retained. Further Save clicks capture additional held
snapshots and report that they are held. Except for the known authentication
rejection described below, they do not retry, resume or skip the failed work.

### When the server can't write

If the server's disk is full or refuses the write, the note keeps its previous
text and the message says so: **The server's disk is full. Nothing was changed.**
or **The server could not write the file. Nothing was changed.** A new note or
upload leaves no file behind, so its name stays free. The editor and
its draft keep your text, and the queue pauses as after any known refusal. Only
if the previous text can't be put back either does the message say that the note
may be damaged; check it before you save again.

### Sign-in while editing

A refused session while unsaved work exists opens the login form in a modal
without leaving the note or opening Save/Discard. The editor immediately
flushes its current text to the browser draft store. Cancelling sign-in
keeps the same editor, draft and pending saves, with a **Not saved** status. Press
**Save** to reopen sign-in; newer typing can join the retained FIFO.

An unsent preparation's 401 (including a rename preview), or the server's coded
pre-write `401 credentials_refused`, pauses the queue for authentication.
Sign back in as the same account with Edit or Admin access to retry the refused
submission once, in order, with its original base. Changes made elsewhere meanwhile
merge or produce the usual conflict copy. Newer typing and queued saves stay
with their original account and vault; switching accounts does not send them.
A cancelled form's late reply cannot replace the current sign-in. Same-account
renewal stays in place and reconnects live updates. If a different account signs
in here or changes the shared remembered sign-in from another tab, the page
freezes and shows a sticky **Reload** notice. Select **Reload** to continue as
that account. The outgoing account keeps its draft and no pending save is sent
as the new account.

Unsaved text is written to a draft after a pause in typing of one second, and
while typing goes on without one, no later than five seconds after the first
change that is not in the draft yet. An editor that goes away with unsaved text
writes it at once. Discard, or a save with nothing newer, leaves no draft. Each
draft is stored together with its base for merging. While the browser has no live
session that may edit the note, typing waits for one before it reaches the draft.

Note drafts are kept in this browser by account, vault and note. Globnotes offers
the newest surviving draft across remembered and tab-only storage. Saving or
discarding a draft retires older copies of that draft, not newer work. Closing
a tab with a tab-only draft does not retire an older remembered one. A recovered
draft keeps its original base for merging if the saved note has changed.

A 60-second observation deadline is not cancellation of a server write. A late
reply belongs to its original editing session and submission. It cannot resume
held snapshots or execute an earlier aborted close/logout request. A network
error, partial operation or unproven error response can leave the outcome
unknown; receiving an error does not by itself prove that files were untouched.

Network errors, bare/unproven 401s after sending, partial operations, observation timeouts and
integration failures never gain automatic retry permission from sign-in. There
are no general Retry/Resume/Skip controls, persistent outbox or crash-safe replay.

## Leaving an editing session

Logout, saving a change that lowers your own access, credential changes,
navigation, close/edit-exit and Delete wait for owned pending saves within a
bound. Credentials and the editor remain available while the write outcome and
newer unsaved work are resolved. A failure encountered while waiting aborts that
attempt. If newer work remains, choose Save, Discard or Cancel.

**Exit edit** is separate from Save. **Save & close** and the Save Changes dialog's
Save save the text, await settlement and then exit edit or commit navigation.
If the page you leave for can't be opened after a Discard, the editor stays open
with the saved text ([vaults](vaults.md#when-a-page-cant-be-opened)).
Before navigation, logout or exit, pending title/folder input is applied as a
rename; an invalid name blocks with its validation error. Discard restores only
text to the acknowledged content; an already-applied rename remains applied.

The Save indicator, unload warning, Save Changes prompt and `note:edit-state`
share one unsaved fact: buffer differs from the latest submitted content, or the
queue has unresolved work. Unapplied filename input is not unsaved text.

**Your account** handles passwords and authenticators, separately from **Vault
Access**. A saved credential change retires the affected account's sessions.
If its reply is lost, sign in again; the browser does not resend the change.

For an uncertain or conflicting Vault Access save, use **Review current access**.
It checks the current state without resending the change or discarding the
choices. Losing vault access does not discard an unsaved note or reassign it
to the next person who signs in.

Pending inventory enablement/auto-enable, declarative settings and permission work
participate in the existing Settings/session handoff. Observation deadlines do not
cancel their original wires. Explicit current-state review precedes uncertain
recovery; a late acknowledgement does not revive an aborted handoff.

On a later attempt, known-settled or unsent paused work can reach an explicitly
disclosed Discard/Cancel decision. Discard removes held snapshots and current
unsaved changes; it cannot cancel an in-flight or unknown write. Unknown outcomes
continue to block unsafe handoffs. Browser unload cannot await the queue, so
unresolved work retains the before-unload warning and the existing latest draft.

## Renames and attachments

Queued saves use the last acknowledged server path as their source. A new note
is created once; subsequent snapshots update its actual returned identity.
Canonical server paths do not override newer explicit filename intent. Snapshots
stay literal: a rename response is never automatically merged into newer text.
If the server returns different text (including an H1 or attachment-link rewrite)
while newer live text or queued jobs exist, automatic saving stops at a retained
reconciliation barrier. This includes plain prose, repeated path segments, and
new/copied references: a text diff cannot certify their path coordinates. Queued
jobs behind that rename remain held and unchanged. An unchanged live sent base
can take the acknowledgement; queued jobs still need an explicit decision.

Title and folder fields apply on **Enter or blur**, through one controller rename
intent. Typing alone does not send a request; Save does not apply a rename.
Before a new note is created, applying its name only changes its requested path.
Invalid names retain the field's text and send nothing.

Rename jobs use the same FIFO and carry the current buffer and requested path.
Server attachment-link rewrites are acknowledged into the editor, so the next
Save uses those links. Both editor ports must accept acknowledgements without
reporting them as user edits; an initializing editor retains the acknowledged
buffer. Acknowledgements apply as separate narrow changes, not one first-to-last
replacement. Each editor maps selection and history through those changes, with
the acknowledgement excluded from user undo history. WYSIWYG compares its serialized document to its own loaded baseline and
exposes the original bytes until an actual edit changes that serialization.

If a transformed rename encounters newer text, the user's text and queued jobs
are retained, a message asks them to review the references, and `canSave` becomes
false so autosave stops. An explicit **Save** accepts the user's text as-is and
releases only this reconciliation barrier: already queued snapshots retain their
FIFO order and literal text, followed by the current text if different.
It never resumes a failed or uncertain write. A settled, known-committed conflict
can reach Save/Discard/Cancel on exit-edit, Delete, navigation and session handoff
(Logout/Access). Discard restores the acknowledged renamed content and removes
held work without another write; Cancel retains everything. In-flight or unknown
write outcomes still block unsafe handoffs. Folder moves use the existing attachment chooser. Its preview describes
references in persisted content, not an invented preview of queued text. Preview
errors and cancellation settle preparation without sending a mutation and pause
the retained queue. Navigation/session saves retain their existing `none`
attachment strategy.

## Server admission and actual effects

HTTP note/file mutations keep their original caller through body preparation,
queue and guard waits, and the final write. They need Edit or Admin access.
If the credentials expire or permissions change before the write, an old
request cannot gain permission from a new sign-in or grant.

Upload preparation discloses one selected collision name and canonical destination.
The commit re-resolves the original logical directory and rejects a retargeted or
newly occupied destination before effects; it does not silently choose a new name.

After storage/index/cache/fact reconciliation, each managed operation with actual
effects admits one nonblocking server sync boundary. Combined rename/save and
reference rewrites use one operation boundary; completed partial effects are
included, desired-but-unexecuted paths are not. No-effect/private-data operations
produce no such sync. Later index scans acknowledge managed signatures without
duplicating that boundary, while genuine external changes still synchronize.
