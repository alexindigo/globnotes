import { testMetadata, testServices } from "./helpers/environment.ts";
// SPDX-License-Identifier: LGPL-3.0-only
import { currentBase } from "./helpers/storage.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  subscribeExternalFacts,
  subscribeIndex,
} from "../server/hub/subscribers.ts";
import { setupState } from "./helpers/state.ts";
import { state } from "../server/state.ts";
import { fixtureLifecycle } from "./helpers/config.ts";
import type { OperationFact } from "../server/plugins/contracts.ts";
import { hubOperationsFixture } from "./helpers/hub_fixture.ts";
import { fileAdapters, Fts5Indexer } from "../server/search/fts5.ts";
import { DatabaseSync } from "node:sqlite";
import { bounded } from "./helpers/worker_liveness.ts";
import { heldOperation } from "./helpers/owned_operation.ts";

async function recoveryFixture(pace = () => Promise.resolve()) {
  const f = await hubOperationsFixture();
  try {
    const faults = {
      read: false,
      remove: false,
      outer: false,
      inventory: false,
    };
    const indexer = (await f.scope.acquire(
      () =>
        new Fts5Indexer(f.config.statePath, {
          ...testServices().index,
          batchSize: 1,
          batchDelayMs: 1,
        }, {
          pace,
          readText(filename, fs) {
            if (faults.read) throw new Error("held projection read");
            return fileAdapters.readText(filename, fs);
          },
          openDatabase(filename) {
            const db = new DatabaseSync(filename);
            const exec = db.exec.bind(db);
            let rollingBack = false;
            db.exec = (sql) => {
              if (sql === "ROLLBACK TO index_write_0") rollingBack = true;
              if (sql === "RELEASE index_write_0") {
                if (faults.outer && !rollingBack) {
                  throw new Error("held outer transaction release");
                }
                rollingBack = false;
              }
              return exec(sql);
            };
            return db;
          },
        }, {
          fs: f.hub.fs,
          inventory: () =>
            faults.inventory
              ? { ok: false }
              : { ok: true, files: f.hub.store.files() },
          syncCompleted: (fact) => f.lifecycle.syncCompleted(fact),
        }),
      (indexer) => indexer.close(),
    )).value;
    const remove = indexer.deleteFromIndex.bind(indexer);
    indexer.deleteFromIndex = (path) => {
      if (faults.remove) throw new Error("held projection delete");
      remove(path);
    };
    const facts: OperationFact[] = [];
    f.lifecycle.onFact((fact) => facts.push(fact));
    return { ...f, indexer, faults, facts };
  } catch (error) {
    await f.close();
    throw error;
  }
}

