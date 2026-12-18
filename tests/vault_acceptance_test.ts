// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
} from "@std/assert";
import { createUuid } from "../shared/uuid.ts";
import { contentVersion } from "../server/hub/merge.ts";
import { processClock } from "../server/observed_time.ts";
import { bootServer, fixtureSignIn, type TestServer } from "./helpers/boot.ts";
import { directoryNames } from "./helpers/directory_names.ts";
import { withFixtureDirectory } from "./helpers/fixture_layout.ts";
import type { FixtureScope } from "./helpers/fixture_scope.ts";
import { fixturePage } from "./helpers/plugin_fixture.ts";
import { done, failed, pending, waitUntil } from "./helpers/wait.ts";

const owner = { login: "vault-owner", password: "vault-fixture-password" };
const firstAccount = {
  GLOBNOTES__ACCOUNTS_FIRST_LOGIN: owner.login,
  GLOBNOTES__ACCOUNTS_FIRST_PASSWORD: owner.password,
};
const names = ["alpha", "beta"] as const;

async function start(
  scope: FixtureScope,
  root: string,
  env: Record<string, string>,
  cwd?: string,
) {
  return (await scope.acquire(
    () =>
      bootServer({
        GLOBNOTES__VAULTS_BASEPATH: root,
        ...firstAccount,
        ...env,
      }, { preserveVaultDeclarations: true, cwd }),
    (server) => server.close(),
  )).value;
}

