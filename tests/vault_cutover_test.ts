// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { createUuid } from "../shared/uuid.ts";
import { IdentityRecoveryError } from "../server/auth/bootstrap.ts";
import { openRegistryIdentity } from "../server/auth/instance.ts";
import { loadInstanceConfig } from "../server/config/loader.ts";
import { bootServer, type TestServer } from "./helpers/boot.ts";
import { withFixtureDirectory } from "./helpers/fixture_layout.ts";
import { openIdentityFixture } from "./helpers/identity_fixture.ts";
import type { FixtureScope } from "./helpers/fixture_scope.ts";

const password = "cutover-fixture-password";
const username = "vault-owner";

async function start(
  scope: FixtureScope,
  root: string,
  env = {},
  cwd?: string,
) {
  return (await scope.acquire(
    () =>
      bootServer({ GLOBNOTES__VAULTS_BASEPATH: root, ...env }, {
        preserveVaultDeclarations: true,
        cwd,
      }),
    (server) => server.close(),
  )).value;
}

function api(
  server: TestServer,
  target: string,
  token?: string,
  data?: object,
) {
  return fetch(`${server.baseUrl}/_/api/${target}`, {
    ...(data === undefined
      ? {}
      : { method: "POST", body: JSON.stringify(data) }),
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
}

async function json(response: Response, status = 200) {
  const body = await response.json();
  assertEquals(response.status, status, JSON.stringify(body));
  return body;
}

function setupInput() {
  return { username, password, updateId: createUuid() };
}

for (const name of ["globnotes", "workshop"]) {
  Deno.test(`vault cutover: startup refuses public setup when ${name} keeps its ACL after identity loss`, () =>
    withFixtureDirectory(async (root, scope) => {
      const notes = `${root}/${name}`;
      await Deno.mkdir(notes);
      const instancePath = `${root}/.globnotes`;
      const vaultPath = `${notes}/.globnotes`;
      await openIdentityFixture({
        scope,
        instancePath,
        vaultPath,
        vaultId: createUuid(),
        people: [{ login: username, password }],
        everybody: "view",
        grants: {},
      });
      const config = loadInstanceConfig({
        env: {
          GLOBNOTES__VAULTS_BASEPATH: root,
          [`GLOBNOTES_${name.toUpperCase()}_PATH`]: notes,
        },
        overlayPath: null,
      }).config;
      const owner = await openRegistryIdentity(config);
      await owner.close();
      const access = `${vaultPath}/access.json`;
      const original = await Deno.readTextFile(access);
      await Deno.remove(`${instancePath}/accounts.json`);
      await Deno.remove(`${instancePath}/sessions.json`);

      await assertRejects(
        async () => (await openRegistryIdentity(config)).close(),
        IdentityRecoveryError,
        "Identity state requires offline operator recovery or explicit migration; public setup is unavailable.",
      );
      assertEquals(await Deno.readTextFile(access), original);
    }));
}

Deno.test("vault cutover: account-only setup races once, then creates and adopts live vaults", () =>
  withFixtureDirectory(async (root, scope) => {
    const server = await start(scope, root);
    assertEquals(await json(await api(server, "setup")), {
      setupRequired: true,
      vaultTarget: false,
    });
    const issued = await Promise.all(
      [setupInput(), setupInput()].map((input) =>
        api(server, "setup", undefined, input)
      ),
    );
    assertEquals(issued.map(({ status }) => status).sort(), [200, 409]);
    const receipt = await json(issued.find(({ status }) => status === 200)!);
    await issued.find(({ status }) => status === 409)!.body?.cancel();
    assertEquals([receipt.setupRequired, receipt.vaultId, receipt.everybody], [
      false,
      null,
      null,
    ]);
    const token = receipt.access_token;
    const accounts = JSON.parse(
      await Deno.readTextFile(`${root}/.globnotes/accounts.json`),
    );
    const signing = JSON.parse(
      await Deno.readTextFile(`${root}/.globnotes/sessions.json`),
    );
    assertEquals([accounts.initialized, accounts.accounts.length], [true, 1]);
    assert(/^[a-f0-9]{64}$/.test(signing.signingKey));
    await assertRejects(
      () => Deno.stat(`${root}/globnotes`),
      Deno.errors.NotFound,
    );
    const empty = await json(await api(server, "vaults", token));
    assertEquals([empty.layout.mode, empty.vaults, empty.canCreateVault], [
      "named",
      [],
      true,
    ]);

    const input = {
      action: "create",
      operationId: createUuid(),
      name: "created",
      everybodyElse: "view",
    };
    const created = await json(await api(server, "vaults", token, input));
    assertEquals(created.status, "available");
    await json(
      await api(server, "notes?vault=created", token, {
        path: "New",
        content: "Created note",
      }),
    );
    assertEquals(
      (await json(await api(server, "notes/New?vault=created", token))).content,
      "Created note",
    );

    await Deno.mkdir(`${root}/adopted`);
    await Deno.writeTextFile(`${root}/adopted/Old.md`, "Adopted note");
    const adoption = { ...input, name: "adopted", operationId: createUuid() };
    const confirmation = await json(
      await api(server, "vaults", token, adoption),
      409,
    );
    assertEquals(confirmation.status, "adoption_required");
    const adopted = await json(
      await api(server, "vaults", token, {
        ...adoption,
        action: "adopt",
        confirmation: confirmation.confirmation,
      }),
    );
    assertEquals(adopted.status, "available");
    assertNotEquals(adopted.vaultId, created.vaultId);
    assertEquals(
      (await json(await api(server, "notes/Old?vault=adopted", token))).content,
      "Adopted note",
    );
  }));

Deno.test("vault cutover: sole globnotes setup binds the creator and keeps root note links", () =>
  withFixtureDirectory(async (root, scope) => {
    const notes = `${root}/globnotes`;
    await Deno.mkdir(notes);
    await Deno.writeTextFile(`${notes}/One.md`, "[[Two]]");
    await Deno.writeTextFile(`${notes}/Two.md`, "Second note");
    const server = await start(scope, root, {
      GLOBNOTES_GLOBNOTES_PATH: notes,
    });
    assertEquals(await json(await api(server, "setup")), {
      setupRequired: true,
      vaultTarget: true,
    });
    const created = await json(
      await api(server, "setup", undefined, {
        ...setupInput(),
        everybody: "view",
      }),
    );
    const { layout, vaults } = await json(
      await api(server, "vaults", created.access_token),
    );
    assertEquals([
      layout.mode,
      vaults[0].id,
      vaults[0].capabilities.canManageVault,
    ], ["root", created.vaultId, true]);
    const render = await api(server, "render/One");
    assertEquals(render.status, 200);
    assertStringIncludes(await render.text(), 'href="/Two"');
  }));

for (const prefix of ["", "/notes"]) {
  Deno.test(`vault cutover: serves the neutral shell at ${prefix}/ from a read-only client build`, () =>
    withFixtureDirectory(async (root, scope) => {
      const cwd = `${root}/app`;
      const dist = `${cwd}/client/dist`;
      const index = `${dist}/index.html`;
      await Deno.mkdir(dist, { recursive: true });
      await Deno.writeTextFile(
        index,
        "<!doctype html><html><head><title>Old Brand</title>" +
          '<script type="module" src="/_/assets/app.js"></script>' +
          '<link rel="stylesheet" href="/_/assets/app.css"></head></html>',
        { mode: 0o444 },
      );
      scope.defer(() => Deno.chmod(dist, 0o755));
      await Deno.chmod(dist, 0o555);
      const original = await Deno.readFile(index);
      const { mtime } = await Deno.stat(index);

      const server = await start(
        scope,
        root,
        prefix ? { GLOBNOTES__SERVER_PATHPREFIX: prefix } : {},
        cwd,
      );
      const response = await fetch(`${server.baseUrl}${prefix}/`, {
        headers: { accept: "text/html" },
      });
      const html = await response.text();
      assertEquals(response.status, 200);
      assertEquals(
        response.headers.get("content-type"),
        "text/html; charset=utf-8",
      );
      assertEquals(
        html,
        "<!doctype html><html><head>\n" +
          `    <meta name="globnotes-prefix" content="${prefix}">` +
          "<title>globnotes</title>" +
          `<script type="module" src="${prefix}/_/assets/app.js"></script>` +
          `<link rel="stylesheet" href="${prefix}/_/assets/app.css"></head></html>`,
      );
      await server.close();
      assertEquals(server.status()?.code, 0);
      assertEquals(await Deno.readFile(index), original);
      assertEquals((await Deno.stat(index)).mtime, mtime);
    }));
}

Deno.test("vault cutover: unavailable declaration leaves sibling notes, shell, and health live across restart", () =>
  withFixtureDirectory(async (root, scope) => {
    const alpha = `${root}/alpha`,
      beta = `${root}/beta`,
      missing = `${root}/offline`;
    await Deno.mkdir(alpha);
    await Deno.mkdir(beta);
    await Deno.writeTextFile(`${alpha}/One.md`, "[[Two]]");
    await Deno.writeTextFile(`${alpha}/Two.md`, "Alpha note");
    await Deno.writeTextFile(`${beta}/Two.md`, "Beta note");
    const env = {
      GLOBNOTES_ALPHA_PATH: alpha,
      GLOBNOTES_BETA_PATH: beta,
      GLOBNOTES_OFFLINE_PATH: missing,
      GLOBNOTES_ALPHA_BRAND_NAME: "Secret Alpha Brand",
      GLOBNOTES_BETA_BRAND_NAME: "Secret Beta Brand",
      GLOBNOTES__ACCOUNTS_FIRST_LOGIN: username,
      GLOBNOTES__ACCOUNTS_FIRST_PASSWORD: password,
      GLOBNOTES_ALPHA_ADMIN: username,
      GLOBNOTES_BETA_ADMIN: username,
    };
    const cwd = `${root}/app`;
    await Deno.mkdir(`${cwd}/client/dist`, { recursive: true });
    await Deno.writeTextFile(
      `${cwd}/client/dist/index.html`,
      "<!doctype html><title>globnotes</title>",
    );
    const server = await start(scope, root, env, cwd);
    assertEquals((await api(server, "health")).status, 200);
    const { access_token: token } = await json(
      await api(server, "token", undefined, { username, password }),
    );
    const list = await json(await api(server, "vaults", token));
    assertEquals(list.vaults.map(({ name }: { name: string }) => name), [
      "alpha",
      "beta",
    ]);
    for (const [name, everybody] of [["alpha", "view"], ["beta", "edit"]]) {
      const access = await json(
        await api(server, `access?vault=${name}`, token),
      );
      await json(
        await fetch(`${server.baseUrl}/_/api/access?vault=${name}`, {
          method: "PUT",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            everybody,
            grants: access.grants,
            revision: access.revision,
            signature: access.signature,
            updateId: createUuid(),
          }),
        }),
      );
    }
    const rendered = await api(server, "render/One?vault=alpha", token);
    assertEquals(rendered.status, 200);
    assertStringIncludes(await rendered.text(), 'href="/alpha/Two"');
    const shell = await fetch(`${server.baseUrl}/alpha/One`, {
      headers: { authorization: `Bearer ${token}`, accept: "text/html" },
    });
    assertEquals(shell.status, 200);
    const html = await shell.text();
    assertStringIncludes(html, "<title>globnotes</title>");
    assert(
      !html.includes("Secret Alpha Brand") &&
        !html.includes("Secret Beta Brand"),
    );
    const registryFile = `${root}/.globnotes/vaults.json`;
    const registered = JSON.parse(await Deno.readTextFile(registryFile));
    assertEquals(registered.vaults.map(({ name }: { name: string }) => name), [
      "alpha",
      "beta",
      "offline",
    ]);
    await assertRejects(() => Deno.stat(missing), Deno.errors.NotFound);
    await server.close();
    assertEquals(server.status()?.code, 0);
    const restarted = await start(scope, root, env, cwd);
    assertEquals((await api(restarted, "health")).status, 200);
    assertEquals(JSON.parse(await Deno.readTextFile(registryFile)), registered);
    assertEquals(
      (await json(await api(restarted, "notes/Two?vault=beta", token))).content,
      "Beta note",
    );
    const warnings = restarted.output.stderr.split("\n").filter((line) =>
      line.includes("DNS rebinding")
    );
    assertEquals(warnings.length, 1);
    assertStringIncludes(warnings[0], "Everybody else has Edit access");
    assert(
      !warnings[0].includes("alpha") && !warnings[0].includes("beta") &&
        !warnings[0].includes("offline"),
    );
  }));

