# Accounts and vault access

An account belongs to the globnotes instance. A vault gives each account its own
access level. There is no instance-wide Admin in the app. Your access to each
vault is independent.

## First install

Open **Set up globnotes**, choose a login name and password, and optionally add
an authenticator. If an available `globnotes` is the sole vault and has no saved
access list, setup also asks about **Everybody else**: View (the default), Edit
or No access. **Finish setup** then makes your account Admin of that vault.
In other cases, setup creates your account without changing vault access.
Until setup is complete, keep the site reachable only by the person setting it up.

To skip the setup screen, set both `GLOBNOTES__ACCOUNTS_FIRST_LOGIN` and
`GLOBNOTES__ACCOUNTS_FIRST_PASSWORD` before the first start. This creates an
account with no implicit vault grant. To grant Admin for an existing vault, use a
server declaration or [run `vault grant-admin` offline](#offline-commands).
See [First-account configuration](configuration.md#first-account-configuration).
Neither setup path imports old credentials. See [MIGRATION.md](../MIGRATION.md)
before pointing this version at an existing installation.

## Sign in and manage your account

You can sign in by name even if the vault is open to visitors. Enter your login
and password first. If you use an authenticator, enter its current code on the
next screen. A rejected code does not clear your password; wait for a fresh code
if the last one was already used.

Open **Settings -> Your account** in a vault or **Account** on the instance
landing. You can manage your credentials even without vault access. Use your
current password and, if enabled, a fresh authenticator code.
Confirm a code from the new authenticator before it takes effect. A saved change
signs that account out on every device. Sign in again with the new credentials.
If the reply is lost, sign in to check rather than resending the change.
Ordinary **Log out** clears only this browser's session.

Renewing a session as the same account continues in place. Signing in as a
different account in this tab, or changing the shared remembered sign-in from
another tab, freezes the current page until you use **Reload** in the sticky
notice. Unsaved drafts stay with their original account. See
[Sign-in while editing](saving.md#sign-in-while-editing).

## Create or adopt a vault

Any unrestricted signed-in account can choose **Create vault** under
**Settings -> Your account** or on **No vault access** at the instance root.
This action does not require an Admin grant in another vault. Creation gives
you Admin for the new vault, with **Everybody else** initially set to **None**
unless you choose View or Edit. Adoption preserves compatible saved access
settings; without a saved access list, it applies your chosen level.
See [Create and adopt](vaults.md#create-and-adopt).

## Vault Access

Open **Settings -> Vault Access** as an Admin. Named accounts can have:

| # | Level | What it allows |
|---|---|---|
| 1 | Admin | Read and edit notes and files, manage access, branding, plugins and sync |
| 2 | Edit | Read and edit notes and files, including resolving conflicts |
| 3 | View | Browse, search and read notes and files without changing them |
| 4 | No access | No vault contents; a signed-in user can still manage their account |

**Everybody else** applies to visitors and signed-in accounts not listed for
this vault. It can be Edit, View or No access, never Admin. A named level
replaces that fallback, even if it is lower. No access denies the account's
signed-in requests; it does not make a public vault private to visitors.
Removing a row restores the fallback for that account.
Vault requests return the same `404` for unknown vaults, inaccessible vaults,
and vaults whose access list cannot be verified. The root landing lists only
active vaults that the signed-in caller can read.

**Add existing account** uses an exact login name, not an account directory.
Pick its access level; the person's credentials stay unchanged.
**Create and add account** creates a new login with a temporary password and
saves its vault access in the same operation. Give the recipient the login and
temporary password privately. On first sign-in they must choose their own
password before they can open notes or otherwise use the vault. If a reply is
lost, use **Check account creation** rather than submitting it again.

Use **Save access** to apply edits to the list. Globnotes asks for confirmation
before lowering your own access. An Admin set by the server is marked
**Admin, Set by server** and can only be changed in deployment configuration.
Otherwise you can leave the vault without an Admin. Another Admin or the server
operator can restore access.

## Plugins and sync

Anyone who can use an enabled browser or editor plugin can read its runtime
settings values. Only Admins get the plugin's Settings page and can write its
settings, change enablement or approve permissions. Non-Admins get the same
403 from the settings API for any plugin outside their view. Do not put
secrets in runtime settings values.

Admins manage connections in **Settings -> Sync**. Add a connection, configure
it while **Off**, then turn it on. It shows **Active** when running normally.
Sync runs in the background; browsing as a guest or a View user does not pause it.

## Offline commands

Stop the instance first. Run these from the matching globnotes application's
directory (`/app` in the image) as the application user, with the same mounted
notes, metadata and configuration, including `GLOBNOTES_CONFIG` if used. In a
container, run Deno directly instead of the normal server entrypoint. The
command refuses a live instance lock rather than waiting to change it later.

For example, with a protected file containing one nonempty password line:

```sh
deno run --allow-read --allow-write --allow-env --allow-net server/auth/cli.ts \
  account create --login alice --password-stdin < /path/to/private-password-file
```

Use the same command prefix for these operations:

| # | Arguments | Effect |
|---|---|---|
| 1 | `account create --login NAME --password-stdin` | Create a temporary-password account without a vault grant |
| 2 | `account reset-password --login NAME --password-stdin` | Set a temporary replacement password; keep the authenticator, if any |
| 3 | `account disable-totp --login NAME` | Remove the authenticator; keep the password |
| 4 | `vault grant-admin --vault VAULT --login NAME` | Grant an existing account Admin on the registered vault |

Password commands read one line from stdin through end of input, never from an
argument. Send temporary passwords privately. Resetting a password or disabling
an authenticator invalidates that account's sessions only. If an authenticator
was kept, the recipient needs it for sign-in and a fresh code for the required
password change. If there is no saved access file, `grant-admin` creates one
with **Everybody else: No access**. It does not create the notes directory.
The CLI does not import legacy identities or repair corrupt files.

## State and recovery

`accounts.json` and `sessions.json` in instance metadata hold initialized
accounts and signing state. The vault's `access.json` stores access by stable
account ID. Back up both metadata locations; the credentials and signing key
are private. Missing or inconsistent initialized state can require recovery;
do not delete files to rerun public setup. Account and access writes stage
temporary files beneath each metadata root's `.identity-scratch`, in a separate
directory per instance. After a crash, startup settles any recorded transaction
and cleans up that instance's leftover temporary files before serving requests.
