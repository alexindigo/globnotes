# Layered configuration

Server, launcher and healthcheck use this strict boundary. These are v3 names;
do not apply them to a released v2 installation. No old-name aliases exist.

The shipped, commented `defaults/globnotes.toml` is complete. An optional partial
`config/globnotes.toml` overrides individual leaves, then environment variables
override those leaves. `GLOBNOTES_CONFIG` selects another operator file. Defaults
and the conventional overlay are relative to the application root, not the
working directory. Mount only `config/`, never over `defaults/`.

Instance variables have an empty vault namespace: `GLOBNOTES__SERVER_PORT` sets
`server.port`; `GLOBNOTES__METADATA_PATH` sets `metadata.path` by the same rule.
`GLOBNOTES_REVISION` remains a build input, not an operator TOML setting.

Unknown keys/variables, wrong types, invalid ranges and missing shipped leaves
are collected as one error. An env override cannot repair an incomplete defaults
file. Only an absent conventional overlay is optional; an explicitly selected
missing/unreadable file is an error. Diagnostics identify keys and sources, never
setting values. Integers must be safe whole numbers; durations are finite seconds;
booleans accept only `true`/`false`. Empty strings and empty lists are real choices.
The defaults file documents each leaf's units and environment spelling.

## Vault scopes and declarations

`defaults/vault.toml` is a separate complete baseline. A vault reads partial saved
`<vault metadata>/config.toml`, then its env leaves. `my_notes` becomes `MY__NOTES`:
every underscore in the name doubles. For example,
`GLOBNOTES_MY__NOTES_QUICKACCESS_LIMIT=8`. Names match `[a-z][a-z0-9_]*`; only `_`
is reserved for instance state. Schema section names such as `metadata` and
`brand` remain valid vault names: `GLOBNOTES_METADATA_PATH` declares the notes
path of a vault named `metadata`, never the instance metadata path. It is not an
alias for `GLOBNOTES__METADATA_PATH`. The current single-vault runtime rejects
unsupported declarations instead of treating old instance spellings as aliases.

Declare the served vault's path and optional Admin login together:

```toml
[vaults.entries.globnotes]
path = "/srv/notes"
admin = "alex"
```

The env equivalents are `GLOBNOTES_GLOBNOTES_PATH` and `GLOBNOTES_GLOBNOTES_ADMIN`.
Set a path even if it is the default when declaring an Admin. This setting does
not create the account. It gives Admin access when the matching login exists,
and remains pending until then. Vault Access shows it as **Admin, Set by server**.
Removing the Admin setting removes only the server-set grant; saved grants and the
Everybody else fallback are unchanged. The shipped `vaults.entrydefaults` is a
template, not an operator setting.

Without relocation, instance data is `<base>/.globnotes/` and each vault's data
is `<notes>/.globnotes/`. With `GLOBNOTES__METADATA_PATH=/etc/globnotes`, instance
data is `/etc/globnotes/_/` and vault data `/etc/globnotes/<name>/`. There is no
per-vault `_INDEX` alias. The loader calculates paths and validates all supplied
scopes, never discovers folders, creates vaults or moves state. Unavailable notes
paths are not silently created.

Plugin deployment settings remain addressed JSON under `plugins.settings`, not
arbitrary TOML plugin tables. Installed plugin schemas still own address/field
validation before workers start. Account credentials and saved access lists are
not vault TOML leaves.

## Plugin installation source policy

`plugins.allowedsources` is an instance-only list of stable source IDs. Its
shipped value is `["official"]`. Override it with `[plugins]` in the operator
TOML or with `GLOBNOTES__PLUGINS_ALLOWEDSOURCES` (comma-separated; an empty
value allows no sources). Vault settings cannot change it. A configured ID
does not register a producer, pick a URL, or grant runtime permissions.
Configuration changes use the normal restart semantics.

The shared-catalog installation boundary is preparatory. There is no
downloader, installation endpoint, or button. No source is contacted during
startup or plugin listing; the active server still uses single-vault discovery.

## First-account configuration

To create the first account before serving requests, use both
`GLOBNOTES__ACCOUNTS_FIRST_LOGIN` and `GLOBNOTES__ACCOUNTS_FIRST_PASSWORD`, or set
the two leaves in the instance config:

```toml
[accounts.first]
login = "alex"
password = "REPLACE WITH YOUR PASSWORD"
```

