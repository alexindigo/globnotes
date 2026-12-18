// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertNotEquals } from "@std/assert";
import { pathfinder } from "@pathfinder/pathfinder";
import { fromFileUrl } from "@std/path";
import { OwnAccount } from "../server/auth/account.ts";
import { InstanceAuthority } from "../server/auth/authority.ts";
import { IdentityBootstrap } from "../server/auth/bootstrap.ts";
import { handoffHttpResponse } from "../server/auth/http_policy.ts";
import { contentVersion } from "../server/hub/merge.ts";
import { processClock } from "../server/observed_time.ts";
import { openVaultCreation } from "../server/vaults/creation.ts";
import {
  createVaultRoutes,
  stripRequestPrefix,
} from "../server/vaults/routes.ts";
import { createUuid } from "../shared/uuid.ts";
import { bootServer, fixtureSignIn, type TestServer } from "./helpers/boot.ts";
import { fixtureGate } from "./helpers/fixture_coordination.ts";
import { withFixtureDirectory } from "./helpers/fixture_layout.ts";
import { type FixtureScope, fixtureScope } from "./helpers/fixture_scope.ts";
import { spawnOwnedChild } from "./helpers/owned_child.ts";
import { DENO } from "./helpers/process_values.ts";
import { prepareCreation } from "./helpers/vault_creation.ts";
import { vaultServicesFixture } from "./helpers/vault_services.ts";
import { done, failed, pending, waitUntil } from "./helpers/wait.ts";
import { bounded } from "./helpers/worker_liveness.ts";

const prefix = "/house";
const alice = { login: "alice", password: "route-password" };
const bob = { login: "bob", password: "other-password" };
const plugin = "vault-race";
const names = ["alpha", "beta"] as const;
const note = "Shared/Race";
const heldResponseTimeoutMs = 30_000;
const controlTimeoutMs = 30_000;

async function serverAt(
  scope: FixtureScope,
  root: string,
  hooks: Pick<
    NonNullable<Parameters<typeof bootServer>[1]>,
    "denoArgs" | "observeOutput"
  > = {},
) {
  return (await scope.acquire(
    () =>
      bootServer({
        GLOBNOTES__VAULTS_BASEPATH: root,
        GLOBNOTES__SERVER_PATHPREFIX: prefix,
      }, { preserveVaultDeclarations: true, ...hooks }),
    (server) => server.close(),
  )).value;
}

function api(
  server: Pick<TestServer, "baseUrl">,
  token: string,
  vault?: string,
) {
  return async (
    resource: string,
    method = "GET",
    body?: unknown,
    signal?: AbortSignal,
  ) => {
    const separator = resource.includes("?") ? "&" : "?";
    const response = await fetch(
      `${server.baseUrl}${prefix}/_/api/${resource}${
        vault ? `${separator}vault=${vault}` : ""
      }`,
      {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      },
    );
    return { status: response.status, body: await response.json() };
  };
}

type Api = ReturnType<typeof api>;
async function ok(call: ReturnType<Api>) {
  const { status, body } = await call;
  assertEquals(status, 200, JSON.stringify(body));
  return body;
}

function creation(name: string) {
  return {
    action: "create",
    operationId: createUuid(),
    name,
    everybodyElse: "none",
  };
}

