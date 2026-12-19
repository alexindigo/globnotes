// SPDX-License-Identifier: LGPL-3.0-only
import { publicScenario } from "./helpers/fixture_scenarios.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { bootServer } from "./helpers/boot.ts";
import { hubOperationsFixture } from "./helpers/hub_fixture.ts";
import { browserChange } from "../server/hub/browser_changes.ts";
import { OperationError } from "../server/plugins/errors.ts";
import { vaultRoutingFixture } from "./helpers/vault_routing.ts";

const NAMES = ["question?.bin", "colon:.bin", "star*.bin"] as const;
const bytes = new TextEncoder().encode("attachment bytes");
const encodedPath = (p: string) =>
  p.split("/").map(encodeURIComponent).join("/");

Deno.test("attachment names: existing special names download through API and vault routes", async (t) => {
  const server = await bootServer({ fixtureScenario: publicScenario() });
  try {
    for (const name of NAMES) {
      await Deno.writeFile(`${server.vault}/${name}`, bytes);
      for (const route of ["/_/api/files/", "/"]) {
        await t.step(route + name, async () => {
          const response = await fetch(
            server.baseUrl + route + encodedPath(name),
          );
          const body = new Uint8Array(await response.arrayBuffer());
          assertEquals(response.status, 200);
          assertEquals(body, bytes);
          const extended = {
            "question?.bin": "question%3F.bin",
            "colon:.bin": "colon%3A.bin",
            "star*.bin": "star%2A.bin",
          }[name];
          assertEquals(
            response.headers.get("content-disposition"),
            `attachment; filename="${name}"; filename*=UTF-8''${extended}`,
          );
        });
      }
    }
  } finally {
    await server.close();
    await Deno.remove(server.vault, { recursive: true });
  }
});

Deno.test("attachment names: URL-safe raw and encoded references survive base-aware note moves and relinks", async (t) => {
  const server = await bootServer({ fixtureScenario: publicScenario() });
  try {
    for (const encoding of ["raw", "encoded"]) {
      for (const strategy of ["move", "relink"]) {
        await t.step(`${encoding} ${strategy}`, async () => {
          const source = `${encoding}-${strategy}`, target = source + "-new";
          await Deno.mkdir(`${server.vault}/${source}/assets`, {
            recursive: true,
          });
          for (const name of NAMES) {
            await Deno.writeFile(
              `${server.vault}/${source}/assets/${name}`,
              bytes,
            );
          }
          const content = NAMES.map((name) =>
            `[file](assets/${
              encoding === "encoded"
                ? encodeURIComponent(name)
                : name.replace(/[?#]/g, encodeURIComponent)
            })`
          ).join("\n");
          const created = await fetch(`${server.baseUrl}/_/api/notes`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ path: source + "/note", content }),
          });
          const original = await created.json();
          assertEquals(created.status, 200);
          const preview = await (await fetch(
            `${server.baseUrl}/_/api/rename-preview?path=${source}/note&new_path=${target}/note`,
          )).json();
          const response = await fetch(
            `${server.baseUrl}/_/api/notes/${source}/note?file_refs=${strategy}`,
            {
              method: "PATCH",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                newPath: target + "/note",
                base: { kind: "version", version: original.version },
              }),
            },
          );
          const note = await response.json();
          assertEquals(response.status, 200, JSON.stringify(note));
          assertEquals(
            preview.map((r: { path: string }) => r.path).sort(),
            NAMES.map((name) => `${source}/assets/${name}`).sort(),
          );
          assertEquals(
            note.movedFiles.length,
            strategy === "move" ? NAMES.length : 0,
          );
          const owner = strategy === "move" ? target : source;
          for (const name of NAMES) {
            const url = `${
              strategy === "move" ? "assets/" : `../${source}/assets/`
            }${encodeURIComponent(name)}`;
            assert(note.content.includes(`[file](${url})`), note.content);
            assertEquals(
              await Deno.readFile(`${server.vault}/${owner}/assets/${name}`),
              bytes,
            );
            if (strategy === "move") {
              await assertRejects(
                () => Deno.stat(`${server.vault}/${source}/assets/${name}`),
                Deno.errors.NotFound,
              );
            }
            const downloaded = await fetch(
              `${server.baseUrl}/${encodedPath(owner + "/assets/" + name)}`,
            );
            const body = new Uint8Array(await downloaded.arrayBuffer());
            assertEquals(downloaded.status, 200);
            assertEquals(body, bytes);
          }
          assertEquals(
            await Deno.readTextFile(`${server.vault}/${target}/note.md`),
            note.content,
          );
        });
      }
    }
  } finally {
    await server.close();
    await Deno.remove(server.vault, { recursive: true });
  }
});

