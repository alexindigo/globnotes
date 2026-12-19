// SPDX-License-Identifier: LGPL-3.0-only

/**
 * In-process storage + index tests — the Deno port of
 * tests/test_file_system_notes.py. The Python class-level matrix is
 * preserved one-for-one (search moves from notes.search to the split
 * Fts5Indexer; glob-counting cache tests become behaviour assertions).
 */

import { currentBase } from "./helpers/storage.ts";
import { assert, assertEquals, assertThrows } from "@std/assert";
import * as path from "@std/path";
import {
  InvalidPathError,
  NoteExistsError,
  NoteNotFoundError,
} from "../server/notes/models.ts";
import { directoryNames } from "./helpers/directory_names.ts";
import {
  awaitIndexReady,
  setupState,
  type UnitState,
} from "./helpers/state.ts";

async function withState(
  fn: (s: UnitState & { vault: string }) => void | Promise<void>,
): Promise<void> {
  const vault = await Deno.makeTempDir();
  let s: UnitState | undefined;
  try {
    s = setupState(vault);
    await s.indexer.settle();
    await fn({ ...s, vault });
  } finally {
    await s?.close();
    await Deno.remove(vault, { recursive: true });
  }
}

Deno.test("create: nested note with directories", () =>
  withState(({ notes, vault }) => {
    const note = notes.create({ path: "a/b/c", content: "hello" });
    assertEquals(note.path, "a/b/c");
    assertEquals(
      Deno.readTextFileSync(path.join(vault, "a", "b", "c.md")),
      "hello",
    );
  }));

Deno.test("create: duplicate raises", () =>
  withState(({ notes }) => {
    notes.create({ path: "a/b", content: "one" });
    let err: Error | null = null;
    try {
      notes.create({ path: "a/b", content: "two" });
    } catch (e) {
      err = e as Error;
    }
    assert(err instanceof NoteExistsError);
  }));

Deno.test("create: file blocking a path segment raises", () =>
  withState(({ notes, vault }) => {
    Deno.writeTextFileSync(path.join(vault, "blocker"), "plain file");
    let err: Error | null = null;
    try {
      notes.create({ path: "blocker/note", content: "x" });
    } catch (e) {
      err = e as Error;
    }
    assert(err instanceof NoteExistsError);
  }));

Deno.test("create: directory named like the note file raises", () =>
  withState(({ notes, vault }) => {
    Deno.mkdirSync(path.join(vault, "a.md"));
    let err: Error | null = null;
    try {
      notes.create({ path: "a", content: "x" });
    } catch (e) {
      err = e as Error;
    }
    assert(err instanceof NoteExistsError);
  }));

Deno.test("get: nested / missing / traversal", () =>
  withState(({ notes }) => {
    notes.create({ path: "dad/recipes/soup", content: "yum" });
    assertEquals(notes.get("dad/recipes/soup").content, "yum");

    let missing: Error | null = null;
    try {
      notes.get("no/such/note");
    } catch (e) {
      missing = e as Error;
    }
    assert(missing instanceof NoteNotFoundError);

    let traversal: Error | null = null;
    try {
      notes.get("../../etc/passwd");
    } catch (e) {
      traversal = e as Error;
    }
    assert(traversal !== null);
  }));

Deno.test("update: rename across directories", () =>
  withState(({ notes, vault }) => {
    notes.create({ path: "a/b", content: "content" });
    const note = notes.update("a/b", { newPath: "x/y/z" });
    assertEquals(note.path, "x/y/z");
    assertEquals(
      Deno.readTextFileSync(path.join(vault, "x", "y", "z.md")),
      "content",
    );
  }));

Deno.test("update: rename prunes empty old parents", () =>
  withState(({ notes, vault }) => {
    notes.create({ path: "a/b/c", content: "x" });
    notes.update("a/b/c", { newPath: "d" });
    let exists = true;
    try {
      Deno.statSync(path.join(vault, "a"));
    } catch {
      exists = false;
    }
    assert(!exists);
  }));