async function installWorker(root: string) {
  const dir = `${root}/.globnotes/plugins/${plugin}`;
  await Deno.mkdir(`${dir}/endpoints/delayed`, { recursive: true });
  await Deno.writeTextFile(
    `${dir}/manifest.json`,
    JSON.stringify({
      id: plugin,
      runtime: { server: "service.js" },
      capabilities: { read: ["vault"], write: ["vault"] },
    }),
  );
  await Deno.writeTextFile(
    `${dir}/service.js`,
    `
    export function activate(ctx) {
      function command(id, run) {
        ctx.commands.register({ id, label: id, target: "server" }, run);
      }
      command("write", async ({ content }) => {
        const previous = await ctx.data.load();
        await ctx.data.save({ content }, previous.revision);
        return ctx.actions.request("create", {
          path: "Shared/Generated",
          content,
          base: { kind: "absent" },
        });
      });
      command("receipt", async ({ requestId }) => {
        const result = await ctx.actions.result(requestId);
        return { status: result.status, path: result.result?.path ?? null };
      });
      command("metadata", async () => {
        const result = await ctx.metadata.get("Shared/Race.md");
        return { status: result.status, path: result.path, headings: result.headings.map(({ text }) => text) };
      });
    }
  `,
  );
  await Deno.writeTextFile(
    `${dir}/endpoints/delayed/get.js`,
    `
    export default async function (_, ctx) {
      const content = (await ctx.readNote("Shared/Race")).content;
      return { content };
    }
  `,
  );
}

async function command(
  call: Api,
  name: string,
  body: object = {},
  signal?: AbortSignal,
) {
  return (await ok(
    call(`plugin-host/${plugin}/commands/${name}`, "POST", body, signal),
  )).result;
}

async function prepareRaceVault(call: Api) {
  const { policy } = await ok(call("plugin-host"));
  await ok(call(`plugin-host/${plugin}/enabled`, "PUT", {
    enabled: true,
    revision: policy.revision,
    signature: policy.signature,
  }));
  await waitUntil(async () => {
    const { plugins } = await ok(call("plugin-host"));
    const entry = plugins.find((p: { id: string }) => p.id === plugin);
    if (entry?.status === "failed") return failed("Worker failed", entry);
    return entry?.status === "ready" ? done() : pending(entry);
  }, { label: "race fixture Worker is ready" });
  await waitUntil(async () => {
    const status = await ok(call("index-status"));
    if (status.failed) return failed("index failed", status);
    return status.syncing || status.initial ? pending(status) : done();
  }, { label: "race fixture index finished its initial scan" });
}

async function prepareDeliveryGate(root: string, scope: FixtureScope) {
  const directory = `${root}/gates`;
  const preload = `${root}/gate-preload.mjs`;
  await Deno.mkdir(directory);
  const entered = new Map(names.map((name) => [name, fixtureGate(scope)]));
  await Deno.writeTextFile(
    preload,
    `
    import { PluginHost } from ${
      JSON.stringify(new URL("../server/plugins/host.ts", import.meta.url).href)
    };
    const directory = ${JSON.stringify(directory)};
    async function held(name) {
      if (name !== "alpha" && name !== "beta") throw new Error("invalid race witness");
      const filename = directory + "/" + name;
      const watcher = Deno.watchFs(directory);
      try {
        console.log("race fixture held:" + name + ";");
        for (;;) {
          try { Deno.statSync(filename); return; }
          catch (error) { if (!(error instanceof Deno.errors.NotFound)) throw error; }
          if ((await watcher.next()).done) throw new Error("race gate closed");
        }
      } finally {
        watcher.close();
      }
    }
    const invoke = PluginHost.prototype.invoke;
    PluginHost.prototype.invoke = async function (...args) {
      const argument = args[1]?.[0];
      if (argument?.beforeWorker) await held(argument.beforeWorker);
      const result = await invoke.apply(this, args);
      const after = Array.isArray(argument?.query) && new URLSearchParams(argument.query).get("holdResult");
      if (after) await held(after);
      return result;
    };
  `,
  );
  let stdout = "";
  return {
    hooks: {
      denoArgs: ["--preload", preload],
      observeOutput(channel: "stdout" | "stderr", chunk: string) {
        if (channel !== "stdout") return;
        stdout += chunk;
        for (const [name, gate] of entered) {
          if (stdout.includes(`race fixture held:${name};`)) gate.resolve();
        }
      },
    },
    reached: () =>
      Promise.all(
        names.map((name) =>
          bounded(entered.get(name)!.promise, `real ${name} Worker hold`)
        ),
      ),
    release: (name: typeof names[number]) =>
      Deno.writeTextFile(`${directory}/${name}`, "release"),
  };
}

