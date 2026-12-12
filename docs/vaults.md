# Vault registry (preparatory)

The server still starts with the single-vault adapter. The preparatory
registry stores stable, opaque vault IDs in `<instance metadata>/vaults.json`.
It imports an existing `single-vault.json` using the notes and metadata paths
that the current configuration would use for the single vault. Import finishes
pending identity recovery first and keeps the exact ID and ACL. Reopening an
imported vault also settles any pending identity recovery using its saved
registration. A fresh instance without a binding has no automatic registration.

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

## Service bundles (preparatory)

The registry's service owner opens at most one bundle per registered vault ID.
The bundle borrows the registry ACL and the instance sessions. It owns vault
settings, effects, note and file stores, the FTS index, the hub and its gate,
metadata projection, note operations, plugin manager, actions, private data,
auxiliary filesystem, endpoints, network approvals, the driver supervisor, and
the index and external-fact subscriptions. The single-vault adapter still owns
bootstrap, provisioning, and their identity transaction. Version, instance
credentials, static app assets, and the
[installed code catalog](plugin-api.md#shared-installed-code-preparatory)
remain instance-wide.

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