Deno.test("attachment names: query and encoded question mark distinguish files through prefixed vault moves and relinks", () =>
  vaultRoutingFixture(async (f) => {
    const fixtures = [
      { name: "question", url: "question?.bin", bytes: [1, 0, 128] },
      { name: "question?.bin", url: "question%3F.bin", bytes: [2, 255, 0] },
      {
        name: "hash#.bin",
        url: "hash%23.bin?raw=%2f#part",
        bytes: [3, 128, 0],
      },
    ];
    const content = fixtures.map(({ url }) => `[asset](${url})`).join("\n");
    const headers = { ...f.auth, "content-type": "application/json" };
    const alphaContent = "[asset](question?.bin)";
    await Deno.writeTextFile(`${f.root}/alpha/same.md`, alphaContent);
    await Deno.writeFile(`${f.root}/alpha/question`, new Uint8Array([9]));
    for (const strategy of ["move", "relink"]) {
      const source = `ambiguity-${strategy}`;
      const target = `${strategy}-note`;
      await Deno.mkdir(`${f.root}/beta/${source}`);
      for (const { name, bytes } of fixtures) {
        await Deno.writeFile(
          `${f.root}/beta/${source}/${name}`,
          new Uint8Array(bytes),
        );
      }
      const created = await f.fetch("/_/api/notes?vault=beta", {
        method: "POST",
        headers,
        body: JSON.stringify({ path: `${source}/note`, content }),
      });
      assertEquals(created.status, 200);
      const { version } = await created.json();
      const preview = await f.fetch(
        `/_/api/rename-preview?vault=beta&path=${source}/note&new_path=${target}`,
        { headers },
      );
      assertEquals(preview.status, 200);
      assertEquals(await preview.json(), [
        {
          url: fixtures[0].url,
          path: `${source}/question`,
          kind: "same-folder",
          suffix: "?.bin",
        },
        {
          url: fixtures[1].url,
          path: `${source}/question?.bin`,
          kind: "same-folder",
          decoded: true,
        },
        {
          url: fixtures[2].url,
          path: `${source}/hash#.bin`,
          kind: "same-folder",
          decoded: true,
          suffix: "?raw=%2f#part",
        },
      ]);
      for (const { name, bytes } of fixtures) {
        assertEquals(
          await Deno.readFile(`${f.root}/beta/${source}/${name}`),
          new Uint8Array(bytes),
        );
      }
      const response = await f.fetch(
        `/_/api/notes/${source}/note?vault=beta&file_refs=${strategy}`,
        {
          method: "PATCH",
          headers,
          body: JSON.stringify({
            newPath: target,
            base: { kind: "version", version },
          }),
        },
      );
      const note = await response.json();
      assertEquals(response.status, 200, JSON.stringify(note));
      const directory = strategy === "move" ? "./" : `./${source}/`;
      const savedUrls = fixtures.map(({ url }) => directory + url);
      const expected = savedUrls.map((url) => `[asset](${url})`).join("\n");
      assertEquals(note.content, expected);
      assertEquals(
        note.movedFiles,
        strategy === "move"
          ? ["hash#.bin", "question", "question?.bin"].map((name) => ({
            oldPath: `${source}/${name}`,
            newPath: name,
          }))
          : [],
      );
      assertEquals(
        await Deno.readTextFile(`${f.root}/beta/${target}.md`),
        expected,
      );
      await assertRejects(
        () => Deno.stat(`${f.root}/beta/${source}/note.md`),
        Deno.errors.NotFound,
      );
      const rendered = await f.fetch(`/_/api/render/${target}?vault=beta`, {
        headers,
      });
      assertEquals(rendered.status, 200);
      const html = await rendered.text();
      for (const [index, { name, url, bytes }] of fixtures.entries()) {
        const owner = strategy === "move" ? "" : `${source}/`;
        const saved = new URL(
          savedUrls[index],
          f.request(`/beta/${target}`).url,
        );
        assertStringIncludes(
          html,
          `href="${f.prefix}/beta/${owner}${url}"`,
        );
        saved.hash = "";
        const download = await f.fetchRequest(new Request(saved, { headers }));
        assertEquals(download.status, 200, saved.href);
        assertEquals(
          new Uint8Array(await download.arrayBuffer()),
          new Uint8Array(bytes),
        );
        const api = await f.fetch(
          `/_/api/files/${owner}${encodeURIComponent(name)}?vault=beta`,
          { headers },
        );
        assertEquals(api.status, 200);
        assertEquals(
          new Uint8Array(await api.arrayBuffer()),
          new Uint8Array(bytes),
        );
        if (strategy === "move") {
          await assertRejects(
            () => Deno.stat(`${f.root}/beta/${source}/${name}`),
            Deno.errors.NotFound,
          );
        }
      }
    }
    assertEquals(
      await Deno.readTextFile(`${f.root}/alpha/same.md`),
      alphaContent,
    );
    assertEquals(
      await Deno.readFile(`${f.root}/alpha/question`),
      new Uint8Array([9]),
    );
  }));

