// SPDX-License-Identifier: LGPL-3.0-only
/** What an Admin does with plugin sources in one vault: browse, review,
 * install and accept. The server decides what is offered, and what a review
 * shows is what the later steps are checked against. */
import type { VaultAuthorityLease } from "../auth/authority.ts";
import { logger } from "../logger.ts";
import { type Access, type Approvals, isNone, moreAccess } from "./access.ts";
import type { SharedPlugins } from "./catalog.ts";
import { PluginContractError } from "./contracts.ts";
import type { PluginPolicyMetadata } from "./data.ts";
import {
  type AcceptOutcome,
  type AcceptRequest,
  type AcceptWithConnections,
  type PluginManager,
  vaultClosed,
} from "./manager.ts";
import { type Failure, failureOf } from "./failures.ts";
import { adminAuthority, type StoreAuthority } from "./installation_policy.ts";
import type { PluginManifest } from "./manifest.ts";
import {
  type Kind,
  type PermissionDeclaration,
  type Scope,
  scopeKey,
  scopesCover,
} from "./network_contracts.ts";
import { staticRequests } from "./network_requests.ts";
import {
  isStoredEntry,
  type PluginPackage,
  type PublishedVersion,
  type SourceVersionReader,
} from "./source_versions.ts";
import type { PluginSourceReader } from "./sources/reader.ts";
import { compareVersions, type RegistryPlugin } from "./sources/registry.ts";
import { type ReviewFacts, reviewManifest } from "./sources/review.ts";
import { acceptedVersion } from "./vault_plugins.ts";

const NOT_ACCEPTED: Failure = {
  code: "plugin_not_accepted",
  detail: "The version was stored, but this vault could not change to it.",
};
const KINDS: readonly Kind[] = ["network", "imports"];

export type Offer =
  | {
    readonly kind: "none";
    readonly reason:
      | "needs-newer-app"
      | "operator-folder"
      | "built-in"
      | "other-source";
  }
  /** Install or update from the source. */
  | { readonly kind: "download" }
  /** Another vault, or an earlier step here, already stored it. */
  | {
    readonly kind: "stored";
    readonly version: string;
    readonly fingerprint: string;
  }
  /** This vault runs the newest one. */
  | { readonly kind: "current" };

export interface SourcePlugin extends Omit<RegistryPlugin, "needsNewerApp"> {
  /** The version this vault runs, on or off. */
  readonly runs: string | null;
  readonly offer: Offer;
}

export interface ConnectionRow {
  readonly scope: Scope;
  readonly kinds: readonly Kind[];
  readonly now: "allowed" | "blocked" | "new";
  /** Only for an address the manifest does not cover. An Admin can allow every
   * other one. */
  readonly after?: "kept" | "blocked-until-asked";
}

export interface SourceReview {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly author: string;
  readonly description: string;
  readonly source: string;
  readonly commit: string;
  /** Null for a version that is not stored yet. */
  readonly fingerprint: string | null;
  readonly runs: string | null;
  readonly enabled: boolean;
  readonly facts: ReviewFacts;
  readonly more: readonly Access[];
  readonly connections: readonly ConnectionRow[];
  /** The rest goes back with the next step. */
  readonly expected: string | null;
  readonly accepted: string | null;
  readonly shown: Approvals;
  readonly policy: { readonly revision: number; readonly signature: string };
}

export interface InstallRequest {
  readonly source: string;
  readonly commit: string;
  readonly id: string;
  /** The newest stored version in the review. */
  readonly expected: string | null;
  /** The fingerprint this vault ran in the review. Null only stores. */
  readonly accepted: string | null;
  readonly allow: PermissionDeclaration;
  readonly shown: Approvals;
}
export type Accepted =
  & Omit<AcceptOutcome, "changed" | "failure">
  & Partial<Failure>
  & { readonly policy: PluginPolicyMetadata };
export type Installed =
  & Pick<PublishedVersion, "version" | "fingerprint" | "state">
  & (
    | Accepted
    /** Only stored. The code says why an update was not accepted. */
    | { readonly accepted: false } & Partial<Failure>
  );

function refuse(code: string, detail: string, status = 409): never {
  throw new PluginContractError(status, code, detail);
}

/** Each address a version may ask an Admin for, and the ones that end with
 * it. `present` is what the vault runs now. */
