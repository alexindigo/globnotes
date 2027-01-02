// SPDX-License-Identifier: LGPL-3.0-only
/** Accepting a version together with its connections, with real Workers. */
import { assertEquals, assertRejects } from "@std/assert";
import type { Approvals } from "../server/plugins/access.ts";
import { PluginContractError } from "../server/plugins/contracts.ts";
import type { AcceptRequest } from "../server/plugins/manager.ts";
import type { PermissionDeclaration } from "../server/plugins/network_contracts.ts";
import type { VaultServices } from "../server/vaults/services.ts";
import { fixtureGate } from "./helpers/fixture_coordination.ts";
import { pluginPackage } from "./helpers/plugin_package.ts";
import { pluginReady } from "./helpers/plugin_ready.ts";
import {
  setEnabled,
  type StartVaults,
  withStartVaults,
} from "./helpers/plugin_start.ts";
import { done, pending, waitUntil } from "./helpers/wait.ts";
import { bounded } from "./helpers/worker_liveness.ts";

const ID = "connected";
const [ONE, TWO, THREE] = ["one.test", "two.test", "three.test"];
const HOSTS = [ONE, TWO, THREE];

/** A service that tells which hosts it may reach. */
const connected = (
  version: string,
  network: string[],
  starting = "",
) =>
  pluginPackage(ID, version, {
    manifest: {
      runtime: { server: "service.js" },
      capabilities: { network, imports: false },
    },
    files: {
      "service.js": `export async function activate(ctx) {
        ctx.commands.register({ id: "reach", label: "Reach", target: "server" },
          async () => {
            const states = await Promise.all(${JSON.stringify(HOSTS)}.map(
              (host) => Deno.permissions.query({ name: "net", host })));
            return ${JSON.stringify(HOSTS)}
              .filter((_, at) => states[at].state === "granted");
          });
        ctx.commands.register({ id: "ask", label: "Ask", target: "server" },
          () => ctx.permissions.declare({ network: ["${THREE}"], imports: false }));
        ${starting}
      }`,
    },
  });

const hosts = (...names: string[]): PermissionDeclaration => ({
  network: names.map((authority) => ({ type: "host", authority })),
  imports: [],
});
const none = hosts();
const approvals = (allowNetwork: boolean, ...names: string[]): Approvals => ({
  allowNetwork,
  ...hosts(...names),
});

const command = (bundle: VaultServices, id: string) =>
  bundle.plugins.runtime!.invokeCommand(ID, id, {});
/** What the running Worker can reach once it has its approvals. */
async function reach(bundle: VaultServices) {
  await waitUntil(async () => {
    const { reload } = await bundle.pluginNetwork.view(ID);
    return ["none", "ready"].includes(reload.state) ? done() : pending(reload);
  }, { label: "approvals in the running Worker" });
  await pluginReady(bundle.plugins.runtime!, ID);
  return await command(bundle, "reach");
}
const request = (
  bundle: VaultServices,
  allow: PermissionDeclaration,
  shown: Approvals,
): AcceptRequest => ({
  policy: bundle.plugins.policy.selection().metadata,
  allow,
  shown,
});
const acceptAs = (
  f: StartVaults,
  fingerprint: string,
  input: AcceptRequest,
  bundle = f.bundles[0],
) =>
  bundle.plugins.changeVersion((accept) =>
    accept(ID, fingerprint, input, f.admin(bundle).assertCurrent)
  );
const acceptWith = (
  f: StartVaults,
  fingerprint: string,
  allow: PermissionDeclaration,
  shown: Approvals,
) => acceptAs(f, fingerprint, request(f.bundles[0], allow, shown));

/** The vault's choices and approvals, as stored. */
const files = ({ config: { statePath } }: VaultServices) =>
  ["plugins.json", `plugin-network/${ID}.json`].map((file) => {
    try {
      return Deno.readTextFileSync(`${statePath}/${file}`);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return null;
      throw error;
    }
  });

Deno.test("plugin connections: after new code exactly the allowed addresses work, and dropped ones are named", () =>
  withStartVaults(["alpha"], async (f) => {
    const [alpha] = f.bundles;
    await f.activate();
    const first = await f.publish(alpha, connected("1.0.0", [ONE, TWO]));
    assertEquals(
      await acceptWith(f, first.fingerprint, hosts(ONE, TWO), approvals(false)),
      {
        accepted: true,
        changed: true,
        allowed: hosts(ONE, TWO),
        dropped: none,
        shown: approvals(true, ONE, TWO),
      },
    );
    assertEquals(await reach(alpha), [ONE, TWO]);

    const second = await f.publish(
      alpha,
      connected("2.0.0", [ONE, TWO, THREE]),
      "1.0.0",
    );
    const shown = approvals(true, ONE, TWO);
    const before = files(alpha);
    const refused = await assertRejects(
      () => acceptWith(f, second.fingerprint, hosts("other.test"), shown),
      PluginContractError,
      "does not ask for an address",
    );
    assertEquals([refused.status, refused.code], [
      422,
      "permission_not_requested",
    ]);
    assertEquals(files(alpha), before);
    assertEquals(
      await acceptWith(f, second.fingerprint, hosts(THREE, TWO), shown),
      {
        accepted: true,
        changed: true,
        allowed: hosts(THREE, TWO),
        dropped: hosts(ONE),
        shown: approvals(true, THREE, TWO),
      },
    );
    assertEquals(await reach(alpha), [TWO, THREE]);
  }));

