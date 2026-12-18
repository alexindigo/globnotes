// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertStrictEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { HttpError } from "@pathfinder/pathfinder";
import { invalid_folder_path } from "../server/api_messages.ts";
import { createUuid } from "../shared/uuid.ts";
import { ACCOUNT_A, VAULT_A, VAULT_B } from "./helpers/identity.ts";
import { unavailableId, vaultRoutingFixture } from "./helpers/vault_routing.ts";
import { vaultUrls } from "../shared/vault_urls.ts";

const responseBody = async (
  response: Response,
) => [response.status, await response.text()];

Deno.test("prepared receipt validation first checks live vault authorization", () =>
  vaultRoutingFixture(async (f) => {
    const request = f.request("/_/api/auth-check", { headers: f.auth });
    const bound = await f.routes.bind(request, "alpha");
    const stopped = new Error("fixture stopped at the authorization boundary");
    const error = assertThrows(() =>
      bound.access.outcome(bound.principal, undefined, request.signal, () => {
        throw stopped;
      })
    );
    assertStrictEquals(error, stopped);

    const refused = assertThrows(
      () =>
        bound.access.outcome(
          bound.principal,
          undefined,
          request.signal,
          () => true,
        ),
      HttpError,
    );
    assertEquals(
      [
        refused.status,
        refused.detail,
        new Headers(refused.headers).get("cache-control"),
      ],
      [404, "Not Found", "no-store"],
    );
    const invalid = assertThrows(
      () =>
        bound.access.outcome(
          bound.principal,
          undefined,
          request.signal,
          bound.requireExactReceipt,
        ),
      HttpError,
    );
    assertEquals(invalid.status, 422);

    const updateId = createUuid();
    bound.bundle.identity.vault.acl.save(
      { everybody: "none", grants: { [ACCOUNT_A]: "none" } },
      undefined,
      { updateId, actorId: ACCOUNT_A },
    );
    const receipt = await f.fetch(
      `/_/api/auth-check?vault=alpha&accessUpdateId=${updateId}`,
      { headers: f.auth },
    );
    assertEquals(receipt.status, 200);
    const body = await receipt.json();
    assertEquals([body.matched, body.capabilities.canRead], [
      true,
      false,
    ]);
  }));

Deno.test("prepared assets and rendered links use only the bound target and enabled source", () =>
  vaultRoutingFixture(async (f) => {
    const beta = f.services.activeBundle(VAULT_B);
    assert(beta);
    const runtimeId = "globnotes-autosave-timer";
    const editorId = "globnotes-properties";
    const catalog = await beta.plugins.readerCatalog();
    const runtime = catalog.plugins.find(({ id }) => id === runtimeId);
    const editor = catalog.plugins.find(({ id }) => id === editorId);
    assert(runtime?.sourceGeneration);
    assert(editor?.sourceGeneration);
    const urls = vaultUrls(f.prefix, f.routes.layout(), "beta");
    const asset = (id: string, file: string, fingerprint: string) =>
      urls.plugin(id, file, fingerprint).slice(f.prefix.length);
    for (
      const [id, file, fingerprint, otherFingerprint, code] of [
        [
          runtimeId,
          "app.js",
          runtime.sourceGeneration,
          editor.sourceGeneration,
          "activate",
        ],
        [
          editorId,
          "client.js",
          editor.sourceGeneration,
          runtime.sourceGeneration,
          "frontmatterSchema",
        ],
      ]
    ) {
      const current = asset(id, file, fingerprint);
      const allowed = await f.fetch(current, { headers: { cookie: f.cookie } });
      assertEquals(allowed.status, 200);
      assertStringIncludes(await allowed.text(), code);
      for (
        const invalid of [
          asset(id, file, otherFingerprint),
          asset(id, file, "0"),
          `${current}&v=${fingerprint}`,
        ]
      ) {
        const rejected = await f.fetch(invalid, { headers: f.auth });
        assertEquals(rejected.status, 404);
        await rejected.body?.cancel();
      }
      assertEquals(await responseBody(await f.fetch(current)), [
        404,
        '{"detail":"Not Found"}',
      ]);
    }

    const { metadata: { revision, signature } } = await beta.plugins.policy
      .read();
    const disabled = await f.fetch(
      `/_/api/plugin-host/${runtimeId}/enabled?vault=beta`,
      {
        method: "PUT",
        headers: { ...f.auth, "content-type": "application/json" },
        body: JSON.stringify({ enabled: false, revision, signature }),
      },
    );
    assertEquals(disabled.status, 200);
    await disabled.body?.cancel();
    const disabledAsset = await f.fetch(
      asset(runtimeId, "app.js", runtime.sourceGeneration),
      { headers: f.auth },
    );
    assertEquals(disabledAsset.status, 404);
    await disabledAsset.body?.cancel();

    const rendered = await f.fetch(
      "/_/api/render?vault=beta&path=folder%2Funtitled",
      {
        method: "POST",
        headers: f.auth,
        body:
          "[[same]]\n\n#label\n\n[asset](../attachment.txt#there)\n\n![[/image.png]]\n",
      },
    );
    assertEquals(rendered.status, 200);
    const html = await rendered.text();
    for (
      const part of [
        `href="${f.prefix}/beta/same"`,
        `href="${f.prefix}/_/search?vault=beta&amp;term=%23label&amp;sortBy=path"`,
        `href="${f.prefix}/beta/attachment.txt#there"`,
        `src="${f.prefix}/beta/image.png"`,
      ]
    ) assertStringIncludes(html, part);
  }));