for (
  const scenario of [
    "add",
    "update",
    "delete",
    "rename-delete",
    "rename-add",
    "outer",
  ] as const
) {
  Deno.test(`hub recovery: ${scenario} heals rows and tags on an unchanged scan without duplicate facts`, async () => {
    const f = await recoveryFixture();
    try {
      if (scenario !== "add") {
        Deno.writeTextFileSync(`${f.vault}/old.md`, "beforeword #before");
        f.hub.scanNow();
      }
      const owner = subscribeIndex(f.hub, f.indexer);
      f.scope.defer(owner);
      await bounded(owner.settle(), "initial projection");
      f.scope.defer(subscribeExternalFacts(f.hub, f.lifecycle));
      f.faults.read = ["add", "update", "rename-add"].includes(scenario);
      f.faults.remove = ["delete", "rename-delete"].includes(scenario);
      f.faults.outer = scenario === "outer";
      if (scenario === "add") {
        Deno.writeTextFileSync(`${f.vault}/new.md`, "afterword #after");
      } else if (scenario === "delete") {
        Deno.removeSync(`${f.vault}/old.md`);
      } else if (scenario.startsWith("rename")) {
        Deno.renameSync(`${f.vault}/old.md`, `${f.vault}/new.md`);
      } else {
        Deno.writeTextFileSync(`${f.vault}/old.md`, "afterword #after");
        const changed = Deno.statSync(`${f.vault}/old.md`).mtime!.getTime() /
            1000 + 2;
        Deno.utimeSync(`${f.vault}/old.md`, changed, changed);
      }
      f.hub.scanNow();
      await bounded(owner.settle(), "failed scan projection");
      const stale = f.indexer.search("*").map((row) => row.path);
      if (scenario === "update" || scenario === "outer") {
        assertEquals(f.indexer.search("afterword"), []);
        assertEquals(f.indexer.getTags(), ["before"]);
      } else {
        assertEquals(
          stale,
          scenario === "rename-delete"
            ? ["old", "new"]
            : scenario === "delete"
            ? ["old"]
            : [],
        );
      }
      const batches = [...f.batches];
      const facts = [...f.facts];
      Object.assign(f.faults, { read: false, remove: false, outer: false });
      await owner.settle();
      assertEquals(
        f.indexer.search("*").map((row) => row.path),
        stale,
        "no autonomous retry",
      );
      f.hub.scanNow();
      await bounded(owner.settle(), "unchanged scan recovery");
      assertEquals(f.batches, batches, "recovery scan has no new change batch");
      assertEquals(f.facts, facts, "recovery never synthesizes note facts");
      const expected = scenario === "delete"
        ? []
        : [scenario === "update" || scenario === "outer" ? "old" : "new"];
      assertEquals(f.indexer.search("*").map((row) => row.path), expected);
      assertEquals(
        f.indexer.getTags(),
        scenario === "delete"
          ? []
          : scenario.startsWith("rename")
          ? ["before"]
          : ["after"],
      );
    } finally {
      await f.close();
    }
  });
}

Deno.test("hub recovery: unavailable startup inventory recovers on an unchanged scan", async () => {
  const f = await recoveryFixture();
  try {
    Deno.writeTextFileSync(`${f.vault}/new.md`, "startupword #startup");
    f.hub.scanNow();
    f.faults.inventory = true;
    const owner = subscribeIndex(f.hub, f.indexer);
    f.scope.defer(owner);
    f.scope.defer(subscribeExternalFacts(f.hub, f.lifecycle));
    await bounded(owner.settle(), "failed startup");
    assertEquals(f.indexer.search("*"), []);
    f.faults.inventory = false;
    const batches = [...f.batches];
    f.hub.scanNow();
    await bounded(owner.settle(), "startup recovery");
    assertEquals(f.batches, batches);
    assertEquals(f.facts, []);
    assertEquals(f.indexer.search("startupword").map((row) => row.path), [
      "new",
    ]);
    assertEquals(f.indexer.getTags(), ["startup"]);
  } finally {
    await f.close();
  }
});

Deno.test("hub recovery: joining an ordinary pass does not discharge forced recovery", async () => {
  let pace = () => Promise.resolve();
  const f = await recoveryFixture(() => pace());
  try {
    const pinned = 1_767_225_600;
    Deno.writeTextFileSync(`${f.vault}/a.md`, "beforeword #before");
    Deno.utimeSync(`${f.vault}/a.md`, pinned, pinned);
    Deno.writeTextFileSync(`${f.vault}/b.md`, "anotherword #other");
    f.hub.scanNow();
    f.indexer.reindexNote("a");
    await heldOperation({
      label: "ordinary pass held after inventory",
      progress: { kind: "controlled", clock: "manual" },
      owner: () => f.indexer,
      signal: f.scope.signal,
    }, (hold) => {
      pace = hold;
      return f.indexer.startBackgroundSync();
    }, async (operation) => {
      await operation.reached();
      Deno.writeTextFileSync(`${f.vault}/a.md`, "afterxword #afters");
      Deno.utimeSync(`${f.vault}/a.md`, pinned, pinned);
      const owner = subscribeIndex(f.hub, f.indexer);
      f.scope.defer(owner);
      await operation.result();
      await bounded(owner.settle(), "joined ordinary pass");
      assertEquals(f.indexer.search("afterxword"), []);
      const batches = [...f.batches];
      f.hub.scanNow();
      await bounded(owner.settle(), "forced pass after join");
      assertEquals(f.batches, batches);
      assertEquals(f.facts, []);
      assertEquals(f.indexer.search("beforeword"), []);
      assertEquals(f.indexer.search("afterxword").map((row) => row.path), [
        "a",
      ]);
      assertEquals(f.indexer.getTags(), ["afters", "other"]);
    });
  } finally {
    await f.close();
  }
});

