// SPDX-License-Identifier: LGPL-3.0-only
/** "Update plugins automatically" in one vault: the setting, and what the vault
 * takes by itself. */
import { assertEquals, assertRejects } from "@std/assert";
import type { Access } from "../server/plugins/access.ts";
import { PluginPolicyStore } from "../server/plugins/data.ts";
import type { PluginPackage } from "../server/plugins/source_versions.ts";
import type { VaultServices } from "../server/vaults/services.ts";
import {
  approvals,
  command,
  connected,
  hosts,
  ID,
  ONE,
  reach,
  THREE,
  TWO,
} from "./helpers/connected_plugin.ts";
import { driverDeclaration, minimalDriver } from "./helpers/driver_fixture.ts";
import { fixtureGate } from "./helpers/fixture_coordination.ts";
import { withPluginFixture } from "./helpers/plugin_fixture.ts";
import { pluginPackage } from "./helpers/plugin_package.ts";
import {
  installPlugin,
  setEnabled,
  type StartVaults,
  until,
  withServerStarts,
  withStartVaults,
} from "./helpers/plugin_start.ts";
import { vaultRoutingFixture } from "./helpers/vault_routing.ts";
import { bounded } from "./helpers/worker_liveness.ts";

Deno.test("automatic updates: the policy route changes exactly one switch, and refuses a pinned one", () =>
  vaultRoutingFixture(async (f) => {
    const put = async (vault: "alpha" | "beta", change: unknown) => {
      const { policy } = f.services.activeBundle(f.vaultIds[vault])!.plugins;
      const before = policy.selection();
      const { revision, signature } = before.metadata;
      const response = await f.fetch(
        `/_/api/plugin-host/policy?vault=${vault}`,
        {
          method: "PUT",
          headers: { ...f.auth, "content-type": "application/json" },
          body: JSON.stringify({ ...change as object, revision, signature }),
        },
      );
      const body = await response.json();
      const after = policy.selection();
      if (response.ok) assertEquals(body, { policy: { ...after.metadata } });
      else assertEquals(after, before);
      return [response.status, body.code, after.policy.autoUpdate];
    };
    assertEquals(await put("alpha", { autoUpdate: true }), [
      200,
      undefined,
      true,
    ]);
    for (
      const change of [
        {},
        { autoEnable: true, autoUpdate: false },
        { autoEnable: null, autoUpdate: false },
        { autoUpdate: "false" },
        { autoUpdate: null },
        { autoEnable: 1 },
      ]
    ) assertEquals((await put("alpha", change))[0], 422);
    assertEquals(await put("alpha", { autoEnable: false }), [
      200,
      undefined,
      true,
    ]);
    const { services, vaultIds: { beta } } = f;
    const { statePath } = services.activeBundle(beta)!.config;
    await services.closeVault(beta);
    Deno.writeTextFileSync(
      `${statePath}/config.toml`,
      "[plugins]\nautoupdate = false\n",
    );
    await services.open(beta);
    await services.activate(beta);
    assertEquals(await put("beta", { autoUpdate: true }), [
      409,
      "policy_pinned",
      undefined,
    ]);
  }));

const downgrade = (name: string) =>
  Deno.readTextFileSync(new URL(`fixtures/downgrade/${name}`, import.meta.url));

/** `auto-update-after-v3.1.3.json` is what the policy store of the released
 * v3.1.3 left of `auto-update-written.json`, after it turned globnotes-mark off
 * and then the automatic switch. */
Deno.test("automatic updates: the choice survives a downgrade to v3.1.3 and back", () =>
  withPluginFixture(async ({ statePath }) => {
    const store = new PluginPolicyStore(statePath, {
      commit: (effect) => effect(),
      plugins: {
        current: () => undefined,
        all: () => [],
        stored: () => false,
      },
      committed() {},
    });
    const file = `${statePath}/plugins.json`;
    await store.setAutoUpdate(true, store.selection().metadata);
    assertEquals(
      await Deno.readTextFile(file),
      downgrade("auto-update-written.json"),
    );
    await Deno.writeTextFile(file, downgrade("auto-update-after-v3.1.3.json"));
    const { policy, metadata } = store.selection();
    assertEquals(
      [
        policy.disabled,
        policy.revision,
        metadata.effectiveAutoUpdate,
        metadata.autoUpdateSource,
      ],
      [["globnotes-mark"], 3, true, "vault"],
    );
  }));

