// SPDX-License-Identifier: LGPL-3.0-only
/** Browse, review, install and accept through HTTP, against real git. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { Approvals } from "../server/plugins/access.ts";
import { PluginContractError } from "../server/plugins/contracts.ts";
import type {
  Installed,
  SourceReview,
} from "../server/plugins/vault_sources.ts";
import type { VaultServices } from "../server/vaults/services.ts";
import { createUuid } from "../shared/uuid.ts";
import { fixtureGate } from "./helpers/fixture_coordination.ts";
import { observeDurability } from "./helpers/durability.ts";
import { gitHttpServer, type GitServer } from "./helpers/git_http_server.ts";
import {
  commitFiles,
  emptyRepository,
  type Files,
  repositoriesRoot,
} from "./helpers/git_repositories.ts";
import { pluginReady } from "./helpers/plugin_ready.ts";
import { installPlugin, setEnabled } from "./helpers/plugin_start.ts";
import {
  type VaultRouting,
  vaultRoutingFixture,
} from "./helpers/vault_routing.ts";
import { done, pending, waitUntil } from "./helpers/wait.ts";
import { bounded } from "./helpers/worker_liveness.ts";

const ID = "connected";
const [ONE, TWO, THREE] = ["one.test", "two.test", "three.test"];
const HOSTS = [ONE, TWO, THREE];

interface Plugin {
  id?: string;
  version: string;
  network?: string[];
  listed?: Record<string, unknown>;
  manifest?: Record<string, unknown>;
  files?: Files;
}
/** A source that lists one plugin: a service that tells which hosts it can
 * reach. */
function sourceOf(
  { id = ID, version, network = [], listed, manifest, files }: Plugin,
): Files {
  return {
    "registry.json": JSON.stringify({
      version: 1,
      plugins: [{
        id,
        name: "Connected notes",
        version,
        author: "Tomas",
        description: "Tells what it can reach.",
        ...listed,
      }],
    }),
    [`${id}/manifest.json`]: JSON.stringify({
      id,
      name: "Connected",
      version,
      runtime: { server: "service.js" },
      capabilities: { network, imports: false },
      ...manifest,
    }),
    [`${id}/service.js`]: `export function activate(ctx) {
      ctx.commands.register({ id: "reach", label: "Reach", target: "server" },
        async () => {
          const states = await Promise.all(${JSON.stringify(HOSTS)}.map(
            (host) => Deno.permissions.query({ name: "net", host })));
          return [${JSON.stringify(version)}, ...${JSON.stringify(HOSTS)}
            .filter((_, at) => states[at].state === "granted")];
        });
    }`,
    ...files,
  };
}

interface Reply<T> {
  status: number;
  body: T;
}
type Json = Record<string, unknown>;
interface Sources extends VaultRouting {
  git: GitServer;
  /** Publish new files on HEAD. */
  push(files: Files, repository?: string, branch?: string): Promise<string>;
  alpha: VaultServices;
  beta: VaultServices;
  post<T = Json>(
    route: string,
    body: unknown,
    options?: { vault?: string; signal?: AbortSignal },
  ): Promise<Reply<T>>;
}

function withSources(
  first: Files,
  run: (f: Sources) => Promise<void>,
  others: Record<string, Files> = {},
): Promise<void> {
  let git: GitServer;
  const directories = new Map<string, string>();
  const push: Sources["push"] = (files, repository = "official", branch) =>
    commitFiles(directories.get(repository)!, files, branch);
  return vaultRoutingFixture(async (f) => {
    const post: Sources["post"] = async (
      route,
      body,
      { vault = "alpha", signal } = {},
    ) => {
      const response = await f.fetch(
        `/_/api/plugin-sources/${route}?vault=${vault}`,
        {
          method: "POST",
          headers: { ...f.auth, "content-type": "application/json" },
          body: JSON.stringify(body),
          signal,
        },
      );
      if (response.ok) {
        assertEquals(response.headers.get("cache-control"), "no-store");
      }
      // A request that ended with its page or its vault gets no body.
      const text = await response.text();
      return { status: response.status, body: text && JSON.parse(text) };
    };
    await run({
      ...f,
      git,
      push,
      post,
      alpha: f.services.activeBundle(f.vaultIds.alpha)!,
      beta: f.services.activeBundle(f.vaultIds.beta)!,
    });
  }, async (scope) => {
    const root = await repositoriesRoot(scope);
    for (
      const [name, files] of Object.entries({ official: first, ...others })
    ) {
      const directory = await emptyRepository(root, `${name}.git`);
      directories.set(name, directory);
      await commitFiles(directory, files);
    }
    git = await gitHttpServer(scope, root);
    return {
      GLOBNOTES__PLUGINS_ALLOWEDSOURCES: [
        "official",
        "gone",
        "unaddressed",
        ...Object.keys(others),
      ].join(","),
      GLOBNOTES__PLUGINS_SOURCES_GONE_URL: git.url("gone.git"),
      ...Object.fromEntries(
        [...directories.keys()].map((name) => [
          `GLOBNOTES__PLUGINS_SOURCES_${name.toUpperCase()}_URL`,
          git.url(`${name}.git`),
        ]),
      ),
    };
  });
}

