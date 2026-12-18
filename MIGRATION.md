# Migrating from globnotes v2 to v3

## Before upgrading

**If your v2 install has a login or a saved public access choice, stay on
v2.6.x until the migration tool ships.** When v3 finds that record instead of
initialized v3 accounts, it stops with the message below and leaves your
existing files untouched.

> Account migration required; public setup is unavailable.

A migration tool is planned for the release.

Startup checks `config.json` in both configured metadata directories. Saved
`none` and `read_only` access count even without a login. Do not remove or hide
an old record to make setup run. An unreadable or malformed file is not treated
as empty state. Old environment variables are rejected during configuration
validation, before the check for legacy records. With valid v3 configuration
and no legacy identity record, v3 starts like a fresh install.

## Staying on v2

Pin the v2 image instead of `latest`. The `2` and `v2` tags follow v2 maintenance
releases; `2.6.1` pins that exact release. Once a stable v3 image ships, v2
maintenance releases do not move `latest` back to v2.

## Preparing a v3 deployment

Back up notes and metadata before changing mounts or configuration. An existing
v3 vault binding is imported into the registry with its stable ID and existing
access. Preserve its original paths. For an existing notes folder without a v3
binding, set `GLOBNOTES_GLOBNOTES_PATH=/data/globnotes` (or use the path where you
mounted it). A sole vault named `globnotes` serves the same note URLs as v2.
Other layouts serve named vaults at `/<name>/`; old root note links cannot
identify a vault after the layout changes.

The multi-vault build starts with zero, one, or many vaults. A fresh instance
with no declarations opens account-only setup, then offers **Create vault**.
Creation or explicitly confirmed adoption uses a folder beneath
`GLOBNOTES__VAULTS_BASEPATH`. Startup does not create missing declared notes
folders or move notes or state. See [Vaults](docs/vaults.md).

Instance data lives at `<base>/.globnotes/` and vault data at
`<notes>/.globnotes/`. With `GLOBNOTES__METADATA_PATH=/state`, they live at
`/state/_/` and `/state/<name>/` respectively. Startup does not convert
`config.json` to TOML, move external metadata or delete legacy index files.
Do not assume v2 branding, plugin settings or other app state will transfer.