const policyFile = ({ config }: VaultServices) =>
  Deno.readTextFileSync(`${config.statePath}/plugins.json`);
const approvalFile = (root: string) =>
  `${root}/alpha/.globnotes/plugin-network/${ID}.json`;
const acceptedBy = ({ plugins }: VaultServices, id = ID) =>
  plugins.policy.selection().policy.accepted?.[id]?.fingerprint;
/** An Admin's switch. */
const automatic = ({ plugins: { policy } }: VaultServices, on = true) =>
  policy.setAutoUpdate(on, policy.selection().metadata, () => {});
/** Every version change this vault had queued has ended. */
const settled = ({ plugins }: VaultServices) =>
  plugins.changeVersion(() => Promise.resolve());
const takes = (bundle: VaultServices, fingerprint: string, id = ID) =>
  until(() => acceptedBy(bundle, id) === fingerprint, `${id} updated`);
const reviewOf = async ({ plugins }: VaultServices, id = ID) =>
  (await plugins.catalog()).plugins.find((row) => row.id === id)?.source
    ?.review ?? null;
const warnings = ({ starts }: StartVaults) =>
  starts.lines.filter((line) => line.includes("was not updated automatically"));

/** Version 1.0.0 runs in both vaults, and may reach ONE. */
async function running(f: StartVaults, network = [ONE, TWO]) {
  await f.activate();
  const { fingerprint } = await f.publish(
    f.bundles[0],
    connected("1.0.0", network),
  );
  for (const bundle of f.bundles) {
    await f.accept(bundle, ID, fingerprint);
    await f.approve(bundle, ID, ONE);
    assertEquals(await reach(bundle), [ONE]);
  }
  return fingerprint;
}

Deno.test("automatic updates: a vault takes what another vault stored, with its approvals; a vault without the setting never changes", () =>
  withStartVaults(["alpha", "beta"], async (f) => {
    const [alpha, beta] = f.bundles;
    const first = await running(f);
    await automatic(alpha);
    const files = policyFile(beta);
    const { revision } = alpha.plugins.policy.selection().metadata;
    let before = first, expected = "1.0.0";
    // The same addresses, then fewer.
    for (
      const [version, network] of [
        ["2.0.0", [ONE, TWO]],
        ["3.0.0", [ONE]],
      ] as const
    ) {
      const { fingerprint } = await f.publish(
        beta,
        connected(version, [...network]),
        expected,
      );
      await takes(alpha, fingerprint);
      // ONE needs no new approval; TWO was left blocked and stays blocked.
      assertEquals(await reach(alpha), [ONE]);
      const view = await alpha.pluginNetwork.view(ID);
      assertEquals(
        [view.source.codeFingerprint, view.approvedNetwork],
        [fingerprint, hosts(ONE).network],
      );
      assertEquals(
        alpha.plugins.policy.selection().policy.accepted?.[ID].approvalFrom
          ?.fingerprint,
        before,
      );
      [before, expected] = [fingerprint, version];
    }
    const wanted = await f.publish(
      beta,
      connected("4.0.0", [ONE, THREE]),
      "3.0.0",
    );
    await settled(alpha);
    assertEquals(
      [
        acceptedBy(alpha),
        await reach(alpha),
        alpha.plugins.policy.selection().metadata.revision,
        await reviewOf(alpha),
      ],
      [before, [ONE], revision + 2, {
        version: "4.0.0",
        fingerprint: wanted.fingerprint,
      }],
    );
    assertEquals([policyFile(beta), await reach(beta)], [files, [ONE]]);
    assertEquals(warnings(f), []);
  }));

