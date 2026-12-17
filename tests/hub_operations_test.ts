// SPDX-License-Identifier: LGPL-3.0-only
import { currentBase } from "./helpers/storage.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { NoteExistsError } from "../server/notes/models.ts";
import { requesterAuthority } from "../server/plugins/lifecycle.ts";
import { readManifest } from "../server/plugins/manifest.ts";
import { hubOperationsFixture } from "./helpers/hub_fixture.ts";

Deno.test("hub operations: create/save/rename/delete and uploads are globnotes with no forced-scan echo", async () => {
  const f = await hubOperationsFixture();
  try {
    await f.operations.createNote(
      { path: "note", content: "initial" },
      f.api(),
    );
    await f.operations.updateNote(
      "note",
      { base: currentBase("note"), newContent: "modified" },
      "none",
      f.api(),
    );
    await f.operations.updateNote(
      "note",
      { base: currentBase("note"), newPath: "folder/moved" },
      "none",
      f.api(),
    );
    await f.operations.uploadFile(
      "",
      "asset.png",
      new Uint8Array([1, 2, 3]),
      f.api(),
    );
    await f.operations.uploadFile(
      "",
      "uploaded.md",
      new TextEncoder().encode("upload"),
      f.api(),
    );
    await f.operations.deleteNote(
      "folder/moved",
      f.api(),
      undefined,
      undefined,
      undefined,
      currentBase("folder/moved"),
    );
    assertEquals(f.batches.flat().map((e) => e.kind), [
      "created",
      "modified",
      "renamed",
      "created",
      "created",
      "deleted",
    ]);
    assert(
      f.batches.flat().every((e) =>
        e.peer === "globnotes" && e.origin === "api"
      ),
    );
    const count = f.batches.length;
    f.hub.scanNow();
    assertEquals(f.batches.length, count);
  } finally {
    await f.close();
  }
});

Deno.test("hub operations: create with stale refusal rejects a directory as a name collision", async () => {
  const f = await hubOperationsFixture();
  try {
    const occupied = `${f.vault}/Draft.md`;
    Deno.mkdirSync(occupied);
    await assertRejects(
      () =>
        f.operations.createNote(
          { path: "Draft", content: "new draft" },
          f.api(),
          undefined,
          undefined,
          "refuse",
        ),
      NoteExistsError,
      "Failed to create 'Draft':",
    );
    assert(Deno.statSync(occupied).isDirectory);
    assertEquals(f.batches, []);
  } finally {
    await f.close();
  }
});

Deno.test("hub operations: partial storage failures record actual effects and release expectation", async () => {
  let fail = false;
  const f = await hubOperationsFixture({
    afterWrite: () => {
      if (fail) throw new Error("after write fixture");
    },
  });
  try {
    await f.operations.createNote(
      { path: "partial", content: "before" },
      f.api(),
    );
    fail = true;
    await assertRejects(() =>
      f.operations.updateNote(
        "partial",
        { base: currentBase("partial"), newContent: "completed partial bytes" },
        "none",
        f.api(),
      )
    );
    assertEquals(f.batches.at(-1)![0].peer, "globnotes");
    assertEquals(f.batches.at(-1)![0].kind, "modified");
    const count = f.batches.length;
    f.hub.scanNow();
    assertEquals(f.batches.length, count);
    Deno.writeTextFileSync(`${f.vault}/partial.md`, "outside after error");
    f.hub.scanNow();
    assertEquals(f.batches.at(-1)![0].peer, "local");
  } finally {
    await f.close();
  }
});
Deno.test("hub operations: attachment moves and reference rewrites record all actual file effects", async () => {
  const f = await hubOperationsFixture();
  try {
    await f.operations.uploadFile(
      "",
      "image.png",
      new Uint8Array([1]),
      f.api(),
    );
    await f.operations.createNote({
      path: "note",
      content: "![image](image.png)",
    }, f.api());
    await f.operations.updateNote(
      "note",
      { base: currentBase("note"), newPath: "folder/note" },
      "move",
      f.api(),
    );
    const batch = f.batches.at(-1)!;
    assertEquals(
      new Set(batch.map((e) => e.path)),
      new Set(["folder/image.png", "folder/note.md"]),
    );
    assert(batch.every((e) => e.kind === "renamed"));
    await f.operations.rewriteRefs(
      "folder/image.png",
      "folder/other.png",
      f.api(),
    );
    assertEquals(f.batches.at(-1)![0].path, "folder/note.md");
    assertEquals(f.batches.at(-1)![0].kind, "modified");
    const count = f.batches.length;
    f.hub.scanNow();
    assertEquals(f.batches.length, count);
  } finally {
    await f.close();
  }
});