for (const outcome of ["path", "full", "retire"] as const) {
  Deno.test(`hub recovery: held full pass preserves ${outcome} ownership`, async () => {
    let pace = () => Promise.resolve();
    const f = await recoveryFixture(() => pace());
    try {
      for (const name of ["a", "b"]) {
        Deno.writeTextFileSync(
          `${f.vault}/${name}.md`,
          `recoveryword #${name}`,
        );
      }
      f.hub.scanNow();
      f.faults.read = true;
      const owner = subscribeIndex(f.hub, f.indexer);
      f.scope.defer(owner);
      await bounded(owner.settle(), "failed initial additions");
      assertEquals(f.indexer.search("*"), []);
      f.faults.read = false;
      await heldOperation({
        label: "first recovered batch held",
        progress: { kind: "controlled", clock: "manual" },
        owner: () => f.indexer,
        signal: f.scope.signal,
      }, (hold) => {
        pace = hold;
        f.hub.scanNow();
        return owner.settle();
      }, async (operation) => {
        await operation.reached();
        assertEquals(f.indexer.search("*").map((row) => row.path), ["a"]);
        if (outcome === "retire") {
          let disposed = false;
          const closing = owner().then(() => {
            disposed = true;
          });
          f.hub.scanNow();
          await Promise.resolve();
          assertEquals(disposed, false);
          await operation.result();
          await bounded(closing, "retired recovery drains");
          assertEquals(f.indexer.search("*").map((row) => row.path), ["a"]);
          assertEquals(f.indexer.getTags(), ["a"]);
          Deno.writeTextFileSync(`${f.vault}/c.md`, "retiredword #c");
          f.hub.scanNow();
          await owner.settle();
          assertEquals(f.indexer.search("retiredword"), []);
          return;
        }
        Deno.writeTextFileSync(`${f.vault}/c.md`, "laterword #c");
        f.faults.outer = outcome === "full";
        f.faults.read = outcome === "path";
        if (outcome === "path") {
          const changed = Deno.statSync(`${f.vault}/a.md`).mtime!.getTime() /
              1000 + 2;
          Deno.writeTextFileSync(`${f.vault}/a.md`, "freshword #fresh");
          Deno.utimeSync(`${f.vault}/a.md`, changed, changed);
        }
        f.hub.scanNow();
        assertEquals(f.indexer.search("laterword"), []);
        f.faults.outer = false;
        f.faults.read = false;
        await operation.result();
        assertEquals(f.indexer.search("*").map((row) => row.path).sort(), [
          "a",
          "b",
          "c",
        ]);
        assertEquals(f.indexer.search("laterword").map((row) => row.path), [
          "c",
        ]);
        assertEquals(
          f.indexer.getTags(),
          outcome === "path" ? ["b", "c", "fresh"] : ["a", "b", "c"],
        );
        if (outcome === "path") {
          assertEquals(f.indexer.search("freshword").map((row) => row.path), [
            "a",
          ]);
        }
      });
    } finally {
      await f.close();
    }
  });
}

