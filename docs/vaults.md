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