function request(
  server: TestServer,
  path: string,
  { token, method, body, headers, signal }: {
    token?: string;
    method?: string;
    body?: object;
    headers?: HeadersInit;
    signal?: AbortSignal;
  } = {},
) {
  const allHeaders = new Headers(headers);
  if (token) allHeaders.set("authorization", `Bearer ${token}`);
  if (body) allHeaders.set("content-type", "application/json");
  return fetch(`${server.baseUrl}${path}`, {
    method,
    headers: allHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
}

async function json(response: Response, status = 200) {
  const body = await response.json();
  assertEquals(response.status, status, JSON.stringify(body));
  return body;
}

function api(
  server: TestServer,
  token?: string,
  vault?: string,
  signal?: AbortSignal,
) {
  return (path: string, method = "GET", body?: object) =>
    request(
      server,
      `/_/api/${path}${
        vault ? `${path.includes("?") ? "&" : "?"}vault=${vault}` : ""
      }`,
      { token, method, body, signal },
    );
}

async function indexReady(call: ReturnType<typeof api>) {
  await waitUntil(async () => {
    const status = await json(await call("index-status"));
    if (status.failed) return failed("index failed", status);
    return status.syncing || status.initial ? pending(status) : done();
  }, { label: "vault index finished its initial scan" });
}

async function save(
  call: ReturnType<typeof api>,
  path: string,
  newContent: string,
) {
  const { version } = await json(await call(`notes/${path}`));
  const saved = await json(
    await call(`notes/${path}`, "PATCH", {
      newContent,
      base: { kind: "version", version },
    }),
  );
  assertEquals(saved.content, newContent);
  return saved;
}

async function raw(server: TestServer, path: string, token?: string) {
  const reply = await request(server, path, { token });
  assertEquals(reply.status, 200);
  return new Uint8Array(await reply.arrayBuffer());
}

async function readChangesThrough(
  reader: ReadableStreamDefaultReader<string>,
  markerPath: string,
) {
  const changes: Array<
    { wireId: number; payload: { seq: number; path: string } }
  > = [];
  let text = "";
  for (;;) {
    const part = await reader.read();
    assert(!part.done, `change stream ended before ${markerPath}`);
    text += part.value;
    let end;
    while ((end = text.indexOf("\n\n")) >= 0) {
      const frame = text.slice(0, end);
      text = text.slice(end + 2);
      const change = /^id: (\d+)\nevent: change\ndata: (.+)$/.exec(frame);
      if (change) {
        const payload = JSON.parse(change[2]);
        changes.push({ wireId: Number(change[1]), payload });
        if (payload.path === markerPath) return changes;
      } else {
        assert(!/^event: (change|reset)$/m.test(frame), frame);
      }
    }
  }
}

async function checkVaultStreams(
  server: TestServer,
  token: string,
  notePath: string,
  savedContent: (name: string) => string,
) {
  const streams = new AbortController();
  const vaults = names.map((name) => ({
    name,
    call: api(server, token, name, streams.signal),
    marker: {
      path: `Shared/${name}-stream-marker`,
      content: `${name} stream marker`,
    },
    sentinel: {
      path: `Shared/${name}-stream-sentinel`,
      content: `${name} stream sentinel`,
    },
    next: 0,
    reader: undefined as ReadableStreamDefaultReader<string> | undefined,
  }));

  async function runPhase(
    work: (vault: typeof vaults[number]) => Promise<void>,
  ) {
    await Promise.allSettled(vaults.map(async function run(vault) {
      try {
        await work(vault);
      } catch (error) {
        streams.abort(error);
      }
    }));
    streams.signal.throwIfAborted();
  }

  const cancelDeadline = processClock.deadline(
    30_000,
    () =>
      streams.abort(new Error("Timed out waiting for both vault SSE changes")),
  );
  try {
    await runPhase(async function openStream(vault) {
      const { next } = await json(await vault.call("changes?poll=1"));
      vault.next = next;
      const reply = await request(
        server,
        `/_/api/changes?vault=${vault.name}&since=${next}`,
        {
          token,
          headers: { accept: "text/event-stream" },
          signal: streams.signal,
        },
      );
      vault.reader = reply.body?.pipeThrough(new TextDecoderStream())
        .getReader();
      assertEquals([reply.status, reply.headers.get("content-type")], [
        200,
        "text/event-stream",
      ]);
    });
    await runPhase(async function saveNote({ name, call }) {
      await save(call, notePath, savedContent(name));
    });
    // Start the sentinels only after both markers commit. Each stream's
    // sentinel then bounds a window that includes both saves and both markers.
    for (const phase of ["marker", "sentinel"] as const) {
      await runPhase(async function writeMarker(vault) {
        await json(await vault.call("notes", "POST", vault[phase]));
      });
    }
    await runPhase(async function checkStream(
      { name, next, reader, marker, sentinel },
    ) {
      assert(reader, `${name} change stream has no body`);
      const changes = await readChangesThrough(reader, `${sentinel.path}.md`);
      assertEquals(
        changes.map(({ payload: { seq: _seq, ...file } }) => file),
        [
          {
            path: `${notePath}.md`,
            kind: "modified",
            hash: contentVersion(savedContent(name)),
            peer: "globnotes",
          },
          ...[marker, sentinel].map(({ path, content }) => ({
            path: `${path}.md`,
            kind: "created",
            hash: contentVersion(content),
            peer: "globnotes",
          })),
        ],
        `${name} file events through its post-markers sentinel`,
      );
      // Cursor IDs advance over hub entries that may not be browser-visible.
      let cursor = next;
      for (const { wireId, payload } of changes) {
        assertEquals(wireId, payload.seq, `${name} SSE wire ID`);
        assert(
          Number.isSafeInteger(wireId) && wireId > cursor,
          `${name} SSE cursor`,
        );
        cursor = wireId;
      }
    });
  } finally {
    await Promise.allSettled(
      vaults.map(async function cancelReader({ reader }) {
        try {
          await reader?.cancel();
        } catch (error) {
          // A fetch abort may already have errored the reader.
          streams.abort(error);
        }
      }),
    );
    cancelDeadline();
  }
  streams.signal.throwIfAborted();
}

function registryEntries(root: string) {
  return JSON.parse(Deno.readTextFileSync(`${root}/vaults.json`)).vaults as {
    id: string;
    name: string;
    origin: string;
  }[];
}

for (const relocated of [false, true]) {
  Deno.test(
    `vault acceptance: equal note, search, file and SSE paths stay isolated with ${
      relocated ? "relocated" : "default"
    } metadata`,
    () =>
      withFixtureDirectory(async (root, scope) => {
        const metaBase = `${root}/metadata`;
        const instance = relocated ? `${metaBase}/_` : `${root}/.globnotes`;
        const notes = "Shared/Doc";
        const attachment = "Shared/payload.bin";
        const content = (name: string, revision: string) =>
          `# ${name}\n\n${revision} #${name}tag\n`;
        const expectedBytes = {
          alpha: new Uint8Array([0, 17, 255]),
          beta: new Uint8Array([0, 34, 254]),
        };
        if (relocated) await Deno.mkdir(metaBase);
        for (const name of names) {
          await Deno.mkdir(`${root}/${name}/Shared`, { recursive: true });
          await Deno.writeTextFile(
            `${root}/${name}/${notes}.md`,
            content(name, "initial"),
          );
          await Deno.writeFile(
            `${root}/${name}/${attachment}`,
            expectedBytes[name],
          );
        }
        const env = {
          GLOBNOTES_ALPHA_PATH: `${root}/alpha`,
          GLOBNOTES_BETA_PATH: `${root}/beta`,
          GLOBNOTES_ALPHA_ADMIN: owner.login,
          GLOBNOTES_BETA_ADMIN: owner.login,
          // This stream asserts every file event; backup churn has its own test.
          GLOBNOTES_ALPHA_PLUGINS_AUTOENABLE: "false",
          GLOBNOTES_BETA_PLUGINS_AUTOENABLE: "false",
          ...(relocated ? { GLOBNOTES__METADATA_PATH: metaBase } : {}),
        };
        const server = await start(scope, root, env);
        const token = await fixtureSignIn(server.baseUrl, owner);
        await setEverybody(api(server, token, "alpha"), "view");
        await setEverybody(api(server, token, "beta"), "edit");
        const initialList = await json(await api(server, token)("vaults"));
        assertEquals(initialList.layout.mode, "named");
        assertEquals(
          initialList.vaults.map((
            { name, status }: { name: string; status: string },
          ) => [name, status]),
          [["alpha", "active"], ["beta", "active"]],
        );
        assertNotEquals(initialList.vaults[0].id, initialList.vaults[1].id);
        const registry = registryEntries(instance);
        for (const [index, name] of names.entries()) {
          const call = api(server, token, name);
          const sibling = names[1 - index];
          await indexReady(call);
          assertEquals(
            (await json(await call(`notes/${notes}`))).content,
            content(name, "initial"),
          );
          for (
            const [term, paths] of [[`#${name}tag`, [notes]], [
              `#${sibling}tag`,
              [],
            ]]
          ) {
            const rows = await json(
              await call(`search?term=${encodeURIComponent(String(term))}`),
            );
            assertEquals(rows.map(({ path }: { path: string }) => path), paths);
          }
          assertEquals(
            await raw(server, `/${name}/${attachment}`, token),
            expectedBytes[name],
          );
        }

        await checkVaultStreams(
          server,
          token,
          notes,
          (name) => content(name, "saved"),
        );

        const acls = names.map((name) =>
          relocated
            ? `${metaBase}/${name}/access.json`
            : `${root}/${name}/.globnotes/access.json`
        );
        const aclBytes = await Promise.all(
          acls.map((path) => Deno.readFile(path)),
        );
        await server.close();
        assertEquals(server.status()?.code, 0);
        const restarted = await start(scope, root, env);
        assertEquals(
          await json(await api(restarted, token)("vaults")),
          initialList,
        );
        assertEquals(registryEntries(instance), registry);
        assertEquals(
          await Promise.all(acls.map((path) => Deno.readFile(path))),
          aclBytes,
        );
        for (const name of names) {
          assertEquals(
            (await json(await api(restarted, token, name)(`notes/${notes}`)))
              .content,
            content(name, "saved"),
          );
          assertEquals(
            await Deno.readTextFile(`${root}/${name}/${notes}.md`),
            content(name, "saved"),
          );
          assertEquals(
            await raw(restarted, `/${name}/${attachment}`, token),
            expectedBytes[name],
          );
          assertEquals(
            await Deno.readFile(`${root}/${name}/${attachment}`),
            expectedBytes[name],
          );
        }
      }),
  );
}

Deno.test("vault acceptance: declared, created and explicitly adopted vaults retain their identities and ACLs", () =>
  withFixtureDirectory(async (root, scope) => {
    const kept = "# Existing family note\n";
    const family = `${root}/family`;
    await Deno.mkdir(`${root}/alpha`);
    await Deno.mkdir(family);
    await Deno.writeTextFile(`${family}/Old.md`, kept);
    const env = {
      GLOBNOTES_ALPHA_PATH: `${root}/alpha`,
      GLOBNOTES_ALPHA_ADMIN: owner.login,
    };
    const server = await start(scope, root, env);
    const token = await fixtureSignIn(server.baseUrl, owner);
    const instance = `${root}/.globnotes`;
    const [declared] = registryEntries(instance);
    assertEquals([declared.name, declared.origin], ["alpha", "declaration"]);
    const call = api(server, token);
    const create = {
      action: "create",
      operationId: createUuid(),
      name: "created",
      everybodyElse: "view",
    };
    const created = await json(await call("vaults", "POST", create));
    assertEquals([created.status, created.canonicalUrl], [
      "available",
      "/created/",
    ]);
    const inspect = {
      ...create,
      name: "family",
      operationId: createUuid(),
      everybodyElse: "edit",
    };
    const prompt = await json(await call("vaults", "POST", inspect), 409);
    assertEquals(prompt.status, "adoption_required");
    assertEquals(registryEntries(instance).map(({ name }) => name), [
      "alpha",
      "created",
    ]);
    await assertRejects(
      () => Deno.stat(`${family}/.globnotes`),
      Deno.errors.NotFound,
    );
    assertEquals(await Deno.readTextFile(`${family}/Old.md`), kept);
    const adopted = await json(
      await call("vaults", "POST", {
        ...inspect,
        action: "adopt",
        confirmation: prompt.confirmation,
      }),
    );
    assertEquals([adopted.status, adopted.canonicalUrl], [
      "available",
      "/family/",
    ]);
    const expected = [
      ["alpha", declared.id, "declaration"],
      ["created", created.vaultId, "created"],
      ["family", adopted.vaultId, "adopted"],
    ];
    assertEquals(new Set(expected.map(([, id]) => id)).size, 3);
    const policyPaths = ["created", "family"].map((name) =>
      `${root}/${name}/.globnotes/access.json`
    );
    const policies = await Promise.all(
      policyPaths.map((path) => Deno.readTextFile(path)),
    );
    const account = await json(await call("account"));
    assertEquals(
      policies.map((text) => {
        const { everybody, grants } = JSON.parse(text);
        return [everybody, grants];
      }),
      [["view", { [account.id]: "admin" }], ["edit", {
        [account.id]: "admin",
      }]],
    );
    await server.close();
    const restarted = await start(scope, root, env);
    assertEquals(
      registryEntries(instance).map((
        { id, name, origin },
      ) => [name, id, origin]),
      expected,
    );
    const { vaults } = await json(await api(restarted, token)("vaults"));
    assertEquals(
      vaults.map((
        row: {
          name: string;
          id: string;
          capabilities: { canManageVault: boolean };
        },
      ) => [row.name, row.id, row.capabilities.canManageVault]),
      expected.map(([name, id]) => [name, id, true]),
    );
    assertEquals(
      await Promise.all(policyPaths.map((path) => Deno.readTextFile(path))),
      policies,
    );
    assertEquals(
      (await json(await api(restarted, token, "family")("notes/Old"))).content,
      kept,
    );
    assertEquals(await Deno.readTextFile(`${family}/Old.md`), kept);
  }));

async function setEverybody(call: ReturnType<typeof api>, everybody: string) {
  const { grants, revision, signature } = await json(await call("access"));
  return await json(
    await call("access", "PUT", {
      everybody,
      grants,
      revision,
      signature,
      updateId: createUuid(),
    }),
  );
}

async function enable(call: ReturnType<typeof api>, id: string) {
  const catalog = await json(await call("plugin-host"));
  const { revision, signature } = catalog.policy;
  await json(
    await call(`plugin-host/${id}/enabled`, "PUT", {
      enabled: true,
      revision,
      signature,
    }),
  );
  await readyPlugin(call, id);
}

async function readyPlugin(call: ReturnType<typeof api>, id: string) {
  return await waitUntil(async () => {
    const { plugins } = await json(await call("plugin-host"));
    const item = plugins.find((item: { id: string }) => item.id === id);
    if (item?.status === "failed") return failed(`plugin '${id}' failed`, item);
    return item?.status === "ready" ? done(item) : pending(item);
  }, { label: `real Worker for ${id} to reach ready` });
}

const localPlugin = "vault-acceptance";
async function installProbe(root: string) {
  const dir = `${root}/.globnotes/plugins/${localPlugin}`;
  const foreign = `${root}/beta`;
  const external = `${root}/external`;
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(
    `${dir}/manifest.json`,
    JSON.stringify({
      id: localPlugin,
      runtime: { server: "service.js" },
      settings: [fixturePage],
      capabilities: {
        read: ["vault"],
        filesystem: { read: [foreign, external], write: [foreign, external] },
      },
    }),
  );
  await Deno.writeTextFile(
    `${dir}/service.js`,
    `
    export function activate(ctx) {
      function command(id, run) {
        ctx.commands.register({ id, label: id, target: "server" }, run);
      }
      command("store", async (value) => {
        const current = await ctx.data.load();
        await ctx.data.save({ value }, current.revision);
        return (await ctx.data.load()).values;
      });
      command("inspect", async () => ({
        settings: (await ctx.settings.read()).values.preferences,
        data: (await ctx.data.load()).values,
      }));
      command("folder", async ({ target }) => {
        const outcome = async (run) => {
          try { return await run(); }
          catch (error) { return error.code; }
        };
        return {
          read: await outcome(async () =>
            new TextDecoder().decode(await ctx.fs.readFile(target + "/Guard.txt"))),
          write: await outcome(async () => {
            await ctx.fs.writeFile(target + "/New.txt", new Uint8Array([6, 2]), {
              expect: { kind: "absent" },
            });
            return "written";
          }),
        };
      });
    }
  `,
  );
}

async function pluginCommand(
  call: ReturnType<typeof api>,
  id: string,
  command: string,
  input: object = {},
) {
  return (await json(
    await call(`plugin-host/${id}/commands/${command}`, "POST", input),
  )).result;
}

async function pluginSettings(
  call: ReturnType<typeof api>,
  id: string,
  page: string,
  values: object,
) {
  const endpoint = `plugin-host/${id}/settings/${page}`;
  const { revision } = await json(await call(endpoint));
  const saved = await json(await call(endpoint, "PUT", { values, revision }));
  assertEquals([saved.revision, saved.values], [revision + 1, values]);
}

Deno.test("vault acceptance: nested content follows parent access while reserved roots, symlinks and foreign grants stay closed", () =>
  withFixtureDirectory(async (root, scope) => {
    const parent = `${root}/alpha`;
    const child = `${parent}/Nested`;
    const sibling = `${root}/beta`;
    const external = `${root}/external`;
    await Deno.mkdir(`${child}/.globnotes`, { recursive: true });
    await Deno.mkdir(sibling);
    await Deno.mkdir(external);
    const nested = "# Nested\n\nnestedcanary";
    await Deno.writeTextFile(`${child}/Visible.md`, nested);
    await Deno.writeTextFile(`${child}/.globnotes/Private.md`, "privatecanary");
    await Deno.writeTextFile(`${sibling}/Guard.txt`, "foreign bytes");
    await Deno.writeTextFile(
      `${external}/Guard.txt`,
      "ordinary external bytes",
    );
    await Deno.symlink(external, `${child}/link`);
    await installProbe(root);
    const server = await start(scope, root, {
      GLOBNOTES_ALPHA_PATH: parent,
      GLOBNOTES_CHILD_PATH: child,
      GLOBNOTES_BETA_PATH: sibling,
      GLOBNOTES_ALPHA_ADMIN: owner.login,
      GLOBNOTES_CHILD_ADMIN: owner.login,
    });
    const token = await fixtureSignIn(server.baseUrl, owner);
    const admin = api(server, token, "alpha");
    const guest = api(server, undefined, "alpha");
    await setEverybody(admin, "view");
    await indexReady(guest);
    assertEquals(
      (await json(await guest("notes/Nested/Visible"))).content,
      nested,
    );
    await json(await api(server, undefined, "child")("notes/Visible"), 404);
    for (
      const [term, paths] of [
        ["nestedcanary", ["Nested/Visible"]],
        ["privatecanary", []],
      ] as const
    ) {
      const rows = await json(await guest(`search?term=${term}`));
      assertEquals(rows.map(({ path }: { path: string }) => path), paths);
    }
    for (
      const path of ["Nested/.globnotes/Private.md", "Nested/link/Guard.txt"]
    ) {
      const reply = await request(server, `/alpha/${path}`);
      assertEquals(reply.status, 404, path);
      await reply.body?.cancel();
    }
    const changes = await json(await guest("changes?poll=1"));
    assertEquals(changes.entries.map(({ path }: { path: string }) => path), [
      "Nested/Visible.md",
    ]);
    await readyPlugin(admin, localPlugin);
    assertEquals(
      await pluginCommand(admin, localPlugin, "folder", { target: sibling }),
      {
        read: "fs_denied",
        write: "fs_denied",
      },
    );
    assertEquals(
      await pluginCommand(admin, localPlugin, "folder", { target: external }),
      {
        read: "ordinary external bytes",
        write: "written",
      },
    );
    assertEquals(
      directoryNames(sibling).filter((name) => name !== ".globnotes"),
      ["Guard.txt"],
    );
    assertEquals(
      await Deno.readTextFile(`${sibling}/Guard.txt`),
      "foreign bytes",
    );
    assertEquals(
      await Deno.readFile(`${external}/New.txt`),
      new Uint8Array([6, 2]),
    );
    assertEquals(
      await Deno.readTextFile(`${child}/.globnotes/Private.md`),
      "privatecanary",
    );
  }));

Deno.test("vault acceptance: vault-local plugin activation, settings, data and real backup rings survive restart", () =>
  withFixtureDirectory(async (root, scope) => {
    await installProbe(root);
    for (const name of names) {
      await Deno.mkdir(`${root}/${name}/Shared`, { recursive: true });
      await Deno.writeTextFile(
        `${root}/${name}/Shared/Doc.md`,
        `${name} before`,
      );
    }
    const env = {
      GLOBNOTES_ALPHA_PATH: `${root}/alpha`,
      GLOBNOTES_BETA_PATH: `${root}/beta`,
      GLOBNOTES_ALPHA_ADMIN: owner.login,
      GLOBNOTES_BETA_ADMIN: owner.login,
      GLOBNOTES_ALPHA_PLUGINS_AUTOENABLE: "false",
      GLOBNOTES_BETA_PLUGINS_AUTOENABLE: "false",
    };
    const server = await start(scope, root, env);
    const token = await fixtureSignIn(server.baseUrl, owner);
    const backup = "globnotes-backup";
    const command = `plugin-host/${localPlugin}/commands/inspect`;
    const beta = api(server, token, "beta");
    await enable(api(server, token, "alpha"), localPlugin);
    await json(await beta(command, "POST", {}), 404);
    await enable(beta, localPlugin);
    for (const [index, name] of names.entries()) {
      const call = api(server, token, name);
      await enable(call, backup);
      await pluginSettings(call, localPlugin, "preferences", {
        message: name,
        protect: false,
        limit: index + 1,
      });
      await pluginSettings(call, backup, "backup", {
        retention: index + 1,
        basePath: "",
      });
      assertEquals(await pluginCommand(call, localPlugin, "store", [name]), {
        value: [name],
      });
      await save(call, "Shared/Doc", `${name} middle`);
      await save(call, "Shared/Doc", `${name} after`);
      await waitUntil(async () => {
        const status = await pluginCommand(call, backup, "status");
        if (status.failed) return failed("backup failed", status);
        return status.completed === 2 ? done() : pending(status);
      }, { label: `two committed backup offers for ${name}` });
    }
    await server.close();
    const restarted = await start(scope, root, env);
    for (const [index, name] of names.entries()) {
      const call = api(restarted, token, name);
      await readyPlugin(call, localPlugin);
      const expected = {
        settings: { message: name, protect: false, limit: index + 1 },
        data: { value: [name] },
      };
      assertEquals(await pluginCommand(call, localPlugin, "inspect"), expected);
      const state = `${root}/${name}/.globnotes/plugin-data`;
      const directly = async (file: string) =>
        JSON.parse(await Deno.readTextFile(`${state}/${file}`)).values;
      assertEquals(await directly(`${localPlugin}/settings.json`), {
        preferences: expected.settings,
      });
      assertEquals(await directly(`${localPlugin}/data.json`), expected.data);
      assertEquals(await directly(`${backup}/settings.json`), {
        backup: { retention: index + 1, basePath: "" },
      });
      const dir = `${root}/${name}/Shared`;
      const backupFiles = directoryNames(dir).filter((file) =>
        file.endsWith(".bak")
      );
      assertEquals(
        backupFiles,
        index === 0 ? ["Doc.md.0.bak"] : ["Doc.md.0.bak", "Doc.md.1.bak"],
      );
      assertEquals(
        await Promise.all(
          backupFiles.map((file) => Deno.readTextFile(`${dir}/${file}`)),
        ),
        index === 0 ? [`${name} middle`] : [`${name} middle`, `${name} before`],
      );
      assertEquals(await Deno.readTextFile(`${dir}/Doc.md`), `${name} after`);
    }
  }));

Deno.test("vault acceptance: missing declared storage leaves authorized siblings, assets, health and accounts live", () =>
  withFixtureDirectory(async (root, scope) => {
    const cwd = `${root}/app`;
    for (const name of ["alpha", "secret", "offline"]) {
      await Deno.mkdir(`${root}/${name}`);
      await Deno.writeTextFile(`${root}/${name}/Note.md`, `${name} bytes`);
    }
    await Deno.mkdir(`${cwd}/client/dist/assets`, { recursive: true });
    await Deno.writeTextFile(
      `${cwd}/client/dist/assets/probe.js`,
      "export const probe = 1;",
    );
    const env = {
      GLOBNOTES_ALPHA_PATH: `${root}/alpha`,
      GLOBNOTES_SECRET_PATH: `${root}/secret`,
      GLOBNOTES_OFFLINE_PATH: `${root}/offline`,
      GLOBNOTES_ALPHA_ADMIN: owner.login,
      GLOBNOTES_SECRET_ADMIN: owner.login,
      GLOBNOTES_OFFLINE_ADMIN: owner.login,
      GLOBNOTES__METADATA_PATH: `${root}/state`,
    };
    await Deno.mkdir(env.GLOBNOTES__METADATA_PATH);
    const server = await start(scope, root, env, cwd);
    const token = await fixtureSignIn(server.baseUrl, owner);
    await setEverybody(api(server, token, "alpha"), "view");
    const before = await json(await api(server, token)("vaults"));
    assertEquals(
      before.vaults.map((
        { name, status }: { name: string; status: string },
      ) => [name, status]),
      [
        ["alpha", "active"],
        ["offline", "active"],
        ["secret", "active"],
      ],
    );
    await server.close();
    await Deno.rename(`${root}/offline`, `${root}/unmounted`);
    const restarted = await start(scope, root, env, cwd);
    const after = await json(await api(restarted, token)("vaults"));
    assertEquals(
      after.vaults.map((
        { id, name, status }: { id: string; name: string; status: string },
      ) => [name, id, status]),
      [
        ["alpha", before.vaults[0].id, "active"],
        ["offline", before.vaults[1].id, "unavailable"],
        ["secret", before.vaults[2].id, "active"],
      ],
    );
    const guest = await json(await api(restarted)("vaults"));
    assertEquals(guest.vaults.map(({ name }: { name: string }) => name), [
      "alpha",
    ]);
    for (const name of ["secret", "absent"]) {
      assertEquals(
        await json(await api(restarted, undefined, name)("notes/Note"), 404),
        { detail: "Not Found" },
      );
    }
    assertEquals(
      (await json(await api(restarted, token)("account"))).login,
      owner.login,
    );
    await json(await api(restarted)("health"));
    assertEquals(
      await raw(restarted, "/_/assets/probe.js"),
      new TextEncoder().encode("export const probe = 1;"),
    );
    assertEquals(
      (await json(await api(restarted, undefined, "alpha")("notes/Note")))
        .content,
      "alpha bytes",
    );
    assertEquals(
      await Deno.readTextFile(`${root}/unmounted/Note.md`),
      "offline bytes",
    );
    assertEquals(
      await Deno.readTextFile(`${root}/secret/Note.md`),
      "secret bytes",
    );
    await assertRejects(
      () => Deno.stat(`${root}/offline`),
      Deno.errors.NotFound,
    );
  }));