Deno.test("a prepared upload returns both its browser URL and vault-relative Markdown destination", () =>
  vaultRoutingFixture(async (f) => {
    const form = new FormData();
    form.set("directory", "folder");
    form.set("file", new File(["beta file bytes"], "upload.txt"));
    const saved = await f.fetch("/_/api/files?vault=beta", {
      method: "POST",
      headers: f.auth,
      body: form,
    });
    const uploaded = await saved.json();
    assertEquals([saved.status, uploaded], [200, {
      filename: "upload.txt",
      url: `${f.prefix}/beta/folder/upload.txt`,
      markdownUrl: "/folder/upload.txt",
    }]);
    const rendered = await f.fetch(
      "/_/api/render?vault=beta&path=folder/note",
      {
        method: "POST",
        headers: f.auth,
        body: `![img](${uploaded.markdownUrl})`,
      },
    );
    assertEquals(rendered.status, 200);
    const html = await rendered.text();
    assertStringIncludes(html, `src="${uploaded.url}"`);
    assert(!html.includes(`${f.prefix}/beta/beta/`));
    assertEquals(
      await responseBody(
        await f.fetch("/beta/folder/upload.txt", { headers: f.auth }),
      ),
      [200, "beta file bytes"],
    );
    assertEquals(
      (await f.fetch("/alpha/folder/upload.txt", { headers: f.auth })).status,
      404,
    );
  }));

Deno.test("prepared uploads reject the reserved app directory and its descendants", () =>
  vaultRoutingFixture(async (f) => {
    for (const directory of ["_", "_/nested"]) {
      const form = new FormData();
      form.set("directory", directory);
      form.set("file", new File(["blocked"], "upload.txt"));
      const response = await f.fetch("/_/api/files?vault=beta", {
        method: "POST",
        headers: f.auth,
        body: form,
      });
      assertEquals(response.status, 400);
      assertEquals(await response.json(), { detail: invalid_folder_path });
    }
    assertThrows(
      () => Deno.lstatSync(`${f.root}/beta/_`),
      Deno.errors.NotFound,
    );
  }));

Deno.test("vault asset routes allow underscore filenames and protect app and hidden directories", () =>
  vaultRoutingFixture(async (f) => {
    for (const dir of ["assets", "_", ".globnotes", "assets/.hidden"]) {
      await Deno.mkdir(`${f.root}/beta/${dir}`);
      await Deno.writeTextFile(`${f.root}/beta/${dir}/_diagram.png`, dir);
    }
    const read = async (path: string, headers?: HeadersInit) =>
      responseBody(await f.fetch(path, { headers }));
    assertEquals(await read("/beta/assets/_diagram.png", f.auth), [
      200,
      "assets",
    ]);
    for (
      const path of [
        "/beta/assets/_diagram.png",
        "/beta/_/_diagram.png",
        "/beta/.globnotes/_diagram.png",
        "/beta/assets/.hidden/_diagram.png",
      ]
    ) {
      assertEquals(
        await read(path, path === "/beta/assets/_diagram.png" ? {} : f.auth),
        [404, '{"detail":"Not Found"}'],
      );
    }
  }));