If you start without a legacy record and want the old public behavior, create a
named Admin and choose **Everybody else: Edit** for public editing or **View**
for public reading. **No access** makes the vault private to named accounts
with grants. Web setup grants Admin only for an available sole `globnotes` vault
that has no saved access. Otherwise, create a vault after setup or get access
to an existing one through a grant. A configured first account gets no implicit
vault access; use a declared Admin or the offline `vault grant-admin` command.
See [Accounts and vault access](docs/accounts-and-access.md#offline-commands).

## Environment variables

v3 reads shipped defaults, optional TOML, then environment overrides. Use the
new names; unknown `GLOBNOTES_*` settings stop startup. See
[configuration](docs/configuration.md) for the defaults and examples.

| # | v2 | v3 |
|---|---|---|
| 1 | `GLOBNOTES_HOST` / `GLOBNOTES_PORT` | `GLOBNOTES__SERVER_HOST` / `GLOBNOTES__SERVER_PORT` |
| 2 | `GLOBNOTES_PATH_PREFIX` | `GLOBNOTES__SERVER_PATHPREFIX` |
| 3 | `GLOBNOTES_PATH` | `GLOBNOTES_GLOBNOTES_PATH` for the notes directory; `GLOBNOTES__VAULTS_BASEPATH` controls the base of the default layout |
| 4 | `GLOBNOTES_INDEX_PATH` | `GLOBNOTES__METADATA_PATH` selects the metadata base, not an individual state directory |
| 5 | `GLOBNOTES_AUTH_TYPE`, `GLOBNOTES_USERNAME`, `GLOBNOTES_PASSWORD`, `GLOBNOTES_SECRET_KEY`, `GLOBNOTES_TOTP_KEY` | Removed, no aliases. First-user configuration is a one-time provision, not an override or import of existing credentials |
| 6 | `GLOBNOTES_READ_ONLY_SETTINGS` | Removed. Only vault Admins manage vault settings |
| 7 | `GLOBNOTES_BRAND_NAME` / `GLOBNOTES_BRAND_ACCENT` | `GLOBNOTES_GLOBNOTES_BRAND_NAME` / `GLOBNOTES_GLOBNOTES_BRAND_ACCENT` |
| 8 | `GLOBNOTES_QUICK_ACCESS_*` | `GLOBNOTES_GLOBNOTES_QUICKACCESS_*` (`HIDE`, `TITLE`, `TERM`, `SORT`, `LIMIT`) |
| 9 | `GLOBNOTES_HIDE_RECENTLY_MODIFIED` | Removed. Use `GLOBNOTES_GLOBNOTES_QUICKACCESS_HIDE` |
| 10 | `GLOBNOTES_AUTO_ENABLE_PLUGINS`, `GLOBNOTES_PLUGIN_SETTINGS` | `GLOBNOTES_GLOBNOTES_PLUGINS_AUTOENABLE`, `GLOBNOTES_GLOBNOTES_PLUGINS_SETTINGS` |
| 11 | `GLOBNOTES_INDEX_BATCH_SIZE`, `GLOBNOTES_INDEX_BATCH_DELAY`, `GLOBNOTES_SCAN_CACHE_TTL` | `GLOBNOTES__INDEX_BATCHSIZE`, `GLOBNOTES__INDEX_BATCHDELAY`, `GLOBNOTES__INDEX_SCANCACHETTL` |
| 12 | `GLOBNOTES_RENDER_WORKERS` | `GLOBNOTES__PLUGINS_RENDERWORKERS` |
| 13 | `GLOBNOTES_SESSION_EXPIRY_DAYS` | `GLOBNOTES__SESSIONS_EXPIRYDAYS` |
| 14 | `GLOBNOTES_MCP_ENABLED` / `GLOBNOTES_MCP_RATE_LIMIT` | `GLOBNOTES__MCP_ENABLED` / `GLOBNOTES__MCP_RATELIMIT` |
| 15 | `GLOBNOTES_ALLOWED_HOSTS` | `GLOBNOTES__SERVER_ALLOWEDHOSTS` (comma-separated env, TOML string list) |
| 16 | `GLOBNOTES_HUB_SCAN_INTERVAL` (earlier v3 builds) | `GLOBNOTES__HUB_SCANINTERVAL`, in seconds |
| 17 | `LOGLEVEL` | Ignored; use `GLOBNOTES__LOG_LEVEL` |
| 18 | `PUID` / `PGID` | Unchanged |

Flatnotes migration instructions, `FLATNOTES_*` settings and the Legacy
Flatnotes keymap are no longer supported. A saved Legacy keymap falls back to
Obsidian. Custom keeps its overrides and uses Obsidian for the remaining keys.

## Other changes to check

- Editor saves merge independent changes and keep overlapping edits in a
  neighboring conflict copy. Review them in **Conflicts**. See
  [Saving notes](docs/saving.md#resolving-a-conflict).
- REST updates and renames require `base` or `baseContent`; deletes require
  `?base_version=`. MCP updates and deletes require `expected_last_modified` or
  `expected_hash`. See [Bases](docs/hub.md#bases) and [MCP writes](docs/mcp.md#writes-and-plugins).
- Named layouts require `?vault=<name>` on vault-scoped REST and MCP requests.
  Move custom installed code into the instance's `plugins/` directory manually
  after backing it up. Saved settings and consent belong to each vault.
- Plugin contract 2 requires `base` for plugin writes, and render Workers cannot
  write files directly. See [Contract version](docs/plugin-api.md#contract-version).
- The search index is derived data. An older format is rebuilt from the live
  vault into a fresh file to remove deleted names and content. Hub schema
  upgrades are separate and do not change note content or filenames.
- Sync instances start Off and show Active when running normally. Only vault
  Admins configure them. Their write-only keys live in the vault state directory. See
  [Driver keys and Settings](docs/hub.md#driver-keys-and-settings).
