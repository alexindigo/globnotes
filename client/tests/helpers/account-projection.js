// SPDX-License-Identifier: LGPL-3.0-only
import { identityOwnerKey } from "../../../shared/identity_session.ts";
import { vaultUrls } from "../../../shared/vault_urls.ts";

/** Config response for a concrete account or guest with a given vault grant. */
export function accountProjection({ login = "alice", level = "admin", guest = false,
  generation = guest ? "guest" : "1:1:2000000000", revision = "1:1", setupRequired = false,
  totpEnabled = false } = {}) {
  const canRead = level !== "none";
  return {
    principal: guest ? { kind: "guest" } : { kind: "account", id: login, login, totpEnabled,
      passwordChangeRequired: false, expiresAt: 2000000000 },
    accountId: guest ? null : login,
    vaultId: canRead ? "fixture" : null,
    sessionGeneration: generation,
    authorityRevision: canRead ? revision : null,
    capabilities: { canRead, canEdit: level === "admin" || level === "edit", canManageVault: level === "admin",
      canManageOwnAccount: !guest, canCreateVault: !guest },
    setupRequired,
    ...(canRead ? { brand: {} } : {}),
  };
}

export const scopedDraftKey = (projection, path) =>
  `globnotes:draft:identity:${encodeURIComponent(JSON.stringify(["", identityOwnerKey(projection)]))}:${encodeURIComponent(path)}`;

export function instanceProjection(projection) {
  const { brand, ...status } = projection;
  return { ...status, vaultId: null, authorityRevision: null, capabilities: {
    ...status.capabilities, canRead: false, canEdit: false, canManageVault: false,
  } };
}

export function fixtureRegistry(projection) {
  const { canRead, canEdit, canManageVault, canCreateVault } = projection.capabilities;
  return { layout: { mode: "root", revision: 0 }, canCreateVault: !!canCreateVault,
    vaults: canRead ? [{ id: projection.vaultId, name: "globnotes", status: "active",
      capabilities: { canRead, canEdit, canManageVault } }] : [] };
}

/** Replace the wire, not the App session, catalogue publisher or stream owner. */
export function identityFixtureIO({ getConfig, getToken, getPluginHostCatalog, getNoteIndex }) {
  const io = {
    getConfig, getToken,
    getStatus: async options => instanceProjection(await getConfig(options)),
    getVaults: async () => fixtureRegistry(await getConfig()),
    bindVault(target, current) {
      const urls = vaultUrls("", target.layout, target.name);
      return { ...io, target, current, captureResult: () => current,
        stylesUrl: version => urls.app("plugins.css", version === undefined ? undefined : new URLSearchParams({ v: version })),
        brandUrl: file => urls.brand(file),
        pluginUrl: (id, file, fingerprint) => urls.plugin(id, file, fingerprint),
      };
    },
    read(name) {
      if (name === "plugin-host") return getPluginHostCatalog();
      if (name === "note-index") return getNoteIndex();
      throw Error(`No fixture for identity read: ${name}`);
    },
    openPluginHostEvents: async () => () => {},
    openVaultChanges: async () => () => {},
  };
  return io;
}
