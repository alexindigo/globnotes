import { testMetadata, testServices } from "./helpers/environment.ts";
// SPDX-License-Identifier: LGPL-3.0-only

/**
 * One note's failure never aborts an index pass (server/search/fts5.ts).
 * The batched prune/update phase is one transaction; an unreadable changed
 * note used to throw inside it, rolling back the whole phase (deleted notes
 * stayed searchable), skipping the new-file phase and the sync-completed
 * event, and doing so again on every sync. Each note is now its own
 * savepoint: the failure is logged as an error, that note keeps its
 * previous entry, and the rest of the pass completes.
 *
 * The read failure is injected through the indexer's reader adapter, so it
 * doesn't depend on who runs the test (file modes don't bind root).
 */

import { assert, assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { logger } from "../server/logger.ts";
import type { OperationFact } from "../server/plugins/contracts.ts";
import type { PluginLifecycle } from "../server/plugins/lifecycle.ts";
import {
  fileAdapters,
  Fts5Indexer,
  type IndexerAdapters,
} from "../server/search/fts5.ts";
import { state } from "../server/state.ts";
import { observeDirectoryReads } from "./helpers/directory_names.ts";
import { testEnvironment } from "./helpers/environment.ts";
import { hubOperationsFixture } from "./helpers/hub_fixture.ts";
import { awaitIndexReady, restoreState, setupState } from "./helpers/state.ts";
import { bounded } from "./helpers/worker_liveness.ts";

/** A reader that fails for one note, as an unreadable file would. */
const failingFor = (name: string): Partial<IndexerAdapters> => ({
  readText(filename, fs) {
    if (filename === name) {
      throw new Deno.errors.PermissionDenied(
        `Permission denied (injected): '${filename}'`,
      );
    }
    return fileAdapters.readText(filename, fs);
  },
});

Deno.test("index sync: initial progress counts committed notes separately from failures", async () => {
  const previous = { ...state };
  const original = { ...logger };
  const vault = await Deno.makeTempDir({ prefix: "globnotes-pass-progress-" });
  const errors: string[] = [], summaries: string[] = [];
  try {
    await Deno.writeTextFile(`${vault}/a.md`, "alpha");
    await Deno.writeTextFile(`${vault}/b.md`, "bravo");
    setupState(vault);
    const indexer = new Fts5Indexer(
      testMetadata(vault),
      testServices(testEnvironment({})).index,
      failingFor("a.md"),
    );
    Object.assign(logger, {
      error: (...args: unknown[]) => errors.push(args.map(String).join(" ")),
      info: (...args: unknown[]) => summaries.push(args.map(String).join(" ")),
    });
    indexer.startBackgroundSync();
    await awaitIndexReady(indexer);
    assertEquals<Record<string, unknown>>(indexer.indexStatus, {
      syncing: false,
      initial: false,
      done: 1,
      total: 2,
      failed: 1,
    });
    assertEquals(indexer.titlesFor(["a.md", "b.md"]), { "b.md": "b" });
    assertEquals(errors.length, 1);
    assert(errors[0].includes("a.md"));
    assert(
      summaries.some((s) => s.includes("1 indexed") && s.includes("1 failed")),
      summaries.join("\n"),
    );
  } finally {
    Object.assign(logger, original);
    restoreState(previous);
    await Deno.remove(vault, { recursive: true });
  }
});

Deno.test("index sync: a changed note that can't be read doesn't abort the pass", async () => {
  const previous = { ...state };
  const original = { ...logger };
  const vault = await Deno.makeTempDir({ prefix: "globnotes-pass-" });
  const errors: string[] = [];
  try {
    for (
      const [name, text] of [["a", "alpha"], ["b", "bravo"], ["c", "charlie"]]
    ) {
      await Deno.writeTextFile(`${vault}/${name}.md`, `# ${name}\n\n${text}\n`);
    }
    const { indexer } = setupState(vault);
    indexer.startBackgroundSync();
    await awaitIndexReady(indexer);
    assertEquals(indexer.search("bravo").map((r) => r.path), ["b"]);

    // Force a distinct mtime without depending on filesystem clock resolution.
    const changedAt = new Date(
      Deno.statSync(`${vault}/a.md`).mtime!.getTime() + 1000,
    );
    await Deno.writeTextFile(`${vault}/a.md`, "# a\n\nalphanew\n");
    await Deno.utime(`${vault}/a.md`, changedAt, changedAt);
    await Deno.remove(`${vault}/b.md`);
    await Deno.writeTextFile(`${vault}/d.md`, "# d\n\ndelta\n");
    await Deno.writeTextFile(`${vault}/e.md`, "# e\n\necho\n");
    await Deno.writeTextFile(`${vault}/f.md`, "# f\n\nfoxtrot\n");

    // A restart: fresh server state on the same vault and index, with an
    // indexer whose reads of a.md fail.
    setupState(vault);
    // The standalone inventory is sorted, so d fails before e and f.
    const faults = new Set(["a.md", "d.md"]);
    const reads: [string, string][] = [];
    const restarted = new Fts5Indexer(
      testMetadata(vault),
      testServices(testEnvironment({})).index,
      {
        readText(name, fs) {
          if (faults.has(name)) {
            reads.push([name, "failed"]);
            throw new Deno.errors.PermissionDenied(
              `injected read failure: ${name}`,
            );
          }
          const text = fileAdapters.readText(name, fs);
          reads.push([name, "read"]);
          return text;
        },
      },
    );
    const facts: OperationFact[] = [];
    let completed = Promise.withResolvers<void>();
    state.lifecycle = {
      syncCompleted: (fact: OperationFact) => {
        facts.push(fact);
        completed.resolve();
      },
    } as unknown as PluginLifecycle;
    Object.assign(logger, {
      error: (...args: unknown[]) => errors.push(args.map(String).join(" ")),
    });
    restarted.startBackgroundSync();
    await bounded(
      completed.promise,
      "index pass completion after read failures",
    );

    assertEquals(reads, [["a.md", "failed"], ["d.md", "failed"], [
      "e.md",
      "read",
    ], ["f.md", "read"]]);
    assertEquals(restarted.indexStatus, {
      syncing: false,
      initial: false,
      done: 2,
      total: 3,
      failed: 2,
    });
    assertEquals(restarted.search("*").map((r) => r.path).sort(), [
      "a",
      "c",
      "e",
      "f",
    ]);
    assertEquals(restarted.search("bravo"), [], "the deleted note is pruned");
    assertEquals(restarted.search("echo").map((r) => r.path), ["e"]);
    assertEquals(restarted.search("charlie").map((r) => r.path), ["c"]);
    // The unreadable note keeps its previous entry and is retried next time.
    assertEquals(restarted.search("alpha").map((r) => r.path), ["a"]);
    assertEquals(restarted.search("alphanew"), []);
    assertEquals(restarted.search("delta"), []);
    assertEquals(errors, [
      "Index update of 'a.md' failed; the other notes continue: PermissionDenied: injected read failure: a.md",
      "Index add of 'd.md' failed; the other notes continue: PermissionDenied: injected read failure: d.md",
    ]);
    assertEquals(
      facts.map(({ operationId: _id, timestamp: _time, ...fact }) => fact),
      [{
        action: "sync",
        origin: "external",
        initial: true,
        changedPaths: ["e", "f"],
      }],
    );

    faults.clear();
    reads.length = 0;
    errors.length = 0;
    completed = Promise.withResolvers<void>();
    restarted.startBackgroundSync();
    await bounded(completed.promise, "index retry completion");
    assertEquals(reads, [["a.md", "read"], ["d.md", "read"]]);
    assertEquals(errors, []);
    assertEquals(restarted.indexStatus, {
      syncing: false,
      initial: false,
      done: 1,
      total: 1,
      failed: 0,
    });
    assertEquals(restarted.search("alpha"), []);
    assertEquals(restarted.search("alphanew").map((r) => r.path), ["a"]);
    assertEquals(restarted.search("delta").map((r) => r.path), ["d"]);
    assertEquals(restarted.search("*").map((r) => r.path).sort(), [
      "a",
      "c",
      "d",
      "e",
      "f",
    ]);
    assertEquals(
      facts.map(({ operationId: _id, timestamp: _time, ...fact }) => fact),
      [
        {
          action: "sync",
          origin: "external",
          initial: true,
          changedPaths: ["e", "f"],
        },
        {
          action: "sync",
          origin: "external",
          initial: true,
          changedPaths: ["d"],
        },
      ],
    );
  } finally {
    Object.assign(logger, original);
    restoreState(previous);
    await Deno.remove(vault, { recursive: true });
  }
});

function readPublishedIndex(indexPath: string) {
  const db = new DatabaseSync(indexPath, { readOnly: true });
  try {
    return {
      format: Number(db.prepare("PRAGMA user_version").get()!.user_version),
      files: db.prepare("SELECT filename FROM notes_fts ORDER BY filename")
        .all().map(({ filename }) => filename),
    };
  } finally {
    db.close();
  }
}

Deno.test("index rebuild does not publish across an unknown route and retries when it is readable", async () => {
  const f = await hubOperationsFixture();
  const warning = logger.warning;
  const warnings: unknown[][] = [];
  const nested = `${f.vault}/nested`;
  let unreadable = true;
  const restoreReads = observeDirectoryReads({
    beforeRead(path) {
      if (unreadable && path === nested) {
        throw new Deno.errors.PermissionDenied("unreadable rebuild fixture");
      }
    },
  });
  try {
    const settings = testServices(testEnvironment({})).index;
    const vault = { fs: f.hub.fs, syncCompleted() {} };
    const indexPath = `${f.config.statePath}/index.sqlite`;
    Deno.mkdirSync(nested);
    Deno.writeTextFileSync(`${nested}/a.md`, "nested note");
    Deno.writeTextFileSync(`${f.vault}/sibling.md`, "readable note");
    const initial = (await f.scope.acquire(
      () => new Fts5Indexer(f.config.statePath, settings, {}, vault),
      (owner) => owner.close(),
    )).value;
    initial.reindexNote("nested/a");
    initial.startBackgroundSync();
    await initial.settle();
    assertEquals(initial.search("*").map(({ path }) => path).sort(), [
      "nested/a",
      "sibling",
    ]);
    await initial.close();

    const { format } = readPublishedIndex(indexPath);
    const legacyFormat = format - 1;
    const db = new DatabaseSync(indexPath);
    try {
      db.exec(`PRAGMA user_version = ${legacyFormat}`);
    } finally {
      db.close();
    }

    const rebuild = (await f.scope.acquire(
      () => new Fts5Indexer(f.config.statePath, settings, {}, vault),
      (owner) => owner.close(),
    )).value;
    logger.warning = (...args) => warnings.push(args);
    rebuild.startBackgroundSync();
    await rebuild.settle();
    assertEquals(readPublishedIndex(indexPath), {
      format: legacyFormat,
      files: ["nested/a.md", "sibling.md"],
    });
    assertEquals(rebuild.search("*").map(({ path }) => path), ["sibling"]);
    assertEquals(warnings, [
      ["Search index rebuild publication blocked: vault content inventory is incomplete"],
    ]);

    unreadable = false;
    rebuild.startBackgroundSync();
    await rebuild.settle();
    assertEquals(readPublishedIndex(indexPath), {
      format,
      files: ["nested/a.md", "sibling.md"],
    });
  } finally {
    logger.warning = warning;
    restoreReads();
    await f.close();
  }
});

function hubIndexer(
  f: Awaited<ReturnType<typeof hubOperationsFixture>>,
): Fts5Indexer {
  const vault = {
    fs: f.hub.fs,
    inventory: () =>
      f.hub.fs.root.verifyHealthy({ requireReadable: true }).ok
        ? { ok: true as const, files: f.hub.store.files() }
        : { ok: false as const },
    syncCompleted: (_fact: OperationFact) => {},
  };
  return new Fts5Indexer(
    f.config.statePath,
    testServices(testEnvironment({})).index,
    {},
    vault,
  );
}

Deno.test("hub index sync uses observed inventory and warns without pruning after root replacement", async () => {
  const f = await hubOperationsFixture();
  try {
    const indexer = (await f.scope.acquire(() =>
      hubIndexer(f), (owner) => owner.close())).value;
    await Deno.writeTextFile(`${f.vault}/known.md`, "known");
    f.hub.scanNow();
    await Deno.writeTextFile(`${f.vault}/unobserved.md`, "unobserved");
    indexer.startBackgroundSync();
    await indexer.settle();
    const indexed = indexer.search("*");

    await Deno.rename(f.vault, `${f.root}/displaced`);
    await Deno.mkdir(f.vault);
    assertEquals(f.hub.scanNow().unknown, [""]);
    assertEquals(
      f.hub.store.files().map(({ diskPath }) =>
        diskPath
      ),
      [
        "known.md",
      ],
    );
    const warning = logger.warning;
    const warnings: unknown[][] = [];
    try {
      logger.warning = (...args) => warnings.push(args);
      indexer.startBackgroundSync();
      await indexer.settle();
    } finally {
      logger.warning = warning;
    }
    assertEquals(warnings, [
      ["Background index sync skipped: vault content inventory is unavailable"],
    ]);
    assertEquals(indexer.search("*"), indexed);
    assertEquals(indexed.map(({ path }) => path), ["known"]);
  } finally {
    await f.close();
  }
});

Deno.test("hub index sync retains a permission-denied row and still indexes its sibling", async () => {
  const f = await hubOperationsFixture();
  const stat = Deno.statSync;
  const lstat = Deno.lstatSync;
  const locked = `${f.vault}/locked.md`;
  const denied = new Deno.errors.PermissionDenied("locked fixture");
  try {
    const indexer = (await f.scope.acquire(() =>
      hubIndexer(f), (owner) => owner.close())).value;
    await Deno.writeTextFile(locked, "original");
    f.hub.scanNow();
    indexer.startBackgroundSync();
    await indexer.settle();
    assertEquals(
      indexer.search("original").map(({ path }) =>
        path
      ),
      [
        "locked",
      ],
    );

    const modified = stat(locked).mtime!.getTime() / 1000 + 1;
    await Deno.writeTextFile(locked, "replacement");
    await Deno.utime(locked, modified, modified);
    await Deno.writeTextFile(`${f.vault}/sibling.md`, "sibling");
    f.hub.scanNow();
    Deno.statSync = (file) => {
      if (file === locked) throw denied;
      return stat(file);
    };
    Deno.lstatSync = (file) => {
      if (file === locked) throw denied;
      return lstat(file);
    };
    indexer.startBackgroundSync();
    await indexer.settle();
    assertEquals(indexer.search("original").map(({ path }) => path), [
      "locked",
    ]);
    assertEquals(indexer.search("replacement"), []);
    assertEquals(indexer.search("sibling").map(({ path }) => path), [
      "sibling",
    ]);
    assertEquals(indexer.indexStatus.failed, 1);
  } finally {
    Deno.statSync = stat;
    Deno.lstatSync = lstat;
    await f.close();
  }
});

Deno.test("hub index sync quietly prunes a legacy dot-directory row still tracked by the hub", async () => {
  const f = await hubOperationsFixture();
  try {
    await Deno.mkdir(`${f.vault}/.obsidian`);
    await Deno.writeTextFile(`${f.vault}/.obsidian/old.md`, "legacy");
    f.hub.scanNow();
    const initial = hubIndexer(f);
    await initial.close();
    const db = new DatabaseSync(`${f.config.statePath}/index.sqlite`);
    try {
      db.prepare(
        "INSERT INTO notes_fts(title, content, tags, filename, last_modified) VALUES (?, ?, ?, ?, ?)",
      ).run(".obsidian/old", "legacy", "", ".obsidian/old.md", 0);
    } finally {
      db.close();
    }
    const indexer = hubIndexer(f);
    try {
      assertEquals(indexer.search("legacy").map(({ path }) => path), [
        ".obsidian/old",
      ]);
      const batches = [...f.batches];
      const open = Deno.openSync;
      assertEquals(f.hub.fs.root.verifyHealthy().ok, true);
      try {
        Deno.openSync = (target, options) => {
          if (target === f.vault) {
            throw new Deno.errors.PermissionDenied("root is unreadable");
          }
          return open(target, options);
        };
        indexer.startBackgroundSync();
        await indexer.settle();
        assertEquals(indexer.search("legacy").map(({ path }) => path), [
          ".obsidian/old",
        ]);
        assertEquals(f.batches, batches);
      } finally {
        Deno.openSync = open;
      }
      indexer.startBackgroundSync();
      await indexer.settle();
      assertEquals(indexer.search("legacy"), []);
      assertEquals(f.hub.store.files().map(({ diskPath }) => diskPath), [
        ".obsidian/old.md",
      ]);
      assertEquals(f.batches, batches);
    } finally {
      await indexer.close();
    }
  } finally {
    await f.close();
  }
});
