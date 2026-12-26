// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { renderMarkdown } from "../server/render/pipeline.ts";
import type { VaultServices } from "../server/vaults/services.ts";
import { vaultLayout, vaultUrls } from "../shared/vault_urls.ts";
import { directoryNames } from "./helpers/directory_names.ts";
import {
  isPlugin,
  renderProbe,
  setEnabled,
  startEndings,
  type StartVaults,
  until,
  withStartVaults,
} from "./helpers/plugin_start.ts";
import { fixtureGate } from "./helpers/fixture_coordination.ts";
import { pluginReady } from "./helpers/plugin_ready.ts";
import { bounded } from "./helpers/worker_liveness.ts";

const { id: probe } = renderProbe;
const isProbe = isPlugin(probe, "main.js");
const slow = (vault: string, next: number | null) =>
  `plugin '${probe}' (render) in vault '${vault}' failed: it did not start in time; ${
    next === null ? "not tried again by itself" : `next attempt in ${next} s`
  }`;
const back = (vault: string, attempts: string) =>
  `plugin '${probe}' (render) in vault '${vault}' is running again after ${attempts}`;

const has = (bundle: VaultServices) => bundle.plugins.hosts.has(probe);
const others = (bundle: VaultServices) =>
  [...bundle.plugins.hosts.keys()].filter((id) => id !== probe).length;
const row = async (bundle: VaultServices) =>
  (await bundle.plugins.catalog()).plugins.find(({ id }) => id === probe)!;
const renderReturn = async (bundle: VaultServices) =>
  (await bundle.plugins.readerCatalog()).plugins.find(({ id }) => id === probe)
    ?.renderReturn;
const html = (bundle: VaultServices, name: string) =>
  renderMarkdown("```probe\nx\n```", {
    vault: {
      plugins: bundle.plugins,
      urls: vaultUrls("", vaultLayout([{ name }], 1), name),
      path: "note",
    },
  });

/** One vault whose first probe start is held and has just missed its limit. */
async function missed(f: StartVaults) {
  const [alpha] = f.bundles;
  f.starts.watch = f.starts.hold = isProbe;
  await f.activate();
  const started = alpha.plugins.ensureStarted();
  await f.starts.heldStarts(1);
  await until(() => others(alpha) === 7, "the other render plugins");
  f.starts.advance(10_000);
  await started;
  assertEquals([has(alpha), f.starts.about(probe)], [false, [
    slow("alpha", 5),
  ]]);
  return { ...f, alpha };
}
/** Nothing of the probe is left: no live Worker, waiting timer or late start. */
function assertProbeGone(
  f: Awaited<ReturnType<typeof missed>>,
  attempts: number,
) {
  f.starts.advance(600_000);
  assertEquals(f.starts.attempts.length, attempts);
  assertEquals([f.starts.live(), has(f.alpha)], [[], false]);
}

Deno.test("render retry: a plugin that starts too slowly in one of two vaults comes back by itself", () =>
  withStartVaults(["alpha", "beta"], async (f) => {
    const { starts, bundles, activate, scope } = f;
    const [alpha, beta] = bundles;
    starts.hold = isProbe;
    await activate();
    const first = alpha.plugins.ensureStarted();
    await starts.heldStarts(1);
    const second = beta.plugins.ensureStarted();
    await starts.heldStarts(2);
    starts.held[0].deliver(); // Alpha's Worker runs; beta's does not yet.
    await until(
      () => has(alpha) && others(alpha) === 7 && others(beta) === 7,
      "every other render plugin",
    );
    const healthy = alpha.plugins.hosts.get(probe)!.generations;
    starts.advance(10_000);
    await Promise.all([first, second]);
    assertEquals(bundles.map(has), [true, false]);
    assertEquals(starts.about(probe), [slow("beta", 5)]);
    assertEquals(await renderReturn(beta), undefined);
    assert((await html(beta, "beta")).includes("<pre"));

    const events: string[] = [];
    scope.defer(beta.lifecycle.subscribeInvalidation((domain) => {
      if (has(beta)) events.push(domain);
    }));
    starts.hold = () => false;
    starts.advance(5_000);
    await until(() => has(beta), "beta's plugin back");
    assertEquals(starts.about(probe), [
      slow("beta", 5),
      back("beta", "1 failed attempt"),
    ]);
    assertEquals(events, ["catalog"]);
    assert(await renderReturn(beta));
    assertEquals(await renderReturn(alpha), undefined);
    assertEquals(alpha.plugins.hosts.get(probe)!.generations, healthy);
    assert((await html(beta, "beta")).includes(">probe</b>"));
  }));

