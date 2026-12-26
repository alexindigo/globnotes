// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { parseTask } from "../server/render/task_lists.ts";

Deno.test("task lists: only a marker followed by text makes a task", () => {
  const cases: [string, ReturnType<typeof parseTask>][] = [
    ["[ ] open", { checked: false, text: "open" }],
    ["[x] done", { checked: true, text: "done" }],
    ["[X]  done", { checked: true, text: "done" }],
    ["[ ]\nnext line", { checked: false, text: "next line" }],
    ["[ ] [ ] twice", { checked: false, text: "[ ] twice" }],
    ["[ ]", null],
    ["[]  empty", null],
    ["[ ]joined", null],
    ["[x](link) text", null],
    ["[y] other", null],
    ["\\[ ] escaped", null],
    ["text [ ] later", null],
  ];
  for (const [content, task] of cases) {
    assertEquals(parseTask(content), task, content);
  }
});