Deno.test("plugin connections: with nothing allowed new code runs without any, and the master switch stays", () =>
  withStartVaults(["alpha"], async (f) => {
    const [alpha] = f.bundles;
    await f.activate();
    const first = await f.publish(alpha, connected("1.0.0", [ONE]));
    await acceptWith(f, first.fingerprint, hosts(ONE), approvals(false));
    assertEquals(await reach(alpha), [ONE]);
    const second = await f.publish(alpha, connected("2.0.0", [ONE]), "1.0.0");
    assertEquals(
      await acceptWith(f, second.fingerprint, none, approvals(true, ONE)),
      {
        accepted: true,
        changed: true,
        allowed: none,
        dropped: hosts(ONE),
        shown: approvals(true),
      },
    );
    assertEquals(await reach(alpha), []);
    // The same request again finds everything as asked and writes nothing.
    const before = files(alpha);
    assertEquals(
      await acceptWith(f, second.fingerprint, none, approvals(true)),
      {
        accepted: true,
        changed: false,
        allowed: none,
        dropped: none,
        shown: approvals(true),
      },
    );
    assertEquals(files(alpha), before);
  }));

Deno.test("plugin connections: a plugin that says what it needs while it starts gets what was allowed", () =>
  withStartVaults(["alpha"], async (f) => {
    const [alpha] = f.bundles;
    await f.activate();
    const { fingerprint } = await f.publish(
      alpha,
      connected(
        "1.0.0",
        [ONE],
        `await ctx.permissions.declare({ network: ["${ONE}"], imports: false });`,
      ),
    );
    const { allowed, failure } = await acceptWith(
      f,
      fingerprint,
      hosts(ONE),
      approvals(false),
    );
    assertEquals([allowed, failure], [hosts(ONE), undefined]);
    assertEquals(await reach(alpha), [ONE]);
  }));

for (
  const { name, conflicts, error, calls, failure } of [
    {
      name: "a file that changed four times is read again each time",
      conflicts: 4,
      error: new PluginContractError(
        409,
        "permission_revision_conflict",
        "changed",
      ),
      calls: 5,
      failure: undefined,
    },
    {
      name: "a file that always changes ends after five attempts",
      conflicts: Infinity,
      error: new PluginContractError(
        409,
        "permission_revision_conflict",
        "changed",
      ),
      calls: 5,
      failure: { code: "permission_revision_conflict", detail: "changed" },
    },
    {
      name: "a file that cannot be written is not tried again",
      conflicts: Infinity,
      error: new Deno.errors.PermissionDenied("a private path"),
      calls: 1,
      failure: {
        code: "permission_update_failed",
        detail: "The plugin's connections could not be saved.",
      },
    },
  ]
) {
  Deno.test(`plugin connections: ${name}`, () =>
    withStartVaults(["alpha"], async (f) => {
      const [alpha] = f.bundles;
      await f.activate();
      const { fingerprint } = await f.publish(alpha, connected("1.0.0", [ONE]));
      const { network } = alpha.plugins;
      const controls = network.controls.bind(network);
      let called = 0;
      network.controls = (...args) =>
        ++called > conflicts ? controls(...args) : Promise.reject(error);
      const outcome = await acceptWith(
        f,
        fingerprint,
        hosts(ONE),
        approvals(false),
      );
      network.controls = controls;
      // The plugin is on either way. Without approvals its address is blocked.
      assertEquals(outcome, {
        accepted: true,
        changed: true,
        allowed: failure ? none : hosts(ONE),
        dropped: none,
        shown: failure ? approvals(false) : approvals(true, ONE),
        ...failure ? { failure } : {},
      });
      assertEquals(called, calls);
      assertEquals(await reach(alpha), failure ? [] : [ONE]);
    }));
}

const stale: Record<
  string,
  (f: StartVaults, fingerprint: string) => Promise<unknown>
> = {
  "allowed the address": (f, fingerprint) =>
    acceptWith(f, fingerprint, hosts(ONE), approvals(false)),
  "left it blocked": (f, fingerprint) =>
    acceptWith(f, fingerprint, none, approvals(false)),
};
for (const [name, decide] of Object.entries(stale)) {
  Deno.test(`plugin connections: a review from before another Admin ${name} changes nothing`, () =>
    withStartVaults(["alpha"], async (f) => {
      const [alpha] = f.bundles;
      await f.activate();
      const { fingerprint } = await f.publish(alpha, connected("1.0.0", [ONE]));
      const reviewed = request(alpha, hosts(ONE), approvals(false));
      const opposite = name === "left it blocked" ? hosts(ONE) : none;
      await decide(f, fingerprint);
      await reach(alpha);
      const before = files(alpha);
      const { accepted, changed, failure } = await acceptAs(f, fingerprint, {
        ...reviewed,
        allow: opposite,
      });
      assertEquals(
        [accepted, changed, failure?.code],
        [true, false, "plugin_policy_conflict"],
      );
      assertEquals(files(alpha), before);
    }));
}