Deno.test("hub operations: requester identity attributes plugin notes and mediated non-note writes", async () => {
  const f = await hubOperationsFixture();
  try {
    Deno.mkdirSync(`${f.root}/writer`);
    Deno.writeTextFileSync(`${f.root}/writer/main.js`, "export default {};\n");
    Deno.writeTextFileSync(
      `${f.root}/writer/manifest.json`,
      JSON.stringify({ id: "writer", capabilities: { write: ["vault"] } }),
    );
    const requester = requesterAuthority(
      readManifest(`${f.root}/writer`),
      f.vault,
      f.config.statePath,
      "fixture-generation",
      () => true,
    );
    await f.operations.createNote(
      { path: "plugin-note", content: "plugin content" },
      { origin: "plugin" },
      requester,
    );
    await f.operations.writeExternalFile(
      {
        kind: "file",
        absolutePath: `${f.vault}/plugin.bin`,
        requestedPath: "plugin.bin",
      },
      new Uint8Array([3, 4]),
      { origin: "plugin" },
      requester,
      undefined,
      { kind: "absent" },
    );
    assert(
      f.batches.flat().every((entry) =>
        entry.peer === "globnotes" && entry.origin === "plugin:writer"
      ),
    );
    const count = f.batches.length;
    f.hub.scanNow();
    assertEquals(f.batches.length, count);
  } finally {
    await f.close();
  }
});

for (const failure of ["rename", "remove"] as const) {
  Deno.test(`hub operations: post-${failure} failure records completed effects without echo`, async () => {
    let armed = false;
    const f = await hubOperationsFixture({
      afterRename() {
        if (armed && failure === "rename") {
          throw new Error("after rename fixture");
        }
      },
      afterRemove() {
        if (armed && failure === "remove") {
          throw new Error("after removal fixture");
        }
      },
    });
    try {
      await f.operations.createNote({
        path: "old/note",
        content: "partial bytes",
      }, f.api());
      armed = true;
      await assertRejects(() =>
        failure === "rename"
          ? f.operations.updateNote(
            "old/note",
            { base: currentBase("old/note"), newPath: "new/note" },
            "none",
            f.api(),
          )
          : f.operations.deleteNote(
            "old/note",
            f.api(),
            undefined,
            undefined,
            undefined,
            currentBase("old/note"),
          )
      );
      assertEquals(
        f.batches.at(-1)![0].kind,
        failure === "rename" ? "renamed" : "deleted",
      );
      assertEquals(f.hub.fileState("old/note.md"), null);
      const count = f.batches.length;
      f.hub.scanNow();
      assertEquals(f.batches.length, count);
    } finally {
      await f.close();
    }
  });
}

Deno.test("hub operations: partial ref rewrite includes the completed write whose after-effect probe failed", async () => {
  let armed = false, writes = 0;
  const f = await hubOperationsFixture({
    afterWrite() {
      if (armed && ++writes === 2) throw new Error("second rewrite fixture");
    },
  });
  try {
    await f.operations.uploadFile("", "old.png", new Uint8Array([1]), f.api());
    for (const name of ["a", "b", "c"]) {
      await f.operations.createNote({
        path: name,
        content: "![asset](old.png)",
      }, f.api());
    }
    armed = true;
    await assertRejects(() =>
      f.operations.rewriteRefs("old.png", "new.png", f.api())
    );
    assertEquals(f.batches.at(-1)!.length, 2);
    assert(
      f.batches.at(-1)!.every((entry) =>
        entry.peer === "globnotes" && entry.kind === "modified" &&
        Deno.readTextFileSync(`${f.vault}/${entry.path}`).includes("new.png")
      ),
    );
    const count = f.batches.length;
    f.hub.scanNow();
    assertEquals(f.batches.length, count);
  } finally {
    await f.close();
  }
});