export function connectionRows(
  next: PluginManifest,
  present: PluginManifest | undefined,
  { now, allowed }: {
    now: Approvals;
    allowed: PermissionDeclaration;
  },
  sameCode: boolean,
): readonly ConnectionRow[] {
  const asked = staticRequests(next), before = staticRequests(present);
  const rows = new Map<string, { scope: Scope; kinds: Kind[] }>();
  const others: typeof rows = new Map();
  const add = (to: typeof rows, scope: Scope, kind: Kind) => {
    const key = scopeKey(scope);
    const row = to.get(key) ?? { scope, kinds: [] };
    row.kinds.push(kind);
    to.set(key, row);
  };
  for (const kind of KINDS) {
    for (const scope of asked[kind]) add(rows, scope, kind);
    const named = new Set(asked[kind].map(scopeKey));
    // With new code every approval ends; only what works now is missed.
    for (const scope of sameCode ? now[kind] : allowed[kind]) {
      if (named.has(scopeKey(scope))) continue;
      // One host of "any address" is for the Admin to decide on as well.
      add(scopesCover(asked[kind], scope) ? rows : others, scope, kind);
    }
  }
  const works = ({ scope, kinds }: { scope: Scope; kinds: Kind[] }) =>
    kinds.every((kind) => scopesCover(allowed[kind], scope));
  const state = (row: { scope: Scope; kinds: Kind[] }) =>
    works(row)
      ? "allowed"
      : row.kinds.every((kind) => scopesCover(before[kind], row.scope))
      ? "blocked"
      : "new";
  return [
    ...[...rows.values()].map((row) => ({ ...row, now: state(row) } as const)),
    ...[...others.values()].map((row) => ({
      ...row,
      now: works(row) ? "allowed" : "blocked",
      after: sameCode ? "kept" : "blocked-until-asked",
    } as const)),
  ];
}