function holdRequest<T>(start: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  const result = start(controller.signal);
  result.catch(() => {}); // The test joins this request after releasing its gate.
  return { controller, result };
}

async function withControlDeadline<T>(
  run: (signal: AbortSignal) => Promise<T>,
) {
  const controller = new AbortController();
  const cancelDeadline = processClock.deadline(
    controlTimeoutMs,
    () => controller.abort(new Error("Timed out waiting for pre-release HTTP")),
  );
  try {
    return await run(controller.signal);
  } finally {
    cancelDeadline();
    controller.abort();
  }
}

async function cleanUpHeldRequests(
  gate: Awaited<ReturnType<typeof prepareDeliveryGate>>,
  requests: readonly ReturnType<typeof holdRequest>[],
) {
  for (const { controller } of requests) controller.abort();
  const releases = await Promise.allSettled(names.map(gate.release));
  await Promise.allSettled(requests.map(({ result }) => result));
  for (const release of releases) {
    if (release.status === "rejected") throw release.reason;
  }
}

async function preparePair(root: string, scope: FixtureScope) {
  await installWorker(root);
  const bobId = await fixtureScope(async (initial) => {
    const f = await prepareCreation(root, initial);
    for (const name of names) {
      const created = await f.post(creation(name));
      assertEquals((await created.json()).status, "available");
    }
    return f.sessions.accounts.byLogin(bob.login)!.id;
  });
  for (const name of names) {
    await Deno.mkdir(`${root}/${name}/Shared`);
    await Deno.writeTextFile(
      `${root}/${name}/${note}.md`,
      `# ${name}\n\ninitial`,
    );
    // Opt in to the race Worker only. The bundled backup plugin deletes its
    // staging files after a save, which makes durable replay report a gap.
    await Deno.writeTextFile(
      `${root}/${name}/.globnotes/config.toml`,
      "[plugins]\nautoenable = false\n",
      { createNew: true },
    );
  }
  const gate = await prepareDeliveryGate(root, scope);
  const server = await serverAt(scope, root, gate.hooks);
  const token = await fixtureSignIn(server.baseUrl, alice, prefix);
  const calls = names.map((name) => api(server, token, name));
  await Promise.all(calls.map(prepareRaceVault));
  return { server, calls, bobId, gate };
}

async function waitForReceipt(call: Api, requestId: string) {
  return await waitUntil(async () => {
    const receipt = await command(call, "receipt", { requestId });
    return ["accepted", "running"].includes(receipt.status)
      ? pending(receipt)
      : done(receipt);
  }, { label: "plugin action receipt reached a terminal status" });
}