Deno.test("automatic updates: a stored version is taken when the setting is turned on later", () =>
  withStartVaults(["alpha", "beta"], async (f) => {
    const [alpha, beta] = f.bundles;
    const first = await running(f);
    const second = await f.publish(beta, connected("2.0.0", [ONE]), "1.0.0");
    await settled(alpha);
    assertEquals(acceptedBy(alpha), first);
    await automatic(alpha);
    await takes(alpha, second.fingerprint);
    assertEquals(await reach(alpha), [ONE]);
    assertEquals(acceptedBy(beta), first);
  }));

Deno.test("automatic updates: a stored version is taken when the vault opens, also by the operator's pin", () => {
  let second = "";
  return withServerStarts(["alpha", "beta"], [async (f) => {
    await running(f);
    await f.services.closeVault(f.ids[0]);
    ({ fingerprint: second } = await f.publish(
      f.bundles[1],
      connected("2.0.0", [ONE]),
      "1.0.0",
    ));
  }, {
    env: (root) => ({
      GLOBNOTES_ALPHA_PATH: `${root}/alpha`,
      GLOBNOTES_ALPHA_PLUGINS_AUTOUPDATE: "true",
    }),
    async run(f) {
      const [alpha, beta] = f.bundles;
      await f.activate();
      await takes(alpha, second);
      assertEquals(await reach(alpha), [ONE]);
      assertEquals(acceptedBy(beta) === second, false);
    },
  }]);
});

const grant = { settings: { page: "main", key: "to" } };
const settings = [{
  id: "main",
  label: "Main",
  renderer: { kind: "declarative-v1", version: 1 },
  fields: [
    { key: "to", label: "To", type: "folder", default: "Images" },
  ],
}];
const caps = (capabilities: Record<string, unknown>) => ({
  manifest: {
    settings,
    capabilities: { network: false, read: ["notes"], ...capabilities },
  },
});
interface Part {
  manifest?: Record<string, unknown>;
  files?: Record<string, string>;
}
const files = (
  list: "read" | "write",
  grant: Extract<Access, { kind: "files" }>["grant"],
  mediated = false,
): Access => ({ kind: "files", list, mediated, grant });
const scope = hosts(ONE).network[0];
/** What the second version has besides the first one's, which has a service. */
const more: Record<string, Part & { access: Access }> = {
  "more-network": {
    ...caps({ network: [ONE], imports: false }),
    access: { kind: "network", scope },
  },
  "more-imports": {
    ...caps({ imports: [ONE] }),
    access: { kind: "imports", scope },
  },
  "more-read": {
    ...caps({ read: ["notes", "other"] }),
    access: files("read", "other"),
  },
  "more-write": {
    ...caps({ write: ["notes"] }),
    access: files("write", "notes"),
  },
  "more-mediated-read": {
    ...caps({ filesystem: { read: ["other"] } }),
    access: files("read", "other", true),
  },
  "more-mediated-write": {
    ...caps({ filesystem: { write: [grant] } }),
    access: files("write", grant, true),
  },
  "more-blocking": {
    manifest: { ...caps({}).manifest, hooks: ["pre-delete"] },
    access: { kind: "hook", hook: "pre-delete" },
  },
  "more-hearing": {
    manifest: { ...caps({}).manifest, hooks: ["on-save"] },
    access: { kind: "hook", hook: "on-save" },
  },
  "more-editor": {
    files: { "client.js": "export {};" },
    access: { kind: "browser-code", part: "editor" },
  },
  "more-app": {
    manifest: {
      ...caps({}).manifest,
      runtime: { server: "service.js", client: "app.js" },
    },
    files: { "app.js": "export {};" },
    access: { kind: "browser-code", part: "app" },
  },
  "more-styles": {
    files: { "styles.css": "" },
    access: { kind: "browser-code", part: "styles" },
  },
  "more-rendering": {
    files: { "main.js": "export const getSelectors = () => [];" },
    access: { kind: "server-code", part: "rendering" },
  },
  "more-endpoints": {
    files: { "endpoints/get.js": "export default () => ({ status: 200 });" },
    access: { kind: "server-code", part: "endpoints" },
  },
  "more-sync": {
    manifest: {
      ...caps({}).manifest,
      driver: { ...driverDeclaration, secrets: [] },
    },
    files: { "driver.js": minimalDriver },
    access: { kind: "sync" },
  },
  "more-versions": {
    manifest: { ...caps({}).manifest, versioning: { extensions: [".md"] } },
    access: { kind: "keeps-versions", extensions: [".md"] },
  },
};
/** Exactly these files; `pluginPackage` adds editor code otherwise. */
function versionOf(
  id: string,
  version: string,
  { manifest, files }: Part = {},
) {
  const made = pluginPackage(id, version, {
    manifest: {
      runtime: { server: "service.js" },
      ...caps({}).manifest,
      ...manifest,
    },
    files: { "service.js": "export function activate() {}", ...files },
  });
  return {
    ...made,
    files: made.files.filter(({ path }) =>
      path !== "client.js" || files?.["client.js"]
    ),
  } satisfies PluginPackage;
}