Deno.test("plugin connections: a decision on the permissions page between two attempts is kept", () =>
  withStartVaults(["alpha"], async (f) => {
    const [alpha] = f.bundles;
    await f.activate();
    const { fingerprint } = await f.publish(
      alpha,
      connected("1.0.0", [ONE, TWO]),
    );
    await acceptWith(f, fingerprint, hosts(ONE), approvals(false));
    await reach(alpha);
    const { network } = alpha.plugins;
    const controls = network.controls.bind(network);
    let stored: ReturnType<typeof files> = [];
    network.controls = async (...args) => {
      network.controls = controls;
      // Another Admin takes the approval back just before this write.
      const view = await network.view(ID);
      const { revision, signature, requestSourceKey, requestSourceRevision } =
        view;
      await controls(ID, {
        revision,
        signature,
        requestSourceKey,
        requestSourceRevision,
        allowNetwork: true,
        approvedNetwork: [],
        approvedImports: [],
      });
      stored = files(alpha);
      return await controls(...args);
    };
    assertEquals(
      await acceptWith(
        f,
        fingerprint,
        hosts(ONE, TWO),
        approvals(true, ONE),
      ),
      {
        accepted: true,
        changed: false,
        allowed: none,
        dropped: hosts(ONE),
        shown: approvals(true),
        failure: {
          code: "plugin_connections_changed",
          detail: "The plugin's connections were changed meanwhile.",
        },
      },
    );
    assertEquals(files(alpha), stored);
    assertEquals(await reach(alpha), []);
  }));

Deno.test("plugin connections: an address the plugin asked for while running is kept with the same code, not with new code", () =>
  withStartVaults(["alpha"], async (f) => {
    const [alpha] = f.bundles;
    await f.activate();
    const first = await f.publish(alpha, connected("1.0.0", [ONE, TWO]));
    await acceptWith(f, first.fingerprint, hosts(ONE), approvals(false));
    await reach(alpha);
    await command(alpha, "ask");
    const view = await alpha.pluginNetwork.view(ID);
    await alpha.pluginNetwork.controls(ID, {
      revision: view.revision,
      signature: view.signature,
      requestSourceKey: view.requestSourceKey,
      requestSourceRevision: view.requestSourceRevision,
      allowNetwork: true,
      ...{ approvedNetwork: hosts(ONE, THREE).network, approvedImports: [] },
    });
    assertEquals(await reach(alpha), [ONE, THREE]);
    // Turned off and on again, now with the other address of the manifest.
    await setEnabled(alpha, ID, false);
    const again = await acceptWith(
      f,
      first.fingerprint,
      hosts(TWO),
      approvals(true, ONE, THREE),
    );
    assertEquals(
      [again.changed, again.shown, again.failure],
      [true, approvals(true, THREE, TWO), undefined],
    );
    assertEquals(await reach(alpha), [TWO, THREE]);

    const second = await f.publish(
      alpha,
      connected("2.0.0", [ONE, TWO]),
      "1.0.0",
    );
    const updated = await acceptWith(
      f,
      second.fingerprint,
      hosts(TWO),
      again.shown,
    );
    assertEquals(
      [updated.shown, updated.dropped],
      [approvals(true, TWO), hosts(THREE)],
    );
    assertEquals(await reach(alpha), [TWO]);
  }));

Deno.test("plugin connections: version changes of a vault run one after the other, and closing waits for them", () =>
  withStartVaults(["alpha"], async (f) => {
    const [alpha] = f.bundles;
    await f.activate();
    const entered = fixtureGate(f.scope), release = fixtureGate(f.scope);
    const order: string[] = [];
    const first = alpha.plugins.changeVersion(async () => {
      order.push("first");
      entered.resolve();
      await release.promise;
      order.push("first ends");
    });
    const second = alpha.plugins.changeVersion(() => {
      order.push("second");
      return Promise.resolve();
    });
    await entered.promise;
    const closed = alpha.close().then(() => void order.push("closed"));
    const refused = assertRejects(
      () => second,
      PluginContractError,
      "The vault was closed.",
    );
    assertEquals(order, ["first"]);
    release.resolve();
    await bounded(Promise.all([first, refused, closed]), "closed vault");
    assertEquals(order, ["first", "first ends", "closed"]);
    await assertRejects(
      () => alpha.plugins.changeVersion(() => Promise.resolve()),
      PluginContractError,
      "The vault was closed.",
    );
  }));