Deno.test("render retry: a bundled plugin in a single vault comes back by itself", () =>
  withStartVaults(["alpha"], async ({ starts, bundles: [alpha], activate }) => {
    const id = "globnotes-callout";
    starts.hold = isPlugin(id, "main.js");
    await activate();
    const started = alpha.plugins.ensureStarted();
    await starts.heldStarts(1);
    await until(() => alpha.plugins.hosts.size === 7, "the other plugins");
    starts.advance(10_000);
    await started;
    assertEquals(alpha.plugins.hosts.has(id), false);
    starts.hold = () => false;
    starts.advance(5_000);
    await until(() => alpha.plugins.hosts.has(id), "callout back");
    assertEquals(starts.about(id).length, 2);
  }));

Deno.test("render retry: delays grow and nobody waits for a later attempt", () =>
  withStartVaults(["alpha"], async (f) => {
    const { starts, alpha } = await missed(f);
    starts.advance(5_000);
    await starts.heldStarts(2);
    const { status, failure } = await row(alpha);
    assertEquals([status, failure], ["starting", {
      detail: "it did not start in time",
      retry: "scheduled",
    }]);
    await bounded(alpha.plugins.ensureStarted(), "a view during a retry");
    assert((await bounded(html(alpha, "alpha"), "a note during a retry"))
      .includes("<pre"));
    starts.advance(10_000);
    await until(() => starts.about(probe).length === 2, "the second failure");
    assertEquals(starts.about(probe), [slow("alpha", 5), slow("alpha", 10)]);
    starts.held[0].deliver(); // A late message of a finished attempt.
    starts.advance(9_750);
    assertEquals(starts.attempts.length, 2);
    starts.hold = () => false;
    starts.advance(250);
    await until(() => has(alpha), "the third attempt");
    assertEquals(starts.attempts.length, 3);
    assertEquals(starts.live(), [starts.attempts[2]]);
    assertEquals(alpha.plugins.hosts.get(probe)!.generations, [
      starts.attempts[2].message.generation,
    ]);
    assertEquals(
      starts.about(probe).at(-1),
      back("alpha", "2 failed attempts"),
    );
  }));

for (const [name, { replaced, end }] of Object.entries(startEndings)) {
  for (const during of ["waiting", "running"] as const) {
    Deno.test(`render retry: ${name} ends a ${during} attempt`, () =>
      withStartVaults(["alpha"], async (vaults) => {
        const f = await missed(vaults);
        if (during === "running") {
          f.starts.advance(5_000);
          await f.starts.heldStarts(2);
        }
        const before = f.starts.attempts.length;
        await end(f, probe, ["main.js", renderProbe.code("second")]);
        if (replaced) await f.starts.heldStarts(before + replaced);
        const old = f.starts.held.slice(0, before);
        assertEquals(old.filter(({ worker }) => !worker.terminated), []);
        // A late start message of the ended owner reaches a terminated Worker.
        for (const { deliver } of old) deliver();
        if (!replaced) {
          assertProbeGone(f, before);
          return;
        }
        // The replacement is a new owner: its history starts again at 5 s.
        f.starts.advance(10_000);
        await until(
          () => f.starts.about(probe).length === 2,
          "the replacement's own failure",
        );
        assertEquals(f.starts.about(probe)[1], slow("alpha", 5));
        f.starts.hold = () => false;
        f.starts.advance(5_000);
        await until(() => has(f.alpha), "the replacement");
        assertEquals(f.starts.attempts.length, before + replaced + 1);
        assertEquals(f.starts.live(), [f.starts.attempts.at(-1)]);
        if (name === "a permission change") {
          assertEquals(
            (await f.alpha.pluginNetwork.view(probe)).reload.state,
            "ready",
          );
        }
      }));
  }
}

/** Both vaults' first probe starts missed the limit, alpha's 250 ms earlier.
 * Alpha's second attempt has the turn and is held; beta's is due and waits. */
async function takingTurns(f: StartVaults, blockAlpha?: () => void) {
  const { starts, activate, bundles: [alpha, beta] } = f;
  starts.watch = starts.hold = isProbe;
  await activate();
  const first = alpha.plugins.ensureStarted();
  await starts.heldStarts(1);
  await until(() => others(alpha) === 7, "alpha's other plugins");
  starts.advance(250);
  const second = beta.plugins.ensureStarted();
  await starts.heldStarts(2);
  await until(() => others(beta) === 7, "beta's other plugins");
  starts.advance(9_750);
  await first;
  starts.advance(250);
  await second;
  assertEquals(starts.about(probe), [slow("alpha", 5), slow("beta", 5)]);
  blockAlpha?.();
  starts.advance(4_750);
  if (blockAlpha) {
    await Promise.resolve();
    starts.advance(1_000);
    return { starts, alpha, beta };
  }
  await starts.heldStarts(3);
  starts.advance(1_000);
  await Promise.resolve();
  assertEquals([starts.attempts.length, starts.live()], [3, [
    starts.attempts[2],
  ]]);
  return { starts, alpha, beta };
}