Deno.test("automatic updates: each kind of new access alone leaves the version for a review that names it", () => {
  const SAME = "nothing-more";
  const ids = [...Object.keys(more), SAME];
  const first: Record<string, { fingerprint: string; guards: [] }> = {};
  return withServerStarts(["alpha", "beta"], [async (f) => {
    await f.activate();
    for (const id of ids) {
      const { fingerprint } = await f.publish(
        f.bundles[0],
        versionOf(id, "1.0.0"),
      );
      first[id] = { fingerprint, guards: [] };
    }
  }, {
    before: (root) =>
      Deno.writeTextFileSync(
        `${root}/alpha/.globnotes/plugins.json`,
        JSON.stringify({ accepted: first, autoUpdate: true }),
      ),
    async run(f) {
      const [alpha, beta] = f.bundles;
      await f.activate();
      const stored: Record<string, string> = {};
      for (const id of ids) {
        const next = versionOf(id, "2.0.0", more[id]);
        stored[id] = (await f.publish(beta, next, "1.0.0")).fingerprint;
      }
      await takes(alpha, stored[SAME], SAME);
      await settled(alpha);
      for (const [id, { access }] of Object.entries(more)) {
        const review = await alpha.pluginSources.reviewStored({
          id,
          fingerprint: stored[id],
        });
        assertEquals(
          [id, acceptedBy(alpha, id), await reviewOf(alpha, id), review.more],
          [
            id,
            first[id].fingerprint,
            { version: "2.0.0", fingerprint: stored[id] },
            [access],
          ],
        );
      }
      assertEquals(warnings(f), []);
    },
  }]);
});

Deno.test("automatic updates: a plugin that is off, hidden by a folder, missing or damaged is never taken", () => {
  const ids = ["off", "hidden", "missing", "damaged", "intact"];
  const first: Record<string, { fingerprint: string; guards: [] }> = {};
  return withServerStarts(["alpha", "beta"], [async (f) => {
    await f.activate();
    for (const id of ids) {
      const { fingerprint } = await f.publish(
        f.bundles[0],
        versionOf(id, "1.0.0"),
      );
      first[id] = { fingerprint, guards: [] };
    }
    // Nothing can be stored for an ID once it has a folder.
    await f.publish(f.bundles[1], versionOf("hidden", "2.0.0"), "1.0.0");
    for (const { id, versions: [{ folder }] } of stored(f)) {
      const dir = `${f.instancePath}/.plugin-versions/${folder}/${id}`;
      if (id === "missing") Deno.removeSync(dir, { recursive: true });
      if (id === "damaged") Deno.writeTextFileSync(`${dir}/more.js`, "");
    }
  }, {
    before(root) {
      Deno.writeTextFileSync(
        `${root}/alpha/.globnotes/plugins.json`,
        JSON.stringify({
          accepted: first,
          disabled: ["off"],
          autoUpdate: true,
        }),
      );
      installPlugin(`${root}/.globnotes`, "hidden", {}, {
        "client.js": "export {};",
      });
    },
    async run(f) {
      const [alpha, beta] = f.bundles;
      await f.activate();
      const second: Record<string, string> = {
        hidden: stored(f).find(({ id }) => id === "hidden")!.versions[1]
          .fingerprint,
      };
      for (const id of ids.filter((id) => id !== "hidden")) {
        const next = versionOf(id, "2.0.0");
        second[id] = (await f.publish(beta, next, "1.0.0")).fingerprint;
      }
      await takes(alpha, second.intact, "intact");
      await settled(alpha);
      for (const id of ids.slice(0, -1)) {
        assertEquals([id, acceptedBy(alpha, id)], [id, first[id].fingerprint]);
      }
      // What kept two of them from it can end.
      await setEnabled(alpha, "off", true);
      await takes(alpha, second.off, "off");
      Deno.removeSync(`${f.instancePath}/plugins/hidden`, { recursive: true });
      beta.plugins.installed.current("hidden");
      await takes(alpha, second.hidden, "hidden");
      await settled(alpha);
      for (const id of ["missing", "damaged"]) {
        assertEquals([id, acceptedBy(alpha, id)], [id, first[id].fingerprint]);
      }
      assertEquals(warnings(f), []);
    },
  }]);
});
const stored = ({ services }: StartVaults) =>
  services.sourceVersions.snapshot();

