// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { sourceName } from "../shared/plugin_source.ts";

Deno.test("plugin source name: the ID with a capital first letter", () => {
  assertEquals(
    ["official", "my-lab_2", "0day", "x"].map(sourceName),
    ["Official", "My-lab_2", "0day", "X"],
  );
});