Deno.test("update: rename keeps non-empty old parents", () =>
  withState(({ notes, vault }) => {
    notes.create({ path: "a/b/c", content: "x" });
    notes.create({ path: "a/other", content: "y" });
    notes.update("a/b/c", { newPath: "d" });
    assert(Deno.statSync(path.join(vault, "a")).isDirectory);
    let bExists = true;
    try {
      Deno.statSync(path.join(vault, "a", "b"));
    } catch {
      bExists = false;
    }
    assert(!bExists);
  }));

Deno.test("update: rename to existing raises", () =>
  withState(({ notes }) => {
    notes.create({ path: "a", content: "1" });
    notes.create({ path: "b/c", content: "2" });
    let err: Error | null = null;
    try {
      notes.update("a", { newPath: "b/c" });
    } catch (e) {
      err = e as Error;
    }
    assert(err instanceof NoteExistsError);
  }));

Deno.test("update: content only", () =>
  withState(({ notes }) => {
    notes.create({ path: "a/b", content: "old" });
    const note = notes.update("a/b", { newContent: "new" });
    assertEquals(note.content, "new");
  }));

Deno.test("delete: prunes empty parents", () =>
  withState(({ notes, vault }) => {
    notes.create({ path: "x/y/z", content: "x" });
    notes.delete("x/y/z");
    let exists = true;
    try {
      Deno.statSync(path.join(vault, "x"));
    } catch {
      exists = false;
    }
    assert(!exists);
    assert(Deno.statSync(vault).isDirectory);
  }));

Deno.test("index: external nested files are indexed", () =>
  withState(async ({ indexer, vault }) => {
    Deno.mkdirSync(path.join(vault, "x", "y"), { recursive: true });
    Deno.writeTextFileSync(path.join(vault, "x", "y", "z.md"), "external");
    indexer.startBackgroundSync();
    await awaitIndexReady(indexer);
    const titles = indexer.search("*").map((r) => r.path);
    assert(titles.includes("x/y/z"));
  }));

Deno.test("index: hidden dirs are not indexed", () =>
  withState(async ({ indexer, notes, vault }) => {
    for (
      const [dir, filename] of [
        [".hidden", "secret.md"],
        [".obsidian", "note.md"],
        ["_", "app.md"],
      ]
    ) {
      Deno.mkdirSync(path.join(vault, dir));
      Deno.writeTextFileSync(path.join(vault, dir, filename), "excluded");
    }
    notes.create({ path: "real/note", content: "x" });
    indexer.startBackgroundSync();
    await awaitIndexReady(indexer);
    assertEquals(notes.listAllNoteFilenames(), ["real/note.md"]);
    assertEquals(indexer.search("*").map((r) => r.path), ["real/note"]);
  }));

Deno.test("in-vault symlinks are refused by note reads, search indexing and creates", () =>
  withState(async ({ notes, indexer, vault }) => {
    Deno.mkdirSync(path.join(vault, "real"));
    Deno.writeTextFileSync(path.join(vault, "real", "note.md"), "unique");
    Deno.symlinkSync("real/note.md", path.join(vault, "alias.md"));
    Deno.symlinkSync("real", path.join(vault, "directory-alias"));
    indexer.startBackgroundSync();
    await indexer.settle();
    assertThrows(() => notes.get("alias"), NoteNotFoundError);
    assertThrows(() => indexer.reindexNote("alias"), Error, "symlink");
    assertEquals(indexer.search("unique").map((r) => r.path), ["real/note"]);
    assertThrows(
      () =>
        notes.create({ path: "directory-alias/new", content: "never written" }),
      InvalidPathError,
    );
    assertEquals(directoryNames(path.join(vault, "real")), ["note.md"]);
  }));

Deno.test("index: search matches path segment", () =>
  withState(async ({ indexer, notes }) => {
    notes.create({ path: "school/quicknote", content: "nothing special" });
    indexer.startBackgroundSync();
    await awaitIndexReady(indexer);
    const results = indexer.search("school");
    assert(results.some((r) => r.path === "school/quicknote"));
  }));

Deno.test("index: external delete is removed from the index", () =>
  withState(async ({ indexer, notes, vault, hub }) => {
    notes.create({ path: "gone/soon", content: "x" });
    indexer.startBackgroundSync();
    await awaitIndexReady(indexer);
    hub.scanNow();
    Deno.removeSync(path.join(vault, "gone", "soon.md"));
    hub.scanNow();
    const titles = indexer.search("*").map((r) => r.path);
    assert(!titles.includes("gone/soon"));
  }));

