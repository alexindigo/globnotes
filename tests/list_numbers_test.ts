// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { longNumberIndent } from "../shared/list_numbers.ts";

Deno.test("list numbers: only a number of four digits or more needs its own indent", () => {
  assertEquals([1, 10, 999, 1000, 123456789].map(longNumberIndent), [
    null,
    null,
    null,
    "--list-indent: calc(4ch + 12px)",
    "--list-indent: calc(9ch + 12px)",
  ]);
});
