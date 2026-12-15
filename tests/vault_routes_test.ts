// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import {
  queryVault,
  vaultLayout,
  vaultLocation,
  vaultUrls,
} from "../shared/vault_urls.ts";
import { stripRequestPrefix } from "../server/vaults/routes.ts";

Deno.test("vault URLs: one layout applies to every route independently of availability", () => {
  const start = "http://globnotes.test", prefix = "/home/notebooks";
  const entry = (name: string, available: boolean) => ({ name, available });
  for (
    const { entries, mode, root, note, app } of [
      {
        entries: [],
        mode: "named",
        root: "picker",
        note: "/globnotes/café/2026.12%",
        app: "/_/search?vault=globnotes",
      },
      {
        entries: [entry("globnotes", false)],
        mode: "root",
        root: "vault",
        note: "/café/2026.12%",
        app: "/_/search",
      },
      {
        entries: [entry("house", true)],
        mode: "named",
        root: "picker",
        note: "/globnotes/café/2026.12%",
        app: "/_/search?vault=globnotes",
      },
      {
        entries: [entry("globnotes", true), entry("house", false)],
        mode: "named",
        root: "picker",
        note: "/globnotes/café/2026.12%",
        app: "/_/search?vault=globnotes",
      },
    ]
  ) {
    const layout = vaultLayout(entries, 42);
    assertEquals(layout, { mode, revision: 42 });
    for (const mount of ["", prefix]) {
      const locate = (local: string) =>
        vaultLocation(new URL(start + mount + local), mount, layout);
      const urls = vaultUrls(mount, layout, "globnotes");
      assertEquals(locate("/").kind, root);
      assertEquals(
        urls.note("café/2026.12%"),
        mount + note.replace("é", "%C3%A9").replace(/%$/, "%25"),
      );
      assertEquals(
        locate(
          urls.note(
            "café/2026.12%",
            "位置",
            new URLSearchParams({ via: "a/b" }),
          ).slice(mount.length),
        ),
        {
          kind: "vault",
          name: "globnotes",
          path: "café/2026.12%",
        },
      );
      assertEquals(urls.app("search"), mount + app);
      assertEquals(locate("/_/search?vault=house"), {
        kind: "app",
        path: "/_/search",
        target: { kind: "target", name: "house" },
      });
      assertEquals(locate("/a%2Fb/file"), { kind: "invalid" });
      assertEquals(locate("/a%ZZ/file"), { kind: "invalid" });
    }
  }
});

Deno.test("vault URLs: prefix rewrite cannot reinterpret the host or lose the query", () => {
  const address = "http://globnotes.test";
  const request = new Request(
    `${address}/app//lookalike.test/notes?vault=alpha&path=a%2Fb`,
  );
  assertEquals(stripRequestPrefix(request, "/ap"), null);
  assertEquals(
    stripRequestPrefix(request, "/app")?.url,
    `${address}//lookalike.test/notes?vault=alpha&path=a%2Fb`,
  );
  assertEquals(
    stripRequestPrefix(new Request(`${address}/app`), "/app")?.url,
    `${address}/`,
  );
  const layout = vaultLayout([{ name: "one" }], 7);
  assertEquals(queryVault(new URLSearchParams(), layout), { kind: "missing" });
  for (
    const query of [
      "vault=",
      "vault=_",
      "vault=Alpha",
      "vault=a%2Fb",
      "vault=%ZZ",
      "vault=one&%76ault=one",
    ]
  ) {
    assertEquals(queryVault(new URLSearchParams(query), layout), {
      kind: "malformed",
    });
  }
  assertThrows(
    () => vaultUrls("/app", layout, "A"),
    TypeError,
    "Invalid vault URL target.",
  );
});