Deno.test("hub operations: deleting an unscanned local file records local create then managed delete and tombstone", async () => {
  const f = await hubOperationsFixture();
  try {
    Deno.writeTextFileSync(
      `${f.vault}/unobserved.md`,
      "outside before debounce",
    );
    await f.operations.deleteNote(
      "unobserved",
      f.api(),
      undefined,
      undefined,
      undefined,
      currentBase("unobserved"),
    );
    const entries = f.batches.flat();
    assertEquals(entries.map((entry) => [entry.peer, entry.kind]), [
      ["local", "created"],
      ["globnotes", "deleted"],
    ]);
    assertEquals(entries.map((entry) => entry.seq), [1, 2]);
    assertEquals(f.hub.fileState("unobserved.md"), null);
    const tombstones = f.hub.store.db.prepare("SELECT * FROM tombstones").all();
    assertEquals(tombstones.length, 1);
    assertEquals(JSON.parse(tombstones[0].vector as string), {
      local: 1,
      globnotes: 1,
    });
    assert(f.hub.changesSince(0).entries.every((entry) => entry.path === null));
    f.hub.scanNow();
    assertEquals(f.batches.flat().length, entries.length);
  } finally {
    await f.close();
  }
});

Deno.test("hub operations: moving an attachment directory first ingests unscanned children and has no local echo", async () => {
  const f = await hubOperationsFixture();
  try {
    Deno.mkdirSync(`${f.vault}/assets`);
    Deno.writeTextFileSync(
      `${f.vault}/assets/new.png`,
      "outside child before debounce",
    );
    await f.operations.createNote(
      { path: "note", content: "[assets](assets)" },
      f.api(),
    );
    assertEquals(
      f.hub.fileState("assets/new.png"),
      null,
      "unrelated files are not scanned by note creation",
    );
    await f.operations.updateNote(
      "note",
      { base: currentBase("note"), newPath: "folder/note" },
      "move",
      f.api(),
    );
    const childEntries = f.batches.flat().filter((entry) =>
      entry.path?.endsWith("new.png")
    );
    assertEquals(
      childEntries.map((entry) => [entry.peer, entry.kind, entry.path]),
      [
        ["local", "created", "assets/new.png"],
        ["globnotes", "renamed", "folder/assets/new.png"],
      ],
    );
    assert(childEntries[0].seq < childEntries[1].seq);
    assertEquals(f.hub.fileState("folder/assets/new.png")?.vector, {
      local: 1,
      globnotes: 1,
    });
    assertEquals(f.hub.fileState("assets/new.png"), null);
    const count = f.batches.length;
    f.hub.scanNow();
    assertEquals(f.batches.length, count);
  } finally {
    await f.close();
  }
});

Deno.test("hub operations: a save reconciles an unscanned outside modification before its managed version", async () => {
  const f = await hubOperationsFixture();
  try {
    await f.operations.createNote(
      { path: "note", content: "initial" },
      f.api(),
    );
    Deno.writeTextFileSync(
      `${f.vault}/note.md`,
      "outside modification before debounce",
    );
    await f.operations.updateNote(
      "note",
      { base: currentBase("note"), newContent: "managed result" },
      "none",
      f.api(),
    );
    const entries = f.batches.flat();
    assertEquals(entries.map((entry) => [entry.peer, entry.kind]), [
      ["globnotes", "created"],
      ["local", "modified"],
      ["globnotes", "modified"],
    ]);
    assertEquals(entries[2].beforeHash, entries[1].afterHash);
    assertEquals(f.hub.fileState("note.md")?.vector, {
      local: 1,
      globnotes: 2,
    });
    const count = f.batches.length;
    f.hub.scanNow();
    assertEquals(f.batches.length, count);
  } finally {
    await f.close();
  }
});

