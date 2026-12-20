// SPDX-License-Identifier: LGPL-3.0-only
import {
  publicScenario,
  signedInScenario,
} from "./helpers/fixture_scenarios.ts";

/**
 * Integration tests for file serving, upload, and the root catch-all —
 * the Deno port of tests/test_file_serving.py + the catch-all behaviour
 * of the Python server. Boots real server subprocesses.
 */

import {
  assert,
  assertEquals,
  assertStrictEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import * as path from "@std/path";
import { FileServing, ValueError } from "../server/files/file_serving.ts";
import { serializeDownloadDisposition } from "../server/files/response.ts";
import { renderIndexHtml, rewriteIndexHtml } from "../server/helpers.ts";
import { VaultStorageIoError } from "../server/hub/vault_fs.ts";
import { bootServer, type TestServer } from "./helpers/boot.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

Deno.test("files: download disposition quotes fallback and encodes control bytes", () => {
  for (
    const [filename, expected] of [
      [
        'a"b\\c.zip',
        String
          .raw`attachment; filename="a\"b\\c.zip"; filename*=UTF-8''a%22b%5Cc.zip`,
      ],
      [
        "a\r\n\t\0\x1f\x7fb.zip",
        `attachment; filename="a______b.zip"; filename*=UTF-8''a%0D%0A%09%00%1F%7Fb.zip`,
      ],
      [
        "a '()*;=?.zip",
        `attachment; filename="a '()*;=?.zip"; filename*=UTF-8''a%20%27%28%29%2A%3B%3D%3F.zip`,
      ],
    ]
  ) {
    const disposition = serializeDownloadDisposition(filename);
    assertEquals(
      new Headers({ "content-disposition": disposition }).get(
        "content-disposition",
      ),
      expected,
    );
    assertEquals(decodeURIComponent(disposition.split("UTF-8''")[1]), filename);
  }
});

Deno.test("HTTP file and note routes refuse both metadata and ordinary aliases", async () => {
  const server = await bootWithApp();
  try {
    const metadata = path.join(server.vault, ".globnotes");
    await Deno.mkdir(metadata, { recursive: true });
    assert((await Deno.stat(path.join(metadata, "access.json"))).isFile);
    await Deno.writeTextFile(
      path.join(metadata, "secret-note.md"),
      "# Private fixture",
    );
    await Deno.symlink(metadata, path.join(server.vault, "alias"));
    await Deno.writeTextFile(
      path.join(server.vault, "ordinary.md"),
      "# Visible note",
    );
    await Deno.symlink(
      "ordinary.md",
      path.join(server.vault, "ordinary-link.md"),
    );
    for (
      const route of ["/alias/access.json", "/_/api/files/alias/access.json"]
    ) {
      const response = await fetch(server.baseUrl + route);
      const body = await response.text();
      assertEquals(
        response.status,
        404,
        `${route}\n${server.logs().stderr}`,
      );
      assertEquals(
        JSON.parse(body).detail,
        "The specified file cannot be found.",
      );
    }
    const hiddenNote = await fetch(
      `${server.baseUrl}/_/api/notes/alias/secret-note`,
    );
    const hiddenBody = await hiddenNote.text();
    assert([400, 404].includes(hiddenNote.status));
    assertEquals(hiddenBody.includes("# Private fixture"), false);
    for (
      const route of [
        "/ordinary-link.md?raw=1",
        "/_/api/files/ordinary-link.md",
        "/_/api/notes/ordinary-link",
      ]
    ) {
      const ordinary = await fetch(server.baseUrl + route);
      assertEquals(ordinary.status, 404, route);
      assertEquals((await ordinary.text()).includes("# Visible note"), false);
    }
  } finally {
    await cleanup(server);
  }
});

Deno.test("file serving distinguishes permission failure from refusal or malformed input", async () => {
  const vault = await Deno.makeTempDir();
  const target = path.join(vault, "Locked.bin");
  const stat = Deno.statSync;
  const lstat = Deno.lstatSync;
  const denied = new Deno.errors.PermissionDenied("locked fixture");
  try {
    await Deno.writeTextFile(target, "private");
    const files = new FileServing(vault);
    Deno.statSync = (file) => {
      if (file === target) throw denied;
      return stat(file);
    };
    Deno.lstatSync = (file) => {
      if (file === target) throw denied;
      return lstat(file);
    };
    assertStrictEquals(
      assertThrows(() => files.get("Locked.bin"), VaultStorageIoError).cause,
      denied,
    );
    assertThrows(() => files.get("directory\\file"), ValueError);
  } finally {
    Deno.statSync = stat;
    Deno.lstatSync = lstat;
    await Deno.remove(vault, { recursive: true });
  }
});

async function makeApp(): Promise<{ appDir: string; vault: string }> {
  const appDir = await Deno.makeTempDir({ prefix: "globnotes-app-" });
  const vault = await Deno.makeTempDir({ prefix: "globnotes-vault-" });
  const dist = path.join(appDir, "client", "dist");
  await Deno.mkdir(path.join(dist, "assets"), { recursive: true });
  await Deno.writeTextFile(
    path.join(dist, "index.html"),
    `<html><head></head><body>INDEX</body></html>`,
  );
  await Deno.writeTextFile(path.join(dist, "assets", "app.css"), "body{}");
  return { appDir, vault };
}

async function bootWithApp(
  env: Record<string, string> = {},
): Promise<TestServer & { appDir: string }> {
  const { appDir, vault } = await makeApp();
  const server = await bootServer(
    {
      fixtureScenario: publicScenario(),
      ...env,
      GLOBNOTES_GLOBNOTES_PATH: vault,
    },
    { cwd: appDir },
  );
  return { ...server, appDir };
}

async function cleanup(
  server: TestServer & { appDir?: string },
): Promise<void> {
  await server.close();
  await Deno.remove(server.vault, { recursive: true }).catch(() => {});
  if (server.appDir) {
    await Deno.remove(server.appDir, { recursive: true }).catch(() => {});
  }
}

Deno.test("files: API get", async (t) => {
  const server = await bootWithApp();
  const api = (p: string) => fetch(`${server.baseUrl}/_/api/files/${p}`);
  try {
    await Deno.writeFile(path.join(server.vault, "img.png"), PNG);
    await Deno.writeTextFile(
      path.join(server.vault, "plain.txt"),
      "hello",
    );
    await Deno.writeTextFile(
      path.join(server.vault, "draw.svg"),
      "<svg></svg>",
    );
    await Deno.writeTextFile(
      path.join(server.vault, "script.html"),
      "<script>alert(1)</script>",
    );
    await Deno.mkdir(path.join(server.vault, "assets"), { recursive: true });
    await Deno.writeTextFile(
      path.join(server.vault, "assets", "inner.txt"),
      "nested",
    );

    await t.step("inline image", async () => {
      const res = await api("img.png");
      assertEquals(res.status, 200);
      assertEquals(res.headers.get("content-type"), "image/png");
      assertEquals(res.headers.get("content-disposition"), null);
      assertEquals(new Uint8Array(await res.arrayBuffer()), PNG);
    });

    await t.step("plain text", async () => {
      const res = await api("plain.txt");
      assertEquals(res.status, 200);
      assertEquals(
        res.headers.get("content-type"),
        "text/plain; charset=utf-8",
      );
      assertEquals(await res.text(), "hello");
    });

    await t.step("markdown fetched raw (agents)", async () => {
      await Deno.writeTextFile(path.join(server.vault, "note.md"), "# t");
      const res = await api("note.md");
      assertEquals(res.status, 200);
      assertEquals(
        res.headers.get("content-type"),
        "text/plain; charset=utf-8",
      );
      assertEquals(await res.text(), "# t");
    });

    await t.step("svg carries CSP", async () => {
      const res = await api("draw.svg");
      assertEquals(res.status, 200);
      assertEquals(res.headers.get("content-type"), "image/svg+xml");
      assertEquals(
        res.headers.get("content-security-policy"),
        "script-src 'none'",
      );
    });

    await t.step("script-capable extension → forced download", async () => {
      const res = await api("script.html");
      assertEquals(res.status, 200);
      assertEquals(
        res.headers.get("content-disposition"),
        `attachment; filename="script.html"; filename*=UTF-8''script.html`,
      );
    });

    await t.step("unknown extension → octet-stream download", async () => {
      await Deno.writeTextFile(path.join(server.vault, "blob.xyz"), "x");
      const res = await api("blob.xyz");
      assertEquals(res.status, 200);
      assertEquals(
        res.headers.get("content-type"),
        "application/octet-stream",
      );
      assertEquals(
        res.headers.get("content-disposition"),
        `attachment; filename="blob.xyz"; filename*=UTF-8''blob.xyz`,
      );
    });

    await t.step("nested paths", async () => {
      const res = await api("assets/inner.txt");
      assertEquals(res.status, 200);
      assertEquals(await res.text(), "nested");
    });

    await t.step("hidden paths and missing files → 404", async () => {
      const hidden = await api(".hidden.txt");
      assertEquals(hidden.status, 404);
      await hidden.body?.cancel();
      const missing = await api("nope.png");
      assertEquals(missing.status, 404);
      assertEquals(
        (await missing.json()).detail,
        "The specified file cannot be found.",
      );
    });

    await t.step(
      "malformed traversal attempt returns 400",
      async () => {
        const res = await api("..%2Fetc%2Fpasswd");
        assertEquals(res.status, 400);
        await res.body?.cancel();
      },
    );

    await t.step("existing punctuation uses readable names", async () => {
      await Deno.writeTextFile(
        path.join(server.vault, "bad|name.png"),
        "existing",
      );
      const res = await api("bad%7Cname.png");
      assertEquals(res.status, 200);
      assertEquals(await res.text(), "existing");
    });
  } finally {
    await cleanup(server);
  }
});

Deno.test("files: upload", async (t) => {
  const server = await bootWithApp();
  try {
    const upload = (
      name: string,
      body: string,
      directory = "",
    ): Promise<Response> => {
      const form = new FormData();
      form.set("file", new File([body], name));
      if (directory) form.set("directory", directory);
      return fetch(`${server.baseUrl}/_/api/files`, {
        method: "POST",
        body: form,
      });
    };

    await t.step("basic upload", async () => {
      const res = await upload("pic.png", "x");
      assertEquals(res.status, 200);
      assertEquals(await res.json(), {
        filename: "pic.png",
        url: "/pic.png",
        markdownUrl: "/pic.png",
      });
      assertEquals(
        await Deno.readTextFile(path.join(server.vault, "pic.png")),
        "x",
      );
    });

    await t.step("duplicate gets datetime suffix", async () => {
      const res = await upload("pic.png", "y");
      assertEquals(res.status, 200);
      const body = await res.json();
      assert(
        /^pic_\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z\.png$/.test(body.filename),
        `unexpected deduped name: ${body.filename}`,
      );
      assertEquals(body.url, "/" + encodeURIComponent(body.filename));
    });

    await t.step("upload into subdirectory", async () => {
      const res = await upload("deep.txt", "z", "sub/dir");
      assertEquals(res.status, 200);
      assertEquals(
        await Deno.readTextFile(
          path.join(server.vault, "sub", "dir", "deep.txt"),
        ),
        "z",
      );
    });

    await t.step("markdown with invalid title → 400", async () => {
      const res = await upload("bad?name.md", "x");
      assertEquals(res.status, 400);
      assertEquals(
        (await res.json()).detail,
        "The specified filename is invalid.",
      );
    });

    await t.step("hidden filename → 400", async () => {
      const res = await upload(".hidden", "x");
      assertEquals(res.status, 400);
      await res.body?.cancel();
    });

    await t.step("directory escaping root → 400", async () => {
      const res = await upload("x.txt", "x", "..");
      assertEquals(res.status, 400);
      await res.body?.cancel();
    });

    await t.step("valid markdown uploads fine", async () => {
      const res = await upload("ok note.md", "content");
      assertEquals(res.status, 200);
      assertEquals((await res.json()).filename, "ok note.md");
    });
  } finally {
    await cleanup(server);
  }
});

Deno.test("files: uploaded Unicode names survive GET and HEAD on both download routes", async () => {
  const server = await bootWithApp();
  const bytes = new Uint8Array([0x50, 0x4b, 3, 4, 0, 128, 255]);
  const names = [
    ["資料.zip", "__.zip", "%E8%B3%87%E6%96%99.zip"],
    ["тест.zip", "____.zip", "%D1%82%D0%B5%D1%81%D1%82.zip"],
    ["📦.zip", "_.zip", "%F0%9F%93%A6.zip"],
  ] as const;
  try {
    for (const [filename, fallback, extended] of names) {
      const form = new FormData();
      form.set("file", new File([bytes], filename));
      const upload = await fetch(`${server.baseUrl}/_/api/files`, {
        method: "POST",
        body: form,
      });
      const target = "/" + encodeURIComponent(filename);
      assertEquals(upload.status, 200, filename);
      assertEquals(await upload.json(), {
        filename,
        url: target,
        markdownUrl: target,
      });
      for (const prefix of ["/_/api/files", ""]) {
        for (const method of ["GET", "HEAD"]) {
          const response = await fetch(server.baseUrl + prefix + target, {
            method,
          });
          const body = new Uint8Array(await response.arrayBuffer());
          assertEquals(response.status, 200, `${method} ${prefix}${target}`);
          assertEquals(
            response.headers.get("content-disposition"),
            `attachment; filename="${fallback}"; filename*=UTF-8''${extended}`,
          );
          assertEquals(
            body,
            method === "HEAD" ? new Uint8Array() : bytes,
          );
        }
      }
    }
  } finally {
    await cleanup(server);
  }
});

Deno.test("files: catch-all routing", async (t) => {
  const server = await bootWithApp();
  try {
    await Deno.writeFile(path.join(server.vault, "img.png"), PNG);

    await t.step("UI pages serve index.html", async () => {
      for (const page of ["/", "/_/login", "/_/search", "/_/new"]) {
        const res = await fetch(`${server.baseUrl}${page}`);
        assertEquals(res.status, 200, `page ${page}`);
        assertStringIncludes(await res.text(), "INDEX");
      }
    });

    await t.step("built assets serve from client/dist", async () => {
      const res = await fetch(`${server.baseUrl}/_/assets/app.css`);
      assertEquals(res.status, 200);
      assertEquals(res.headers.get("content-type"), "text/css");
      assertEquals(await res.text(), "body{}");
      const missing = await fetch(`${server.baseUrl}/_/assets/nope.css`);
      assertEquals(missing.status, 404);
      await missing.body?.cancel();
    });

    await t.step("vault files in root URL space", async () => {
      const res = await fetch(`${server.baseUrl}/img.png`);
      assertEquals(res.status, 200);
      assertEquals(new Uint8Array(await res.arrayBuffer()), PNG);
    });

    await t.step("note page wins for dotted titles", async () => {
      await Deno.writeTextFile(path.join(server.vault, "v2.1.md"), "body");
      const res = await fetch(`${server.baseUrl}/v2.1`, {
        headers: { accept: "text/html" },
      });
      assertEquals(res.status, 200);
      assertStringIncludes(await res.text(), "INDEX");
    });

    await t.step("missing file with no matching note → 404", async () => {
      const res = await fetch(`${server.baseUrl}/nope.bin`);
      assertEquals(res.status, 404);
      assertEquals(
        (await res.json()).detail,
        "The specified file cannot be found.",
      );
    });

    await t.step("hidden and machinery paths → 404", async () => {
      for (const p of ["/.obsidian/x", "/_/nonexistent.css"]) {
        const res = await fetch(`${server.baseUrl}${p}`);
        assertEquals(res.status, 404, `path ${p}`);
        await res.body?.cancel();
      }
    });

    await t.step(
      "unknown underscore root stays reserved for document requests",
      async () => {
        const res = await fetch(`${server.baseUrl}/_unknown`, {
          headers: { accept: "text/html" },
        });
        assertEquals(res.status, 404);
        assertEquals(await res.json(), { detail: "Not Found" });
      },
    );

    await t.step(".md suffix is a note page, not a file download", async () => {
      await Deno.writeTextFile(path.join(server.vault, "page.md"), "# body");
      const res = await fetch(`${server.baseUrl}/page.md`, {
        headers: { accept: "text/html" },
      });
      assertEquals(res.status, 200);
      assertStringIncludes(await res.text(), "INDEX");
    });

    await t.step("missing note serves index (client 404s it)", async () => {
      const res = await fetch(`${server.baseUrl}/no/such/note`, {
        headers: { accept: "text/html" },
      });
      assertEquals(res.status, 200);
      assertStringIncludes(await res.text(), "INDEX");
    });

    await t.step("non-GET on unmatched path → 405", async () => {
      const res = await fetch(`${server.baseUrl}/some/path`, {
        method: "PUT",
      });
      assertEquals(res.status, 405);
      await res.body?.cancel();
    });
  } finally {
    await cleanup(server);
  }
});

Deno.test("files: catch-all requires auth for vault files", async () => {
  const { appDir, vault } = await makeApp();
  const server = await bootServer(
    {
      GLOBNOTES_GLOBNOTES_PATH: vault,
      fixtureScenario: signedInScenario({ login: "u", password: "p" }),
    },
    { cwd: appDir },
  );
  try {
    await Deno.writeFile(path.join(vault, "img.png"), PNG);
    const unauthed = await fetch(`${server.baseUrl}/img.png`);
    assertEquals(unauthed.status, 404);
    await unauthed.body?.cancel();

    const login = await fetch(`${server.baseUrl}/_/api/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "u", password: "p" }),
    });
    const { access_token } = await login.json();

    const authed = await fetch(`${server.baseUrl}/img.png`, {
      headers: { authorization: `Bearer ${access_token}` },
    });
    assertEquals(authed.status, 200);
    assertEquals(new Uint8Array(await authed.arrayBuffer()), PNG);

    // Note pages stay public (the client handles its own auth flow).
    const page = await fetch(`${server.baseUrl}/some-note`, {
      headers: { accept: "text/html" },
    });
    assertEquals(page.status, 200);
    assertStringIncludes(await page.text(), "INDEX");
  } finally {
    await server.close();
    await Promise.all([
      Deno.remove(vault, { recursive: true }).catch(() => {}),
      Deno.remove(appDir, { recursive: true }).catch(() => {}),
    ]);
  }
});

Deno.test("files: renderIndexHtml stamps and replaces the asset prefix", () => {
  const fresh = "<html><head><title>Original</title>" +
    '<script src="/_/assets/app.js"></script>' +
    '<link href="/_/assets/app.css"></head></html>';
  const plain = '<html><head>\n    <meta name="globnotes-prefix" content="">' +
    '<title>Original</title><script src="/_/assets/app.js"></script>' +
    '<link href="/_/assets/app.css"></head></html>';
  const prefixed =
    '<html><head>\n    <meta name="globnotes-prefix" content="/notes">' +
    '<title>Original</title><script src="/notes/_/assets/app.js"></script>' +
    '<link href="/notes/_/assets/app.css"></head></html>';
  const reprefixed =
    '<html><head>\n    <meta name="globnotes-prefix" content="/base">' +
    '<title>Original</title><script src="/base/_/assets/app.js"></script>' +
    '<link href="/base/_/assets/app.css"></head></html>';

  assertEquals(renderIndexHtml(fresh, ""), plain);
  assertEquals(renderIndexHtml(fresh, "/notes"), prefixed);
  assertEquals(renderIndexHtml(prefixed, "/notes"), prefixed);
  assertEquals(renderIndexHtml(prefixed, "/base"), reprefixed);
  assertEquals(renderIndexHtml(prefixed, ""), plain);
  assertEquals(renderIndexHtml(plain, "/notes"), prefixed);
});

Deno.test("files: renderIndexHtml applies neutral and escaped custom titles", () => {
  const stamped = '<html><head><meta name="globnotes-prefix" content="/notes">';
  const original = `${stamped}<title>Old Brand</title></head></html>`;
  const neutral = `${stamped}<title>globnotes</title></head></html>`;
  const branded =
    `${stamped}<title>Notes &amp; &lt;More&gt;</title></head></html>`;
  assertEquals(renderIndexHtml(original, "/notes", null), neutral);
  assertEquals(renderIndexHtml(neutral, "/notes", "Notes & <More>"), branded);
  assertEquals(renderIndexHtml(branded, "/notes", "Notes & <More>"), branded);
});

Deno.test("files: rewriteIndexHtml", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const file = path.join(dir, "index.html");

    await Deno.writeTextFile(file, "<html><head></head></html>");
    rewriteIndexHtml(file, "");
    assertStringIncludes(
      await Deno.readTextFile(file),
      '<meta name="globnotes-prefix" content="">',
    );

    await Deno.writeTextFile(
      file,
      `<html><head><meta name="globnotes-prefix" content="">\n` +
        `<script src="/_/assets/app.js"></script></head></html>`,
    );
    rewriteIndexHtml(file, "/base");
    const html = await Deno.readTextFile(file);
    assertStringIncludes(html, 'content="/base"');
    assertStringIncludes(html, 'src="/base/_/assets/app.js"');
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("files: rewriteIndexHtml is idempotent (prefix stamp-sting)", async () => {
  // The exact stamp-sting scenario that bit the v2.0.0 publish twice:
  // prefixed boot → plain boot → prefixed boot against one dist. A plain
  // boot serves at /_ so it reverts the stamped URLs; a prefixed boot
  // re-stamps. Neither compounds (/notes/notes/…) nor corrupts the meta.
  const dir = await Deno.makeTempDir();
  try {
    const file = path.join(dir, "index.html");
    const pristine = `<html><head><title>globnotes</title></head>` +
      `<body><script type="module" src="/_/assets/index-X.js"></script>` +
      `<link href="/_/assets/index-Y.css"></body></html>`;

    // 1. prefixed boot: URLs gain the prefix.
    await Deno.writeTextFile(file, pristine);
    rewriteIndexHtml(file, "/notes");
    const once = await Deno.readTextFile(file);
    assertStringIncludes(once, '"/notes/_/assets/index-X.js"');
    assertStringIncludes(once, '"/notes/_/assets/index-Y.css"');
    assertStringIncludes(
      once,
      '<meta name="globnotes-prefix" content="/notes">',
    );

    // 2. plain boot: serves at /_ — stamped URLs revert (a stamped
    //    /notes/_/ URL would 404 on a prefix-less server).
    rewriteIndexHtml(file, "");
    const plain = await Deno.readTextFile(file);
    assertStringIncludes(plain, '"/_/assets/index-X.js"');
    assertStringIncludes(plain, '<meta name="globnotes-prefix" content="">');
    assert(!plain.includes("/notes/_/"));

    // 3. prefixed boot again: re-stamped — and byte-identical to step 1.
    rewriteIndexHtml(file, "/notes");
    assertEquals(await Deno.readTextFile(file), once);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