Deno.test("hub search: outside write/scan/delete updates index; managed save visible immediately without scanning", async () => {
  const vault = Deno.makeTempDirSync(), previous = { ...state };
  const s = setupState(vault);
  try {
    Deno.writeTextFileSync(`${vault}/outside.md`, "externalneedle #outside");
    assertEquals(
      s.indexer.search("externalneedle"),
      [],
      "search itself never scans",
    );
    s.hub.scanNow();
    assertEquals(s.indexer.search("externalneedle").map((r) => r.path), [
      "outside",
    ]);
    assertEquals(s.indexer.getTags(), ["outside"]);
    Deno.removeSync(`${vault}/outside.md`);
    s.hub.scanNow();
    assertEquals(s.indexer.search("externalneedle"), []);
    assertEquals(s.indexer.getTags(), []);
    await s.operations.createNote(
      { path: "managed", content: "ownneedle" },
      s.api(),
    );
    assertEquals(s.indexer.search("ownneedle").map((r) => r.path), ["managed"]);
    await s.operations.updateNote(
      "managed",
      { base: currentBase("managed"), newContent: "nextneedle" },
      "none",
      s.api(),
    );
    assertEquals(s.indexer.search("ownneedle"), []);
    assertEquals(s.indexer.search("nextneedle").map((r) => r.path), [
      "managed",
    ]);
    await s.operations.updateNote(
      "managed",
      { base: currentBase("managed"), newPath: "moved" },
      "none",
      s.api(),
    );
    assertEquals(s.indexer.search("nextneedle").map((r) => r.path), ["moved"]);
    await s.operations.deleteNote(
      "moved",
      s.api(),
      undefined,
      undefined,
      undefined,
      currentBase("moved"),
    );
    assertEquals(s.indexer.search("nextneedle"), []);
  } finally {
    await s.close();
    Object.assign(state, previous);
    Deno.removeSync(vault, { recursive: true });
  }
});

Deno.test("hub facts: local rename is delete/create after index reconciliation, one sync batch, no managed echo", async () => {
  const vault = Deno.makeTempDirSync(), previous = { ...state };
  const s = setupState(vault),
    facts: OperationFact[] = [],
    syncs: OperationFact[] = [];
  const lifecycle = fixtureLifecycle(s.config);
  subscribeExternalFacts(s.hub, lifecycle);
  lifecycle.onFact((fact) => {
    facts.push(fact);
    if (fact.action === "create") {
      assertEquals(s.indexer.search("renameword").map((r) => r.path), [
        fact.path,
      ]);
    }
  });
  lifecycle.onSync((fact) => syncs.push(fact));
  try {
    await s.operations.createNote(
      { path: "old", content: "renameword" },
      s.api(),
    );
    s.hub.scanNow();
    assertEquals(facts, []);
    assertEquals(syncs, []);
    Deno.renameSync(`${vault}/old.md`, `${vault}/new.md`);
    s.hub.scanNow();
    assertEquals(facts.map((f) => f.action), ["delete", "create"]);
    assertEquals(facts[0].before?.contentAvailable, false);
    assertEquals(facts[1].after?.content, "renameword");
    assertEquals(syncs.length, 1);
    assertEquals(syncs[0].initial, false);
    assertEquals(syncs[0].changedPaths, ["old", "new"]);
  } finally {
    await s.close();
    Object.assign(state, previous);
    Deno.removeSync(vault, { recursive: true });
  }
});

Deno.test("hub search: partial-save lifecycle consumers see reconciled committed bytes", async () => {
  let armed = false;
  const vault = Deno.makeTempDirSync(), previous = { ...state };
  const s = setupState(vault, null, {
    afterWrite() {
      if (armed) throw new Error("partial search fixture");
    },
  });
  const observed: string[][] = [];
  try {
    await s.operations.createNote(
      { path: "partial", content: "beforeword" },
      s.api(),
    );
    s.lifecycle.onFact(() =>
      observed.push(s.indexer.search("afterword").map((r) => r.path))
    );
    armed = true;
    await assertRejects(() =>
      s.operations.updateNote(
        "partial",
        { base: currentBase("partial"), newContent: "afterword" },
        "none",
        s.api(),
      )
    );
    assertEquals(observed, [["partial"], ["partial"]]);
    assertEquals(s.indexer.search("beforeword"), []);
  } finally {
    await s.close();
    Object.assign(state, previous);
    Deno.removeSync(vault, { recursive: true });
  }
});