/** One vault's part of its service bundle. */
export function createVaultSources(options: {
  plugins: PluginManager;
  shared: SharedPlugins;
  versions: SourceVersionReader;
  /** Stores a version for the whole server. `assertSource` is asked with its
   * other conditions, also right before it is written. */
  publish(
    authority: StoreAuthority,
    input: PluginPackage,
    expected: string | null,
    assertSource: () => void,
  ): Promise<PublishedVersion>;
  /** One for the whole server. */
  reader: PluginSourceReader;
}) {
  const { plugins, publish, reader, shared, versions } = options;
  const closing = new AbortController();
  const steps = new Set<Promise<void>>();

  /** One step at the source. It ends with the request, or with the vault. */
  async function step<T>(
    request: AbortSignal,
    read: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const signal = AbortSignal.any([request, closing.signal]);
    signal.throwIfAborted();
    const reading = read(signal);
    const ended = reading.then(() => {}, () => {})
      .then(() => reader.settle(signal));
    steps.add(ended);
    ended.finally(() => steps.delete(ended));
    return await reading;
  }

  const storedRow = (id: string) =>
    versions.plugins().find((plugin) => plugin.id === id);
  const newestStored = (id: string) =>
    storedRow(id)?.versions.at(-1)?.version ?? null;
  const acceptedNow = (id: string) =>
    acceptedVersion(plugins.policy.selection(), id)?.fingerprint ?? null;

  /** The version number a vault runs. Unknown for code that is missing. */
  function runs(id: string): string | null {
    const entry = plugins.installed.plugin(id);
    if (entry?.origin.kind === "source") {
      return entry.origin.stored?.version ?? null;
    }
    return entry?.manifest?.version ?? null;
  }

  /** What this vault can do with a plugin that a usable source lists. */
  function offer(
    source: string,
    { id, version, needsNewerApp }: RegistryPlugin,
  ): Offer {
    const kind = shared.installed.current(id)?.origin.kind;
    const owner = storedRow(id)?.sourceId;
    const accepted = acceptedNow(id);
    if (kind === "folder") return { kind: "none", reason: "operator-folder" };
    if (owner && owner !== source) {
      return { kind: "none", reason: "other-source" };
    }
    // A vault that accepted it before it became built in keeps its updates.
    if (kind === "built-in" && !(owner && accepted)) {
      return { kind: "none", reason: "built-in" };
    }
    if (needsNewerApp) return { kind: "none", reason: "needs-newer-app" };
    const newest = versions.newest(id);
    if (!newest || compareVersions(version, newest.origin.stored.version) > 0) {
      return { kind: "download" };
    }
    return newest.fingerprint === accepted ? { kind: "current" } : {
      kind: "stored",
      version: newest.origin.stored.version,
      fingerprint: newest.fingerprint,
    };
  }

  async function describe(
    next: {
      source: string;
      commit: string;
      fingerprint: string | null;
      author: string;
      description: string;
      manifest: PluginManifest;
    },
  ): Promise<SourceReview> {
    const { manifest, ...about } = next, { id } = manifest;
    // The policy first: what changes after it makes the next step a conflict.
    const { metadata } = plugins.policy.selection();
    const accepted = acceptedNow(id);
    const expected = newestStored(id);
    const present = plugins.installed.plugin(id);
    const connections = await plugins.connections(id);
    return {
      id,
      name: manifest.name,
      version: manifest.version,
      ...about,
      runs: runs(id),
      enabled: !!present?.enabled,
      facts: reviewManifest(manifest),
      more: moreAccess(present?.manifest, manifest),
      connections: connectionRows(
        manifest,
        present?.manifest,
        connections,
        next.fingerprint !== null && next.fingerprint === accepted,
      ),
      expected,
      accepted,
      shown: connections.now,
      policy: { revision: metadata.revision, signature: metadata.signature },
    };
  }

  const acceptedReply = (
    { changed: _, failure, ...outcome }: AcceptOutcome,
  ): Accepted => ({
    ...outcome,
    ...failure,
    policy: plugins.policy.selection().metadata,
  });

  /** An Admin's update, after its version was stored. */
  async function acceptStored(
    { id, fingerprint }: PublishedVersion,
    { accepted, allow, shown }: InstallRequest,
    accept: AcceptWithConnections,
    guard: () => void,
  ): Promise<Accepted> {
    for (let attempt = 1;; attempt++) {
      const policy = plugins.policy.selection().metadata;
      if (acceptedNow(id) !== accepted) {
        refuse(
          "plugin_version_changed",
          "This vault runs another version of the plugin now.",
        );
      }
      if (!plugins.installed.plugin(id)?.enabled) {
        refuse("plugin_turned_off", "The plugin is turned off in this vault.");
      }
      const outcome = await accept(
        id,
        fingerprint,
        { policy, allow, shown },
        guard,
      );
      // An unrelated switch changed the same file. Look again, once.
      if (
        attempt > 1 || outcome.changed ||
        outcome.failure?.code !== "plugin_policy_conflict"
      ) return acceptedReply(outcome);
    }
  }

  return Object.freeze({
    async browse(source: string, request: AbortSignal) {
      const { commit, plugins: listed } = await step(
        request,
        (signal) => reader.readRegistry(source, signal),
      );
      return {
        source,
        commit,
        plugins: listed.map((plugin): SourcePlugin => {
          const { needsNewerApp: _, ...fields } = plugin;
          return {
            ...fields,
            runs: runs(plugin.id),
            offer: offer(source, plugin),
          };
        }),
      };
    },

    /** A version at the source, before anything of it is stored. */
    async reviewDownload(
      { source, commit, id }: { source: string; commit: string; id: string },
      request: AbortSignal,
    ): Promise<SourceReview> {
      versions.assertSettled();
      const { manifest, plugin } = await step(
        request,
        (signal) => reader.readPluginReview(source, commit, id, signal),
      );
      const { author, description } = plugin;
      return await describe({
        source,
        commit,
        fingerprint: null,
        author,
        description,
        manifest,
      });
    },

    /** A version on this server. Nothing is sent to its source. */
    async reviewStored(
      { id, fingerprint }: { id: string; fingerprint: string },
    ): Promise<SourceReview> {
      plugins.assertAcceptable(id, fingerprint);
      const entry = versions.get(id, fingerprint);
      const row = storedRow(id)?.versions.find((version) =>
        version.fingerprint === fingerprint
      );
      if (!isStoredEntry(entry) || !row) {
        throw new Error("An acceptable plugin version is not readable");
      }
      const { sourceId, commit } = entry.origin.stored;
      return await describe({
        source: sourceId,
        commit,
        fingerprint,
        author: row.author,
        description: row.description,
        manifest: entry.manifest,
      });
    },

    /** Stores a version. An update is then accepted in this vault; without
     * `accepted` the plugin stays off. Once stored, every later failure is part
     * of the result. */
    async install(
      lease: VaultAuthorityLease,
      input: InstallRequest,
      request: AbortSignal,
    ): Promise<Installed> {
      const { source, commit, id, expected, accepted, allow } = input;
      if (accepted === null && !isNone(allow)) {
        refuse(
          "plugin_not_updated",
          "A plugin that stays off gets no connections.",
          422,
        );
      }
      versions.assertSettled();
      if (newestStored(id) !== expected) {
        refuse(
          "plugin_version_changed",
          "The stored versions of the plugin changed meanwhile.",
        );
      }
      const { files, plugin } = await step(
        request,
        (signal) => reader.readPluginFiles(source, commit, id, signal),
      );
      const { author, description } = plugin;
      return await plugins.changeVersion(async (accept) => {
        const published = await publish(
          adminAuthority(lease),
          { sourceId: source, commit, author, description, files },
          expected,
          () => reader.assertNewest(source, commit),
        );
        const { version, fingerprint, state } = published;
        const stored = { version, fingerprint, state };
        if (accepted === null) return { ...stored, accepted: false };
        try {
          return {
            ...stored,
            ...await acceptStored(
              published,
              input,
              accept,
              lease.assertCurrent,
            ),
          };
        } catch (error) {
          logger.warning(
            `Plugin '${id}' ${version} was stored, but vault '${plugins.vaultName}' did not accept it: ${error}`,
          );
          return {
            ...stored,
            accepted: false,
            ...failureOf(error, NOT_ACCEPTED),
          };
        }
      });
    },

    /** Turns a stored version on, or updates to it. `changed` is false when a
     * failure left everything as it was. */
    async accept(
      lease: VaultAuthorityLease,
      id: string,
      fingerprint: string,
      input: AcceptRequest,
    ): Promise<{ changed: boolean; result: Accepted }> {
      const outcome = await plugins.changeVersion((accept) =>
        accept(id, fingerprint, input, lease.assertCurrent)
      );
      return {
        changed: outcome.changed || !outcome.failure,
        result: acceptedReply(outcome),
      };
    },

    /** Cancels this vault's steps at a source and waits for them. */
    async close(): Promise<void> {
      closing.abort(vaultClosed());
      await Promise.all([...steps]);
    },
  });
}
export type VaultSources = ReturnType<typeof createVaultSources>;
