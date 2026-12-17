// SPDX-License-Identifier: LGPL-3.0-only
import { directoryNames } from "./helpers/directory_names.ts";

/** Plugin contract 2 (docs/plugin-api.md "Contract version"): every plugin
 * write states its base through the same `base` parameter, renames included;
 * a stale base is merged (note text), kept as a conflict copy or refused per
 * `onStale`; reads return versions; render Workers cannot write files. */

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { versionOf } from "../server/hub/merge.ts";
import { PLUGIN_CONTRACT_VERSION } from "../server/plugins/contracts.ts";
import {
  acquirePluginManager,
  withPluginOperationsFixture,
} from "./helpers/plugin_operations_fixture.ts";
import { withPluginFixture } from "./helpers/plugin_fixture.ts";
import { done, pending, waitUntil } from "./helpers/wait.ts";
import type { ActionReceipt } from "../server/plugins/contracts.ts";

const WRITER = `
export function activate(ctx) {
  const run = (id, fn) => ctx.commands.register({ id, label: id, target: "server" }, fn);
  run("request", (a) => ctx.actions.request(a.action, a.args));
  run("file", (a) => ctx.files.requestWrite(a.path, new TextEncoder().encode(a.content), a.options));
  run("read", (a) => ctx.readNote(a.path));
  run("readFile", async (a) => { const r = await ctx.files.read(a.path); return { version: r.version, size: r.body.length }; });
  run("result", (id) => ctx.actions.result(id));
  run("snapshot", () => ctx.snapshot);
}
`;

const writerOptions = {
  id: "writer",
  manifest: {
    runtime: { server: "service.js" },
    capabilities: {
      network: false,
      imports: false,
      read: ["vault"],
      write: ["vault"],
    },
  },
  files: { "service.js": WRITER },
};

function writer(
  b: Parameters<Parameters<typeof withPluginOperationsFixture>[1]>[0],
) {
  const vault = b.fixture.vault;
  const receipt = async (requestId: string): Promise<ActionReceipt> => {
    return (await b.fixture.admit(async (signal) => {
      let latest: ActionReceipt | undefined;
      await waitUntil(async () => {
        signal.throwIfAborted();
        latest = await b.command("result", requestId) as ActionReceipt;
        return ["accepted", "running"].includes(latest.status)
          ? pending(latest)
          : done();
      }, { label: `receipt ${requestId}` });
      return latest!;
    })).value;
  };
  const request = async (action: string, args: Record<string, unknown>) =>
    await receipt(
      (await b.command("request", { action, args }) as { requestId: string })
        .requestId,
    );
  const file = async (
    path: string,
    content: string,
    options?: Record<string, unknown>,
  ) =>
    await receipt(
      (await b.command("file", { path, content, options }) as {
        requestId: string;
      }).requestId,
    );
  const version = b.scope.bind((relative: string) =>
    versionOf(Deno.readFileSync(`${vault}/${relative}`))
  );
  const read = b.scope.bind((relative: string) =>
    Deno.readTextFileSync(`${vault}/${relative}`)
  );
  const outside = async (relative: string, text: string) =>
    (await b.fixture.admit(() =>
      Deno.writeTextFileSync(`${vault}/${relative}`, text)
    )).value;
  return { ...b, vault, request, file, version, read, outside };
}

function withWriter(
  body: (w: ReturnType<typeof writer>) => void | PromiseLike<void>,
) {
  return withPluginOperationsFixture(writerOptions, (b) => body(writer(b)));
}

Deno.test("fixture writer: convenience ports cannot escape their scope", async () => {
  let escaped: ReturnType<typeof writer> | undefined;
  await withWriter((writer) => {
    escaped = writer;
  });
  const escapedWriter = escaped!;
  assertThrows(() => escapedWriter.read("late.md"), Error, "retired");
  assertThrows(() => escapedWriter.version("late.md"), Error, "retired");
  const writing = escapedWriter.outside("late.md", "late");
  await assertRejects(() => writing, Error, "retired");
});

Deno.test("fixture writer: outside writes enter resource-owned admission", async () => {
  await withWriter(async (writer) => {
    const before = writer.scope.size;
    const writing = writer.outside("External.md", "external writer");
    writing.catch(() => {});
    assertEquals(
      writer.scope.size,
      before + 1,
      "outside write was not admitted",
    );
    await writing;
    assertEquals(writer.scope.size, before);
    assertEquals(writer.read("External.md"), "external writer");
  });
});

for (const operation of ["save", "remove"] as const) {
  Deno.test(`fixture instances: outer ${operation} reads only its captured vault`, async () => {
    await withWriter(async (outer) => {
      await outer.create("Shared", "outer bytes");
      await withWriter(async (inner) => {
        await inner.create("Shared", "inner bytes");
        if (operation === "save") {
          const result = await outer.save("Shared", "outer update");
          assertEquals(result.path, "Shared");
          assertEquals(outer.read("Shared.md"), "outer update");
          assertEquals(
            directoryNames(outer.vault),
            ["Shared.md"],
          );
        } else {
          await outer.remove("Shared");
          await assertRejects(
            () => Deno.stat(`${outer.vault}/Shared.md`),
            Deno.errors.NotFound,
          );
        }
        assertEquals(inner.read("Shared.md"), "inner bytes");
      });
    });
  });
}

