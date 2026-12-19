// SPDX-License-Identifier: LGPL-3.0-only
import { publicScenario } from "./helpers/fixture_scenarios.ts";

/** Integration tests for FTS5 search — boot server with auth disabled and
 * wait for the initial index sync to complete before searching. */

import { assert, assertEquals } from "@std/assert";
import { bootServer } from "./helpers/boot.ts";
import { done, pending, waitUntil } from "./helpers/wait.ts";
import {
  titleOrderAscending,
  titleOrderDescending,
  titleOrderRows,
} from "./helpers/search_order_fixture.ts";

/** Poll the index-status endpoint until the initial sync completes. */
function awaitIndexReady(baseUrl: string): Promise<void> {
  return waitUntil(async (signal) => {
    const res = await fetch(`${baseUrl}/_/api/index-status`, { signal });
    const status = await res.json();
    return status.initial ? pending(status) : done();
  }, { label: "initial index sync complete", intervalMs: 100 });
}

function api(
  server: { baseUrl: string },
  pathname: string,
  init?: RequestInit,
): Promise<Response> {
  return fetch(`${server.baseUrl}${pathname}`, init);
}

Deno.test("search: title and content matches", async () => {
  const server = await bootServer({ fixtureScenario: publicScenario() });
  try {
    await fetch(`${server.baseUrl}/_/api/notes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "recipes", content: "soup and stew" }),
    });
    await fetch(`${server.baseUrl}/_/api/notes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "shopping", content: "pick up soup" }),
    });
    await awaitIndexReady(server.baseUrl);

    const res = await api(server, "/_/api/search?term=soup");
    assertEquals(res.status, 200);
    const hits = await res.json();
    assertEquals(hits.length, 2);
    const titles = hits.map((h: { path: string }) => h.path);
    assert(titles.includes("recipes"));
    assert(titles.includes("shopping"));

    // Score and highlights are populated for MATCH queries (Whoosh
    // markup: <b class="match term0">).
    const first = hits[0];
    assert(typeof first.score === "number");
    assert(typeof first.contentHighlights === "string");
    assert(first.contentHighlights.includes('<b class="match term0">soup</b>'));
  } finally {
    await server.close();
    await Deno.remove(server.vault, { recursive: true });
  }
});

Deno.test("search: * matches everything", async () => {
  const server = await bootServer({ fixtureScenario: publicScenario() });
  try {
    await fetch(`${server.baseUrl}/_/api/notes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "alpha", content: "a" }),
    });
    await fetch(`${server.baseUrl}/_/api/notes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "beta", content: "b" }),
    });
    await fetch(`${server.baseUrl}/_/api/notes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "gamma", content: "g" }),
    });
    await awaitIndexReady(server.baseUrl);

    const res = await api(server, "/_/api/search?term=*");
    const hits = await res.json();
    assertEquals(hits.length, 3);
    // Every() parity: score 1.0, no highlights on a match-all query.
    for (const hit of hits) {
      assertEquals(hit.score, 1);
      assertEquals(hit.pathHighlights, null);
      assertEquals(hit.contentHighlights, null);
    }
  } finally {
    await server.close();
    await Deno.remove(server.vault, { recursive: true });
  }
});

Deno.test("search: tags", async () => {
  const server = await bootServer({ fixtureScenario: publicScenario() });
  try {
    await fetch(`${server.baseUrl}/_/api/notes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        path: "tagged note",
        content: "stuff #todo #work",
      }),
    });
    await awaitIndexReady(server.baseUrl);

    const tags = await (await api(server, "/_/api/tags")).json();
    assert(tags.includes("todo"));
    assert(tags.includes("work"));
  } finally {
    await server.close();
    await Deno.remove(server.vault, { recursive: true });
  }
});

