# Multiple vaults: preparatory server contracts

These owners are not wired into production startup or routes yet. The running
server still uses the single-vault adapter.

`vaults.json` belongs to the instance. It stores a format version, revision,
last update ID and records with stable opaque IDs, names, configured/canonical
notes and metadata bindings, origin and lifecycle. It does not store accounts,
sessions or ACL grants. Registration never discovers folders. Current
declarations coalesce with an existing name and canonical root, preserve its ACL
and apply the declared Admin only as the live login overlay. Removed
declaration-only registrations retain inactive IDs and protect their metadata
without reserving their notes; UI registrations remain active. A missing notes
folder is not created and makes only that vault unavailable. Two vault names
cannot point to the same physical folder.

Instance metadata lives in `<base>/.globnotes` and vault metadata in
`<notes>/.globnotes`. With `GLOBNOTES__METADATA_PATH`, they are respectively
`<metadata>/_` and `<metadata>/<name>`. Vault names and their environment
spelling use the
[configuration codec](configuration.md#vault-scopes-and-declarations). Metadata
roots are never exposed as vault content, including through file serving,
search, sync drivers or plugins. Ownership checks use both configured and
resolved paths. Reopening a registration does not follow a replacement link at
the saved canonical coordinate.

If ownership cannot be inspected, globnotes hides the affected content until it
can check again. An inspection failure is not evidence that a file was removed
or that its saved index and sync state should be discarded. Failed watch
preparation remains retryable, and a managed write is not acknowledged by the
hub if its effects cannot be inspected for recording.

The server admin decides which vault folders overlap. As in Obsidian, a parent
vault shows the notes and files inside a nested vault. When opened through the
parent, those files follow the parent's access settings. Each vault still has
its own metadata and access settings. Explicit plugin grants can reach external
paths, but not protected metadata or another vault's content outside the
selected vault.

**Filesystem trust boundary.** As in Obsidian, programs on the server that can
write to vault folders are trusted. Ownership checks are path-based, like the
rest of globnotes: they guard everything that goes through globnotes (browsers,
MCP, plugins, sync drivers), none of which can place links in a vault folder. A
program that changes a vault folder on the server between a check and a read is
not guarded against; it could already read those files directly.

The prepared legacy import uses the `globnotes` target the same configuration
would select on v3.0.x startup. Under the same exclusive instance owner, it
settles pending identity work before importing the existing vault ID. The
binding itself, settled ACL and credentials are not rewritten by the import. An
absent ACL is valid and defaults to no access. An absent binding does not invent
a registration. Changing path configuration or mounts at upgrade is not a
supported migration workflow.