Deno.test("vault races: overlapping same-path saves and same-ID Worker actions publish only to their own vault", () =>
  withFixtureDirectory(async (root, scope) => {
    const { calls, gate } = await preparePair(root, scope);
    const heading = (name: string) => `${name} updated`;
    const content = (name: string) =>
      `# ${heading(name)}\n\n${name}savedcanary`;
    const cursors = await Promise.all(
      calls.map(async (call) => (await ok(call("changes?poll=1"))).next),
    );
    const waiting = calls.map((call, i) =>
      holdRequest((signal) =>
        command(call, "write", {
          beforeWorker: names[i],
          content: `${names[i]}workercanary`,
        }, signal)
      )
    );
    try {
      await gate.reached();
      const saved = await withControlDeadline((signal) =>
        Promise.all(calls.map(async function saveNote(call, i) {
          const { version } = await ok(
            call(`notes/${note}`, "GET", undefined, signal),
          );
          return await ok(call(`notes/${note}`, "PATCH", {
            // Keep this a same-path save when the H1 changes.
            newPath: note,
            newContent: content(names[i]),
            base: { kind: "version", version },
          }, signal));
        }))
      );
      assertEquals(
        saved.map(({ content }: { content: string }) => content),
        names.map(content),
      );

      // Both callbacks were blocked while the saves completed. Finish beta
      // before releasing alpha, then check each producer's receipt in both.
      const requests = [];
      for (const i of [1, 0]) {
        await gate.release(names[i]);
        const response = await bounded(
          waiting[i].result,
          `receive ${names[i]}'s released Worker write response`,
          heldResponseTimeoutMs,
        );
        requests[i] = response.requestId as string;
        assertEquals(await waitForReceipt(calls[i], requests[i]), {
          status: "completed",
          path: "Shared/Generated",
        });
      }
      assertNotEquals(requests[0], requests[1]);
      for (const [i, name] of names.entries()) {
        const call = calls[i];
        const sibling = names[1 - i];
        const generated = `${name}workercanary`;
        assertEquals(
          await command(call, "receipt", { requestId: requests[1 - i] }),
          {
            status: "unavailable",
            path: null,
          },
        );
        assertEquals(
          await Promise.all(
            [`${note}.md`, "Shared/Generated.md"].map((path) =>
              Deno.readTextFile(`${root}/${name}/${path}`)
            ),
          ),
          [content(name), generated],
        );
        const data = JSON.parse(
          await Deno.readTextFile(
            `${root}/${name}/.globnotes/plugin-data/${plugin}/data.json`,
          ),
        );
        assertEquals([data.revision, data.values], [1, { content: generated }]);
        for (
          const [term, paths] of [
            [`${name}savedcanary`, [note]],
            [generated, ["Shared/Generated"]],
            [`${sibling}savedcanary`, []],
            [`${sibling}workercanary`, []],
          ] as const
        ) {
          const rows = await ok(call(`search?term=${term}`));
          assertEquals(rows.map(({ path }: { path: string }) => path), paths);
        }
        assertEquals(await command(call, "metadata"), {
          status: "ready",
          path: `${note}.md`,
          headings: [heading(name)],
        });
        const cursor = cursors[i];
        const changes = await ok(call(`changes?poll=1&since=${cursor}`));
        assert(
          !changes.gap,
          `${name} change feed reset after cursor ${cursor}: ${
            JSON.stringify(changes)
          }`,
        );
        assertEquals(
          changes.entries.map(({ seq: _seq, ...entry }: { seq: number }) =>
            entry
          ),
          [
            {
              path: `${note}.md`,
              kind: "modified",
              hash: contentVersion(content(name)),
              peer: "globnotes",
            },
            {
              path: "Shared/Generated.md",
              kind: "created",
              hash: contentVersion(generated),
              peer: "globnotes",
            },
          ],
          `${name} file changes after cursor ${cursor}`,
        );
      }
    } finally {
      await cleanUpHeldRequests(gate, waiting);
    }
  }));

async function grant(
  call: Api,
  accountId: string,
  level: "view" | "none",
  signal?: AbortSignal,
) {
  const { revision, signature, everybody, grants } = await ok(
    call("access", "GET", undefined, signal),
  );
  await ok(call("access", "PUT", {
    everybody,
    grants: { ...grants, [accountId]: level },
    revision,
    signature,
    updateId: createUuid(),
  }, signal));
}