Deno.test("plugin bases: every write without a base is refused and named contract 2", async () => {
  await withWriter(async (w) => {
    await w.create("Note", "original");
    const v = w.version("Note.md");
    for (
      const [action, args] of [
        ["save", { path: "Note", newContent: "x" }],
        ["rename", { path: "Note", newPath: "Moved" }],
        ["delete", { path: "Note" }],
        ["file-write", { path: "Note.md", bytes: new Uint8Array([1]) }],
      ] as const
    ) {
      const result = await w.request(action, args);
      assertEquals(
        [result.status, result.error?.code],
        ["failed", "base_required"],
        action,
      );
    }
    const missing = await w.file("Note.md", "y");
    assertEquals(missing.error?.code, "base_required");
    assertEquals(w.read("Note.md"), "original");
    assertEquals(w.version("Note.md"), v);
    const diagnostics = w.runtime.status("writer")!.diagnostics;
    assert(diagnostics.some((d) => d.code === "plugin_contract_2"));
    // A create's implicit base is absent; another base kind is invalid.
    await assertRejects(() =>
      w.command("request", {
        action: "create",
        args: { path: "New", base: { kind: "version", version: v } },
      })
    );
    await assertRejects(() =>
      w.command("request", {
        action: "save",
        args: { path: "Note", newContent: "x", base: { kind: "nope" } },
      })
    );
  });
});

Deno.test("plugin bases: a current base writes; reads and receipts carry versions", async () => {
  await withWriter(async (w) => {
    await w.create("Note", "one");
    const read = await w.command("read", { path: "Note" }) as {
      version: string;
    };
    assertEquals(read.version, w.version("Note.md"));
    const saved = await w.request("save", {
      path: "Note",
      newContent: "two",
      base: { kind: "version", version: read.version },
    });
    assertEquals(saved.status, "completed");
    const note = saved.result as { version: string; saveResult: unknown };
    assertEquals(note.version, w.version("Note.md"));
    assertEquals(note.saveResult, { status: "saved" });
    const renamed = await w.request("rename", {
      path: "Note",
      newPath: "Moved",
      base: { kind: "version", version: note.version },
    });
    assertEquals(renamed.status, "completed");
    assertEquals(w.read("Moved.md"), "two");
    const removed = await w.request("delete", {
      path: "Moved",
      base: { kind: "version", version: w.version("Moved.md") },
    });
    assertEquals(removed.status, "completed");
    const created = await w.file("data.bin", "bytes", {
      base: { kind: "absent" },
    });
    assertEquals(created.status, "completed");
    assertEquals(created.result, {
      path: "data.bin",
      version: w.version("data.bin"),
      saveResult: { status: "saved" },
    });
    assertEquals(
      await w.command("readFile", { path: "data.bin" }),
      { version: w.version("data.bin"), size: 5 },
    );
  });
});

Deno.test("plugin bases: a stale note write merges, keeps both or refuses", async () => {
  await withWriter(async (w) => {
    await w.create("Note", "a\nb\nc\n");
    // Text base: a non-overlapping change elsewhere merges.
    await w.outside("Note.md", "a\nb\nC\n");
    const merged = await w.request("save", {
      path: "Note",
      newContent: "A\nb\nc\n",
      base: { kind: "text", content: "a\nb\nc\n" },
    });
    assertEquals(
      (merged.result as { saveResult: unknown }).saveResult,
      { status: "merged" },
    );
    assertEquals(w.read("Note.md"), "A\nb\nC\n");
    // Version base: nothing to merge with; the default keeps both.
    const stale = versionOf(new TextEncoder().encode("a\nb\nc\n"));
    const copy = await w.request("save", {
      path: "Note",
      newContent: "mine",
      base: { kind: "version", version: stale },
    });
    const result = copy.result as {
      path: string;
      saveResult: { status: string; conflictCopyPath: string };
    };
    assertEquals(result.saveResult.status, "conflict");
    assert(/^Note\.conflict-\d{8}-\d{6}-globnotes$/.test(result.path));
    assertEquals(w.read(`${result.path}.md`), "mine");
    assertEquals(w.read("Note.md"), "A\nb\nC\n");
    assertEquals(
      w.hub.conflicts().at(-1)!.reason,
      "stale-base",
    );
    // onStale refuse: nothing written, the current version reported.
    const refused = await w.request("save", {
      path: "Note",
      newContent: "mine again",
      base: { kind: "version", version: stale },
      onStale: "refuse",
    });
    assertEquals(refused.error?.code, "base_stale");
    assertEquals(w.read("Note.md"), "A\nb\nC\n");
  });
});