const hosts = (...names: string[]) => ({
  network: names.map((authority) => ({ type: "host" as const, authority })),
  imports: [],
});
const none = hosts();
const approvals = (allowNetwork: boolean, ...names: string[]): Approvals => ({
  allowNetwork,
  ...hosts(...names),
});

async function browse(f: Sources, vault = "alpha", source = "official") {
  const { status, body } = await f.post<{
    commit: string;
    plugins: { id: string; runs: string | null; offer: Json }[];
  }>("browse", { source }, { vault });
  assertEquals(status, 200);
  return body;
}
const offered = async (f: Sources, vault?: string) =>
  (await browse(f, vault)).plugins.map(({ runs, offer }) => [runs, offer]);
async function review(f: Sources, version: Json, vault = "alpha") {
  const { status, body } = await f.post<SourceReview>("review", version, {
    vault,
  });
  assertEquals([status, body], [200, body]);
  return body;
}
/** What goes back with an install, as the page sends it. */
const installOf = (
  { source, commit, id, expected, accepted, shown }: SourceReview,
  allow = none,
) => ({ source, commit, id, expected, accepted, allow, shown });
const acceptOf = (
  { id, fingerprint, policy, shown }: SourceReview,
  allow = none,
) => ({ id, fingerprint, ...policy, allow, shown });
/** Store the source's present version, without using it. */
async function store(f: Sources, vault = "alpha") {
  const { commit } = await browse(f, vault);
  const reviewed = await review(
    f,
    { source: "official", commit, id: ID },
    vault,
  );
  const { status, body } = await f.post<Installed>(
    "install",
    { ...installOf(reviewed), accepted: null },
    { vault },
  );
  assertEquals([status, body.accepted], [200, false]);
  return body;
}
/** Store it and turn it on. */
async function use(f: Sources, allow = none, vault = "alpha") {
  const { fingerprint } = await store(f, vault);
  const reviewed = await review(f, { id: ID, fingerprint }, vault);
  const reply = await f.post("accept", acceptOf(reviewed, allow), { vault });
  assertEquals([reply.status, reply.body.code], [200, undefined]);
  return fingerprint;
}
const stored = (f: Sources) =>
  f.services.sourceVersions.snapshot().map(({ id, versions }) => [
    id,
    ...versions.map(({ version }) => version),
  ]);
const row = async ({ plugins }: VaultServices) =>
  (await plugins.catalog()).plugins.find(({ id }) => id === ID);
async function reach({ plugins, pluginNetwork }: VaultServices) {
  await waitUntil(async () => {
    const { reload } = await pluginNetwork.view(ID);
    return ["none", "ready"].includes(reload.state) ? done() : pending(reload);
  }, { label: "approvals in the running Worker" });
  await pluginReady(plugins.runtime!, ID);
  return await plugins.runtime!.invokeCommand(ID, "reach", {});
}
/** What everybody may do in alpha, and whether its Admin still is one. */
function level(
  { alpha, adminId }: Sources,
  everybody: "view" | "edit",
  admin = true,
) {
  const { acl } = alpha.identity.vault;
  acl.save(
    { everybody, grants: admin ? { [adminId]: "admin" } : {} },
    acl.capture(),
    { updateId: createUuid(), actorId: null },
  );
}

Deno.test("plugin source routes: an installed plugin is off everywhere until one vault turns it on", () =>
  withSources(
    sourceOf({ version: "1.0.0", network: [ONE, TWO] }),
    async (f) => {
      const { alpha, beta, git } = f;
      const { commit, plugins } = await browse(f);
      assertEquals(plugins as unknown[], [{
        id: ID,
        name: "Connected notes",
        version: "1.0.0",
        author: "Tomas",
        description: "Tells what it can reach.",
        runs: null,
        offer: { kind: "download" },
      }]);
      const downloaded = await review(f, {
        source: "official",
        commit,
        id: ID,
      });
      const { metadata } = alpha.plugins.policy.selection();
      assertEquals(downloaded, {
        id: ID,
        name: "Connected",
        version: "1.0.0",
        source: "official",
        commit,
        fingerprint: null,
        author: "Tomas",
        description: "Tells what it can reach.",
        runs: null,
        enabled: false,
        facts: {
          browserCode: false,
          styles: false,
          serverCode: true,
          filesRead: ["vault"],
          filesWritten: [],
          network: [ONE, TWO],
          imports: false,
          blocks: [],
          hears: [],
          sync: false,
          keepsVersions: false,
        },
        more: [
          { kind: "network", scope: hosts(ONE).network[0] },
          { kind: "network", scope: hosts(TWO).network[0] },
          { kind: "files", list: "read", mediated: false, grant: "vault" },
          { kind: "server-code", part: "service" },
        ],
        connections: hosts(ONE, TWO).network.map((scope) => ({
          scope,
          kinds: ["network"] as const,
          now: "new" as const,
        })),
        expected: null,
        accepted: null,
        shown: approvals(false),
        policy: { revision: metadata.revision, signature: metadata.signature },
      });
      const installed = await f.post<Installed>(
        "install",
        installOf(downloaded),
      );
      const { fingerprint } = installed.body;
      assertEquals(installed, {
        status: 200,
        body: {
          version: "1.0.0",
          fingerprint,
          state: "committed",
          accepted: false,
        },
      });
      assertEquals(stored(f), [[ID, "1.0.0"]]);
      assertEquals([await row(alpha), await row(beta)], [undefined, undefined]);

      // The other vault needs nothing from the source.
      const sent = git.requests.length;
      const here = await review(f, { id: ID, fingerprint }, "beta");
      const there = beta.plugins.policy.selection().metadata;
      assertEquals(here, {
        ...downloaded,
        fingerprint,
        expected: "1.0.0",
        policy: { revision: there.revision, signature: there.signature },
      });
      const { status, body } = await f.post(
        "accept",
        acceptOf(here, hosts(TWO)),
        { vault: "beta" },
      );
      assertEquals([status, body], [200, {
        accepted: true,
        allowed: hosts(TWO),
        dropped: none,
        shown: approvals(true, TWO),
        policy: { ...beta.plugins.policy.selection().metadata },
      }]);
      assertEquals(git.requests.length, sent);
      assertEquals(await reach(beta), ["1.0.0", TWO]);
      assertEquals(await row(alpha), undefined);
      assertEquals([await offered(f), await offered(f, "beta")], [
        [[null, { kind: "stored", version: "1.0.0", fingerprint }]],
        [["1.0.0", { kind: "current" }]],
      ]);
    },
  ));