Deno.test("automatic updates: nothing is taken from a source that is not allowed any more", () => {
  let first = "";
  return withServerStarts(["alpha"], [async (f) => {
    first = await running(f);
    await f.publish(f.bundles[0], connected("2.0.0", [ONE]), "1.0.0");
  }, {
    env: () => ({ GLOBNOTES__PLUGINS_ALLOWEDSOURCES: "lab" }),
    async run(f) {
      const [alpha] = f.bundles;
      await f.activate();
      await automatic(alpha);
      await settled(alpha);
      assertEquals([acceptedBy(alpha), await reach(alpha)], [first, [ONE]]);
      await setEnabled(alpha, ID, false);
      await setEnabled(alpha, ID, true);
      assertEquals([acceptedBy(alpha), await reach(alpha)], [first, [ONE]]);
      assertEquals(warnings(f), []);
    },
  }]);
});

/** Another Admin's decision, right before the automatic accept is written. */
const decisions: Record<string, {
  change(f: StartVaults): Promise<unknown>;
  code: string;
  /** What the vault reaches in the end, and with which version. */
  taken: boolean;
  reaches: string[];
}> = {
  "an approval is withdrawn": {
    async change({ bundles: [alpha] }) {
      const { pluginNetwork } = alpha;
      const view = await pluginNetwork.view(ID);
      await pluginNetwork.controls(ID, {
        revision: view.revision,
        signature: view.signature,
        requestSourceKey: view.requestSourceKey,
        requestSourceRevision: view.requestSourceRevision,
        allowNetwork: true,
        approvedNetwork: [],
        approvedImports: [],
      });
      assertEquals(await reach(alpha), []);
    },
    code: "plugin_update_changed",
    // The vault looks again, and takes the version without that approval.
    taken: true,
    reaches: [],
  },
  "the setting is turned off": {
    change: ({ bundles: [alpha] }) => automatic(alpha, false),
    code: "plugin_policy_conflict",
    taken: false,
    reaches: [ONE],
  },
};
for (const [name, decision] of Object.entries(decisions)) {
  Deno.test(`automatic updates: when ${name} while the accept waits, nothing is written`, () =>
    withStartVaults(["alpha"], async (f) => {
      const [alpha] = f.bundles;
      const first = await running(f);
      await automatic(alpha);
      const { policy } = alpha.plugins;
      const accept = policy.accept.bind(policy);
      const seen: unknown[] = [];
      policy.accept = async (...args) => {
        policy.accept = accept;
        await decision.change(f);
        const before = policyFile(alpha);
        const error = await assertRejects(() => accept(...args));
        seen.push([
          Reflect.get(error as object, "code"),
          policyFile(alpha) === before,
        ]);
        throw error;
      };
      const second = await f.publish(
        alpha,
        connected("2.0.0", [ONE]),
        "1.0.0",
      );
      await until(() => seen.length > 0, "the refused accept");
      if (decision.taken) await takes(alpha, second.fingerprint);
      await settled(alpha);
      assertEquals(seen, [[decision.code, true]]);
      assertEquals(
        [acceptedBy(alpha), await reach(alpha)],
        [decision.taken ? second.fingerprint : first, decision.reaches],
      );
    }));
}

