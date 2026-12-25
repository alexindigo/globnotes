// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertStrictEquals } from "@std/assert";
import { createTurns } from "../server/git_reader/turns.ts";
import { fixtureGate, fixtureTest } from "./helpers/fixture_coordination.ts";
import type { FixtureScope } from "./helpers/fixture_scope.ts";

const MIB = 1024 * 1024;

/** Runs work while an event waits, and records which came first. */
async function orderWithEvent(
  scope: FixtureScope,
  work: () => Promise<void>,
) {
  const events: string[] = [];
  const { port1, port2 } = new MessageChannel();
  const handled = fixtureGate(scope);
  port1.onmessage = () => {
    port1.close();
    port2.close();
    events.push("event");
    handled.resolve();
  };
  port2.postMessage(null);
  await work();
  events.push("work");
  await handled.promise;
  return events;
}

/** Turns that record, for each one taken, which ends of its channel were
 * closed. */
function recordedTurns() {
  const taken: { port1: boolean; port2: boolean }[] = [];
  const turns = createTurns(
    class extends MessageChannel {
      constructor() {
        super();
        const closed = { port1: false, port2: false };
        for (const name of ["port1", "port2"] as const) {
          const port = this[name];
          const close = port.close.bind(port);
          port.close = () => {
            closed[name] = true;
            close();
          };
        }
        taken.push(closed);
      }
    },
  );
  return { turns, taken };
}

const CLOSED = { port1: true, port2: true };

Deno.test("a turn closes both ends of its channel", async () => {
  const { turns, taken } = recordedTurns();
  for (let n = 0; n < 3; n++) await turns(MIB);
  assertEquals(taken, [CLOSED, CLOSED, CLOSED]);
});

Deno.test("many callers at once take one turn, and then the count starts again", async () => {
  const { turns, taken } = recordedTurns();
  await Promise.all(Array.from({ length: 10 }, () => turns(MIB)));
  assertEquals(taken, [CLOSED]);
  await turns(MIB / 2);
  assertEquals(taken, [CLOSED]);
  await turns(MIB / 2);
  assertEquals(taken, [CLOSED, CLOSED]);
});

fixtureTest("work below the limit goes on without a turn", async (scope) => {
  const turns = createTurns();
  const order = await orderWithEvent(scope, async () => {
    for (let n = 0; n < 100; n++) await turns(1);
  });
  assertEquals(order, ["work", "event"]);
});

fixtureTest(
  "enough work lets events in, however it is divided",
  async (scope) => {
    const turns = createTurns();
    for (const step of [MIB, 64 * 1024, 1]) {
      const order = await orderWithEvent(scope, async () => {
        // Every step also costs something itself, so tiny steps add up.
        for (let n = 0; n < 2000 && n * step < 40 * MIB; n++) await turns(step);
      });
      assertEquals([step, order], [step, ["event", "work"]]);
    }
  },
);

Deno.test("work that reaches the limit during a turn waits for the same turn", async () => {
  const turns = createTurns();
  const events: string[] = [];
  const first = turns(MIB).then(() => events.push("first"));
  const second = turns(1).then(() => events.push("second"));
  // Without the shared turn, the second would go on in this same turn.
  await Promise.resolve().then(() => {}).then(() => {});
  assertEquals(events, []);
  await Promise.all([first, second]);
  assertEquals(events, ["first", "second"]);
});

Deno.test("each caller's own signal stops its work after a turn", async () => {
  const turns = createTurns();
  const reason = new Error("stop");
  const stopped = turns(MIB, AbortSignal.abort(reason));
  const other = turns(1, new AbortController().signal);
  assertStrictEquals(await assertRejects(() => stopped), reason);
  await other;
});