Deno.test("plugin source routes: an update shows and names what changes, and accepts exactly the stored version", () =>
  withSources(
    sourceOf({ version: "1.0.0", network: [ONE, TWO] }),
    async (f) => {
      const { alpha } = f;
      const first = await use(f, hosts(ONE, TWO));
      assertEquals(await reach(alpha), ["1.0.0", ONE, TWO]);
      await f.push(sourceOf({ version: "1.1.0", network: [TWO, THREE] }));
      const { commit, plugins: [{ runs, offer }] } = await browse(f);
      assertEquals([runs, offer], ["1.0.0", { kind: "download" }]);
      const reviewed = await review(f, { source: "official", commit, id: ID });
      const address = (host: string) => ({
        scope: hosts(host).network[0],
        kinds: ["network"],
      });
      assertEquals(
        [reviewed.runs, reviewed.enabled, reviewed.accepted, reviewed.expected],
        ["1.0.0", true, first, "1.0.0"],
      );
      assertEquals(reviewed.more as unknown[], [{
        kind: "network",
        scope: hosts(THREE).network[0],
      }]);
      assertEquals(reviewed.connections as unknown[], [
        { ...address(THREE), now: "new" },
        { ...address(TWO), now: "allowed" },
        { ...address(ONE), now: "allowed", after: "blocked-until-asked" },
      ]);
      // An unrelated switch during the download spoils nothing.
      const held = f.git.hold(f.git.requests.length);
      const installing = f.post<Installed>(
        "install",
        installOf(reviewed, hosts(THREE)),
      );
      await bounded(held.reached, "the download");
      const { policy } = alpha.plugins;
      await policy.setEnabled(
        "globnotes-mark",
        false,
        policy.selection().metadata,
      );
      held.release();
      const { status, body } = await installing;
      assertEquals([status, body], [200, {
        version: "1.1.0",
        fingerprint: body.fingerprint,
        state: "committed",
        accepted: true,
        allowed: hosts(THREE),
        dropped: hosts(ONE, TWO),
        shown: approvals(true, THREE),
        policy: { ...policy.selection().metadata },
      }]);
      assertEquals(await reach(alpha), ["1.1.0", THREE]);
    },
  ));

Deno.test("plugin source routes: an update looks at the policy again once when it changed during the accept", () =>
  withSources(sourceOf({ version: "1.0.0" }), async (f) => {
    const { alpha: { plugins } } = f;
    for (
      const [version, conflicts, accepted, code] of [
        ["1.1.0", 1, true, undefined],
        ["1.2.0", 2, false, "plugin_policy_conflict"],
      ] as const
    ) {
      if (conflicts === 1) await use(f);
      await f.push(sourceOf({ version }));
      const { commit } = await browse(f);
      const reviewed = await review(f, { source: "official", commit, id: ID });
      const accept = plugins.accept.bind(plugins);
      let left: number = conflicts;
      plugins.accept = async (...args) => {
        if (left-- > 0) {
          const { metadata } = plugins.policy.selection();
          const on = plugins.policy.selection().policy.disabled
            ?.includes("globnotes-mark");
          await plugins.policy.setEnabled("globnotes-mark", !!on, metadata);
        }
        return await accept(...args);
      };
      const { status, body } = await f.post<Json>(
        "install",
        installOf(reviewed),
      );
      plugins.accept = accept;
      assertEquals([status, body.accepted, body.code], [200, accepted, code]);
    }
    assertEquals(stored(f), [[ID, "1.0.0", "1.1.0", "1.2.0"]]);
  }));

