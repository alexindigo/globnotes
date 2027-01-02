// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { allowedSourcesWithoutAddress } from "../server/config/consumers.ts";
import { loadInstanceConfig } from "../server/config/loader.ts";
import { bootServer } from "./helpers/boot.ts";

Deno.test("source allowlist uses strict instance layers and preserves explicit empty values", () => {
  const base = loadInstanceConfig({ env: {}, overlayPath: null });
  assertEquals(base.config.plugins.allowedsources, ["official"]);
  assertEquals(base.provenance["plugins.allowedsources"].layer, "defaults");
  const env = "GLOBNOTES__PLUGINS_ALLOWEDSOURCES";
  const pinned = loadInstanceConfig({
    env: { [env]: "lab, official" },
    overlayPath: null,
  });
  assertEquals(pinned.config.plugins.allowedsources, ["lab", "official"]);
  assertEquals(pinned.provenance["plugins.allowedsources"], {
    layer: "env",
    source: env,
    pinned: true,
  });
  const empty = loadInstanceConfig({ env: { [env]: "" }, overlayPath: null });
  assertEquals(empty.config.plugins.allowedsources, []);
  for (
    const invalid of [
      "official,official",
      "https://invalid.test/sources",
      "official,,lab",
    ]
  ) {
    assertThrows(
      () => loadInstanceConfig({ env: { [env]: invalid }, overlayPath: null }),
      Error,
      "plugins.allowedsources",
    );
  }
});

Deno.test("startup report names each allowed source without an address, except official", () => {
  const lab = { url: "http://git.home/plugins" };
  for (
    const [allowedsources, sources, expected] of [
      [["official"], {}, []],
      [[], {}, []],
      [["official", "lab"], { lab }, []],
      [["constructor", "official", "lab", "home-lab"], { lab }, [
        "constructor",
        "home-lab",
      ]],
      // An address does not allow a source, so it is not reported either.
      [["official"], { lab }, []],
    ] as [string[], Record<string, { url: string }>, string[]][]
  ) {
    assertEquals(
      allowedSourcesWithoutAddress({ allowedsources, sources }),
      expected,
    );
  }
});

Deno.test("server startup reports an allowed source without an address once and keeps running", async () => {
  const server = await bootServer({
    GLOBNOTES__PLUGINS_ALLOWEDSOURCES: "official,lab,my_lab",
    GLOBNOTES__PLUGINS_SOURCES_LAB_URL: "http://git.home/plugins",
  });
  let output = "";
  try {
    const response = await fetch(`${server.baseUrl}/_/api/health`);
    await response.body?.cancel();
    assertEquals(response.status, 200);
  } finally {
    await server.close();
    const { stdout, stderr } = server.logs();
    output = stdout + stderr;
  }
  assertEquals(
    output.split("\n").filter((line) => line.includes("has no address"))
      .map((line) => line.replace(/^.*?\[/, "[")),
    [
      "[WARNING]: Plugin source 'my_lab' is allowed but has no address. Set plugins.sources.my_lab.url.",
    ],
  );
});
