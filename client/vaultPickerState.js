// SPDX-License-Identifier: LGPL-3.0-only
import { appRelativePath, notePath } from "./notePath.js";
import { vaultUrls } from "../shared/vault_urls.ts";

export function isReadableVault(vault) {
  return vault.status === "active" && vault.capabilities?.canRead === true;
}

export function visibleVaultEntries(registry, signedIn) {
  return (registry?.vaults ?? []).filter(vault =>
    isReadableVault(vault) || (signedIn && vault.status === "unavailable"));
}

export function vaultRoleLabel(capabilities) {
  if (capabilities?.canManageVault) return "Admin";
  if (capabilities?.canEdit) return "Edit";
  return capabilities?.canRead ? "View" : "";
}

export function vaultPickerPresentation(registry, principal) {
  const signedIn = principal?.kind === "account";
  const items = visibleVaultEntries(registry, signedIn).map(vault => {
    const available = isReadableVault(vault);
    return {
      id: vault.id,
      name: vault.name,
      available,
      role: signedIn && available ? vaultRoleLabel(vault.capabilities) : "",
      statusLabel: available ? "" : "Storage unavailable",
      statusShortLabel: available ? "" : "Unavailable",
      to: available ? notePath("", { ...vault, layout: registry.layout }) : null,
    };
  });
  const showCreateVault = signedIn && Boolean(registry?.canCreateVault);
  let subtitle = "";
  if (signedIn) {
    subtitle = items.length
      ? `Signed in as ${principal.login}.`
      : `You're signed in as ${principal.login}.${showCreateVault ? " You can create a vault." : ""}`;
  }
  return {
    title: items.length ? "Vaults" : "No vault access",
    subtitle,
    items,
    showAccount: signedIn,
    showCreateVault,
    showSignIn: !signedIn,
  };
}

export function vaultSwitcherPresentation(registry, currentVaultId, { signedIn = false,
  canCreateVault = false, showAllVaults = true } = {}) {
  const items = visibleVaultEntries(registry, signedIn).map(vault => {
    const available = isReadableVault(vault);
    return {
      id: vault.id,
      name: vault.name,
      active: vault.id === currentVaultId,
      available,
      role: signedIn && available ? vaultRoleLabel(vault.capabilities) : "",
      statusLabel: available ? "" : "Unavailable",
    };
  });
  return { items, showAllVaults, canCreateVault: Boolean(canCreateVault) };
}

export function settingsVaultScopePresentation(registry, currentVaultId) {
  if (registry?.layout?.mode !== "named") return { vaultName: "", showSelector: false, menu: null };
  const manageable = registry.vaults.filter(vault =>
    vault.status === "active" && vault.capabilities?.canManageVault === true);
  const current = registry.vaults.find(vault => vault.id === currentVaultId);
  if (manageable.length < 2) return { vaultName: current?.name ?? "", showSelector: false, menu: null };
  return {
    vaultName: current?.name ?? manageable[0].name,
    showSelector: true,
    menu: {
      title: "Manage vault settings", showAllVaults: false, canCreateVault: false,
      items: manageable.map(vault => ({
        id: vault.id, name: vault.name, active: vault.id === currentVaultId,
        available: true, role: "Admin", statusLabel: "",
      })),
    },
  };
}

export function resolveLastVaultRedirect(to, registry, savedVaultId, prefix = "") {
  if (registry?.layout?.mode !== "named" || to.query?.choose === "1" || !savedVaultId) return null;
  const match = registry.vaults.find(vault => vault.id === savedVaultId && isReadableVault(vault));
  if (!match) return null;
  const href = vaultUrls(prefix, registry.layout, match.name).note("");
  return { path: appRelativePath(href, prefix), replace: true };
}

export function showVaultLanding(route, noteShell, principal) {
  if (route?.meta?.vaultRoute?.kind === "picker") return true;
  return route?.name === "home" && !noteShell && principal?.kind === "account";
}