const meanwhile: Record<string, {
  change(f: Sources, fingerprint: string): Promise<unknown>;
  code: string;
}> = {
  "the plugin was turned off": {
    change: ({ alpha }) => setEnabled(alpha, ID, false),
    code: "plugin_turned_off",
  },
  "another version was accepted": {
    change: ({ alpha }) => {
      // As an Admin's accept of a version stored before.
      const file = `${alpha.config.statePath}/plugins.json`;
      const policy = JSON.parse(Deno.readTextFileSync(file));
      policy.accepted[ID].fingerprint = "a".repeat(64);
      Deno.writeTextFileSync(file, JSON.stringify(policy));
      return Promise.resolve();
    },
    code: "plugin_version_changed",
  },
};
for (const [name, { change, code }] of Object.entries(meanwhile)) {
  Deno.test(`plugin source routes: an update is stored, not accepted, when ${name} meanwhile`, () =>
    withSources(sourceOf({ version: "1.0.0" }), async (f) => {
      const fingerprint = await use(f);
      await f.push(sourceOf({ version: "2.0.0" }));
      const { commit } = await browse(f);
      const reviewed = await review(f, { source: "official", commit, id: ID });
      const held = f.git.hold(f.git.requests.length);
      const installing = f.post<Json>("install", installOf(reviewed));
      await bounded(held.reached, "the download");
      await change(f, fingerprint);
      const before = f.alpha.plugins.policy.selection();
      held.release();
      const { status, body } = await installing;
      assertEquals(
        [status, body.version, body.accepted, body.code],
        [200, "2.0.0", false, code],
      );
      assertEquals(f.alpha.plugins.policy.selection(), before);
      assertEquals(stored(f), [[ID, "1.0.0", "2.0.0"]]);
    }));
}

const SHOWN = approvals(false);
/** A valid body of each route. */
const bodies = (commit: string): Record<string, Json> => ({
  browse: { source: "official" },
  review: { source: "official", commit, id: ID },
  install: {
    source: "official",
    commit,
    id: ID,
    expected: null,
    accepted: null,
    allow: none,
    shown: SHOWN,
  },
  accept: {
    id: ID,
    fingerprint: "a".repeat(64),
    revision: 0,
    signature: "",
    allow: none,
    shown: SHOWN,
  },
});

Deno.test("plugin source routes: readers, editors, guests, other types and large bodies are refused before any request", () =>
  withSources(sourceOf({ version: "1.0.0" }), async (f) => {
    const { commit } = await browse(f);
    const sent = f.git.requests.length;
    const send = async (
      route: string,
      headers: Record<string, string>,
      body: string,
    ) => {
      const response = await f.fetch(
        `/_/api/plugin-sources/${route}?vault=alpha`,
        { method: "POST", headers, body },
      );
      await response.body?.cancel();
      return response.status;
    };
    const json = { "content-type": "application/json" };
    const statuses: unknown[] = [];
    for (const [route, value] of Object.entries(bodies(commit))) {
      const body = JSON.stringify(value);
      const seen: unknown[] = [route];
      for (const everybody of ["view", "edit"] as const) {
        level(f, everybody);
        for (const who of [f.nonmember, {}]) {
          seen.push(await send(route, { ...json, ...who }, body));
        }
      }
      for (
        const type of [
          "application/x-www-form-urlencoded",
          "multipart/form-data; boundary=x",
          "text/plain",
          "text/plain; application/json",
        ]
      ) {
        seen.push(await send(route, { "content-type": type, ...f.auth }, body));
      }
      seen.push(
        await send(
          route,
          { ...json, ...f.auth },
          JSON.stringify({ ...value, more: "x".repeat(1024 * 1024) }),
        ),
        await send(route, { ...json, ...f.auth }, "{"),
        await send(
          route,
          { ...json, ...f.auth },
          JSON.stringify({ ...value, more: 1 }),
        ),
      );
      statuses.push(seen);
    }
    assertEquals(
      statuses,
      ["browse", "review", "install", "accept"].map((route) => [
        route,
        ...[403, 403, 403, 403],
        ...[415, 415, 415, 415],
        ...[413, 400, 422],
      ]),
    );
    assertEquals([f.git.requests.length, stored(f)], [sent, []]);
    assertEquals(
      await send(
        "browse",
        { "content-type": "application/json; charset=utf-8", ...f.auth },
        JSON.stringify({ source: "official" }),
      ),
      200,
    );
  }));

Deno.test("plugin source routes: each field of a body is checked", () =>
  withSources(sourceOf({ version: "1.0.0" }), async (f) => {
    const { commit } = await browse(f);
    const sent = f.git.requests.length;
    const all = bodies(commit);
    for (
      const [route, field, value] of [
        ["browse", "source", "../official"],
        ["browse", "source", undefined],
        ["review", "commit", 1],
        ["review", "id", "a/b"],
        ["install", "expected", "1.0"],
        ["install", "accepted", "main"],
        ["install", "allow", { network: true, imports: [] }],
        ["install", "allow", { network: [] }],
        ["install", "allow", { network: ["one.test"], imports: [] }],
        ["install", "shown", none],
        ["install", "allow", hosts(ONE)],
        ["accept", "fingerprint", "1"],
        ["accept", "revision", "0"],
        ["accept", "signature", null],
        ["accept", "shown", { ...SHOWN, allowNetwork: 1 }],
      ] as const
    ) {
      const { status, body } = await f.post(route, {
        ...all[route],
        [field]: value,
      });
      assertEquals([route, field, status], [route, field, 422]);
      assertEquals(typeof body.detail, "string");
    }
    assertEquals([f.git.requests.length, stored(f)], [sent, []]);
  }));