Deno.test("hub facts: pre-effect reconciliation publishes the real outside create before the managed delete", async () => {
  const vault = Deno.makeTempDirSync(), previous = { ...state };
  const s = setupState(vault);
  const observed: {
    origin: string;
    action: string;
    hits: string[];
    content?: string;
  }[] = [];
  const syncs: OperationFact[] = [];
  subscribeExternalFacts(s.hub, s.lifecycle);
  s.lifecycle.onFact((fact) =>
    observed.push({
      origin: fact.origin,
      action: fact.action,
      hits: s.indexer.search("unobservedword").map((row) => row.path),
      ...(fact.after?.content ? { content: fact.after.content } : {}),
    })
  );
  s.lifecycle.onSync((fact) => syncs.push(fact));
  try {
    Deno.writeTextFileSync(`${vault}/outside.md`, "unobservedword");
    await s.operations.deleteNote(
      "outside",
      s.api(),
      undefined,
      undefined,
      undefined,
      currentBase("outside"),
    );
    assertEquals(observed, [
      {
        origin: "external",
        action: "create",
        hits: ["outside"],
        content: "unobservedword",
      },
      { origin: "api", action: "delete", hits: [] },
    ]);
    assertEquals(
      syncs.map((fact) => [fact.origin, fact.initial, fact.changedPaths]),
      [
        ["external", false, ["outside"]],
        ["api", false, ["outside"]],
      ],
    );
  } finally {
    await s.close();
    Object.assign(state, previous);
    Deno.removeSync(vault, { recursive: true });
  }
});

Deno.test("hub projections: a vanished first entry does not drop later index values, facts or sync", async () => {
  const f = await hubOperationsFixture();
  const indexer = new Fts5Indexer(testMetadata(f.config.statePath));
  const facts: OperationFact[] = [], syncs: OperationFact[] = [];
  f.hub.subscribe(() => Deno.removeSync(`${f.vault}/a-gone.md`));
  f.scope.defer(() => indexer.close());
  f.scope.defer(subscribeIndex(f.hub, indexer));
  subscribeExternalFacts(f.hub, f.lifecycle);
  f.lifecycle.onFact((fact) => facts.push(fact));
  f.lifecycle.onSync((fact) => syncs.push(fact));
  try {
    Deno.writeTextFileSync(`${f.vault}/a-gone.md`, "projectionneedle gone");
    Deno.writeTextFileSync(`${f.vault}/b-kept.md`, "projectionneedle kept");
    f.hub.scanNow();
    assertEquals(indexer.search("projectionneedle").map((hit) => hit.path), [
      "b-kept",
    ]);
    assertEquals(
      facts.map((fact) => [fact.action, fact.path, fact.after?.content]),
      [["create", "b-kept", "projectionneedle kept"]],
    );
    assertEquals(syncs.length, 1);
    assert(syncs[0].changedPaths?.includes("b-kept"));
  } finally {
    await f.close();
  }
});

Deno.test("hub projections keep tracked hidden notes out of search and external note facts", async () => {
  const f = await hubOperationsFixture();
  try {
    const indexer = (await f.scope.acquire(
      () => new Fts5Indexer(testMetadata(f.config.statePath)),
      (owner) => owner.close(),
    )).value;
    const facts: OperationFact[] = [], syncs: OperationFact[] = [];
    f.scope.defer(subscribeIndex(f.hub, indexer));
    f.scope.defer(subscribeExternalFacts(f.hub, f.lifecycle));
    f.lifecycle.onFact((fact) => facts.push(fact));
    f.lifecycle.onSync((fact) => syncs.push(fact));
    Deno.mkdirSync(`${f.vault}/.obsidian`);
    Deno.writeTextFileSync(`${f.vault}/.obsidian/hidden.md`, "tracked only");
    Deno.writeTextFileSync(`${f.vault}/visible.md`, "visible content");
    f.hub.scanNow();
    assertEquals(f.hub.store.files().map(({ diskPath }) => diskPath), [
      ".obsidian/hidden.md",
      "visible.md",
    ]);
    assertEquals(indexer.search("*").map(({ path }) => path), ["visible"]);
    assertEquals(facts.map(({ path, after }) => [path, after?.content]), [
      ["visible", "visible content"],
    ]);
    assertEquals(syncs.map(({ changedPaths }) => changedPaths), [["visible"]]);
  } finally {
    await f.close();
  }
});
