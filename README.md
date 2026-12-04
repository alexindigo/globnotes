# <img src="client/assets/brand/logo.svg" width="300px" alt="globnotes" />

globnotes is a self-hosted web app for reading and editing Obsidian vaults and
other Markdown folders. Your notes and attachments stay in place as plain files
you can use with other editors. [v3.0.0](CHANGELOG.md#v300-2026-12-03) adds instance
accounts and per-vault access. An instance currently serves one vault, named
`globnotes`.

## Upgrading from v2

**If your v2 install had a login or public access, pin `alexindigo/globnotes:v2`
instead of `latest`.** When v3 finds a v2 login or saved public access setting,
it stops at startup with a migration-required message and leaves the old files
untouched. Stay on v2 until the migration tool ships. See [MIGRATION.md](MIGRATION.md).

## Getting started

For a new install, use `alexindigo/globnotes:3` from
[Docker Hub](https://hub.docker.com/r/alexindigo/globnotes) or
`ghcr.io/alexindigo/globnotes:3` from
[GHCR](https://github.com/alexindigo/globnotes/pkgs/container/globnotes).
`3` follows v3 releases; an exact version such as `3.0.1` pins one release. `latest` is now v3 and
follows the highest stable major. See the [tag guide](docs/releasing.md).

Create the host directories first, or substitute an existing notes folder and a
separate state directory. Both must be owned by the non-root user globnotes
should run as: the container runs as the owner of the notes folder and does not
change its ownership (a root-owned notes folder makes it fall back to UID 1000,
which may not be able to write). The path on the right of each mount is inside
the container.

```bash
sudo mkdir -p /srv/notes /srv/appdata/globnotes
sudo chown "$(id -u):$(id -g)" /srv/notes /srv/appdata/globnotes
docker run -d \
  --name globnotes \
  --restart unless-stopped \
  -p 8080:8080 \
  -v /srv/notes:/data/globnotes \
  -v /srv/appdata/globnotes:/state \
  -e GLOBNOTES__METADATA_PATH=/state \
  alexindigo/globnotes:3
```

Or save this as `compose.yaml` and run `docker compose up -d`:

```yaml
services:
  globnotes:
    image: alexindigo/globnotes:3
    container_name: globnotes
    restart: unless-stopped
    ports:
      - "8080:8080"
    volumes:
      - /srv/notes:/data/globnotes
      - /srv/appdata/globnotes:/state
    environment:
      GLOBNOTES__METADATA_PATH: "/state"
```

Keep the state mount and `GLOBNOTES__METADATA_PATH`: without them, accounts and
the session signing key are lost from `/data/.globnotes` on container replacement.
Existing sessions survive replacement with the same state mount.

**Rootless Podman:** Make sure your user owns both host directories. Add
`--userns=keep-id` to both the server and offline `podman run` commands
(`userns_mode: keep-id` for Compose). Podman ignores the image's health check;
add `--health-cmd=/healthcheck.sh` if you want one.

### Create the first account

Choose one way:

**Setup screen.** Open `http://localhost:8080` (or use the server's address) while
only you can reach it. In **Set up globnotes**, choose a login and password,
optionally add an authenticator, and set **Everybody else** to View (the default),
Edit or No access. This is the fallback for visitors who are not signed in and
signed-in accounts without their own grant on the vault. **Finish setup** makes
you the vault Admin and signs you in.

**Configured first account.** Pass both variables to the container before first
startup, for example with a private Docker `--env-file`:

```dotenv
GLOBNOTES__ACCOUNTS_FIRST_LOGIN=alex
GLOBNOTES__ACCOUNTS_FIRST_PASSWORD=<your password>
```

1. Start globnotes once. It creates the account without vault access and skips
   the setup screen.
2. Stop the server and grant Admin offline. For the mounts above, run the command
   below as the same user the server runs as. If you set `PUID` and `PGID`, pass
   those IDs to `--user` instead. Include the same configuration mounts and
   settings if you changed the example.

   ```bash
   docker stop globnotes
   docker run --rm \
     --user "$(stat -c %u /srv/notes):$(stat -c %g /srv/notes)" \
     -v /srv/notes:/data/globnotes \
     -v /srv/appdata/globnotes:/state \
     -e GLOBNOTES__METADATA_PATH=/state \
     --entrypoint deno \
     alexindigo/globnotes:3 \
     run --cached-only --allow-read --allow-write --allow-env --allow-net \
     server/auth/cli.ts vault grant-admin --vault globnotes --login alex
   ```

3. Remove both first-account variables from your run command or Compose file.
   Remove the stopped container (`docker rm globnotes`) and recreate it with the
   same mounts. `docker start` would reuse the old environment.
4. Sign in. Set **Everybody else** on the **Vault Access** page in Settings; the
   offline grant starts it at No access on a fresh install. Add an authenticator
   in **Your account** if you want one.

See [Offline commands](docs/accounts-and-access.md#offline-commands) for recovery
and account creation. For `--password-stdin` commands, keep stdin open with
`docker run -i --rm` and redirect it with `< /path/to/private-password-file`.

## Features

- **Accounts and vault access.** Sign in with a password and optional authenticator.
  Change your credentials in **Your account**, even without vault access. In
  **Vault Access**, Admins add existing accounts or use **Create and add account**
  with a temporary password the recipient must replace on first sign-in. Grant
  each account Admin, Edit, View or No access. See [Accounts and vault access](docs/accounts-and-access.md).
- **Editing and drafts.** Edit in Markdown source or a visual editor. Switching
  accounts freezes the page until you select **Reload**; browser drafts stay with
  the original account. Saves merge independent changes and keep overlaps as
  conflict copies. Note moves can carry attachments or update their links.
  See [Saving notes](docs/saving.md).
- **Obsidian-flavored Markdown.** Wikilinks with aliases and heading links, image
  and file embeds, callouts, hidden comments, highlights, YAML frontmatter and
  properties, Mermaid diagrams, KaTeX math, and automatic URL linking.
- **Browse and search.** Filter the sidebar folder tree or jump to a note by
  title, alias or path. Search note contents and `#tags` across the vault or limit
  the search to a folder.
- **Versioned note backups.** A [shipped plugin](#versioned-note-backups) keeps
  previous Markdown text on a best-effort basis.
- **Plugins and sync.** Extend rendering, editing and server workflows with
  [vault-managed plugins](#plugins). Connect S3-compatible or WebDAV storage
  with the shipped [Remotely Save](plugins/globnotes-remotely-save/README.md) sync
  driver, or [write your own driver](docs/drivers.md).
- **Agent access.** The built-in [MCP endpoint](#agent-access) lets agents search,
  read or edit notes within the caller's vault access.
- **Appearance and shortcuts.** Preview light and dark themes in **Appearance**
  or follow the system theme.
  Choose a [keybinding layer](#keybindings) per browser; Admins can set the
  vault's [name, accent, logo and icon](#branding).

<p align="center">
  <img src="client/assets/screenshot.png" width="800" alt="globnotes home with sidebar, recent notes, and folder tree" />
</p>

## Configuration

Shipped defaults are overridden by optional TOML, then by environment variables.
Unknown settings and invalid values stop startup. See the
[configuration guide](docs/configuration.md), [`defaults/globnotes.toml`](defaults/globnotes.toml)
and [`defaults/vault.toml`](defaults/vault.toml) for the full reference, including
native paths, deployment pins and server-set Admins. Old environment names are
not aliases; see the [v2 mapping](MIGRATION.md#environment-variables).

### Plain HTTP on your home network

View, create, edit and save notes over ordinary HTTP on a LAN address or a locally
resolved name such as `http://globnotes.home/`. No public domain or certificate is
required. Set `GLOBNOTES__SERVER_ALLOWEDHOSTS` to the host names or addresses you
use to guard against DNS rebinding. Use **Everybody else: No access** for a
private vault. On an untrusted network, use HTTPS to protect sign-in credentials.

## Keep application state outside your notes

With `GLOBNOTES__METADATA_PATH=/state`, instance state is in `/state/_/` (accounts,
session signing key and vault binding), and vault state is in `/state/globnotes/`
(access, settings, index, branding and plugins). Back up both the notes and state
mounts, and keep state backups private. The application user needs access to both
mounts and write permission where it saves data. Container startup does not change
ownership of the notes; see [`PUID` and `PGID`](docs/configuration.md#service-inputs).

Changing the metadata path does not move state. To move v3 state, stop globnotes,
back up and copy both metadata directories in full, then restart with the new paths
and verify access and settings. See the [default and custom layouts](docs/configuration.md#vault-scopes-and-declarations).
Do not use an empty state mount to recover access or a v2 state copy as an import.

To combine several note directories in one vault, bind-mount them under
`/data/globnotes`, for example `/srv/recipes:/data/globnotes/recipes`. These are
folders, not separate access scopes. Prefer bind mounts to symlinks inside the
vault: a symlink can only see container paths, and the scanner skips symlinked
subdirectories. See [vault observations](docs/hub.md#observations).

## Versioned note backups

When enabled, the [backup plugin](plugins/globnotes-backup/README.md) keeps the
previous Markdown text after globnotes saves, renames or deletes a note. Backups
run separately; a successful save does not guarantee a backup. On the **Backups**
settings page, choose retention (default 2, range 1-10) and an optional backup
directory. Moving application state does not move these files.

**Backups next to notes are ordinary vault files.** Readers, including guests
with View access, can retrieve old or deleted text. Use a backup directory
outside the vault if you need to keep that text private. Changing the backup
directory does not move or delete backups already in the vault: remove or move
those existing backup files yourself if their text must stay private.

## URL model

Note URLs follow the file tree, without `.md`: `dad/recipes/soup.md` is at
`/dad/recipes/soup`. An attachment at `dad/assets/broth.jpg` is served at
`/dad/assets/broth.jpg`. Keep relative links between notes and files.

The top-level `_` segment is reserved for the app (`/_/setup`, `/_/search`),
REST API (`/_/api/*`), MCP (`/_/mcp`) and built assets (`/_/assets/*`).
`GLOBNOTES__SERVER_PATHPREFIX` puts those routes and vault paths under the same
prefix, for example `/notes/dad/recipes/soup`.

## Agent access

Agents use `/_/mcp` to search, browse, read and edit. Provide an account's bearer
token or omit credentials to use **Everybody else** access. View callers get
read-only tools; writes need Edit or Admin. The REST API also serves raw Markdown
and vault files subject to the same access rules. See the [MCP guide](docs/mcp.md)
for sign-in tokens, client setup and write requirements.

## Plugins

Plugins can add renderers, server workflows and guards, browser and editor
extensions, commands, settings pages, sync drivers and HTTP endpoints. Install
custom plugins in the vault state directory under `plugins/<id>/`. Admins manage
enablement and permissions in **Settings -> Plugins** and run sync connections
from **Settings -> Sync**.

Server code runs in permission-limited Workers. Network data and remote-code
imports require separate approvals and the plugin's **Allow network** switch.
Browser and editor plugins are trusted same-origin code, not subject to those
server restrictions. Keep secrets out of settings exposed to browser plugins.
See the [authoring guide](docs/plugins.md), [Plugin API](docs/plugin-api.md) and
[sync setup](docs/plugins.md#sync-plugins-and-instances).

## Event bus

The client event bus announces facts such as note renames and theme changes.
See the [topic registry and usage guide](docs/event-bus.md).

## Keybindings

Choose Obsidian (the default), Notion, Typora, VS Code-lite or Custom in
**Settings -> Keybindings**. Custom starts from Obsidian and saves overrides in
this browser. The same layer applies in both editors. `Ctrl+Alt+N` creates a note
and `Ctrl+Alt+H` goes home in every layer; save with `Ctrl+S` or `Cmd+S`.

## Branding

Admins set the vault name, accent, logo and icon in **Settings -> Branding**.
The accent applies to the Globnotes light and dark themes. Put dedicated favicon
files or `site.webmanifest` in the vault state directory's `brand/` folder. The
name and accent can be pinned by [deployment configuration](defaults/vault.toml).

## Development

Use the capped devcontainer for builds and checks. For example:

```sh
.devcontainer/run.sh -- bash scripts/gates.sh --checks
```

See [Testing](docs/testing.md) for client, server and native browser commands,
and how to enable the commit hook.

## Credit

globnotes is a fork of [flatnotes](https://github.com/dullage/flatnotes) by Adam
Dullage. globnotes is licensed under the [GNU LGPL v3.0](LICENSE); upstream
flatnotes code remains under the MIT License. See
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) for attribution.