Deno.test("index: tags still work", () =>
  withState(async ({ indexer, notes }) => {
    notes.create({ path: "a/b", content: "has #taggy inside" });
    indexer.startBackgroundSync();
    await awaitIndexReady(indexer);
    assert(indexer.getTags().includes("taggy"));
  }));

Deno.test("priority reindex: create searchable without any sync", () =>
  withState(async ({ indexer, operations, api }) => {
    // No startBackgroundSync — the create's priority reindex must land.
    await operations.createNote(
      { path: "fresh/note", content: "needle" },
      api(),
    );
    const results = indexer.search("needle");
    assert(results.some((r) => r.path === "fresh/note"));
  }));

Deno.test("priority reindex: delete unsearchable without any sync", () =>
  withState(async ({ indexer, operations, api }) => {
    await operations.createNote(
      { path: "gone/note", content: "needle" },
      api(),
    );
    await operations.deleteNote(
      "gone/note",
      api(),
      undefined,
      undefined,
      undefined,
      currentBase("gone/note"),
    );
    const results = indexer.search("needle");
    assert(!results.some((r) => r.path === "gone/note"));
  }));

Deno.test("priority reindex: rename removes old title from index", () =>
  withState(async ({ indexer, operations, api }) => {
    await operations.createNote({ path: "old/name", content: "needle" }, api());
    await operations.updateNote(
      "old/name",
      { base: currentBase("old/name"), newPath: "new/name" },
      "none",
      api(),
    );
    const titles = indexer.search("needle").map((r) => r.path);
    assert(titles.includes("new/name"));
    assert(!titles.includes("old/name"));
  }));

Deno.test("background sync: completes and indexes external files", () =>
  withState(async ({ indexer, vault }) => {
    Deno.mkdirSync(path.join(vault, "ext"), { recursive: true });
    Deno.writeTextFileSync(path.join(vault, "ext", "note.md"), "needle");
    indexer.startBackgroundSync();
    await awaitIndexReady(indexer);
    assert(indexer.search("needle").some((r) => r.path === "ext/note"));
  }));

Deno.test("index status shape", () =>
  withState(({ indexer }) => {
    const s = indexer.indexStatus;
    assertEquals(Object.keys(s).sort(), [
      "done",
      "failed",
      "initial",
      "syncing",
      "total",
    ]);
  }));

Deno.test("scan cache: titles stay consistent, writes invalidate", () =>
  withState(({ notes }) => {
    const first = notes.getPaths();
    const second = notes.getPaths();
    assertEquals(first, second);
    notes.create({ path: "new/note", content: "x" });
    assert(notes.getPaths().includes("new/note"));
  }));

function withImageNote(
  fn: (s: UnitState & { vault: string }) => void | Promise<void>,
): Promise<void> {
  return withState(async (s) => {
    const oldDir = path.join(s.vault, "recipes");
    Deno.mkdirSync(oldDir, { recursive: true });
    Deno.writeTextFileSync(path.join(oldDir, "soup.png"), "image1");
    Deno.writeTextFileSync(path.join(oldDir, "shared.png"), "image2");
    s.notes.create({
      path: "recipes/soup",
      content:
        "look at the soup ![soup](soup.png) and also [shared](shared.png)",
    });
    await fn(s);
  });
}

Deno.test("rename strategy: move", () =>
  withImageNote(({ notes, vault }) => {
    const note = notes.update(
      "recipes/soup",
      { newPath: "cooking/soup" },
      "move",
    );
    assert(note.movedFiles && note.movedFiles.length > 0);
    let oldExists = true;
    try {
      Deno.statSync(path.join(vault, "recipes", "soup.png"));
    } catch {
      oldExists = false;
    }
    assert(!oldExists);
    assert(Deno.statSync(path.join(vault, "cooking", "soup.png")).isFile);
    assert(note.content?.includes("soup.png"));
    assert(note.content?.includes("shared.png"));
  }));

Deno.test("rename strategy: relink", () =>
  withImageNote(({ notes, vault }) => {
    const note = notes.update(
      "recipes/soup",
      { newPath: "cooking/soup" },
      "relink",
    );
    assert(Deno.statSync(path.join(vault, "recipes", "soup.png")).isFile);
    assert(note.content?.includes("../recipes/soup.png"));
    assert(note.content?.includes("../recipes/shared.png"));
  }));