Deno.test("render retry: plugins of different vaults take turns, first due first served", () =>
  withStartVaults(["alpha", "beta"], async (f) => {
    const { starts, alpha, beta } = await takingTurns(f);
    starts.advance(9_000); // Alpha's second attempt misses the limit too.
    await starts.heldStarts(4);
    assertEquals(starts.about(probe).at(-1), slow("alpha", 10));
    assertEquals(starts.live(), [starts.attempts[3]]);
    starts.held[3].deliver();
    await until(() => has(beta), "beta's plugin back");
    assertEquals(has(alpha), false);
    starts.hold = () => false;
    starts.advance(10_000);
    await until(() => has(alpha), "alpha's plugin back");
    assertEquals(starts.attempts.length, 5);
  }));

Deno.test("render retry: closing the vault that has the turn gives it to the next and waits for nobody", () =>
  withStartVaults(["alpha", "beta"], async (f) => {
    const { starts, alpha, beta } = await takingTurns(f);
    await bounded(alpha.close(), "closing alpha");
    await starts.heldStarts(4); // Still held: alpha did not wait for it.
    assertEquals(starts.live(), [starts.attempts[3]]);
    starts.held[3].deliver();
    await until(() => has(beta), "beta's plugin back");
  }));

Deno.test("render retry: a vault whose permission read is stuck does not hold the other vaults' retries", () =>
  withStartVaults(["alpha", "beta"], async (f) => {
    const stuck = fixtureGate<void>(f.scope);
    let reads = 0;
    const { network } = f.bundles[0].plugins,
      read = network.policy.bind(network);
    const { starts, alpha, beta } = await takingTurns(f, () => {
      network.policy = async (id) => {
        if (id === probe && ++reads === 1) await stuck.promise;
        return await read(id);
      };
    });
    assertEquals([reads, starts.live()], [1, []]);
    starts.advance(8_750);
    assertEquals(starts.attempts.length, 2);
    starts.advance(250);
    await starts.heldStarts(3); // Beta's: alpha never came to its Worker.
    starts.held[2].deliver();
    await until(() => has(beta), "beta's plugin back");
    stuck.resolve(); // Alpha's attempt continues where it was.
    await starts.heldStarts(4);
    starts.held[3].deliver();
    await until(() => has(alpha), "alpha's plugin back");
  }));

Deno.test("render retry: a vault that closes while waiting for its turn never starts", () =>
  withStartVaults(["alpha", "beta"], async (f) => {
    const { starts, beta } = await takingTurns(f);
    await bounded(beta.close(), "closing beta");
    starts.advance(9_000);
    await until(() => starts.about(probe).length === 3, "alpha's failure");
    starts.advance(10_000);
    await starts.heldStarts(4);
    starts.advance(1_000);
    assertEquals([starts.attempts.length, starts.live()], [4, [
      starts.attempts[3],
    ]]);
  }));

Deno.test("render retry: shutting down during a turn waits for no attempt and leaves nothing", () =>
  withStartVaults(["alpha", "beta"], async (f) => {
    const { starts } = await takingTurns(f);
    await bounded(f.services.close(), "shutdown");
    assertEquals([
      starts.attempts.length,
      starts.live(),
      starts.clock.timeouts.size,
      starts.clock.intervals.size,
    ], [3, [], 0, 0]);
  }));

Deno.test("render retry: turning a plugin on by hand does not wait for a turn", () =>
  withStartVaults(["alpha", "beta"], async (f) => {
    const { starts, beta } = await takingTurns(f);
    await setEnabled(beta, probe, false);
    const enabling = setEnabled(beta, probe, true);
    await starts.heldStarts(4);
    assertEquals(starts.live(), [starts.attempts[2], starts.attempts[3]]);
    starts.held[3].deliver();
    await enabling;
    assertEquals(has(beta), true);
  }));