for (
  const [name, close] of [
    ["its vault", (f: StartVaults) => f.services.closeVault(f.ids[0])],
    ["the server", (f: StartVaults) => f.services.close()],
  ] as const
) {
  Deno.test(`automatic updates: closing ${name} while the accept waits ends it, and nothing is written`, () =>
    withStartVaults(["alpha"], async (f) => {
      const [alpha] = f.bundles;
      await running(f);
      await automatic(alpha);
      const { gate } = alpha.lifecycle;
      const entered = fixtureGate(f.scope), release = fixtureGate(f.scope);
      const waiting = fixtureGate(f.scope);
      const held = gate.run(async () => {
        entered.resolve();
        await release.promise;
      });
      await entered.promise;
      const run = gate.run.bind(gate);
      gate.run = (task) => {
        waiting.resolve();
        return run(task);
      };
      await f.publish(alpha, connected("2.0.0", [ONE]), "1.0.0");
      await bounded(waiting.promise, "the waiting accept");
      const before = policyFile(alpha);
      const closed = close(f);
      release.resolve();
      await held;
      await bounded(closed, `closed ${name}`);
      assertEquals([policyFile(alpha), warnings(f)], [before, []]);
    }));
}

Deno.test("automatic updates: approvals also move after a crash between the two writes", () => {
  let approvalBytes = "", second = "";
  return withServerStarts(["alpha"], [async (f) => {
    const [alpha] = f.bundles;
    await running(f);
    await automatic(alpha);
    approvalBytes = Deno.readTextFileSync(approvalFile(f.root));
    ({ fingerprint: second } = await f.publish(
      alpha,
      connected("2.0.0", [ONE, TWO]),
      "1.0.0",
    ));
    await takes(alpha, second);
    await reach(alpha);
  }, {
    // The policy names 2.0.0; the approval file has not seen it.
    before: (root) => Deno.writeTextFileSync(approvalFile(root), approvalBytes),
    async run(f) {
      const [alpha] = f.bundles;
      await f.activate();
      assertEquals([acceptedBy(alpha), await reach(alpha)], [second, [ONE]]);
    },
  }]);
});

/** An operator's folder comes and goes before the approval file saw 2.0.0. */
const folders: Record<string, {
  version: string;
  during(f: StartVaults): Promise<unknown>;
  reaches: string[];
}> = {
  "the first version's bytes, which changes nothing": {
    version: "1.0.0",
    during: ({ bundles: [alpha] }) => alpha.pluginNetwork.view(ID),
    reaches: [ONE],
  },
  "the first version's bytes, and is approved": {
    version: "1.0.0",
    async during(f) {
      await f.approve(f.bundles[0], ID, TWO);
      assertEquals(await reach(f.bundles[0]), [TWO]);
    },
    reaches: [],
  },
  "the second version's own bytes": {
    version: "2.0.0",
    during: ({ bundles: [alpha] }) => alpha.pluginNetwork.view(ID),
    reaches: [],
  },
  "other bytes": {
    version: "9.0.0",
    during: ({ bundles: [alpha] }) => alpha.pluginNetwork.view(ID),
    reaches: [],
  },
};
for (const [name, { version, during, reaches }] of Object.entries(folders)) {
  Deno.test(`automatic updates: approvals after a folder came with ${name}`, () => {
    let approvalBytes = "", second = "";
    return withServerStarts(["alpha"], [async (f) => {
      const [alpha] = f.bundles;
      await running(f);
      await automatic(alpha);
      approvalBytes = Deno.readTextFileSync(approvalFile(f.root));
      ({ fingerprint: second } = await f.publish(
        alpha,
        connected("2.0.0", [ONE, TWO]),
        "1.0.0",
      ));
      await takes(alpha, second);
      await reach(alpha);
    }, {
      before(root) {
        Deno.writeTextFileSync(approvalFile(root), approvalBytes);
        const dir = `${root}/.globnotes/plugins/${ID}`;
        Deno.mkdirSync(dir, { recursive: true });
        for (const file of connected(version, [ONE, TWO]).files) {
          Deno.writeFileSync(`${dir}/${file.path}`, file.data);
        }
      },
      async run(f) {
        const [alpha] = f.bundles;
        await f.activate();
        assertEquals(
          alpha.plugins.installed.current(ID)?.origin.kind,
          "folder",
        );
        await during(f);
        Deno.removeSync(`${f.instancePath}/plugins/${ID}`, {
          recursive: true,
        });
        assertEquals(
          [
            alpha.plugins.installed.current(ID)?.fingerprint,
            await reach(alpha),
          ],
          [second, reaches],
        );
      },
    }]);
  });
}