Deno.test("plugin source routes: only the newest commit that was read from HEAD can be reviewed or installed", () =>
  withSources(sourceOf({ version: "1.0.0" }), async (f) => {
    const { commit } = await browse(f);
    const stray = await f.push(
      sourceOf({ version: "6.6.6" }),
      "official",
      "fork",
    );
    const refused = async (commit: string) => {
      const sent = f.git.requests.length;
      for (const route of ["review", "install"]) {
        const { status, body } = await f.post(route, {
          ...bodies(commit)[route],
        });
        assertEquals([status, body.code, body.source, body.file], [
          409,
          "unknown-commit",
          "official",
          null,
        ]);
      }
      assertEquals(f.git.requests.length, sent);
    };
    await refused(stray);
    // An install that waits for its turn while a newer commit is read.
    await f.push(sourceOf({ version: "1.1.0" }));
    const held = f.git.hold(f.git.requests.length);
    const newer = browse(f);
    await bounded(held.reached, "the newer registry");
    const waiting = f.post("install", bodies(commit).install);
    held.release();
    await newer;
    const { status, body } = await waiting;
    assertEquals([status, body.code], [409, "unknown-commit"]);
    await refused(commit);
    assertEquals(stored(f), []);
  }));

Deno.test("plugin source routes: access removed during the download stores nothing; removed after storing, the result is delivered", () =>
  withSources(sourceOf({ version: "1.0.0" }), async (f) => {
    const first = await use(f);
    await f.push(sourceOf({ version: "2.0.0" }));
    const { commit } = await browse(f);
    const reviewed = await review(f, { source: "official", commit, id: ID });
    const held = f.git.hold(f.git.requests.length);
    const installing = f.post("install", installOf(reviewed));
    await bounded(held.reached, "the download");
    level(f, "edit", false);
    held.release();
    const refused = await installing;
    assertEquals([refused.status, refused.body.code], [
      409,
      "operation_conflict",
    ]);
    assertEquals(stored(f), [[ID, "1.0.0"]]);

    level(f, "edit");
    // The vault hears of the stored version; then its Admin leaves.
    const release = f.alpha.lifecycle.subscribeInvalidation(() => {
      if (stored(f)[0].length === 3) {
        release();
        level(f, "edit", false);
      }
    });
    const { status, body } = await f.post<Json>("install", installOf(reviewed));
    assertEquals(
      [status, body.version, body.state, body.accepted, body.code],
      [200, "2.0.0", "committed", false, "operation_conflict"],
    );
    assertEquals(
      f.alpha.plugins.policy.selection().policy.accepted?.[ID].fingerprint,
      first,
    );
  }));

Deno.test("plugin source routes: an install whose review is out of date is refused before the download", () =>
  withSources(sourceOf({ version: "1.0.0" }), async (f) => {
    const { commit } = await browse(f);
    const reviewed = await review(f, { source: "official", commit, id: ID });
    await store(f, "beta");
    const sent = f.git.requests.length;
    const { status, body } = await f.post("install", installOf(reviewed));
    assertEquals([status, body.code], [409, "plugin_version_changed"]);
    assertEquals([f.git.requests.length, stored(f)], [sent, [[ID, "1.0.0"]]]);
  }));

Deno.test("plugin source routes: of two installs of one version, the later one is refused and stores nothing", () =>
  withSources(sourceOf({ version: "1.0.0" }), async (f) => {
    const { commit } = await browse(f);
    const reviewed = await review(f, { source: "official", commit, id: ID });
    const held = f.git.hold(f.git.requests.length);
    const first = f.post("install", installOf(reviewed));
    await bounded(held.reached, "the first download");
    const sent = f.git.requests.length;
    // A step asked for directly waits from here on, and so does a later one.
    const between = f.beta.pluginSources.browse(
      "official",
      new AbortController().signal,
    );
    const second = f.post("install", installOf(reviewed), { vault: "beta" });
    await f.post("accept", bodies(commit).accept);
    assertEquals(f.git.requests.length, sent);
    held.release();
    await between;
    const outcomes = (await Promise.all([first, second])).map((
      { status, body },
    ) => [status, body.code]);
    assertEquals(outcomes, [[200, undefined], [409, "plugin_version_changed"]]);
    assertEquals(stored(f), [[ID, "1.0.0"]]);
  }));

Deno.test("plugin source routes: a closed page cancels its download and frees the turn", () =>
  withSources(sourceOf({ version: "1.0.0" }), async (f) => {
    const { commit } = await browse(f);
    const held = f.git.hold(f.git.requests.length);
    const page = new AbortController();
    const installing = f.post("install", bodies(commit).install, {
      signal: page.signal,
    });
    await bounded(held.reached, "the download");
    page.abort(new Error("page closed"));
    assertEquals(await bounded(installing, "the cancelled install"), {
      status: 500,
      body: "" as unknown as Json,
    });
    // The next step does not wait for the silent source.
    assertEquals((await bounded(browse(f), "the next step")).commit, commit);
    assertEquals(stored(f), []);
  }));