Deno.test("render retry: a lost pool whose replacement also fails is started again", () =>
  withStartVaults(
    ["alpha"],
    async ({ starts, bundles: [alpha], activate, instancePath }) => {
      Deno.writeTextFileSync(
        `${instancePath}/plugins/${probe}/main.js`,
        `export const getSelectors=()=>[{node:'fence',language:'probe'}];
       export const parseNode=(node)=>{if(node.crash)setTimeout(()=>{throw Error('lost');},0);return node.crash?new Promise(()=>{}):{parts:['<b>probe</b>']};};`,
      );
      alpha.plugins.installed.refresh();
      starts.watch = isProbe;
      await activate();
      await alpha.plugins.ensureStarted();
      starts.hold = isProbe;
      const lost = alpha.plugins.hosts.get(probe)!.call("parseNode", [{
        crash: true,
      }]).catch(() => "lost");
      assertEquals(await lost, "lost");
      await starts.heldStarts(1);
      starts.advance(10_000);
      assertEquals([has(alpha), starts.about(probe)], [false, [
        slow("alpha", 5),
      ]]);
      starts.hold = () => false;
      starts.advance(5_000);
      await until(() => has(alpha), "the lost plugin back");
      assertEquals(starts.attempts.length, 3);
    },
  ));

Deno.test("render retry: a Worker lost between its start and ready is started again", () =>
  withStartVaults(["alpha"], async (f) => {
    const { starts, activate, bundles: [alpha] } = f;
    const { network } = alpha.plugins, read = network.policy.bind(network);
    const reached = fixtureGate<void>(f.scope);
    const release = fixtureGate<void>(f.scope);
    let reads = 0;
    network.policy = async (id) => {
      const policy = await read(id);
      if (id === probe && ++reads === 3) {
        reached.resolve();
        await release.promise;
      }
      return policy;
    };
    starts.watch = isProbe;
    await activate();
    const viewed = alpha.plugins.ensureStarted();
    await bounded(reached.promise, "the final permission read");
    starts.hold = isProbe; // Its immediate replacement is not ready in time.
    starts.crash(starts.attempts[0]);
    release.resolve();
    await viewed;
    assertEquals([has(alpha), starts.about(probe)], [false, [
      `plugin '${probe}' (render) in vault 'alpha' failed: it crashed; next attempt in 5 s`,
    ]]);
    assertEquals(starts.live(), []);
    starts.hold = () => false;
    starts.advance(5_000);
    await until(() => has(alpha), "the plugin back");
  }));

Deno.test("render retry: a plugin's own error is one attempt and one line without its text", () =>
  withStartVaults(
    ["alpha"],
    async ({ starts, bundles: [alpha], activate, instancePath }) => {
      Deno.writeTextFileSync(
        `${instancePath}/plugins/${probe}/main.js`,
        "throw new Error('private setting');",
      );
      alpha.plugins.installed.refresh();
      starts.watch = isProbe;
      await activate();
      await alpha.plugins.ensureStarted();
      starts.advance(600_000);
      assertEquals([starts.attempts.length, starts.about(probe)], [1, [
        `plugin '${probe}' (render) in vault 'alpha' failed: its own code failed; not tried again by itself`,
      ]]);
      assertEquals(starts.lines.filter((line) => line.includes("private")), []);
      const { status, diagnostics } = await row(alpha);
      assertEquals([status, diagnostics.map(({ detail }) => detail)], [
        "failed",
        [
          "plugin failed to load: private setting",
        ],
      ]);
    },
  ));

Deno.test("render retry: a missing entry file is a failed plugin without any attempt", () =>
  withStartVaults(
    ["alpha"],
    async ({ starts, bundles: [alpha], activate, instancePath }) => {
      const dir = `${instancePath}/plugins/${probe}`;
      Deno.removeSync(`${dir}/main.js`);
      assertEquals(directoryNames(dir), ["manifest.json"]);
      alpha.plugins.installed.refresh();
      starts.watch = isProbe;
      await activate();
      await alpha.plugins.ensureStarted();
      starts.advance(600_000);
      assertEquals([starts.attempts.length, (await row(alpha)).status], [
        0,
        "failed",
      ]);
    },
  ));

Deno.test("render retry: a refused Worker is one attempt and one line", () =>
  withStartVaults(["alpha"], async ({ starts, bundles: [alpha], activate }) => {
    await activate();
    await pluginReady(alpha.plugins.runtime!, "globnotes-backup");
    const gated = globalThis.Worker;
    let refused = 0;
    globalThis.Worker = new Proxy(gated, {
      construct() {
        refused++;
        throw new Error("Can't escalate parent thread permissions");
      },
    });
    try {
      await alpha.plugins.ensureStarted();
    } finally {
      globalThis.Worker = gated;
    }
    assertEquals(starts.clock.timeouts.size, 0);
    assertEquals([refused, starts.about(probe)], [8, [
      `plugin '${probe}' (render) in vault 'alpha' failed: Can't escalate parent thread permissions; not tried again by itself`,
    ]]);
  }));