Deno.test("vault cutover: imports a v3.0.x single-vault binding and retains its exact ACL bytes", () =>
  withFixtureDirectory(async (root, scope) => {
    const notes = `${root}/globnotes`;
    await Deno.mkdir(notes);
    await Deno.writeTextFile(`${notes}/Legacy.md`, "Original note");
    const instancePath = `${root}/.globnotes`,
      vaultPath = `${notes}/.globnotes`;
    const vaultId = createUuid();
    await openIdentityFixture({
      scope,
      instancePath,
      vaultPath,
      vaultId,
      people: [{ login: username, password }],
      everybody: "view",
      grants: { [username]: "admin" },
    });
    const aclPath = `${vaultPath}/access.json`,
      binding = `${instancePath}/single-vault.json`;
    await Deno.writeTextFile(
      binding,
      JSON.stringify({
        version: 1,
        id: vaultId,
        createdAt: "2026-12-03T00:00:00.000Z",
      }),
    );
    const before = await Deno.readTextFile(aclPath);
    const server = await start(scope, root);
    const { vaults } = await json(await api(server, "vaults"));
    assertEquals(vaults.map(({ id }: { id: string }) => id), [vaultId]);
    assertEquals(await Deno.readTextFile(aclPath), before);
    assertEquals(
      (await json(await api(server, "notes/Legacy"))).content,
      "Original note",
    );
  }));