Deno.test("hub operations: recreation reconciles an unscanned outside deletion before the new version", async () => {
  const f = await hubOperationsFixture();
  try {
    await f.operations.createNote(
      { path: "note", content: "initial" },
      f.api(),
    );
    Deno.removeSync(`${f.vault}/note.md`);
    await f.operations.createNote(
      { path: "note", content: "recreated" },
      f.api(),
    );
    assertEquals(f.batches.flat().map((entry) => [entry.peer, entry.kind]), [
      ["globnotes", "created"],
      ["local", "deleted"],
      ["globnotes", "created"],
    ]);
    assertEquals(f.hub.fileState("note.md")?.vector, {
      local: 1,
      globnotes: 2,
    });
    assertEquals(
      f.hub.store.db.prepare("SELECT COUNT(*) AS n FROM tombstones").get()!.n,
      0,
    );
    const count = f.batches.length;
    f.hub.scanNow();
    assertEquals(f.batches.length, count);
  } finally {
    await f.close();
  }
});

for (const alias of ["sibling", "ancestor"] as const) {
  Deno.test(`hub aliases: ${alias} configured root reconciles a deletion before the watcher`, async () => {
    const f = await hubOperationsFixture({}, { alias });
    try {
      Deno.writeTextFileSync(`${f.vault}/unobserved.md`, "new outside note");
      await f.operations.deleteNote(
        "unobserved",
        f.api(),
        undefined,
        undefined,
        undefined,
        currentBase("unobserved"),
      );
      assertEquals(
        f.batches.flat().map((entry) => [entry.peer, entry.kind, entry.path]),
        [
          ["local", "created", "unobserved.md"],
          ["globnotes", "deleted", "unobserved.md"],
        ],
      );
      assertEquals(
        f.hub.store.db.prepare("SELECT COUNT(*) AS n FROM tombstones").get()!.n,
        1,
      );
    } finally {
      await f.close();
    }
  });

  Deno.test(`hub aliases: ${alias} configured root journals reference rewrites and sync paths`, async () => {
    const f = await hubOperationsFixture({}, { alias });
    const syncPaths: string[][] = [];
    f.lifecycle.onSync((fact) => syncPaths.push(fact.changedPaths ?? []));
    try {
      await f.operations.uploadFile(
        "",
        "old.png",
        new Uint8Array([1]),
        f.api(),
      );
      await f.operations.createNote({
        path: "note",
        content: "![asset](old.png)",
      }, f.api());
      await f.operations.rewriteRefs("old.png", "new.png", f.api());
      assertEquals(
        f.batches.flat().filter((entry) => entry.path?.endsWith(".md")).map((
          entry,
        ) => [entry.peer, entry.kind]),
        [
          ["globnotes", "created"],
          ["globnotes", "modified"],
        ],
      );
      assertEquals(syncPaths, [[], ["note"], ["note"]]);
      const count = f.batches.length;
      f.hub.scanNow();
      assertEquals(
        f.batches.length,
        count,
        "a configured-root write has no local echo",
      );
    } finally {
      await f.close();
    }
  });
}

Deno.test("hub operations: a failed authoritative metadata commit does not acknowledge an unversioned write", async () => {
  const f = await hubOperationsFixture();
  const apply = f.hub.store.apply.bind(f.hub.store);
  f.hub.store.apply = (mutations, peer, origin) => {
    if (peer === "globnotes") {
      throw new Error("metadata commit unavailable fixture");
    }
    return apply(mutations, peer, origin);
  };
  try {
    const outcome = await f.operations.createNote({
      path: "note",
      content: "completed storage bytes",
    }, f.api()).catch((error) => error);
    assertEquals(outcome.code, "operation_partial");
    assertEquals(outcome.partial.completedPaths, ["note"]);
    assertEquals(
      Deno.readTextFileSync(`${f.vault}/note.md`),
      "completed storage bytes",
    );
    assertEquals(f.hub.fileState("note.md"), null);
    assert(outcome.message.includes("could not be fully reconciled"));
  } finally {
    await f.close();
  }
});