Deno.test("rename strategy: none", () =>
  withImageNote(({ notes }) => {
    const note = notes.update(
      "recipes/soup",
      { newPath: "cooking/soup" },
      "none",
    );
    assert(note.content?.includes("soup.png"));
    assert(note.content?.includes("shared.png"));
  }));

Deno.test("rename strategy: move preserves subdirectory structure", () =>
  withState(({ notes, vault }) => {
    Deno.mkdirSync(path.join(vault, "recipes", "assets"), { recursive: true });
    Deno.writeTextFileSync(
      path.join(vault, "recipes", "assets", "pic.png"),
      "image",
    );
    notes.create({
      path: "recipes/soup",
      content: "![pic](assets/pic.png)",
    });
    const note = notes.update(
      "recipes/soup",
      { newPath: "cooking/soup" },
      "move",
    );
    assert(
      Deno.statSync(path.join(vault, "cooking", "assets", "pic.png")).isFile,
    );
    assert(note.content?.includes("assets/pic.png"));
  }));

Deno.test("rewrite_refs updates referencing notes", () =>
  withImageNote(async ({ notes }) => {
    notes.create({
      path: "other/page",
      content: "links to old ![soup](/recipes/soup.png)",
    });
    notes.update("recipes/soup", { newPath: "cooking/soup" }, "move");
    await notes.rewriteRefs("recipes/soup.png", "cooking/soup.png");
    const other = notes.get("other/page");
    assert(!other.content?.includes("/recipes/soup.png"));
    assert(other.content?.includes("cooking/soup.png"));
  }));

Deno.test("reserved roots: reference rewriting leaves top-level and nested metadata untouched", () =>
  withState(async ({ notes, vault }) => {
    const paths = [
      ".globnotes/plugins/readme.md",
      "child/.globnotes/readme.md",
      "child/other.md",
    ];
    const before = "![picture](/old.png)";
    for (const name of paths) {
      const file = path.join(vault, name);
      Deno.mkdirSync(path.dirname(file), { recursive: true });
      Deno.writeTextFileSync(file, before);
    }
    await notes.rewriteRefs("old.png", "new.png");
    assertEquals(
      paths.map((name) => Deno.readTextFileSync(path.join(vault, name))),
      [before, before, "![picture](../new.png)"],
    );
  }));

Deno.test("rename is mechanism only: wikilinks untouched", () =>
  withState(({ notes }) => {
    notes.create({
      path: "probe/source",
      content: "see [[target/note]] and [[target/note|the alias]]",
    });
    notes.create({ path: "target/note", content: "# T" });
    notes.update("target/note", { newPath: "target/renamed" });
    const source = notes.get("probe/source");
    assert(source.content?.includes("[[target/note]]"));
    assert(source.content?.includes("[[target/note|the alias]]"));
  }));

Deno.test("rename is mechanism only: markdown links untouched", () =>
  withState(({ notes }) => {
    notes.create({
      path: "probe/source",
      content: "see [the target](/target/note.md)",
    });
    notes.create({ path: "target/note", content: "# T" });
    notes.update("target/note", { newPath: "target/renamed" });
    const source = notes.get("probe/source");
    assert(source.content?.includes("[the target](/target/note.md)"));
  }));

Deno.test("h1 sync: rename updates the first heading", () =>
  withState(({ notes }) => {
    notes.create({ path: "a/b", content: "# Old Heading\n\nbody" });
    const note = notes.update("a/b", { newPath: "a/c" });
    assertEquals(note.content, "# c\n\nbody");
  }));

Deno.test("h1 sync: rename without an H1 leaves content alone", () =>
  withState(({ notes }) => {
    notes.create({ path: "a/b", content: "just body" });
    const note = notes.update("a/b", { newPath: "a/c" });
    assertEquals(note.content, "just body");
  }));

Deno.test("h1 sync: front-matter title opts out", () =>
  withState(({ notes }) => {
    notes.create({
      path: "a/b",
      content: "---\ntitle: Fixed Title\n---\n# Old Heading\n",
    });
    const note = notes.update("a/b", { newPath: "a/c" });
    assert(note.content?.includes("# Old Heading"));
  }));