Deno.test("automatic updates: an address the plugin asked for while running stays approved, and an Admin's ticks change only the manifest's", () =>
  withStartVaults(["alpha"], async (f) => {
    const [alpha] = f.bundles;
    await running(f);
    await command(alpha, "ask");
    const view = await alpha.pluginNetwork.view(ID);
    await alpha.pluginNetwork.controls(ID, {
      revision: view.revision,
      signature: view.signature,
      requestSourceKey: view.requestSourceKey,
      requestSourceRevision: view.requestSourceRevision,
      allowNetwork: true,
      approvedNetwork: hosts(ONE, THREE).network,
      approvedImports: [],
    });
    assertEquals(await reach(alpha), [ONE, THREE]);
    await automatic(alpha);
    const { fingerprint } = await f.publish(
      alpha,
      connected("2.0.0", [ONE, TWO]),
      "1.0.0",
    );
    await takes(alpha, fingerprint);
    // The new code has not asked for it yet.
    assertEquals(await reach(alpha), [ONE]);
    await command(alpha, "ask");
    assertEquals(await reach(alpha), [ONE, THREE]);
    const before = policyFile(alpha);
    const ticked = await alpha.plugins.changeVersion((accept) =>
      accept(ID, fingerprint, {
        policy: alpha.plugins.policy.selection().metadata,
        allow: hosts(TWO),
        shown: approvals(true, ONE, THREE),
      }, f.admin(alpha).assertCurrent)
    );
    assertEquals(
      [ticked.changed, ticked.failure, ticked.shown],
      [false, undefined, approvals(true, THREE, TWO)],
    );
    assertEquals(
      [await reach(alpha), policyFile(alpha)],
      [[TWO, THREE], before],
    );
  }));

Deno.test("automatic updates: a version that cannot be accepted is named in the log once and stays for a review", () =>
  withServerStarts(["alpha"], [async (f) => {
    const [alpha] = f.bundles;
    await f.activate();
    const { fingerprint } = await f.publish(alpha, versionOf(ID, "1.0.0"));
    await f.accept(alpha, ID, fingerprint);
    await automatic(alpha);
  }, {
    env: (root) => ({
      GLOBNOTES_ALPHA_PATH: `${root}/alpha`,
      GLOBNOTES_ALPHA_PLUGINS_SETTINGS: JSON.stringify({
        [ID]: { main: { to: "private-folder" } },
      }),
    }),
    async run(f) {
      const [alpha] = f.bundles;
      await f.activate();
      const first = acceptedBy(alpha);
      // The operator's pin does not fit it.
      const next = await f.publish(
        alpha,
        versionOf(ID, "2.0.0", { manifest: { settings: [] } }),
        "1.0.0",
      );
      await settled(alpha);
      await automatic(alpha);
      await settled(alpha);
      assertEquals([acceptedBy(alpha), await reviewOf(alpha)], [first, {
        version: "2.0.0",
        fingerprint: next.fingerprint,
      }]);
      assertEquals(
        warnings(f).map((line) => [
          line.includes(
            `Plugin '${ID}' was not updated automatically to 2.0.0`,
          ),
          line.includes("vault 'alpha'"),
          line.includes(`plugins.settings.${ID}.main`),
          line.includes("private-folder"),
        ]),
        [[true, true, true, false]],
      );
    },
  }]));
