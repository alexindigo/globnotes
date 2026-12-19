import { testMetadata, testServices } from "./helpers/environment.ts";
// SPDX-License-Identifier: LGPL-3.0-only
import { publicScenario } from "./helpers/fixture_scenarios.ts";

/**
 * Paging inside storage (plans/mcp-interop §1 row 5): search, tag and folder
 * pages are cut by the index and storage layer, the contract REST and MCP
 * share. A page is the same window of one logical list at any offset (no
 * overlap, no gap, exact totals), and reading it materializes only that
 * window, however far into the list it starts.
 */

import { assert, assertEquals, assertThrows } from "@std/assert";
import * as path from "@std/path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { GlobalConfig } from "./helpers/config.ts";
import { FileServing } from "../server/files/file_serving.ts";
import { folderPage } from "../server/notes/folder_level.ts";
import { FileSystemNotes } from "../server/notes/file_system.ts";
import { pageWindow, type SearchQuery } from "../server/notes/models.ts";
import { Fts5Indexer } from "../server/search/fts5.ts";
import { initState, state } from "../server/state.ts";
import { testEnvironment } from "./helpers/environment.ts";
import { awaitIndexReady, restoreState } from "./helpers/state.ts";
import {
  titleOrderAscending,
  titleOrderDescending,
  titleOrderRows,
} from "./helpers/search_order_fixture.ts";

/** Rows each SQL statement returned to JavaScript, by statement text. */
type RowLog = Map<string, number>;

/** The most parameters any one statement execution was bound with. */
interface ParamPeak {
  peak: number;
}

/** A database whose statements count the rows they hand to JavaScript and
 * the parameters they are bound with. */