Deno.test("search: nested=false and folder filter", async () => {
  const server = await bootServer({ fixtureScenario: publicScenario() });
  try {
    await fetch(`${server.baseUrl}/_/api/notes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "root1", content: "a" }),
    });
    await fetch(`${server.baseUrl}/_/api/notes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "folder/root2", content: "b" }),
    });
    await fetch(`${server.baseUrl}/_/api/notes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "folder/sub/root3", content: "c" }),
    });
    await awaitIndexReady(server.baseUrl);

    // nested=false at root only includes top-level notes.
    const rootOnly = await api(server, "/_/api/search?term=*&nested=false");
    const rootOnlyHits = await rootOnly.json();
    assertEquals(
      rootOnlyHits.map((h: { path: string }) => h.path).sort(),
      ["root1"],
    );

    // folder filter limits to that subtree.
    const inFolder = await api(server, "/_/api/search?term=*&folder=folder");
    const inFolderHits = await inFolder.json();
    assert(
      inFolderHits.every((h: { path: string }) =>
        h.path === "folder" || h.path.startsWith("folder/")
      ),
    );
    assert(
      inFolderHits.map((h: { path: string }) => h.path).includes(
        "folder/root2",
      ),
    );
  } finally {
    await server.close();
    await Deno.remove(server.vault, { recursive: true });
  }
});

Deno.test("search: non-integer limit returns 422, not a 500", async () => {
  const server = await bootServer({ fixtureScenario: publicScenario() });
  try {
    await awaitIndexReady(server.baseUrl);
    const res = await api(server, "/_/api/search?term=*&limit=NaN");
    assertEquals(res.status, 422);
  } finally {
    await server.close();
  }
});

Deno.test("search: invalid folder path returns 400", async () => {
  const server = await bootServer({ fixtureScenario: publicScenario() });
  try {
    await awaitIndexReady(server.baseUrl);
    const res = await api(server, "/_/api/search?term=*&folder=_");
    assertEquals(res.status, 400);
    assertEquals(
      (await res.json()).detail,
      "The specified folder path is invalid.",
    );
  } finally {
    await server.close();
    await Deno.remove(server.vault, { recursive: true });
  }
});

Deno.test("search: explicit sort orders", async () => {
  const server = await bootServer({ fixtureScenario: publicScenario() });
  try {
    await fetch(`${server.baseUrl}/_/api/notes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "banana", content: "c" }),
    });
    await fetch(`${server.baseUrl}/_/api/notes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "apple", content: "a" }),
    });
    await awaitIndexReady(server.baseUrl);

    const byTitle = await api(
      server,
      "/_/api/search?term=*&sort=path&order=asc",
    );
    const titleBody = await byTitle.json();
    const titles = titleBody.map((h: { path: string }) => h.path);
    assertEquals(titles, ["apple", "banana"]);
    // Field-sorted hits carry score null (Whoosh: hit.score is the field
    // value, not a float).
    assert(titleBody.every((h: { score: null }) => h.score === null));

    const byMod = await api(
      server,
      "/_/api/search?term=*&sort=lastModified&order=desc",
    );
    const byModBody = await byMod.json();
    assertEquals(byModBody.length, 2);
    const descending = byModBody.map((h: { lastModified: number }) =>
      h.lastModified
    );
    assert(descending[0] >= descending[1]);

    // Match-all + relevance sort: Whoosh Every() parity — score 1.0 on
    // every hit, natural insertion (docnum/rowid) order.
    const byScore = await api(server, "/_/api/search?term=*&sort=score");
    const scoreBody = await byScore.json();
    assertEquals(scoreBody.length, 2);
    assert(scoreBody.every((h: { score: number }) => h.score === 1));

    // limit and offset cut one page of the same order (the index's paging
    // contract, shared with MCP).
    const second = await api(
      server,
      "/_/api/search?term=*&sort=path&order=asc&limit=1&offset=1",
    );
    assertEquals(
      (await second.json()).map((h: { path: string }) => h.path),
      ["banana"],
    );
    // One rule for both window parameters: digits only, a safe integer.
    // Blank, whitespace, signs, exponents, hex, fractions and unsafe values
    // are 422 (PR #28 review: " " used to read as 0, 1e21 reached SQLite).
    for (const name of ["limit", "offset"]) {
      for (
        const value of [
          "",
          "%20",
          "x",
          "1.5",
          "1.0",
          "1e21",
          "1e3",
          "0x10",
          "+1",
          "-1",
          "9007199254740992",
          "99999999999999999999999",
        ]
      ) {
        const bad = await api(server, `/_/api/search?term=*&${name}=${value}`);
        assertEquals(bad.status, 422, `${name}=${value}`);
        const [error] = (await bad.json()).detail;
        assertEquals(error.loc, ["query", name], `${name}=${value}`);
      }
      const zero = await api(server, `/_/api/search?term=*&${name}=0`);
      assertEquals(zero.status, 200, `${name}=0`);
      await zero.body?.cancel();
    }
  } finally {
    await server.close();
    await Deno.remove(server.vault, { recursive: true });
  }
});

Deno.test("search: title order is ordinal and applied before the HTTP page window", async () => {
  const server = await bootServer({ fixtureScenario: publicScenario() });
  try {
    for (const row of titleOrderRows) {
      const created = await api(server, "/_/api/notes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          path: row.path,
          content: row.title ? `# ${row.title}\n\ntitlemarker` : "titlemarker",
        }),
      });
      assertEquals(created.status, 200);
      await created.body?.cancel();
    }
    await awaitIndexReady(server.baseUrl);
    for (const term of ["*", "titlemarker"]) {
      for (
        const [order, expected] of [["asc", titleOrderAscending], [
          "desc",
          titleOrderDescending,
        ]] as const
      ) {
        const actual: string[] = [];
        for (let offset = 0; offset <= expected.length; offset += 2) {
          const response = await api(
            server,
            `/_/api/search?term=${term}&sort=title&order=${order}&limit=2&offset=${offset}`,
          );
          assertEquals(response.status, 200);
          const rows: { path: string; score: number | null }[] = await response
            .json();
          assertEquals(
            rows.map((row) => row.path),
            expected.slice(offset, offset + 2),
          );
          assertEquals(rows.map((row) => row.score), rows.map(() => null));
          actual.push(...rows.map((row) => row.path));
        }
        assertEquals(actual, expected);
      }
    }
    const invalid = await api(server, "/_/api/search?sort=unknown");
    assertEquals(invalid.status, 422);
    assertEquals((await invalid.json()).detail[0].loc, ["query", "sort"]);
  } finally {
    await server.close();
    await Deno.remove(server.vault, { recursive: true });
  }
});