Deno.test("plugin source routes: closing a vault cancels its download, and does not wait for another vault's", () =>
  withSources(sourceOf({ version: "1.0.0" }), async (f) => {
    const { commit } = await browse(f);
    const held = f.git.hold(f.git.requests.length);
    const other = f.post<Installed>("install", bodies(commit).install, {
      vault: "beta",
    });
    await bounded(held.reached, "the other vault's download");
    // Asked directly, this one waits for its turn from here on.
    const waiting = assertRejects(
      () =>
        f.alpha.pluginSources.browse("official", new AbortController().signal),
      PluginContractError,
      "The vault was closed.",
    );
    await bounded(
      Promise.all([f.services.closeVault(f.vaultIds.alpha), waiting]),
      "closed vault with a waiting step",
    );
    held.release();
    assertEquals([(await other).status, stored(f)], [200, [[ID, "1.0.0"]]]);

    await f.push(sourceOf({ version: "2.0.0" }));
    const { commit: next } = await browse(f, "beta");
    const reviewed = await review(
      f,
      { source: "official", commit: next, id: ID },
      "beta",
    );
    const silent = f.git.hold(f.git.requests.length);
    const running = f.post("install", installOf(reviewed), { vault: "beta" });
    await bounded(silent.reached, "the running download");
    await bounded(
      Promise.all([f.services.closeVault(f.vaultIds.beta), running]),
      "closed vault with a running download",
    );
    assertEquals((await running).status, 500);
    assertEquals(stored(f), [[ID, "1.0.0"]]);
  }));

Deno.test("plugin source routes: a stale review never overwrites another Admin's decision", () =>
  withSources(sourceOf({ version: "1.0.0", network: [ONE] }), async (f) => {
    const { fingerprint } = await store(f);
    const first = await review(f, { id: ID, fingerprint });
    await f.post("accept", acceptOf(first, hosts(ONE)));
    await reach(f.alpha);
    // The first Admin confirms the same review with nothing ticked.
    const stale = await f.post("accept", acceptOf(first));
    assertEquals([stale.status, stale.body.code], [
      409,
      "plugin_policy_conflict",
    ]);
    const second = await review(f, { id: ID, fingerprint });
    assertEquals(second.connections as unknown[], [{
      scope: hosts(ONE).network[0],
      kinds: ["network"],
      now: "allowed",
    }]);
    const refused = await f.post("accept", acceptOf(second));
    assertEquals([refused.status, refused.body.allowed], [200, none]);
    // Reviewed while it was allowed, confirmed after it was blocked.
    const { metadata } = f.alpha.plugins.policy.selection();
    const conflict = await f.post("accept", acceptOf(second, hosts(ONE)));
    assertEquals(conflict, {
      status: 409,
      body: {
        accepted: true,
        allowed: none,
        dropped: none,
        shown: approvals(true),
        code: "plugin_connections_changed",
        detail: "The plugin's connections were changed meanwhile.",
        policy: { ...metadata },
      },
    });
    assertEquals(await reach(f.alpha), ["1.0.0"]);
  }));

/** What another Admin does on the permissions page. */
async function approve(
  { pluginNetwork }: VaultServices,
  ...names: string[]
): Promise<void> {
  const { revision, signature, requestSourceKey, requestSourceRevision } =
    await pluginNetwork.view(ID);
  const { network, imports } = hosts(...names);
  await pluginNetwork.controls(ID, {
    revision,
    signature,
    requestSourceKey,
    requestSourceRevision,
    allowNetwork: true,
    approvedNetwork: network,
    approvedImports: imports,
  });
}

for (const when of ["before", "while"] as const) {
  Deno.test(`plugin source routes: an address blocked ${when} an update is accepted is not allowed again by its older review`, () =>
    withSources(
      sourceOf({ version: "1.0.0", network: [ONE, TWO] }),
      async (f) => {
        const { alpha, beta } = f;
        const first = await use(f, hosts(ONE));
        await reach(alpha);
        await f.push(sourceOf({ version: "2.0.0", network: [ONE, TWO] }));
        const { fingerprint } = await store(f, "beta");
        const reviewed = await review(f, { id: ID, fingerprint });
        const { policy } = alpha.plugins;
        if (when === "before") await approve(alpha);
        else {
          // Right before the accept is written, after it was admitted.
          const accept = policy.accept.bind(policy);
          policy.accept = async (...args) => {
            policy.accept = accept;
            await approve(alpha);
            return await accept(...args);
          };
        }
        const before = policy.selection().metadata;
        const reply = await f.post(
          "accept",
          acceptOf(reviewed, hosts(ONE, TWO)),
        );
        assertEquals(reply, {
          status: 409,
          body: {
            accepted: false,
            allowed: none,
            dropped: when === "before" ? none : hosts(ONE),
            shown: approvals(true),
            code: "plugin_connections_changed",
            detail: "The plugin's connections were changed meanwhile.",
            policy: { ...before },
          },
        });
        assertEquals(
          policy.selection().policy.accepted?.[ID].fingerprint,
          first,
        );
        assertEquals(await reach(alpha), ["1.0.0"]);
        assertEquals(await row(beta), undefined);
      },
    ));
}

