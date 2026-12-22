# <img src="client/assets/brand/logo.svg" width="300px" alt="globnotes" />

globnotes is a self-hosted web app for reading and editing Obsidian vaults and
other Markdown folders. Your notes and attachments stay in place as plain files
you can use with other editors. [v3.0.0](CHANGELOG.md#v300-2026-12-03) adds instance
accounts and per-vault access. The multi-vault build serves zero, one, or many
vaults under the same instance. A sole vault named `globnotes` stays at `/`;
named vault homes use `/<name>/`. See [Vaults](docs/vaults.md).

## Upgrading from v2

**If your v2 install had a login or public access, pin `alexindigo/globnotes:v2`
instead of `latest`.** When v3 finds a v2 login or saved public access setting,
it stops at startup with a migration-required message and leaves the old files
untouched. Stay on v2 until the migration tool ships. See [MIGRATION.md](MIGRATION.md).

## Getting started

### Proxmox VE LXC (recommended)

The recommended way to run globnotes on Proxmox VE is the
[scripts-underground Globnotes LXC script](https://scripts-underground.org/lxc/globnotes/)
([source](https://github.com/scripts-underground/proxmox/blob/main/scripts/lxc/globnotes.sh)).
Review the script before running it on your Proxmox VE host shell:

```bash
REPO_BASE='https://raw.githubusercontent.com/scripts-underground/proxmox/main' bash -c 'run_installer() { local installer; installer=$(curl -fsSL -- "$REPO_BASE/$1") && [ -n "$installer" ] && exec bash -c "$installer"; }; run_installer "$1"' bash 'scripts/lxc/globnotes.sh'
```

By default, it creates an unprivileged Debian 13 LXC (2 vCPU, 2048 MB RAM, 8 GB
disk; `amd64` and `arm64`) running the latest stable v3 release natively on its
source-pinned Deno runtime as the `globnotes` systemd service on port **80**
over plain HTTP:

- **First run:** Open `http://<LXC-IP>/` and finish **Set up globnotes** before
  letting anyone else reach it. No default password is installed.
- **Paths and config:** Notes default to `/var/lib/globnotes/notes`,
  application state to `/var/lib/globnotes/state`, and service settings to
  `/etc/globnotes/env` (systemd `EnvironmentFile` syntax; run
  `systemctl restart globnotes` after edits).
- **Updates and recovery:** Inside the container as root, run `update` for
  in-place same-major updates (with automatic rollback on failure), or stop
  `globnotes.service` and use `globnotes-offline` for offline account recovery.

See the [scripts-underground Globnotes page](https://scripts-underground.org/lxc/globnotes/)
for resource overrides, custom state paths, backups, and updater notes.

### Docker and Podman

Official multi-arch (`linux/amd64`, `linux/arm64`) v3 images are published to
[Docker Hub](https://hub.docker.com/r/alexindigo/globnotes)
(`alexindigo/globnotes:3`) and
[GHCR](https://github.com/alexindigo/globnotes/pkgs/container/globnotes)
(`ghcr.io/alexindigo/globnotes:3`). `3` follows v3 releases; an exact version
such as `3.1.1` pins one release. `latest` is now v3 and follows the highest
stable major. See the [tag guide](docs/releasing.md).

Create the host directories first, or substitute an existing notes folder and a
separate state directory. Both must be writable by the non-root application
user. The launcher uses the first available declared notes directory or the
vault base for UID/GID discovery, unless you set `PUID` and `PGID`. It does not
change ownership of mounted notes. The path on the right of each mount is inside
the container.

```bash
sudo mkdir -p /srv/notes /srv/appdata/globnotes
sudo chown "$(id -u):$(id -g)" /srv/notes /srv/appdata/globnotes
docker run -d \
  --name globnotes \
  --restart unless-stopped \
  -p 8080:8080 \
  -v /srv/notes:/data \
  -v /srv/appdata/globnotes:/state \
  -e GLOBNOTES__METADATA_PATH=/state \
  alexindigo/globnotes:3
```

To use the same mounts with Docker Compose, save this as `compose.yaml` and run
`docker compose up -d` after preparing those directories:

```yaml
services:
  globnotes:
    image: alexindigo/globnotes:3
    container_name: globnotes
    restart: unless-stopped
    ports:
      - "8080:8080"
    volumes:
      - /srv/notes:/data
      - /srv/appdata/globnotes:/state
    environment:
      GLOBNOTES__METADATA_PATH: "/state"
```

The example starts with no vaults. After setup, choose **Create vault** to create a directory
under the `/data` mount, or explicitly adopt a folder already there. To serve a
folder at startup instead, set `GLOBNOTES_GLOBNOTES_PATH=/data/globnotes` or
declare any named vault using the [configuration guide](docs/configuration.md).
Keep the notes and state mounts so files, accounts, sessions, and the vault
registry survive container replacement.

To build and run directly from a checkout with the included
`docker-compose.yml`:

```sh
mkdir -p vaults && sudo chown "$(id -u):$(id -g)" vaults
docker compose up -d
```

Create and own `./vaults` before starting Compose. Otherwise Docker creates the
bind mount as `root:root`, and **Create vault** cannot write to `/data` after the
container switches to its non-root user.

**Rootless Podman:** Make sure your user owns both host directories. Add
`--userns=keep-id` to both the server and offline `podman run` commands
(`userns_mode: keep-id` for Compose). Podman ignores the image's health check;
add `--health-cmd=/healthcheck.sh` if you want one.

### Create the first account

Choose one way:

**Setup screen.** Open `http://<LXC-IP>/` (Proxmox LXC) or `http://localhost:8080`
(Docker/Podman) while only you can reach it. In **Set up globnotes**, choose a login and password,
optionally add an authenticator, and select **Finish setup**. With an available,
sole `globnotes` vault that has no saved access, setup also chooses the
**Everybody else** fallback and grants you Admin. Otherwise it creates your
account without changing access. At the root, **No vault access** offers
**Create vault**. In a vault, find it under **Settings -> Your account**.

**Configured first account.** Pass both variables to the service or container before first
startup (in `/etc/globnotes/env` on LXC, or with a private Docker `--env-file`):

```dotenv
GLOBNOTES__ACCOUNTS_FIRST_LOGIN=alex
GLOBNOTES__ACCOUNTS_FIRST_PASSWORD=<your password>
```

1. Start globnotes once. It creates the account without vault access and skips
   the setup screen.
2. For an existing declared `globnotes` vault, stop the server and grant Admin
   offline, or use its declared Admin setting. On the Proxmox LXC, run
   `systemctl stop globnotes.service && globnotes-offline vault grant-admin --vault globnotes --login alex`.
   In Docker, use the same image, user, mounts and vault configuration as the
   server. With zero vaults, skip the offline grant and create a vault in the
   app after signing in.

   ```bash
   docker stop globnotes
   docker run --rm \
     --user "$(stat -c %u /srv/notes):$(stat -c %g /srv/notes)" \
     -v /srv/notes:/data \
     -v /srv/appdata/globnotes:/state \
     -e GLOBNOTES__METADATA_PATH=/state \
     -e GLOBNOTES_GLOBNOTES_PATH=/data/globnotes \
     --entrypoint deno \
     alexindigo/globnotes:3 \
     run --cached-only --allow-read --allow-write --allow-env --allow-net \
     server/auth/cli.ts vault grant-admin --vault globnotes --login alex
   ```

3. Remove both first-account variables from `/etc/globnotes/env` (and run
   `systemctl restart globnotes`), or from your Docker run command / Compose
   file (`docker rm globnotes` and recreate with the same mounts; `docker start`
   would reuse the old environment).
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
session signing key, vault registry and installed plugin code). Each vault keeps
its own state in `/state/<name>/` (access, settings, index, branding and plugin
state). Back up both the notes and state
mounts, and keep state backups private. The application user needs access to both
mounts and write permission where it saves data. Container startup does not change
ownership of the notes; see [`PUID` and `PGID`](docs/configuration.md#service-inputs).

Changing the metadata path does not move state. To move v3 state, stop globnotes,
back up and copy the instance and every vault metadata directory in full, then restart with the new paths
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
`/dad/recipes/soup` in root layout, or `/family/dad/recipes/soup` for a
named vault `family`. Attachments follow the same layout. Keep links between
notes and files relative. The full logo includes `/<vault name>` in named layout.

The top-level `_` segment is reserved for the app (`/_/setup`, `/_/search`),
REST API (`/_/api/*`), MCP (`/_/mcp`) and built assets (`/_/assets/*`).
`GLOBNOTES__SERVER_PATHPREFIX` puts those routes and vault paths under the same
prefix, for example `/notes/dad/recipes/soup`.

## Agent access

Agents use `/_/mcp` in root layout and `/_/mcp?vault=<name>` in named layout to
search, browse, read and edit. Vault-specific REST calls also use `?vault=<name>`
in named layout. Provide an account's bearer
token or omit credentials to use **Everybody else** access. View callers get
read-only tools; writes need Edit or Admin. The REST API also serves raw Markdown
and vault files subject to the same access rules. See the [MCP guide](docs/mcp.md)
for sign-in tokens, client setup and write requirements.

## Plugins

Plugins can add renderers, server workflows and guards, browser and editor
extensions, commands, settings pages, sync drivers and HTTP endpoints. Install
custom code in the instance state directory under `plugins/<id>/`. Each vault
keeps its own settings, enablement and permission grants. Admins manage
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