Deno.test("attachment names: one decoded identity drives gated moves, projections and global rewrites", async () => {
  const f = await hubOperationsFixture();
  try {
    Deno.mkdirSync(`${f.vault}/old/assets`, { recursive: true });
    Deno.mkdirSync(`${f.vault}/new/assets`, { recursive: true });
    for (const name of ["what?.bin", "literal%3F.bin", ".hidden?.bin"]) {
      Deno.writeFileSync(`${f.vault}/old/assets/${name}`, bytes);
    }
    Deno.writeFileSync(`${f.root}/escape?.bin`, bytes);
    Deno.symlinkSync(
      `${f.root}/escape?.bin`,
      `${f.vault}/old/assets/escape?.bin`,
    );
    Deno.writeTextFileSync(`${f.vault}/new/assets/what?.bin`, "taken");
    const content =
      '[file](assets/what%3f.bin)\n<img src="assets/literal%253F.bin">\n' +
      "[hidden](assets/.hidden%3F.bin)\n[escape](assets/escape%3F.bin)\n[traversal](../../../escape%3F.bin)\n" +
      "[web](https://example.test/what%3F.bin)\n[invalid](assets/%broken)";
    f.hub.scanNow();
    const original = await f.operations.createNote({
      path: "old/note",
      content,
    }, f.api());
    for (
      const data of [{ newPath: "new/note" }, {
        newPath: "new/note",
        base: { kind: "version" as const, version: "0".repeat(64) },
      }]
    ) {
      const error = await assertRejects(
        () => f.operations.updateNote("old/note", data, "move", f.api()),
        OperationError,
      );
      assertEquals(error.code, "base" in data ? "base_stale" : "base_required");
      assertEquals(Deno.readFileSync(`${f.vault}/old/assets/what?.bin`), bytes);
      assertEquals(Deno.readTextFileSync(`${f.vault}/old/note.md`), content);
    }
    const moved = await f.operations.updateNote(
      "old/note",
      {
        newPath: "new/note",
        base: { kind: "version", version: original.version! },
      },
      "move",
      f.api(),
    );
    assertEquals(moved.movedFiles.map((file) => file.newPath).sort(), [
      "new/assets/literal%3F.bin",
      "new/assets/what? 1.bin",
    ]);
    assert(
      moved.content!.includes("[file](assets/what%3F%201.bin)"),
      moved.content!,
    );
    assert(moved.content!.includes('<img src="assets/literal%253F.bin">'));
    assertEquals(
      Deno.readTextFileSync(`${f.vault}/new/assets/what?.bin`),
      "taken",
    );
    assertEquals(
      Deno.readFileSync(`${f.vault}/new/assets/literal%3F.bin`),
      bytes,
    );
    assertEquals(Deno.readFileSync(`${f.root}/escape?.bin`), bytes);
    assert(Deno.lstatSync(`${f.vault}/old/assets/escape?.bin`).isSymlink);
    const batch = f.batches.at(-1)!;
    for (
      const name of [
        "new/assets/literal%3F.bin",
        "new/assets/what? 1.bin",
        "new/note.md",
      ]
    ) {
      const entry = batch.find((entry) => entry.path === name)!;
      assert(entry, name);
      assertEquals(entry.peer, "globnotes");
      assertEquals(entry.origin, "api");
      assertEquals(f.hub.fileState(name)?.hash, entry.afterHash);
      assertEquals(
        browserChange(entry, f.hub.root, f.config.statePath)?.path,
        name,
      );
    }
    const beforeScan = f.batches.length;
    f.hub.scanNow();
    assertEquals(
      f.batches.length,
      beforeScan,
      "managed moves never echo as local",
    );
    Deno.renameSync(
      `${f.vault}/new/assets/literal%3F.bin`,
      `${f.vault}/new/assets/renamed?.bin`,
    );
    await f.operations.rewriteRefs(
      "new/assets/literal%3F.bin",
      "new/assets/renamed?.bin",
      f.api(),
    );
    assert(
      f.notes.get("new/note").content!.includes(
        '<img src="assets/renamed%3F.bin">',
      ),
    );
    assertEquals(f.batches.at(-1)![0].peer, "globnotes");
    for (
      const [name, code] of [[".hidden?.bin", 404], [
        "escape?.bin",
        400,
      ]] as const
    ) {
      const response = browserChange(
        { ...batch[0], path: "old/assets/" + name, oldPath: null },
        f.hub.root,
        f.config.statePath,
      );
      assertEquals(response, null, `excluded file ${code}`);
    }
  } finally {
    await f.close();
  }
});