/** Version 1.0.0 runs in alpha and may reach ONE; 2.0.0 is at the source and
 * asks for the same. `updates` counts alpha's version changes. */
function withAutomaticUpdates(
  on: boolean,
  run: (
    f: Sources & { first: string; updates: string[]; turnOn(): Promise<void> },
  ) => Promise<void>,
): Promise<void> {
  const network = [ONE, TWO];
  return withSources(sourceOf({ version: "1.0.0", network }), async (f) => {
    const first = await use(f, hosts(ONE));
    assertEquals(await reach(f.alpha), ["1.0.0", ONE]);
    const { plugins } = f.alpha, { policy } = plugins;
    const updates: string[] = [];
    const accept = policy.accept.bind(policy);
    policy.accept = async (...args) => {
      const written = await accept(...args);
      updates.push(args[1].fingerprint);
      return written;
    };
    const turnOn = async () => {
      await policy.setAutoUpdate(true, policy.selection().metadata);
    };
    if (on) await turnOn();
    await f.push(sourceOf({ version: "2.0.0", network }));
    await run({ ...f, first, updates, turnOn });
    // Every look for updates has ended by now.
    await plugins.changeVersion(() => Promise.resolve());
    assertEquals([updates.length, await reach(f.alpha)], [1, ["2.0.0", TWO]]);
    assertEquals(
      (await f.alpha.pluginNetwork.view(ID)).approvedNetwork,
      hosts(TWO).network,
    );
  });
}

Deno.test("plugin source routes: an automatic update that waits for an Admin's update brings back no connection", () =>
  withAutomaticUpdates(true, async (f) => {
    const { commit } = await browse(f);
    const reviewed = await review(f, { source: "official", commit, id: ID });
    const { status, body } = await f.post<Json>(
      "install",
      installOf(reviewed, hosts(TWO)),
    );
    assertEquals(
      [status, body.accepted, body.allowed, body.dropped],
      [200, true, hosts(TWO), hosts(ONE)],
    );
  }));

Deno.test("plugin source routes: after an automatic update an Admin's older review is refused, and a new one decides on the connections", () =>
  withAutomaticUpdates(true, async (f) => {
    const { alpha } = f;
    const { commit } = await browse(f);
    const reviewed = await review(f, { source: "official", commit, id: ID });
    const { fingerprint } = await store(f, "beta");
    await waitUntil(
      () => f.updates.length ? done() : pending(f.updates),
      { label: "the automatic update" },
    );
    assertEquals(await reach(alpha), ["2.0.0", ONE]);
    const before = alpha.plugins.policy.selection();
    const stale = await f.post("install", installOf(reviewed, hosts(TWO)));
    assertEquals([stale.status, stale.body.code], [
      409,
      "plugin_version_changed",
    ]);
    const older = { ...reviewed, fingerprint };
    const refused = await f.post("accept", acceptOf(older, hosts(TWO)));
    assertEquals(
      [refused.status, refused.body.code, refused.body.allowed],
      [409, "plugin_policy_conflict", hosts(ONE)],
    );
    const again = await review(f, { id: ID, fingerprint });
    assertEquals([again.runs, again.more, again.shown], [
      "2.0.0",
      [],
      approvals(true, ONE),
    ]);
    const { status, body } = await f.post<Json>(
      "accept",
      acceptOf(again, hosts(TWO)),
    );
    assertEquals([status, body.allowed, body.dropped], [
      200,
      hosts(TWO),
      hosts(ONE),
    ]);
    assertEquals(alpha.plugins.policy.selection(), before);
  }));

Deno.test("plugin source routes: an automatic update that comes after an Admin's finds nothing to do", () =>
  withAutomaticUpdates(false, async (f) => {
    const { fingerprint } = await store(f, "beta");
    const reviewed = await review(f, { id: ID, fingerprint });
    assertEquals(reviewed.accepted, f.first);
    const { status } = await f.post("accept", acceptOf(reviewed, hosts(TWO)));
    assertEquals(status, 200);
    await f.turnOn();
  }));