function countingDatabase(
  file: string,
  log: RowLog,
  params: ParamPeak,
): DatabaseSync {
  const db = new DatabaseSync(file);
  const count = (sql: string, rows: number) =>
    log.set(sql, (log.get(sql) ?? 0) + rows);
  const bound = (args: unknown[]) =>
    params.peak = Math.max(params.peak, args.length);
  const statement = (sql: string, inner: StatementSync) =>
    new Proxy(inner, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop === "all") {
          return (...args: never[]) => {
            bound(args);
            const rows = (value as (...a: never[]) => unknown[]).apply(
              target,
              args,
            );
            count(sql, rows.length);
            return rows;
          };
        }
        if (prop === "get") {
          return (...args: never[]) => {
            bound(args);
            const row = (value as (...a: never[]) => unknown).apply(
              target,
              args,
            );
            count(sql, row === undefined ? 0 : 1);
            return row;
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  return new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop === "prepare") {
        return (sql: string) => statement(sql, target.prepare(sql));
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** An indexed vault in this process's state, with a row log. */
async function indexedVault(
  write: (vault: string) => Promise<void>,
): Promise<
  {
    vault: string;
    indexer: Fts5Indexer;
    rows: RowLog;
    params: ParamPeak;
    database: DatabaseSync;
  }
> {
  const vault = await Deno.makeTempDir({ prefix: "globnotes-paging-" });
  await write(vault);
  const env = testEnvironment({
    GLOBNOTES_GLOBNOTES_PATH: vault,
    fixtureScenario: publicScenario(),
    GLOBNOTES__INDEX_BATCHDELAY: "0",
    GLOBNOTES__INDEX_BATCHSIZE: "2000",
  });
  const rows: RowLog = new Map();
  const params: ParamPeak = { peak: 0 };
  let database!: DatabaseSync;
  const indexer = new Fts5Indexer(
    testMetadata(path.join(vault, ".globnotes")),
    testServices(env).index,
    {
      openDatabase: (file) => database = countingDatabase(file, rows, params),
    },
  );
  initState(
    new GlobalConfig(env),
    null,
    new FileSystemNotes(vault, {}, testServices(env).notes),
    indexer,
    new FileServing(vault),
    null,
  );
  indexer.startBackgroundSync();
  await awaitIndexReady(indexer);
  return { vault, indexer, rows, params, database };
}

/** Rows all statements of one call returned. The index follows the hub's
 * change log, so a search runs no vault sync of its own: every row counted
 * belongs to the page. */
function rowsOf(log: RowLog, run: () => void): number {
  log.clear();
  run();
  let total = 0;
  for (const rows of log.values()) total += rows;
  return total;
}

async function writeNote(vault: string, name: string, content: string) {
  const file = path.join(vault, `${name}.md`);
  await Deno.mkdir(path.dirname(file), { recursive: true });
  await Deno.writeTextFile(file, content);
}

Deno.test("search paging: pages are windows of one list, with exact totals", async (t) => {
  const previous = { ...state };
  const { vault, indexer } = await indexedVault(async (vault) => {
    for (let i = 0; i < 23; i++) {
      const where = ["Work", "Work/Deep", "Home", ""][i % 4];
      await writeNote(
        vault,
        path.join(where, `Note ${String(i).padStart(2, "0")}`),
        `# Note ${i}\n\nshared ${i % 3 === 0 ? "garden garden" : "garden"} #t${
          i % 5
        }\n`,
      );
    }
    // Same-named note and folder: the folder's own note is in its scope.
    await writeNote(vault, "Work", "# Work\n\nshared garden\n");
    // An alias hit whose note doesn't match the words of the query.
    await writeNote(
      vault,
      "Home/Elsewhere",
      "---\naliases: [shared garden]\n---\n# Elsewhere\n\nnothing\n",
    );
  });
  try {
    const queries: [string, SearchQuery][] = [];
    for (const term of ["*", "garden", "shared garden", "#t2"]) {
      for (const sort of ["score", "path", "last_modified", "title"] as const) {
        for (const order of ["asc", "desc"] as const) {
          queries.push([term, { sort, order }]);
        }
      }
      queries.push([term, { folder: "Work" }]);
      queries.push([term, { folder: "Work", nested: false }]);
      queries.push([term, { nested: false, sort: "path" }]);
    }
    for (const [term, query] of queries) {
      await t.step(`${term} ${JSON.stringify(query)}`, () => {
        const all = indexer.search(
          term,
          query.sort,
          query.order,
          undefined,
          query.nested,
          query.folder,
        ).map((r) => r.path);
        assertEquals(indexer.searchPage(term, query).total, all.length);
        for (const size of [1, 4, 7]) {
          const paged: string[] = [];
          for (let offset = 0; offset <= all.length + size; offset += size) {
            const page = indexer.searchPage(term, {
              ...query,
              offset,
              limit: size,
            });
            assertEquals(page.total, all.length);
            assert(page.results.length <= size);
            paged.push(...page.results.map((r) => r.path));
          }
          assertEquals(paged, all, `page size ${size}`);
        }
      });
    }
    await t.step("the alias hit follows the matches, on any page", () => {
      // The alias note is outside the folder, so it is not a match there;
      // the alias hit is merged unscoped.
      const work = { folder: "Work" };
      const all = indexer.search(
        "shared garden",
        "score",
        "desc",
        undefined,
        true,
        "Work",
      ).map((r) => r.path);
      assertEquals(all.at(-1), "Home/Elsewhere");
      assertEquals(all.filter((p) => p === "Home/Elsewhere").length, 1);
      for (const limit of [1, 5]) {
        const last = indexer.searchPage("shared garden", {
          ...work,
          offset: all.length - 1,
          limit,
        });
        assertEquals(last.total, all.length);
        assertEquals(last.results.map((r) => r.path), ["Home/Elsewhere"]);
        assertEquals(last.results[0].score, null);
      }
      assertEquals(
        indexer.searchPage("shared garden", {
          ...work,
          offset: all.length,
          limit: 5,
        }).results,
        [],
      );
    });
    await t.step("scopes: same-named note, direct children only", () => {
      const scoped = indexer.search(
        "*",
        "path",
        "asc",
        undefined,
        false,
        "Work",
      )
        .map((r) => r.path);
      assert(scoped.includes("Work"));
      assert(scoped.every((p) => p === "Work" || /^Work\/[^/]+$/.test(p)));
      assert(!scoped.some((p) => p.startsWith("Work/Deep/")));
      const root = indexer.search("*", "path", "asc", undefined, false)
        .map((r) => r.path);
      assert(root.length > 0 && root.every((p) => !p.includes("/")));
    });
    await t.step("a window is non-negative safe integers, before SQL", () => {
      for (const bad of [-1, 1.5, 1e21, 2 ** 53, NaN, Infinity]) {
        for (
          const call of [
            () => indexer.searchPage("garden", { offset: bad, limit: 5 }),
            () => indexer.searchPage("garden", { offset: 0, limit: bad }),
            () => indexer.search("*", "path", "asc", bad),
            () => indexer.tagsPage(bad, 5),
            () => indexer.tagsPage(0, bad),
            () => folderPage("Work", bad, 5),
            () => folderPage("Work", 0, bad),
          ]
        ) {
          assertThrows(call, RangeError, "non-negative safe integer");
        }
      }
      assertEquals(pageWindow(), { offset: 0, limit: undefined });
      assertEquals(pageWindow(2 ** 53 - 1, 0), {
        offset: 2 ** 53 - 1,
        limit: 0,
      });
      assertEquals(
        indexer.searchPage("garden", { offset: 2 ** 53 - 1, limit: 5 }).results,
        [],
      );
    });
    await t.step("tags: windows of the sorted list", () => {
      const all = indexer.getTags();
      assertEquals(all, ["t0", "t1", "t2", "t3", "t4"]);
      assertEquals(indexer.tagsPage(1, 2), { total: 5, tags: ["t1", "t2"] });
      assertEquals(indexer.tagsPage(4, 10), { total: 5, tags: ["t4"] });
      assertEquals(indexer.tagsPage(9, 10), { total: 5, tags: [] });
    });
  } finally {
    restoreState(previous);
    await Deno.remove(vault, { recursive: true });
  }
});

Deno.test("search paging: title keys and path ties use BINARY order before LIMIT", async () => {
  const previous = { ...state };
  const { vault, indexer, rows, database } = await indexedVault(
    async (vault) => {
      for (const row of titleOrderRows) {
        await writeNote(
          vault,
          row.path,
          row.title ? `# ${row.title}\n\ntitlemarker` : "titlemarker",
        );
      }
      await writeNote(vault, "D/missing", "# Removed metadata\n\ntitlemarker");
      await writeNote(vault, "E/empty", "# Empty metadata\n\ntitlemarker");
    },
  );
  try {
    for (const filename of ["C-missing.md", "D/missing.md"]) {
      database.prepare("DELETE FROM notes_meta WHERE filename = ?").run(
        filename,
      );
    }
    for (const filename of ["B-empty.md", "E/empty.md"]) {
      database.prepare(
        "UPDATE notes_meta SET display_title = '' WHERE filename = ?",
      ).run(filename);
    }
    const ascending = [
      ...titleOrderAscending.slice(0, 3),
      "D/missing",
      "E/empty",
      ...titleOrderAscending.slice(3),
    ];
    const descending = [
      ...titleOrderDescending.slice(0, -3),
      "E/empty",
      "D/missing",
      ...titleOrderDescending.slice(-3),
    ];
    for (const term of ["*", "titlemarker"]) {
      for (
        const [order, expected] of [["asc", ascending], [
          "desc",
          descending,
        ]] as const
      ) {
        const actual: string[] = [];
        for (let offset = 0; offset <= expected.length; offset += 2) {
          const read = rowsOf(rows, () => {
            const page = indexer.searchPage(term, {
              sort: "title",
              order,
              offset,
              limit: 2,
            });
            assertEquals(page.total, expected.length);
            assertEquals(
              page.results.map((row) => row.path),
              expected.slice(offset, offset + 2),
            );
            for (
              const row of page.results.filter((row) =>
                ["D/missing", "E/empty"].includes(row.path)
              )
            ) {
              assertEquals(row.title, row.path);
            }
            actual.push(...page.results.map((row) => row.path));
          });
          assert(
            read <= 6,
            `only the page and its count/highlights may materialize: ${read}`,
          );
        }
        assertEquals(actual, expected);
      }
    }
  } finally {
    await indexer.close();
    restoreState(previous);
    await Deno.remove(vault, { recursive: true });
  }
});

const SCALE = 10_000;

Deno.test("search paging: a deep page over 10,000 notes reads only its window", async (t) => {
  const previous = { ...state };
  const { vault, indexer, rows, params } = await indexedVault(
    async (vault) => {
      const flat = path.join(vault, "Flat");
      await Deno.mkdir(flat, { recursive: true });
      for (let i = 0; i < SCALE; i++) {
        const n = String(i).padStart(5, "0");
        await Deno.writeTextFile(
          path.join(flat, `Note ${n}.md`),
          `# Note ${n}\n\nmarker word${i % 50} #tag${n}\n`,
        );
      }
    },
  );
  try {
    const LIMIT = 20;
    for (
      const [term, query] of [
        ["*", { sort: "path" }],
        ["*", { sort: "title", order: "asc" }],
        ["*", { sort: "score" }],
        ["marker", { sort: "score" }],
        ["marker", { sort: "last_modified", order: "asc" }],
        ["marker", { folder: "Flat", nested: false }],
      ] as [string, SearchQuery][]
    ) {
      await t.step(`${term} ${JSON.stringify(query)}`, () => {
        const read = (offset: number) =>
          rowsOf(rows, () => {
            const page = indexer.searchPage(term, {
              ...query,
              offset,
              limit: LIMIT,
            });
            assertEquals(page.total, SCALE);
            assertEquals(page.results.length, LIMIT);
          });
        const first = read(0);
        const deep = read(SCALE - LIMIT);
        // The page rows, their snippets and one count: never the list.
        assert(first <= 2 * LIMIT + 2, `first page read ${first} rows`);
        assertEquals(deep, first, "a deep page reads what the first does");
      });
    }
    await t.step("tags", () => {
      const first = rowsOf(rows, () => indexer.tagsPage(0, 500));
      const deep = rowsOf(rows, () => {
        assertEquals(indexer.tagsPage(SCALE - 500, 500).tags.length, 500);
      });
      assert(first <= 501, `first tag page read ${first} rows`);
      assertEquals(deep, first);
    });
    await t.step(
      "no statement's parameters grow with the result (PR #28 review)",
      () => {
        // SQLite refuses more than SQLITE_MAX_VARIABLE_NUMBER parameters
        // (32,766 in this runtime's build); a list bound one `?` per element
        // fails past it. An unlimited search returns every match: 10,000
        // here, with highlights for each.
        params.peak = 0;
        const all = indexer.searchPage("marker", { sort: "path" });
        assertEquals(all.results.length, SCALE);
        assert(
          all.results.every((r) => r.contentHighlights?.includes("marker")),
        );
        const rest = indexer.search("marker", "path", "asc");
        assertEquals(rest.length, SCALE);
        const level = folderPage("Flat");
        assertEquals(level.notes.length, SCALE);
        assert(params.peak <= 8, `a statement was bound ${params.peak} params`);
        // Past the limit itself: 40,000 names in one call.
        const names = Array.from(
          { length: 40_000 },
          (_, i) => `Flat/Note ${String(i).padStart(5, "0")}`,
        );
        const titles = indexer.titlesFor(names.map((n) => `${n}.md`));
        assertEquals(Object.keys(titles).length, SCALE);
        assertEquals(titles["Flat/Note 09999.md"], "Note 09999");
        const meta = indexer.noteMetaFor(names);
        assertEquals(Object.keys(meta).length, SCALE);
        assertEquals(meta["Flat/Note 00007"], {
          title: "Note 00007",
          aliases: [],
        });
        assert(params.peak <= 8, `a statement was bound ${params.peak} params`);
      },
    );
    await t.step("folder: titles for the page's notes only", () => {
      const first = rowsOf(rows, () => folderPage("Flat", 0, 100));
      const deep = rowsOf(rows, () => {
        const page = folderPage("Flat", SCALE - 100, 100);
        assertEquals(page.total, SCALE);
        assertEquals(page.notes.length, 100);
        assertEquals(
          page.notes[0].title,
          `Note ${String(SCALE - 100).padStart(5, "0")}`,
        );
      });
      assertEquals(first, 100);
      assertEquals(deep, first);
    });
  } finally {
    restoreState(previous);
    await Deno.remove(vault, { recursive: true });
  }
});
