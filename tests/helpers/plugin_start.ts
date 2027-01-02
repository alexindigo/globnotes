// SPDX-License-Identifier: LGPL-3.0-only
/** Slow and lost Workers in order, on a test clock: real Workers and a real
 * vault, with the start messages of chosen Workers held by the test. */
import { assertEquals } from "@std/assert";
import type { HostMessage } from "../../server/plugins/contracts.ts";
import type { VaultServices } from "../../server/vaults/services.ts";
import { createUuid } from "../../shared/uuid.ts";
import type { UpdateCheckClock } from "../../server/plugins/update_checks.ts";
import { adminAuthority } from "../../server/plugins/installation_policy.ts";
import type { PluginPackage } from "../../server/plugins/source_versions.ts";
import { type FixtureScope, fixtureScope } from "./fixture_scope.ts";
import { ACCOUNT_A, identityFixture, VAULT_A, VAULT_B } from "./identity.ts";
import { vaultServicesFixture } from "./vault_services.ts";
import { LivenessClock, until, WorkerDeliveryGate } from "./worker_liveness.ts";

type InitMessage = Extract<HostMessage, { type: "init" }>;
type GatedWorker = Pick<
  WorkerDeliveryGate["workers"][number],
  "worker" | "dir" | "terminated"
>;
export interface PluginStart {
  message: InitMessage;
  deliver(): void;
  worker: Readonly<GatedWorker>;
}

export class PluginStarts {
  readonly clock = new LivenessClock();
  readonly gate = new WorkerDeliveryGate();
  readonly lines: string[] = [];
  /** Start messages held so far, oldest first. */
  readonly held: PluginStart[] = [];
  /** Every start message sent for a matching module, held or not. */
  readonly attempts: PluginStart[] = [];
  /** Which starts to hold; reassign to change it. */
  hold: (message: InitMessage) => boolean = () => false;
  watch: (message: InitMessage) => boolean = () => false;
  /** Plugins whose Workers never answer that they are ready to be told. */
  holdPrepare: string[] = [];
  readonly prepared: Pick<PluginStart, "deliver" | "worker">[] = [];

  constructor(scope: FixtureScope) {
    scope.defer(() => this.gate.restore());
    this.gate.holdHeartbeat = false;
    this.gate.holdOutbound = (message, deliver, worker) => {
      if (
        message.type === "prepare" &&
        this.holdPrepare.some((id) => worker.dir?.endsWith(`/${id}`))
      ) {
        this.prepared.push({ deliver, worker });
        return true;
      }
      if (message.type !== "init") return false;
      const start = { message, deliver, worker };
      if (this.watch(message)) this.attempts.push(start);
      if (!this.hold(message)) return false;
      this.held.push(start);
      return true;
    };
    const saved = { error: console.error, log: console.log };
    const record = (...args: unknown[]) => void this.lines.push(args.join(" "));
    console.error = console.log = record;
    scope.defer(() => void Object.assign(console, saved));
  }
  /** Log lines about one plugin's starts. */
  about(id: string): string[] {
    return this.lines.filter((line) => line.startsWith(`plugin '${id}' (`));
  }
  /** Watched starts whose Worker still exists. */
  live(): PluginStart[] {
    return this.attempts.filter(({ worker }) => !worker.terminated);
  }
  async heldStarts(count: number): Promise<void> {
    await until(() => this.held.length === count, `${count} held starts`);
  }
  /** The real Worker's own error event, as an uncaught plugin error sends it. */
  crash({ worker: { worker } }: PluginStart): void {
    worker.dispatchEvent(new ErrorEvent("error", { cancelable: true }));
  }
  /** A punctual process: each step first hears every live, started Worker. */
  advance(milliseconds: number): void {
    const end = this.clock.time + milliseconds;
    while (this.clock.time < end) {
      for (const item of [...this.gate.workers]) {
        if (!item.terminated && item.heartbeatEvent) {
          item.deliver(item.heartbeatEvent);
        }
      }
      this.clock.tick(Math.min(end, this.clock.time + 250), true);
    }
  }
}

export const isPlugin = (id: string, file: string) => (message: InitMessage) =>
  message.pluginUrl?.endsWith(`/${id}/${file}`) === true;