Deno.test("vault races: revocation before a held Worker read replies suppresses only the retired vault disclosure", () =>
  withFixtureDirectory(async (root, scope) => {
    const { server, calls, bobId, gate } = await preparePair(root, scope);
    await Promise.all(calls.map((call) => grant(call, bobId, "view")));
    const token = await fixtureSignIn(server.baseUrl, bob, prefix);
    const member = names.map((name) => api(server, token, name));
    const paths = names.map((name) => `${root}/${name}/${note}.md`);
    const bytes = await Promise.all(paths.map((path) => Deno.readFile(path)));
    const reads = member.map((call, i) =>
      holdRequest((signal) =>
        call(
          `plugins/${plugin}/delayed?holdResult=${names[i]}`,
          "GET",
          undefined,
          signal,
        )
      )
    );
    try {
      await gate.reached();
      await withControlDeadline(async function revokeAccess(signal) {
        await grant(calls[0], bobId, "none", signal);
        assertEquals(
          await member[0](`notes/${note}`, "GET", undefined, signal),
          {
            status: 404,
            body: { detail: "Not Found" },
          },
        );
      });
      await Promise.all(names.map(gate.release));
      const responses = await bounded(
        Promise.all(reads.map(({ result }) => result)),
        "receive both released Worker read responses",
        heldResponseTimeoutMs,
      );
      assertEquals(responses, [
        {
          status: 409,
          body: {
            detail:
              "Access policy changed while this operation was pending; it was not applied.",
            code: "operation_conflict",
          },
        },
        { status: 200, body: { content: "# beta\n\ninitial" } },
      ]);
      assertEquals(
        await Promise.all(paths.map((path) => Deno.readFile(path))),
        bytes,
      );
      const visible = await ok(api(server, token)("vaults"));
      assertEquals(visible.vaults.map(({ name }: { name: string }) => name), [
        "beta",
      ]);
    } finally {
      await cleanUpHeldRequests(gate, reads);
    }
  }));

async function mountCreationRouter(
  scope: FixtureScope,
  routes: ReturnType<typeof createVaultRoutes>,
  pathPrefix = "",
) {
  const router = await pathfinder({
    roots: [new URL("../server/api/endpoints/", import.meta.url)],
    app: { vaultRoutes: routes },
  });
  const server = (await scope.acquire(
    () =>
      Deno.serve(
        { hostname: "127.0.0.1", port: 0, onListen() {} },
        async (request) => {
          const local = stripRequestPrefix(request, pathPrefix);
          return local
            ? handoffHttpResponse(await router(local))
            : new Response(null, { status: 404 });
        },
      ),
    (http) => http.shutdown(),
  )).value;
  return { baseUrl: `http://127.0.0.1:${server.addr.port}` };
}

async function serveCompetingCreation(
  root: string,
  scope: FixtureScope,
  beforeOpen: () => Promise<void> | undefined,
) {
  const { registry, services, sessions, lifetime, config, env } =
    vaultServicesFixture(root, scope, undefined, {}, undefined, {
      routableAccounts: true,
    });
  const bootstrap = new IdentityBootstrap(sessions.accounts, sessions, {
    lease: lifetime,
    legacy: () => false,
  });
  scope.defer(() => bootstrap.dispose());
  const account = new OwnAccount(
    new InstanceAuthority(sessions, () => null, lifetime),
  );
  const creation = openVaultCreation({
    registry,
    runtime: {
      ...services,
      async open(id) {
        await beforeOpen();
        return await services.open(id);
      },
    },
    sessions,
    env,
    metadataBase: config.metadata.path,
    prefix,
  });
  scope.defer(() => creation.close());
  return await mountCreationRouter(
    scope,
    createVaultRoutes({
      registry,
      services,
      prefix,
      release: { version: null, revision: null },
      instance: { sessions, lifetime, account, bootstrap },
      shell: () => new Response("shell"),
      creation,
    }),
    prefix,
  );
}

