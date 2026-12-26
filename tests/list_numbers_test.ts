// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { longNumberIndent } from "../shared/list_numbers.ts";

Deno.test("list numbers: only a last number of four digits or more needs its own indent", () => {
  const cases: [start: number, items: number, digits: number | null][] = [
    [1, 1, null],
    [1, 999, null],
    [999, 1, null],
    [999, 2, 4],
    [2024, 1, 4],
    [123456789, 3, 9],
  ];
  for (const [start, items, digits] of cases) {
    assertEquals(
      longNumberIndent(start, items),
      digits && `--list-indent: calc(${digits}ch + 12px)`,
      `${items} from ${start}`,
    );
  }
});