export function installPlugin(
  instancePath: string,
  id: string,
  manifest: Record<string, unknown>,
  files: Record<string, string>,
): string {
  const dir = `${instancePath}/plugins/${id}`;
  Deno.mkdirSync(dir, { recursive: true });
  Deno.writeTextFileSync(
    `${dir}/manifest.json`,
    JSON.stringify({ id, version: "1", ...manifest }),
  );
  for (const [name, text] of Object.entries(files)) {
    Deno.writeTextFileSync(`${dir}/${name}`, text);
  }
  return dir;
}

export const renderProbe = {
  id: "start-probe",
  manifest: { capabilities: { network: ["example.test"], imports: false } },
  code: (label = "probe") =>
    `export const getSelectors=()=>[{node:'fence',language:'probe'}];
     export const parseNode=()=>({parts:['<b>${label}</b>']});`,
};

export type StartVaults = Awaited<ReturnType<typeof startVaults>>;
/** Named vaults on one instance, opened but not yet active, with one render
 * probe installed. `prepare` can install or change plugins before opening. */
export function withStartVaults(
  names: string[],
  body: (f: StartVaults) => Promise<void>,
  prepare?: (instancePath: string) => void,
): Promise<void> {
  return identityFixture(async (root, scope) =>
    await body(await startVaults(root, scope, names, prepare))
  );
}
/** One start of a server: what happens to its files and configuration before,
 * and what the test does with it. */
export interface ServerStart {
  before?(root: string): void;
  /** Undefined takes a default away. */
  env?(root: string): Record<string, string | undefined>;
  /** The folder of built-in plugins; the app's own by default. */
  builtIn?(root: string): string;
  updateClock?: UpdateCheckClock;
  /** Vaults that are meant to stay closed. */
  closed?: string[];
  run(f: StartVaults): Promise<void>;
}
/** The same instance and vaults over several server starts. */
export function withServerStarts(
  names: string[],
  starts: (ServerStart | ServerStart["run"])[],
): Promise<void> {
  return identityFixture(async (root) => {
    for (const [index, start] of starts.entries()) {
      const { before, builtIn, env, closed, run, updateClock } =
        typeof start === "function" ? { run: start } as ServerStart : start;
      before?.(root);
      await fixtureScope(async (scope) => {
        await scope.admit(async () =>
          await run(
            await startVaults(root, scope, names, undefined, {
              env: env?.(root),
              bundledRoot: builtIn?.(root),
              closed,
              updateClock,
              reopen: index > 0,
            }),
          )
        );
      });
    }
  });
}