Deno.test("vault races: concurrent creation and confirmed adoption each publish one replayable receipt", () =>
  withFixtureDirectory(async (root, scope) => {
    await Deno.mkdir(`${root}/family`);
    await Deno.writeTextFile(
      `${root}/family/Old.md`,
      "untouched adoption bytes",
    );
    let beforeOpen: (() => Promise<void>) | undefined;
    const server = await serveCompetingCreation(
      root,
      scope,
      () => beforeOpen?.(),
    );
    const token = await fixtureSignIn(server.baseUrl, alice, prefix);
    const call = api(server, token);
    const competing = (name: string) => [creation(name), creation(name)];
    const kept = [];
    for (const name of ["studio", "family"]) {
      let inputs = competing(name);
      // Adoption tickets bind the registry revision. Issue both against the
      // same revision, after the independent studio creation settles.
      if (name === "family") {
        inputs = await Promise.all(inputs.map(async (input) => {
          const response = await call("vaults", "POST", input);
          assertEquals([response.status, response.body.status], [
            409,
            "adoption_required",
          ]);
          return {
            ...input,
            action: "adopt",
            confirmation: response.body.confirmation,
          };
        }));
      }
      const entered = fixtureGate(scope);
      const release = fixtureGate(scope);
      beforeOpen = function holdRegistrationReply() {
        entered.resolve();
        return release.promise;
      };
      let firstFinished = false;
      const first = holdRequest((signal) =>
        call("vaults", "POST", inputs[0], signal).finally(() => {
          firstFinished = true;
        })
      );
      let receipt;
      try {
        // Creation has a synchronous journal/registry transaction. Hold the
        // first POST at the awaited service open, with registration durable.
        await bounded(entered.promise, `${name} reached service open`);
        const rival = await withControlDeadline((signal) =>
          call("vaults", "POST", inputs[1], signal)
        );
        assertEquals([rival.status, rival.body.detail], [
          409,
          "Vault creation conflicts with the current operation or folder.",
        ]);
        assert(!firstFinished, `${name} first POST settled before its rival`);
        release.resolve();
        receipt = await bounded(ok(first.result), `${name} first POST reply`);
      } finally {
        beforeOpen = undefined;
        release.resolve();
        first.controller.abort();
        await Promise.allSettled([first.result]);
      }
      assertEquals([
        receipt.status,
        receipt.canonicalUrl,
        receipt.operationId,
        receipt.effects,
      ], [
        "available",
        `${prefix}/${inputs[0].name}/`,
        inputs[0].operationId,
        { directory: true, acl: true, registered: true, available: true },
      ]);
      assertEquals(await ok(call("vaults", "POST", inputs[0])), receipt);
      kept.push([inputs[0].name, receipt.vaultId]);
    }
    const { vaults } = await ok(call("vaults"));
    assertEquals(
      vaults.map(({ name, id }: { name: string; id: string }) => [name, id]),
      kept.reverse(),
    );
    assertEquals(
      await Deno.readTextFile(`${root}/family/Old.md`),
      "untouched adoption bytes",
    );
  }));

function crashMarker(root: string) {
  return `${root}/crash-checkpoint.txt`;
}