Set both values or neither; spaces in the password are kept. On first startup,
globnotes creates the account without an implicit vault grant. Stop the server,
run the [offline command](accounts-and-access.md#offline-commands)
`vault grant-admin --vault globnotes --login alex`, then restart and sign in.
Set **Everybody else** in **Vault Access**. To add an authenticator, open
**Your account**.

Protect these values and remove them from the file or environment after use.
On an initialized instance, they do not reset credentials or add another
account. A partially completed seed may resume with the same settings; corrupt
or legacy identity state is not overwritten.
See [Accounts and vault access](accounts-and-access.md) for setup and recovery.

## Persistence boundary

`BoundFileStore` provides checked replacement for both JSON callers and the
vault TOML owner. File/directory symlinks retain their identities.
Writes check target access, preserve ownership/mode and sync a temporary file.
Identity writes stage these files in a per-instance directory under
`.identity-scratch` in each metadata root. Startup cleans up that instance's
leftover temporary files after a crash, after settling any recorded transaction.
Other writes can stage next to the destination. Bound-file identity and bytes
are rechecked immediately before an atomic
rename; a detected change causes a conflict. The check and rename are separate
operations: a concurrent external edit in that short window can still be
overwritten. Owners serialize their own writes; only the owner parses policy
and publishes updated state at successful link or replacement. Later directory
sync or temporary-file cleanup failures in vault settings saves are logged as
secret-free durability warnings and exposed through config diagnostics, not
as failed operations.

### Owned state-root permissions and durability

The configured instance and vault metadata roots are the durability boundaries.
Startup prepares both before serving requests. The server user needs
read and search (`r+x`) permission on active roots and their owned directories,
plus write permission wherever it creates or replaces entries. Failure to prepare
an active root is a startup operator error naming the directory and required
permission.

Every publication re-syncs the target directory and every directory back through
its owned root, including directories left by an earlier failed attempt. Saves
do not open ancestors above that root: an existing root beneath a traversable but
unreadable directory such as `/srv` is supported.

When an operator or Docker volume provides a root, making the root's own entry
durable in its parent is the deployment's responsibility. When the server creates
a missing root at startup, it opens and syncs the parent at creation time; that
parent must grant the server user read, write and search permission. The same
requirement applies to each missing parent the server must create. An unreadable
parent is rejected before creation, rather than making every later save fail.

Directory aliases remain supported. A file link to an external deployment file
syncs its existing target parent without walking above it; the deployment owns
that external parent and its ancestor entries.

## Plugin deployment pins

Plugin composition is manifest/default baseline, saved plugin owner, explicit
vault TOML pin, then env pin. Shipped `autoenable = true` is not a pin: saved
`plugins.json` policy wins unless an operator states the leaf. Explicit `false`
is a pin too. Per-plugin choices, settings, revisions and approvals retain their
existing owners; effective pins are never copied into those files.

```toml
[plugins]
autoenable = false
settings = '{"globnotes-backup":{"backup":{"basePath":"/srv/backups"}}}'
```

For vault `globnotes`, `GLOBNOTES_GLOBNOTES_PLUGINS_SETTINGS` replaces that addressed
JSON leaf (including an explicit `{}`). Installed manifests validate plugin,
page, field and value before any Worker starts, even for inactive plugins.
Settings provenance distinguishes `toml` from `environment` and marks only pinned
fields read-only. Existing plugin full-page saves may include unchanged pinned
fields; altered pins reject without changing the stored fallback. TOML/env use
the same canonical value fingerprints and source-key/approval lifecycle.

## Service inputs

Public config and branding snapshots expose per-leaf origin classes and pin
flags, never deployment paths, raw files or addressed plugin values. Explicit
unsupported `vault` targets reject rather than selecting another vault. Branding
pins disable only the named field; siblings and images retain their normal
workflow. Reset omits pinned leaves and explains what it can clear. The resolved
facade keeps authentication separate.

Index pacing, directory-cache TTL and hub scan interval are configured in seconds;
the configuration boundary converts them once to milliseconds for their consumers.
`GLOBNOTES__SESSIONS_EXPIRYDAYS` sets session lifetime in days (default 30).
Services receive snapshots, not live environment lookups. Runtime images include
the shipped defaults.

`VaultConfigStore` saves partial vault TOML through this boundary.
App writes preserve omitted leaves and explicit empty values, and cannot replace
env-pinned leaves (even with the same value). External edits take effect on restart.
An external change detected by the final identity/bytes check is a conflict, not
an implicit reload. A concurrent external edit between that check and the atomic
rename can still be overwritten, as described above.
Invalid TOML is retained. Plugin policy/settings writes still go to their existing
owners, not to a second app-saved TOML copy. Branding images remain in `brand/`.

## Current single-vault startup

This version serves only the vault named `globnotes`, declared with
`GLOBNOTES_GLOBNOTES_PATH` or `[vaults.entries.globnotes]`, otherwise at
`<vaults.basepath>/globnotes` (default `/data/globnotes`). The notes folder must
already exist. Other names or multiple declarations are rejected.

Version, all configuration scopes and installed plugin pins validate before
metadata parents are prepared by the bound-file owner and services start.
The launcher uses that same owner, never recursively chowns mounted notes, and
retains PUID/PGID/non-root handling. Health uses the same nonsecret shell projection
for address, port, prefix and allowed Host header. It does not write configuration
or export resolved values as environment overrides.

Startup does not convert `config.json` to TOML, relocate metadata or delete legacy
index files. Old login, signing-key and settings-lock environment variables are
removed, not aliases. `LOGLEVEL` is ignored; use `GLOBNOTES__LOG_LEVEL`. See
[MIGRATION.md](../MIGRATION.md) for legacy startup refusal and the variable list.