Deno.test("vault-root underscore files require read access and reserved document URLs return 404", () =>
  vaultRoutingFixture(async (f) => {
    await Deno.writeTextFile(`${f.root}/beta/_diagram.png`, "diagram");
    const asset = "/beta/_diagram.png";
    const notFound = [404, '{"detail":"Not Found"}'];

    assertEquals(
      await responseBody(await f.fetch(asset, { headers: f.auth })),
      [200, "diagram"],
    );
    for (const headers of [{}, f.nonmember]) {
      assertEquals(
        await responseBody(await f.fetch(asset, { headers })),
        notFound,
      );
    }
    for (const path of ["/_unknown", "/beta/_unknown"]) {
      assertEquals(
        await responseBody(
          await f.fetch(path, { headers: { ...f.auth, accept: "text/html" } }),
        ),
        notFound,
      );
    }
  }));

Deno.test("a prepared buffer render resolves relative images like the saved note", () =>
  vaultRoutingFixture(async (f) => {
    const path = "folder/note";
    const content = "![photo](photo.png)";
    const created = await f.fetch("/_/api/notes?vault=beta", {
      method: "POST",
      headers: { ...f.auth, "content-type": "application/json" },
      body: JSON.stringify({ path, content }),
    });
    assertEquals(created.status, 200);
    await created.json();
    const saved = await f.fetch(
      `/_/api/render/${encodeURIComponent(path)}?vault=beta`,
      { headers: f.auth },
    );
    const preview = await f.fetch(
      `/_/api/render?${new URLSearchParams({ vault: "beta", path })}`,
      { method: "POST", headers: f.auth, body: content },
    );
    assertEquals([saved.status, preview.status], [200, 200]);
    const savedHtml = await saved.text();
    const previewHtml = await preview.text();
    assertStringIncludes(savedHtml, `src="${f.prefix}/beta/folder/photo.png"`);
    assertEquals(previewHtml, savedHtml);

    const untitled = await f.fetch("/_/api/render?vault=beta", {
      method: "POST",
      headers: f.auth,
      body: content,
    });
    assertEquals(untitled.status, 200);
    assertStringIncludes(
      await untitled.text(),
      `src="${f.prefix}/beta/photo.png"`,
    );
  }));