// A child process mounts the actual router with the existing creation
// checkpoint seam. The parent kills the held child after observing the marker.
async function crashAt(
  root: string,
  name: string,
  operationId: string,
  phase: string,
) {
  await fixtureScope(async (scope) => {
    const fixture = await prepareCreation(root, scope, {
      checkpoint(current) {
        if (current !== phase) return;
        Deno.writeTextFileSync(crashMarker(root), current, { createNew: true });
        // A synchronous hold keeps the journal at this exact checkpoint.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        throw new Error("Crash checkpoint resumed before process termination");
      },
    });
    const server = await mountCreationRouter(scope, fixture.routes);
    const url = `${server.baseUrl}/_/api/vaults`;
    const input = { ...creation(name), operationId };
    const send = (body: object) =>
      fetch(url, {
        method: "POST",
        headers: { ...fixture.headers, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const reply = await send(input);
    const result = await reply.json();
    assertEquals(name, "family", "creation should exit before the HTTP reply");
    assertEquals([reply.status, result.status], [409, "adoption_required"]);
    const adoption = await send({
      ...input,
      action: "adopt",
      confirmation: result.confirmation,
    });
    throw new Error(
      `Expected interruption before HTTP reply: ${await adoption.text()}`,
    );
  });
}

async function interruptCreation(
  scope: FixtureScope,
  root: string,
  name: string,
  operationId: string,
  phase: string,
) {
  const child = (await spawnOwnedChild(scope, DENO, {
    args: [
      "run",
      "--allow-all",
      "--unstable-worker-options",
      fromFileUrl(import.meta.url),
      "--crash-at",
      root,
      name,
      operationId,
      phase,
    ],
    stdout: "null",
    stderr: "piped",
  })).value;
  const stderr = new Response(child.stderr).text();
  scope.defer(() => stderr);
  const reached = await waitUntil(async () => {
    try {
      const marker = await Deno.readTextFile(crashMarker(root));
      return marker === phase ? done(marker) : pending({ phase, marker });
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      return pending({ phase });
    }
  }, { label: `vault creation checkpoint ${phase}`, children: [child] });
  assertEquals(reached, phase);
  assertEquals(child.signal("SIGKILL"), true);
  const status = await child.exited;
  assertEquals(
    [status.success, status.signal],
    [false, "SIGKILL"],
    await stderr,
  );
}

for (
  const [name, origin, point, journalPhase] of [
    ["studio", "created", "acl-installed", "directory"],
    ["family", "adopted", "registry-installed", "acl"],
  ]
) {
  Deno.test(`vault races: actor replay after restart settles ${origin} vault interrupted at ${point} without replacing files or ACL`, () =>
    withFixtureDirectory(async (root, scope) => {
      const folder = `${root}/${name}`;
      const keeper = `${root}/family`;
      const existing = new Uint8Array([70, 97, 109, 105, 108, 121, 10]);
      await Deno.mkdir(keeper);
      await Deno.writeFile(`${keeper}/Old.md`, existing);
      const input = creation(name);
      await interruptCreation(
        scope,
        root,
        input.name,
        input.operationId,
        point,
      );
      const journal = `${root}/.globnotes/vault-creation.json`;
      const interruptedJournal = await Deno.readTextFile(journal);
      const [interrupted] = JSON.parse(interruptedJournal).operations;
      assertEquals([
        interrupted.phase,
        interrupted.origin,
        interrupted.operationId,
      ], [
        journalPhase,
        origin,
        input.operationId,
      ]);
      const acl = `${folder}/.globnotes/access.json`;
      const storedAcl = await Deno.readFile(acl);
      const server = await serverAt(scope, root);
      const token = await fixtureSignIn(server.baseUrl, alice, prefix);
      const call = api(server, token);

      // Startup opens registered vaults but leaves the actor's journal alone.
      assertEquals(await Deno.readTextFile(journal), interruptedJournal);
      const beforeReplay = await ok(call("vaults"));
      assertEquals(
        beforeReplay.vaults.map((
          { name, id, status }: { name: string; id: string; status: string },
        ) => [name, id, status]),
        origin === "adopted" ? [[name, interrupted.vaultId, "active"]] : [],
      );
      if (origin === "adopted") {
        assertEquals(
          (await ok(api(server, token, name)("notes/Old"))).content,
          "Family\n",
        );
      }

      const receipt = await ok(call("vaults", "POST", input));
      const [settled] = JSON.parse(await Deno.readTextFile(journal)).operations;
      assertEquals([settled.vaultId, settled.phase], [
        receipt.vaultId,
        "published",
      ]);
      assertEquals([
        receipt.vaultId,
        receipt.status,
        receipt.operationId,
        receipt.canonicalUrl,
      ], [
        interrupted.vaultId,
        "available",
        input.operationId,
        `${prefix}/${name}/`,
      ]);
      assertEquals(await ok(call("vaults", "POST", input)), receipt);
      const { vaults } = await ok(call("vaults"));
      assertEquals(
        vaults.map(({ name, id }: { name: string; id: string }) => [name, id]),
        [
          [name, receipt.vaultId],
        ],
      );
      if (origin === "adopted") {
        assertEquals(
          (await ok(api(server, token, name)("notes/Old"))).content,
          "Family\n",
        );
      }
      assertEquals(await Deno.readFile(`${keeper}/Old.md`), existing);
      assertEquals(await Deno.readFile(acl), storedAcl);
    }));
}

if (import.meta.main && Deno.args[0] === "--crash-at") {
  const [, root, name, operationId, phase] = Deno.args;
  await crashAt(root, name, operationId, phase);
}