Deno.test("h1 sync: editing the first H1 renames the basename", () =>
  withState(({ notes }) => {
    notes.create({ path: "folder/old-name", content: "# Old Name\n\nbody" });
    const note = notes.update("folder/old-name", {
      newContent: "# New Name\n\nbody",
    });
    assertEquals(note.path, "folder/New Name");
    let err: Error | null = null;
    try {
      notes.get("folder/old-name");
    } catch (e) {
      err = e as Error;
    }
    assert(err instanceof NoteNotFoundError);
  }));

Deno.test("h1 sync: H1 with invalid chars sanitizes the basename", () =>
  withState(({ notes }) => {
    notes.create({ path: "x", content: "# Old\n" });
    const note = notes.update("x", { newContent: "# what? is: *this*\n" });
    assertEquals(note.path, "what is this");
  }));

Deno.test("h1 sync: collision on rename raises", () =>
  withState(({ notes }) => {
    notes.create({ path: "taken", content: "# y\n" });
    notes.create({ path: "free", content: "# Taken\n" });
    let err: Error | null = null;
    try {
      notes.update("free", { newContent: "# taken\n" });
    } catch (e) {
      err = e as Error;
    }
    assert(err instanceof NoteExistsError);
  }));

Deno.test("h1 sync: no H1 change → no rename", () =>
  withState(({ notes }) => {
    notes.create({ path: "stay", content: "# Stay\nbody" });
    const note = notes.update("stay", { newContent: "# Stay\nmore body" });
    assertEquals(note.path, "stay");
  }));

Deno.test("h1 sync: front-matter title opts out of edit renames", () =>
  withState(({ notes }) => {
    notes.create({
      path: "fixed",
      content: "---\ntitle: My Title\n---\n# Old\n",
    });
    const note = notes.update("fixed", {
      newContent: "---\ntitle: My Title\n---\n# New\n",
    });
    assertEquals(note.path, "fixed");
  }));

Deno.test("aliases: resolveAlias + title prefers aliases[0]", () =>
  withState(async ({ notes, indexer }) => {
    notes.create({
      path: "deep/real-name",
      content: "---\naliases: [Real Name, RN]\n---\nbody",
    });
    notes.create({ path: "plain", content: "# Heading\n" });
    indexer.startBackgroundSync();
    await awaitIndexReady(indexer);
    assertEquals(indexer.resolveAlias("Real Name"), "deep/real-name");
    assertEquals(indexer.resolveAlias("rn"), "deep/real-name");
    assertEquals(indexer.resolveAlias("nope"), null);
    assertEquals(notes.get("deep/real-name").title, "Real Name");
    assertEquals(notes.get("plain").title, "Heading");
  }));

Deno.test("aliases: exact-alias search includes the note", () =>
  withState(async ({ notes, indexer }) => {
    notes.create({
      path: "deep/real-name",
      content: "---\naliases:\n  - Totally Different\n---\nbody",
    });
    indexer.startBackgroundSync();
    await awaitIndexReady(indexer);
    const hits = indexer.search("Totally Different");
    assert(hits.some((h) => h.path === "deep/real-name"));
  }));