Deno.test("plugin bases: stale renames and deletes are refused (O4, O9)", async () => {
  await withWriter(async (w) => {
    await w.create("Note", "one");
    const v = w.version("Note.md");
    await w.outside("Note.md", "changed elsewhere");
    const rename = await w.request("rename", {
      path: "Note",
      newPath: "Moved",
      base: { kind: "version", version: v },
    });
    assertEquals(rename.error?.code, "base_stale");
    const remove = await w.request("delete", {
      path: "Note",
      base: { kind: "version", version: v },
      onStale: "copy",
    });
    assertEquals(remove.error?.code, "base_stale");
    assertEquals(w.read("Note.md"), "changed elsewhere");
    await assertRejects(() => Deno.stat(`${w.vault}/Moved.md`));
  });
});

Deno.test("plugin bases: binary file writes compare versions, never merge", async () => {
  await withWriter(async (w) => {
    await w.file("pic.bin", "first", { base: { kind: "absent" } });
    const v = w.version("pic.bin");
    await w.outside("pic.bin", "theirs");
    const copy = await w.file("pic.bin", "mine", {
      base: { kind: "version", version: v },
    });
    const result = copy.result as {
      path: string;
      saveResult: { status: string; conflictCopyPath: string };
    };
    assertEquals(result.saveResult.status, "conflict");
    assert(/^pic\.conflict-\d{8}-\d{6}-globnotes\.bin$/.test(result.path));
    assertEquals(w.read(result.path), "mine");
    assertEquals(w.read("pic.bin"), "theirs");
    const refused = await w.file("pic.bin", "mine", {
      base: { kind: "version", version: v },
      onStale: "refuse",
    });
    assertEquals(refused.error?.code, "base_stale");
    // An absent base on an existing file is stale too.
    const exists = await w.file("pic.bin", "x", {
      base: { kind: "absent" },
      onStale: "refuse",
    });
    assertEquals(exists.error?.code, "base_stale");
    // Notes through requestWrite: absent base on an existing note keeps both.
    await w.create("Doc", "theirs");
    const note = await w.file("Doc.md", "mine", { base: { kind: "absent" } });
    assertEquals(
      (note.result as { saveResult: { status: string } }).saveResult.status,
      "conflict",
    );
    assertEquals(w.read("Doc.md"), "theirs");
  });
});

Deno.test("plugin write actions refuse in-vault note and binary symlinks before resolving them", async () => {
  await withWriter(async (w) => {
    for (const extension of ["md", "bin"]) {
      await w.outside(`original.${extension}`, "original");
      await Deno.symlink(
        `original.${extension}`,
        `${w.vault}/alias.${extension}`,
      );
      await assertRejects(
        () =>
          w.file(`alias.${extension}`, "replacement", {
            base: {
              kind: "version",
              version: w.version(`original.${extension}`),
            },
          }),
        Error,
        "plugin handler failed",
      );
      assertEquals(w.read(`original.${extension}`), "original");
    }
  });
});

Deno.test("managed plugin reads keep tracked dotfiles but refuse in-vault symlinks", async () => {
  await withWriter(async (w) => {
    await Deno.mkdir(`${w.vault}/.obsidian`);
    await w.outside(".obsidian/config.json", "{}");
    await Deno.symlink(".obsidian", `${w.vault}/alias`);
    assertEquals(
      await w.command("readFile", { path: ".obsidian/config.json" }),
      { version: w.version(".obsidian/config.json"), size: 2 },
    );
    await assertRejects(
      () => w.command("readFile", { path: "alias/config.json" }),
      Error,
      "plugin handler failed",
    );
  });
});

Deno.test("plugin contract 2: published everywhere; render Workers cannot write files", async () => {
  assertEquals(PLUGIN_CONTRACT_VERSION, 2);
  await withWriter(async (w) => {
    const snapshot = await w.command("snapshot") as { contractVersion: number };
    assertEquals(snapshot.contractVersion, 2);
  });
  await withPluginFixture(async (fixture, scope) => {
    await fixture.install("raw", {
      capabilities: { network: false, imports: false, write: ["vault"] },
    }, {
      "main.js": `export function getSelectors(){return [];}
export async function parseNode(){
  try { await Deno.writeTextFile(${
        JSON.stringify(`${fixture.vault}/raw.txt`)
      }, "raw"); return { parts: ["written"] }; }
  catch (error) { return { parts: [error.name] }; } // Deno: NotCapable (no write permission)
}`,
    });
    const manager = (await acquirePluginManager(
      scope,
      fixture.vault,
      () => Promise.resolve(null),
      1,
      fixture.statePath,
      { internalRoot: `${fixture.root}/no-internal` },
    )).value;
    const catalog = await manager.catalog();
    assertEquals(catalog.contractVersion, 2);
    const raw = catalog.plugins.find((p) => p.id === "raw")!;
    assert(
      raw.diagnostics.some((d) => d.code === "plugin_write_grants_unused"),
    );
    await manager.start();
    assertEquals(
      await manager.hosts.get("raw")!.call("parseNode", [{}]),
      { parts: ["NotCapable"] },
    );
    await assertRejects(() => Deno.stat(`${fixture.vault}/raw.txt`));
  });
});