async function startVaults(
  root: string,
  scope: FixtureScope,
  names: string[],
  prepare: (instancePath: string) => void = () => {},
  { env = {}, closed = [], reopen = false, bundledRoot, updateClock }: {
    env?: Record<string, string | undefined>;
    closed?: string[];
    reopen?: boolean;
    bundledRoot?: string;
    updateClock?: UpdateCheckClock;
  } = {},
) {
  const starts = new PluginStarts(scope);
  const given: Record<string, string | undefined> = {
    GLOBNOTES__PLUGINS_SOURCES_OFFICIAL_URL: "http://git.test/official",
    ...env,
  };
  const variables = Object.fromEntries(
    Object.entries(given).flatMap(([name, value]) =>
      value === undefined ? [] : [[name, value]]
    ),
  );
  const fixture = vaultServicesFixture(root, scope, undefined, variables, {
    scheduler: starts.clock,
    bundledRoot,
    updateClock,
    ...(reopen ? { reopen } : {}),
  });
  if (!reopen) {
    installPlugin(fixture.instancePath, renderProbe.id, renderProbe.manifest, {
      "main.js": renderProbe.code(),
    });
  }
  prepare(fixture.instancePath);
  const ids = [VAULT_A, VAULT_B].slice(0, names.length);
  for (const [index, id] of reopen ? [] : ids.entries()) {
    const metadata = `${root}/${names[index]}/.globnotes`;
    Deno.mkdirSync(metadata, { recursive: true });
    Deno.writeTextFileSync(
      `${metadata}/access.json`,
      JSON.stringify({
        version: 1,
        vaultId: id,
        revision: 1,
        updateId: null,
        updateActorId: null,
        everybody: "none",
        grants: { [ACCOUNT_A]: "admin" },
      }),
    );
    fixture.registry.register(
      { id, name: names[index], origin: "adopted" },
      createUuid(),
      fixture.registry.snapshot().revision,
    );
  }
  const bundles: VaultServices[] = [];
  const opened: string[] = [];
  for (const [index, id] of ids.entries()) {
    const bundle = await fixture.services.open(id);
    assertEquals(bundle === null, closed.includes(names[index]));
    if (!bundle) continue;
    opened.push(id);
    bundles.push(bundle);
  }
  const activate = () =>
    Promise.all(opened.map((id) => fixture.services.activate(id)));
  const admin = (bundle: VaultServices) =>
    bundle.identity.authority.lease({
      kind: "account",
      accountId: ACCOUNT_A,
      credentialRevision: 0,
      signingRevision: fixture.signing.capture().value.signingRevision,
      expiresAt: Number.MAX_SAFE_INTEGER,
      passwordChangeRequired: false,
    }, "manageVault");
  /** Store a version, as one vault's Admin does by installing it. */
  const publish = (
    bundle: VaultServices,
    input: PluginPackage,
    expected: string | null = null,
  ) =>
    fixture.services.sourceVersions.publish(
      adminAuthority(admin(bundle)),
      input,
      expected,
    );
  /** Turn a stored version on in one vault. */
  const accept = (bundle: VaultServices, id: string, fingerprint: string) =>
    bundle.plugins.accept(
      id,
      fingerprint,
      bundle.plugins.policy.selection().metadata,
      admin(bundle).assertCurrent,
    );
  /** Approve one network host for a plugin, as its Admin does in Settings. */
  const approve = async (bundle: VaultServices, id: string, host: string) => {
    const view = await bundle.pluginNetwork.view(id);
    await bundle.pluginNetwork.controls(
      id,
      {
        revision: view.revision,
        signature: view.signature,
        requestSourceKey: view.requestSourceKey,
        requestSourceRevision: view.requestSourceRevision,
        allowNetwork: true,
        approvedNetwork: [{ type: "host", authority: host }],
        approvedImports: [],
      },
      undefined,
      admin(bundle).assertCurrent,
    );
  };
  return {
    ...fixture,
    root,
    scope,
    starts,
    ids,
    bundles,
    activate,
    admin,
    publish,
    accept,
    approve,
  };
}
/** What ends a plugin's owner. `replaced` counts the starts the ending makes
 * itself: a replacement is a new first attempt. */
export const startEndings: Record<
  string,
  {
    replaced: number;
    end(f: StartVaults, id: string, entry: [string, string]): unknown;
  }
> = {
  "turning it off": {
    replaced: 0,
    end: ({ bundles: [bundle] }, id) => setEnabled(bundle, id, false),
  },
  "removing it": {
    replaced: 0,
    end: ({ bundles: [{ plugins }], instancePath }, id) => {
      Deno.removeSync(`${instancePath}/plugins/${id}`, { recursive: true });
      plugins.installed.refresh();
    },
  },
  "replacing its code": {
    replaced: 1,
    end: ({ bundles: [{ plugins }], instancePath }, id, [file, code]) => {
      Deno.writeTextFileSync(`${instancePath}/plugins/${id}/${file}`, code);
      plugins.installed.refresh();
    },
  },
  "a permission change": {
    replaced: 1,
    end: ({ bundles: [bundle], approve }, id) =>
      approve(bundle, id, "example.test"),
  },
  "closing the vault": { replaced: 0, end: ({ bundles: [b] }) => b.close() },
};
/** The enable switch: the stored choice, then the same reconcile as its API. */
export async function setEnabled(
  bundle: VaultServices,
  id: string,
  enabled: boolean,
): Promise<void> {
  const { metadata } = await bundle.plugins.policy.read();
  await bundle.plugins.policy.setEnabled(id, enabled, metadata, () => {});
  await bundle.plugins.reconcileOwners({
    replaceId: enabled ? id : undefined,
  });
}
export { until };