Deno.test("rename strategy: move never overwrites; taken names get macOS-style free names", () =>
  withState(({ notes, vault }) => {
    Deno.mkdirSync(path.join(vault, "a"));
    Deno.mkdirSync(path.join(vault, "b"));
    Deno.writeTextFileSync(path.join(vault, "a", "img.png"), "mine");
    Deno.writeTextFileSync(path.join(vault, "a", "doc.pdf"), "mine pdf");
    Deno.writeTextFileSync(path.join(vault, "b", "img.png"), "theirs");
    Deno.writeTextFileSync(path.join(vault, "b", "img 1.png"), "theirs 1");
    Deno.writeTextFileSync(path.join(vault, "b", "doc.pdf"), "theirs pdf");
    notes.create({
      path: "a/note",
      content: "![](img.png) and [doc](doc.pdf) and ![again](img.png)",
    });
    const note = notes.update("a/note", { newPath: "b/note" }, "move");
    // Nothing in the destination folder is touched.
    assertEquals(
      Deno.readTextFileSync(path.join(vault, "b", "img.png")),
      "theirs",
    );
    assertEquals(
      Deno.readTextFileSync(path.join(vault, "b", "img 1.png")),
      "theirs 1",
    );
    assertEquals(
      Deno.readTextFileSync(path.join(vault, "b", "doc.pdf")),
      "theirs pdf",
    );
    // The moved attachments carry the next free names; links follow them,
    // encoded so they remain valid Markdown links.
    assertEquals(
      Deno.readTextFileSync(path.join(vault, "b", "img 2.png")),
      "mine",
    );
    assertEquals(
      Deno.readTextFileSync(path.join(vault, "b", "doc 1.pdf")),
      "mine pdf",
    );
    assertEquals(
      note.content,
      "![](./img%202.png) and [doc](./doc%201.pdf) and ![again](./img%202.png)",
    );
    assertEquals(
      note.movedFiles.toSorted((x, y) => x.oldPath.localeCompare(y.oldPath)),
      [
        { oldPath: "a/doc.pdf", newPath: "b/doc 1.pdf", renamed: true },
        { oldPath: "a/img.png", newPath: "b/img 2.png", renamed: true },
      ],
    );
    // The encoded links still resolve to the renamed attachments.
    assertEquals(
      notes.previewRename("b/note", "c/note").map((ref) => ref.path).sort(),
      ["b/doc 1.pdf", "b/img 2.png", "b/img 2.png"],
    );
  }));

for (const phase of ["preparation", "commit"] as const) {
  Deno.test(`review round 3: note move rejects a directory attachment containing metadata at ${phase}`, () =>
    withState(({ notes, vault }) => {
      const assets = path.join(vault, "source", "assets");
      const metadata = path.join(assets, ".globnotes");
      const destination = path.join(vault, "destination");
      Deno.mkdirSync(assets, { recursive: true });
      Deno.mkdirSync(destination);
      Deno.writeTextFileSync(path.join(vault, "source", "image.png"), "image");
      const content = "![image](image.png) and [assets](assets)";
      notes.create({ path: "source/note", content });
      const prepare = () =>
        notes.prepareUpdate(
          "source/note",
          { newPath: "destination/note" },
          "move",
        );
      const prepared = phase === "commit" ? prepare() : undefined;
      Deno.mkdirSync(metadata);
      Deno.writeTextFileSync(path.join(metadata, "fixture.json"), "metadata");
      assertThrows(
        () => prepared ? notes.commitUpdate(prepared) : prepare(),
        InvalidPathError,
        "Cannot move a directory attachment containing reserved vault data.",
      );
      assertEquals(notes.get("source/note").content, content);
      assertEquals(directoryNames(path.join(vault, "source")), [
        "assets",
        "image.png",
        "note.md",
      ]);
      assertEquals(directoryNames(destination), []);
      assertEquals(
        Deno.readTextFileSync(path.join(metadata, "fixture.json")),
        "metadata",
      );
    }));
}

Deno.test("note move leaves a symlinked attachment and its target in place", () =>
  withState(({ notes, vault }) => {
    const shared = path.join(vault, "shared");
    const metadata = path.join(shared, ".globnotes", "fixture.json");
    const source = path.join(vault, "source");
    const destination = path.join(vault, "destination");
    Deno.mkdirSync(path.dirname(metadata), { recursive: true });
    Deno.mkdirSync(source);
    Deno.writeTextFileSync(metadata, "metadata");
    Deno.writeTextFileSync(path.join(source, "keep.txt"), "stays in source");
    Deno.symlinkSync(shared, path.join(source, "assets"));
    const content = "[assets](assets)";
    notes.create({ path: "source/note", content });
    const prepared = notes.prepareUpdate(
      "source/note",
      { newPath: "destination/note" },
      "move",
    );
    assertEquals(prepared.attachments, []);
    assertEquals(notes.commitUpdate(prepared).content, content);
    assertEquals(directoryNames(source), ["assets", "keep.txt"]);
    assertEquals(directoryNames(destination), ["note.md"]);
    assertEquals(Deno.readLinkSync(path.join(source, "assets")), shared);
    assertEquals(Deno.readTextFileSync(metadata), "metadata");
  }));