Deno.test("plugin source routes: an install that waits to be stored is refused once a newer commit was read", () =>
  withSources(sourceOf({ version: "1.0.0" }), async (f) => {
    const { commit } = await browse(f);
    const entered = fixtureGate(f.scope), release = fixtureGate(f.scope);
    const change = f.alpha.plugins.changeVersion(async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    const held = f.git.hold(f.git.requests.length);
    const installing = f.post("install", bodies(commit).install);
    await bounded(held.reached, "the download");
    // The browse has its turn at the source once the download has ended.
    await f.push(sourceOf({ version: "1.1.0" }));
    const newer = browse(f, "beta");
    held.release();
    await newer;
    release.resolve();
    await change;
    const { status, body } = await installing;
    assertEquals([status, body.code], [409, "unknown-commit"]);
    assertEquals(stored(f), []);
  }));

Deno.test("plugin source routes: when approving fails after the accept, the reply says so and the plugin runs blocked", () =>
  withSources(sourceOf({ version: "1.0.0", network: [ONE] }), async (f) => {
    const { fingerprint } = await store(f);
    const reviewed = await review(f, { id: ID, fingerprint });
    const { network } = f.alpha.plugins;
    const controls = network.controls.bind(network);
    network.controls = () =>
      Promise.reject(new Deno.errors.PermissionDenied("/private/path"));
    const { status, body } = await f.post(
      "accept",
      acceptOf(reviewed, hosts(ONE)),
    );
    network.controls = controls;
    assertEquals([status, body], [200, {
      accepted: true,
      allowed: none,
      dropped: none,
      shown: approvals(false),
      code: "permission_update_failed",
      detail: "The plugin's connections could not be saved.",
      policy: { ...f.alpha.plugins.policy.selection().metadata },
    }]);
    assertEquals(await reach(f.alpha), ["1.0.0"]);
  }));

Deno.test("plugin source routes: what a browse offers depends on this server and this vault", () =>
  withSources(sourceOf({ version: "1.0.0" }), async (f) => {
    const only = (kind: string) => [[null, { kind: "none", reason: kind }]];
    await f.push(
      sourceOf({ version: "1.0.0", listed: { minAppVersion: "999.0.0" } }),
    );
    assertEquals(await offered(f), only("needs-newer-app"));
    await f.push(sourceOf({ id: "globnotes-mark", version: "9.0.0" }));
    const [[builtIn, offer]] = await offered(f);
    assert(builtIn);
    assertEquals(offer, { kind: "none", reason: "built-in" });
    await f.push(sourceOf({ version: "1.0.0" }));
    const dir = installPlugin(f.instancePath, ID, { version: "0.1.0" }, {
      "client.js": "export {};",
    });
    assertEquals(await offered(f), [["0.1.0", {
      kind: "none",
      reason: "operator-folder",
    }]]);
    Deno.removeSync(dir, { recursive: true });
    await store(f);
    assertEquals(
      (await browse(f, "alpha", "lab")).plugins.map(({ offer }) => offer),
      [{ kind: "none", reason: "other-source" }],
    );
    // A source that goes back to an older number offers the stored one.
    await f.push(sourceOf({ version: "0.9.0" }));
    const [[, { kind, version }]] = await offered(f) as [[null, Json]];
    assertEquals([kind, version], ["stored", "1.0.0"]);
  }, { lab: sourceOf({ version: "5.0.0" }) }));

Deno.test("plugin source routes: each failure has its own code and says what is wrong", () =>
  withSources(sourceOf({ version: "1.0.0" }), async (f) => {
    const browsed = async (files: Files) => {
      await f.push(files);
      return (await browse(f)).commit;
    };
    const failure = async (route: string, body: Json) => {
      const reply = await f.post(route, body);
      const { code, source, file, detail } = reply.body;
      assertEquals(typeof detail === "string" && detail.length > 10, true);
      return [reply.status, code, source, file];
    };
    for (
      const [source, expected] of [
        ["gone", [424, "unreachable", "gone", null]],
        ["other", [409, "not-allowed", "other", null]],
        ["unaddressed", [409, "no-address", "unaddressed", null]],
        ["broken", [422, "invalid", "broken", "registry.json"]],
      ] as const
    ) assertEquals(await failure("browse", { source }), [...expected]);

    for (
      const [files, expected] of [
        [
          sourceOf({ version: "1.0.0", manifest: { version: "1.0.1" } }),
          [422, "invalid", "official", `${ID}/manifest.json`],
        ],
        [
          sourceOf({ version: "1.0.0", listed: { minAppVersion: "999.0.0" } }),
          [409, "needs-newer-app", "official", null],
        ],
        [
          sourceOf({
            version: "1.0.0",
            files: { [`${ID}/passwd`]: { link: "/etc/passwd" } },
          }),
          [422, "refused", "official", ID],
        ],
      ] as const
    ) {
      const commit = await browsed(files);
      for (const route of ["review", "install"]) {
        assertEquals(await failure(route, bodies(commit)[route]), [
          ...expected,
        ]);
      }
    }
    assertEquals(stored(f), []);

    const commit = await browsed(sourceOf({ version: "1.0.0" }));
    const record = `${Deno.realPathSync(f.instancePath)}/plugin-versions.json`;
    const unconfirmed = await observeDurability(async (_events, failSync) => {
      failSync(record, "file");
      return await f.post<Installed>("install", bodies(commit).install);
    });
    assertEquals(
      [unconfirmed.status, unconfirmed.body.state, unconfirmed.body.accepted],
      [200, "recovery-required", false],
    );
    const sent = f.git.requests.length;
    for (const route of ["review", "install", "accept"]) {
      assertEquals(await failure(route, bodies(commit)[route]), [
        503,
        "recovery-required",
        undefined,
        undefined,
      ]);
    }
    assertEquals(f.git.requests.length, sent);
  }, { broken: { "registry.json": "{" } }));