Deno.test("prepared discovered handlers bind notes, raw files, branding and refresh to their selected vault", () =>
  vaultRoutingFixture(async (f) => {
    const notes = await Promise.all(["alpha", "beta"].map(async (name) => {
      const response = await f.fetch(`/_/api/notes/same?vault=${name}`, {
        headers: f.auth,
      });
      const body = await response.json();
      return [response.status, body.path, body.content];
    }));
    assertEquals(notes, [[200, "same", "alpha text"], [
      200,
      "same",
      "beta text",
    ]]);
    assertEquals(
      await responseBody(
        await f.fetch("/beta/attachment.txt", {
          headers: { cookie: f.cookie, range: "bytes=0-3" },
        }),
      ),
      [200, "beta attachment"],
    ); // predecessor serves whole bytes for Range
    assertEquals(
      await responseBody(
        await f.fetch("/_/api/files/attachment.txt?vault=alpha", {
          headers: f.auth,
        }),
      ),
      [200, "alpha attachment"],
    );
    assertEquals(
      await responseBody(
        await f.fetch("/beta/attachment.txt", {
          method: "HEAD",
          headers: { cookie: f.cookie },
        }),
      ),
      [200, ""],
    );
    assertEquals(
      await responseBody(
        await f.fetch("/_/brand/logo.svg?vault=beta", {
          headers: { cookie: f.cookie },
        }),
      ),
      [200, `logo for ${VAULT_B}`],
    );
    assertEquals(
      await responseBody(await f.fetch("/_/brand/logo.svg?vault=beta")),
      [404, '{"detail":"Not Found"}'],
    );
    assertEquals(
      await responseBody(await f.fetch("/_/brand/logo.svg?vault=alpha")),
      [200, `logo for ${VAULT_A}`],
    );
    for (
      const path of ["/", "/_/search?vault=beta", "/_/login"]
    ) {
      assertEquals(
        await responseBody(
          await f.fetch(path, { headers: { ...f.auth, accept: "text/html" } }),
        ),
        [200, "neutral app shell"],
      );
    }
    for (const path of ["/alpha/same", "/beta/same", "/unknown/same"]) {
      const response = await f.fetch(path, {
        headers: { accept: "text/html" },
      });
      assertEquals(await responseBody(response), [200, "neutral app shell"]);
      assertEquals(response.headers.get("cache-control"), "no-store");
      assertEquals(
        response.headers.get("vary"),
        "Sec-Fetch-Mode, Sec-Fetch-Dest, Accept",
      );
    }
    for (const path of ["/beta/same", "/unknown/same"]) {
      assertEquals(await responseBody(await f.fetch(path)), [
        404,
        '{"detail":"Not Found"}',
      ]);
    }
    for (
      const path of [
        "/beta/_/api/notes/same",
        "/alpha/.globnotes/access.json",
        "/_/api/not-a-route",
        "/_/no-such-static.css",
      ]
    ) {
      assertEquals(
        (await f.fetch(path, { headers: { ...f.auth, accept: "text/html" } }))
          .status,
        404,
      );
    }
    for (
      const target of [
        "",
        "?vault=",
        "?vault=alpha&vault=beta",
        "?vault=bad%2Fname",
      ]
    ) {
      assertEquals(
        (await f.fetch(`/_/api/notes/same${target}`, { headers: f.auth }))
          .status,
        400,
      );
    }
    const config = await (await f.fetch("/_/api/config", { headers: f.auth }))
      .json();
    assertEquals([config.vaultId, config.brand, config.layout.mode], [
      null,
      undefined,
      "named",
    ]);
    const account = await f.fetch("/_/api/account?vault=missing", {
      headers: f.auth,
    });
    assertEquals(account.status, 200);
    assertStringIncludes(await account.text(), '"login":"alice"');
    const invalid = await f.fetch("/beta/attachment.txt", {
      headers: { cookie: f.cookie, authorization: "Bearer bad" },
    });
    assertEquals(invalid.status, 401);
    await invalid.body?.cancel();
  }));

Deno.test("guest visibility omits unavailable storage even with public access in relocated policy", () =>
  vaultRoutingFixture(async (f) => {
    const workshop = f.registry.snapshot().active.find(({ record }) =>
      record.id === unavailableId
    );
    assert(workshop?.acl);
    assertEquals(workshop.available, false);
    workshop.acl.save(
      { everybody: "view", grants: { [ACCOUNT_A]: "view" } },
      undefined,
      { updateId: createUuid(), actorId: null },
    );

    const list = (headers?: HeadersInit) =>
      f.routes.list(f.request("/_/api/vaults", { headers }));
    const guestList = await (await list()).json();
    assertEquals(
      guestList.vaults.map((
        { name, status }: { name: string; status: string },
      ) => [name, status]),
      [["alpha", "active"]],
    );
    const memberList = await (await list(f.auth)).json();
    const memberEntry = memberList.vaults.find((entry: { id: string }) =>
      entry.id === unavailableId
    );
    assertEquals(memberEntry?.status, "unavailable");

    const target = (name: string) => `/_/api/notes/same?vault=${name}`;
    const missing = await responseBody(await f.fetch(target("missing")));
    assertEquals(missing, [404, '{"detail":"Not Found"}']);
    assertEquals(
      await responseBody(await f.fetch(target(workshop.record.name))),
      missing,
    );
    const member = await f.fetch(target(workshop.record.name), {
      headers: f.auth,
    });
    assertEquals(member.status, 503);
    await member.body?.cancel();

    const publicNote = await f.fetch(target("alpha"));
    assertEquals(publicNote.status, 200);
    await publicNote.body?.cancel();
    await f.services.closeVault(VAULT_A);
    assert(
      f.registry.snapshot().active.find(({ record }) => record.id === VAULT_A)
        ?.available,
    );
    assertEquals(await responseBody(await f.fetch(target("alpha"))), missing);
    assertEquals((await (await list()).json()).vaults, []);
  }));

