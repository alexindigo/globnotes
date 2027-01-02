// SPDX-License-Identifier: LGPL-3.0-only
/** The bounded JSON body and the error replies of control routes. */
import { HttpError } from "@pathfinder/pathfinder";
import {
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import { AdmissionRefusal } from "../server/auth/admission_refusal.ts";
import {
  codedReply,
  controlFailure,
  readControlJson,
} from "../server/control_json.ts";
import { ObservedClock } from "../server/observed_time.ts";
import { PluginContractError } from "../server/plugins/contracts.ts";
import { OperationError } from "../server/plugins/errors.ts";
import { LivenessClock } from "./helpers/worker_liveness.ts";

const request = (body?: BodyInit) =>
  new Request("http://globnotes.test/", { method: "POST", body });
const MiB = 1024 * 1024;

Deno.test("control JSON: a body of up to 1 MiB is read whole", async () => {
  const text = "x".repeat(MiB - 2);
  assertEquals(
    await readControlJson(request(JSON.stringify(text)), "Notes"),
    text,
  );
  const bytes = new TextEncoder().encode('{"name":"é"}');
  const split = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
  assertEquals(await readControlJson(request(split), "Notes"), { name: "é" });
});

Deno.test("control JSON: no body, no JSON and too much are refused by name", async () => {
  for (
    const [body, status, detail] of [
      [undefined, 400, "Sync controls require JSON"],
      ["", 400, "Invalid sync controls"],
      ["{", 400, "Invalid sync controls"],
      [JSON.stringify("x".repeat(MiB - 1)), 413, "Sync controls exceed 1 MiB"],
    ] as const
  ) {
    const error = await assertRejects(
      () => readControlJson(request(body), "Sync controls"),
      HttpError,
      `HTTP ${status}`,
    );
    assertEquals(error.detail, detail);
  }
});

Deno.test("control JSON: a body that does not arrive ends after 30 seconds and is cancelled", async () => {
  const scheduler = new LivenessClock();
  const cancelled: boolean[] = [];
  const silent = new ReadableStream<Uint8Array<ArrayBuffer>>({
    cancel: () => void cancelled.push(true),
  });
  const reading = assertRejects(
    () =>
      readControlJson(
        request(silent),
        "Sync controls",
        new ObservedClock(scheduler),
      ),
    HttpError,
    "HTTP 408",
  );
  for (let time = 250; time < 30_000; time += 250) scheduler.tick(time, true);
  assertEquals([cancelled, scheduler.timeouts.size], [[], 1]);
  scheduler.tick(30_000, true);
  assertEquals((await reading).detail, "Sync controls timed out");
  assertEquals(
    [cancelled, scheduler.timeouts.size, scheduler.intervals.size],
    [[true], 0, 0],
  );
});

Deno.test("control JSON: known failures have a code and are never cached, others pass through", async () => {
  for (
    const [response, status, body] of [
      [
        controlFailure(new AdmissionRefusal("operation_not_permitted")),
        403,
        {
          detail: "This account cannot perform that operation.",
          code: "operation_not_permitted",
        },
      ],
      [
        controlFailure(
          new OperationError(409, "operation_conflict", "Changed.", {
            operationId: "one",
          }),
        ),
        409,
        { detail: "Changed.", code: "operation_conflict", operationId: "one" },
      ],
      [
        controlFailure(new PluginContractError(422, "some_code", "Wrong.")),
        422,
        { code: "some_code", detail: "Wrong." },
      ],
      [
        codedReply(424, { code: "other", detail: "Why." }),
        424,
        { code: "other", detail: "Why." },
      ],
    ] as const
  ) {
    assertEquals(
      [
        response.status,
        response.headers.get("cache-control"),
        await response.json(),
      ],
      [status, "no-store", body],
    );
  }
  const http = new HttpError(404, "Not Found", { "X-Kept": "yes" });
  assertStrictEquals(
    assertThrows(() => controlFailure(http), HttpError, "HTTP 404"),
    http,
  );
  assertEquals(http.headers, { "X-Kept": "yes", "Cache-Control": "no-store" });
  const unknown = new Error("unknown");
  assertStrictEquals(
    assertThrows(() => controlFailure(unknown), Error, "unknown"),
    unknown,
  );
});