Deno.test("search: terms with syntax chars (slashes, colons)", async () => {
  const server = await bootServer({ fixtureScenario: publicScenario() });
  try {
    await fetch(`${server.baseUrl}/_/api/notes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        path: "probe/link-target",
        content: "referenced",
      }),
    });
    await fetch(`${server.baseUrl}/_/api/notes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        path: "probe/link-source",
        content: "see [[probe/link-target]]",
      }),
    });

    // Whoosh tokenises punctuation away; the FTS5 port must never pass
    // syntax chars to MATCH.
    const res = await fetch(
      `${server.baseUrl}/_/api/search?term=${
        encodeURIComponent("probe/link-target")
      }`,
    );
    const hits = await res.json();
    const titles = hits.map((h: { path: string }) => h.path);
    assert(titles.includes("probe/link-target"));
    assert(titles.includes("probe/link-source"));

    // No crash on pure punctuation.
    const punct = await fetch(
      `${server.baseUrl}/_/api/search?term=${encodeURIComponent(":://")}`,
    );
    assertEquals(punct.status, 200);
    assertEquals(await punct.json(), []);

    // Explicit prefix query.
    const prefix = await fetch(
      `${server.baseUrl}/_/api/search?term=${encodeURIComponent("probe/lin*")}`,
    );
    const prefixHits = await prefix.json();
    assert(prefixHits.length >= 2);
  } finally {
    await server.close();
    await Deno.remove(server.vault, { recursive: true });
  }
});

Deno.test("search: odd-titled files are indexed (Python parity)", async () => {
  const vault = await Deno.makeTempDir();
  // Real vaults contain titles the note API can't address; the index
  // must not die on them (Python's sync reads by filename).
  await Deno.writeTextFile(
    `${vault}/*TODO.md`,
    "wildcard title needle",
  );
  await Deno.writeTextFile(
    `${vault}/what now?.md`,
    "question title needle",
  );
  const server = await bootServer({
    fixtureScenario: publicScenario(),
    GLOBNOTES_GLOBNOTES_PATH: vault,
  });
  try {
    await api(server, "/_/api/notes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "normal", content: "ordinary" }),
    });
    await awaitIndexReady(server.baseUrl);

    const res = await api(server, "/_/api/search?term=needle");
    assertEquals(res.status, 200);
    const titles = (await res.json()).map((h: { path: string }) => h.path);
    assert(titles.includes("*TODO"));
    assert(titles.includes("what now?"));

    // Reads by filename are always allowed (Obsidian parity; the strict
    // validator only gates create).
    const ok = await api(server, "/_/api/notes/what%20now%3F");
    assertEquals(ok.status, 200);
    assertEquals((await ok.json()).content, "question title needle");

    // …but traversal still 400s.
    const bad = await api(server, "/_/api/notes/..%2F..%2Fetc%2Fpasswd");
    assertEquals(bad.status, 400);
    await bad.body?.cancel();
  } finally {
    await server.close();
    await Deno.remove(server.vault, { recursive: true });
  }
});