Deno.test("failed reads of a relocated ACL disclose neither the vault nor its status", () =>
  vaultRoutingFixture(async (f) => {
    const target = (name: string) => `/_/api/notes/same?vault=${name}`;
    const missing = await responseBody(
      await f.fetch(target("missing"), { headers: f.nonmember }),
    );
    assertEquals(missing, [404, '{"detail":"Not Found"}']);
    const pending = await f.routes.list(
      f.request("/_/api/vaults", { headers: f.auth }),
    );
    const readText = Deno.readTextFileSync;
    Deno.readTextFileSync = (path) => {
      if (path === f.unavailableAcl) {
        throw Object.assign(new Error("device read failed"), { code: "EIO" });
      }
      return readText(path);
    };
    try {
      for (const headers of [f.nonmember, f.auth, {}]) {
        assertEquals(
          await responseBody(await f.fetch(target("workshop"), { headers })),
          missing,
        );
      }
      const { vaults } = await pending.json();
      assertEquals(
        vaults.map(({ id }: { id: string }) => id),
        [VAULT_A, VAULT_B],
      );
    } finally {
      Deno.readTextFileSync = readText;
    }
    assertEquals(
      await responseBody(
        await f.fetch(target("workshop"), { headers: f.auth }),
      ),
      [503, '{"detail":"Vault unavailable: storage or services unavailable."}'],
    );
  }));

Deno.test("prepared admissions and summaries distinguish verified unavailable from inaccessible and missing", () =>
  vaultRoutingFixture(async (f) => {
    const target = (name: string) => `/_/api/notes/same?vault=${name}`;
    const unavailable = await f.fetch(target("workshop"), { headers: f.auth });
    assertEquals(await responseBody(unavailable), [
      503,
      '{"detail":"Vault unavailable: storage or services unavailable."}',
    ]);
    const missing = await responseBody(
      await f.fetch(target("missing"), { headers: f.auth }),
    );
    assertEquals(missing, [404, '{"detail":"Not Found"}']);
    for (const headers of [{}, f.nonmember]) {
      assertEquals(
        await responseBody(await f.fetch(target("workshop"), { headers })),
        missing,
      );
    }
    for (const name of ["workshop", "missing"]) {
      const refused = await f.fetch(target(name), { headers: f.restricted });
      assertEquals([refused.status, await refused.json()], [403, {
        detail: "password_change_required",
        code: "password_change_required",
      }]);
    }
    const list = (headers: HeadersInit = {}) =>
      f.routes.list(f.request("/_/api/vaults", { headers }));
    const member = await (await list(f.auth)).json();
    assertEquals(member, {
      layout: { mode: "named", revision: f.registry.snapshot().revision },
      canCreateVault: true,
      vaults: [
        {
          id: VAULT_A,
          name: "alpha",
          status: "active",
          capabilities: { canRead: true, canEdit: true, canManageVault: true },
        },
        {
          id: VAULT_B,
          name: "beta",
          status: "active",
          capabilities: { canRead: true, canEdit: true, canManageVault: true },
        },
        {
          id: unavailableId,
          name: "workshop",
          status: "unavailable",
          capabilities: {
            canRead: false,
            canEdit: false,
            canManageVault: false,
          },
        },
      ],
    });
    assertEquals(await (await list(f.restricted)).json(), {
      layout: member.layout,
      vaults: [],
      canCreateVault: false,
    });
    const pending = await list(f.auth);
    const readText = Deno.readTextFileSync;
    Deno.readTextFileSync = (path) => {
      if (path === f.unavailableAcl) {
        throw new Deno.errors.PermissionDenied("test ACL unavailable");
      }
      return readText(path);
    };
    try {
      assertEquals(
        await responseBody(
          await f.fetch(target("workshop"), { headers: f.auth }),
        ),
        missing,
      );
      const acl = f.services.activeBundle(VAULT_B)?.identity.vault.acl;
      assert(acl);
      acl.save(
        { everybody: "none", grants: { [ACCOUNT_A]: "none" } },
        undefined,
        { updateId: createUuid(), actorId: null },
      );
      assertEquals(await pending.json(), {
        layout: member.layout,
        vaults: member.vaults.slice(0, 1),
        canCreateVault: true,
      });
    } finally {
      Deno.readTextFileSync = readText;
    }
    const reachable = await f.fetch("/_/api/vaults", { headers: f.auth });
    assertEquals([reachable.status, await reachable.json()], [
      200,
      { ...member, vaults: [member.vaults[0], member.vaults[2]] },
    ]);
  }));
