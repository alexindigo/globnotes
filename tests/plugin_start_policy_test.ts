// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import { ObservedClock } from "../server/observed_time.ts";
import {
  failureLine,
  failureReason,
  MAX_RETRY_MS,
  retryDelay,
  runningLine,
  StartFailure,
  startFailure,
  type StartFailureKind,
  StartRetries,
  startRetry,
  StartTurns,
} from "../server/plugins/start_policy.ts";
import { fixtureGate, fixtureTest } from "./helpers/fixture_coordination.ts";
import type { FixtureScope } from "./helpers/fixture_scope.ts";
import { LivenessClock } from "./helpers/worker_liveness.ts";

const passing: StartFailureKind[] = [
  "start-limit",
  "crashed",
  "silent",
  "call-limit",
];
const lasting: StartFailureKind[] = ["plugin-error", "refused"];

Deno.test("start policy: delays start at 5 s and double to 5 min", () => {
  assertEquals([0, 1, 2, 3, 4, 5, 6, 7, 40].map(retryDelay), [
    5_000,
    10_000,
    20_000,
    40_000,
    80_000,
    160_000,
    300_000,
    300_000,
    300_000,
  ]);
});

Deno.test("start policy: only failures that can pass are retried, and services only when repeating is safe", () => {
  const decide = (
    kind: StartFailureKind,
    ...[role, activated, safe]: [
      Parameters<typeof startRetry>[0],
      boolean?,
      boolean?,
    ]
  ) => startRetry(role, new StartFailure("x", kind, activated), safe);
  assertEquals(
    passing.map((kind) => [
      decide(kind, "render"),
      decide(kind, "sync"),
      decide(kind, "service", true, true),
      decide(kind, "service", true, false),
      decide(kind, "service", false, false),
    ]),
    passing.map(() => [
      "scheduled",
      "scheduled",
      "scheduled",
      "manual",
      "scheduled",
    ]),
  );
  assertEquals(
    lasting.map((kind) => [
      decide(kind, "render"),
      decide(kind, "sync"),
      decide(kind, "service", false, true),
    ]),
    lasting.map(() => ["none", "none", "none"]),
  );
});

Deno.test("start policy: an unknown error is refused with its own text", () => {
  const known = new StartFailure("limit", "start-limit", false);
  assertStrictEquals(startFailure(known, "fallback"), known);
  const unknown = startFailure(new Error("policy changed"), "fallback");
  assertEquals([unknown.kind, unknown.message, unknown.activated], [
    "refused",
    "policy changed",
    true,
  ]);
  assertEquals(startFailure("text", "fallback").message, "fallback");
});

Deno.test("start policy: people read a plain reason and the log never quotes the plugin's own error", () => {
  const own = new StartFailure("secret token abc", "plugin-error");
  assertEquals(
    [...passing.map((kind) => new StartFailure("x", kind)), own].map(
      failureReason,
    ),
    [
      "it did not start in time",
      "it crashed",
      "it stopped responding",
      "one of its tasks took too long",
      "secret token abc",
    ],
  );
  assertEquals(
    failureLine("Home", "probe", "render", own, null),
    "plugin 'probe' (render) in vault 'Home' failed: its own code failed; not tried again by itself",
  );
  assertEquals(
    failureLine(
      "Home",
      "probe",
      "service",
      new StartFailure("x", "start-limit"),
      5_000,
    ),
    "plugin 'probe' (service) in vault 'Home' failed: it did not start in time; next attempt in 5 s",
  );
  assertEquals(
    [1, 2].map((count) => runningLine("Home", "probe", "sync", count)),
    [
      "plugin 'probe' (sync) in vault 'Home' is running again after 1 failed attempt",
      "plugin 'probe' (sync) in vault 'Home' is running again after 2 failed attempts",
    ],
  );
});

/** The turn after this step: one microtask to give it, one to end it. */
const turnStep = async () => {
  for (let step = 0; step < 4; step++) await Promise.resolve();
};
function retries() {
  const scheduler = new LivenessClock(), clock = new ObservedClock(scheduler);
  const attempts: number[] = [];
  const turns = new StartTurns();
  const owner = new StartRetries("render", "Home", clock, turns);
  /** Advance on the clock's own cadence, as a punctual process does. */
  const advance = async (milliseconds: number) => {
    const until = scheduler.time + milliseconds;
    while (scheduler.time < until) {
      scheduler.tick(Math.min(until, scheduler.time + 250), true);
      await turnStep();
    }
  };
  const lose = (kind: StartFailureKind = "start-limit") =>
    owner.failed(
      "probe",
      new StartFailure("x", kind),
      () => Promise.resolve(attempts.push(scheduler.time)),
    );
  return { scheduler, clock, attempts, owner, turns, advance, lose };
}

Deno.test("start retries: one attempt per failure with growing delays, and none after a lasting failure", async () => {
  const f = retries();
  assertEquals(f.lose(), {
    detail: "it did not start in time",
    retry: "scheduled",
  });
  await f.advance(4_750);
  assertEquals(f.attempts, []);
  await f.advance(250);
  assertEquals(f.attempts, [5_000]);
  f.lose("crashed");
  await f.advance(10_000);
  assertEquals(f.attempts, [5_000, 15_000]);
  assertEquals(f.lose("plugin-error").retry, "none");
  assertEquals([f.scheduler.timeouts.size, f.scheduler.intervals.size], [0, 0]);
});

Deno.test("start retries: a repeated failure replaces the waiting attempt", async () => {
  const f = retries();
  f.lose();
  f.lose();
  assertEquals(f.scheduler.timeouts.size, 1);
  await f.advance(10_000);
  assertEquals(f.attempts, [10_000]);
});

Deno.test("start retries: only 5 minutes without a loss reset the delays", async () => {
  const f = retries();
  f.lose();
  await f.advance(5_000);
  assertEquals(f.owner.running("probe"), true);
  await f.advance(MAX_RETRY_MS - 250);
  f.lose();
  const second = f.scheduler.time;
  await f.advance(10_000);
  assertEquals(f.attempts, [5_000, second + 10_000]);
  assertEquals(f.owner.running("probe"), true);
  await f.advance(MAX_RETRY_MS);
  f.lose();
  const third = f.scheduler.time;
  await f.advance(5_000);
  assertEquals(f.attempts, [5_000, second + 10_000, third + 5_000]);
  assertEquals(f.owner.running("probe"), true);
  await f.advance(MAX_RETRY_MS);
  assertEquals([f.scheduler.timeouts.size, f.scheduler.intervals.size], [0, 0]);
});

Deno.test("start retries: forgetting an owner or closing cancels its attempt and history", async () => {
  for (const end of ["forget", "close"] as const) {
    const f = retries();
    f.lose();
    f.lose();
    if (end === "forget") f.owner.forget("probe");
    else f.owner.close();
    assertEquals([f.scheduler.timeouts.size, f.scheduler.intervals.size], [
      0,
      0,
    ]);
    assertEquals(f.owner.running("probe"), false);
    f.lose();
    const start = f.scheduler.time;
    await f.advance(5_000);
    assertEquals(f.attempts, [start + 5_000]);
  }
});

function turnFixture(scope: FixtureScope) {
  const turns = new StartTurns(), events: string[] = [];
  const scheduler = new LivenessClock(), clock = new ObservedClock(scheduler);
  const open = new Map<string, { promise: Promise<void>; resolve(): void }>();
  const take = (name: string) =>
    turns.take(() => {
      events.push(name);
      const gate = fixtureGate<void>(scope);
      open.set(name, gate);
      return gate.promise;
    }, clock);
  return {
    turns,
    scheduler,
    clock,
    events,
    take,
    settle: async (name: string) => {
      const gate = open.get(name)!;
      gate.resolve();
      await gate.promise;
      await turnStep();
    },
  };
}

fixtureTest(
  "start turns: one at a time, first due first served, and a plugin that failed again goes behind",
  async (scope) => {
    const f = turnFixture(scope);
    for (const name of ["hangs", "b", "c"]) f.take(name);
    await turnStep();
    assertEquals(f.events, ["hangs"]);
    await f.settle("hangs");
    f.take("hangs"); // Due again while others still wait.
    await turnStep();
    assertEquals(f.events, ["hangs", "b"]);
    await f.settle("b");
    assertEquals(f.events, ["hangs", "b", "c"]);
    await f.settle("c");
    assertEquals(f.events, ["hangs", "b", "c", "hangs"]);
  },
);

fixtureTest(
  "start turns: ending an attempt removes it from the queue or frees its turn at once",
  async (scope) => {
    const f = turnFixture(scope);
    const [a, b] = ["a", "b", "c"].map(f.take);
    await turnStep();
    b();
    a();
    a(); // Ending twice changes nothing.
    await turnStep();
    assertEquals(f.events, ["a", "c"]);
    await f.settle("a"); // The late end of an ended attempt frees nothing.
    f.take("d");
    await turnStep();
    assertEquals(f.events, ["a", "c"]);
    await f.settle("c");
    assertEquals(f.events, ["a", "c", "d"]);
  },
);

fixtureTest(
  "start turns: attempts ended in one step never get the turn that step frees",
  async (scope) => {
    const f = turnFixture(scope);
    const closing = ["a1", "a2", "a3"].map(f.take);
    f.take("other vault");
    await turnStep();
    for (const end of closing) end();
    await turnStep();
    assertEquals(f.events, ["a1", "other vault"]);
  },
);

fixtureTest(
  "start turns: an attempt that is not admitted or throws frees its turn",
  async (scope) => {
    const f = turnFixture(scope);
    f.turns.take(() => Promise.resolve(), f.clock);
    f.turns.take(() => {
      throw new Error("refused");
    }, f.clock);
    f.take("next");
    await turnStep();
    await turnStep();
    await turnStep();
    assertEquals(f.events, ["next"]);
  },
);

fixtureTest(
  "start retries: a hanging plugin delays the others by one attempt and never starves them",
  async (scope) => {
    const scheduler = new LivenessClock(), clock = new ObservedClock(scheduler);
    const turns = new StartTurns(), events: [string, number][] = [];
    const vaults = ["Home", "Work"].map((vault) =>
      new StartRetries("service", vault, clock, turns)
    );
    let settled: Promise<void> | undefined;
    const lose = (owner: StartRetries, id: string, hangs: boolean) => {
      owner.failed(
        id,
        new StartFailure("x", "start-limit"),
        () => {
          events.push([id, scheduler.time / 1000]);
          const gate = fixtureGate<void>(scope);
          clock.deadline(hangs ? 10_000 : 1_000, () => {
            if (hangs) lose(owner, id, hangs);
            else owner.running(id);
            gate.resolve();
            settled = gate.promise;
          });
          return gate.promise;
        },
        true,
      );
    };
    lose(vaults[0], "hangs", true);
    lose(vaults[1], "b", false);
    lose(vaults[0], "c", false);
    while (scheduler.time < 60_000) {
      scheduler.tick(scheduler.time + 250, true);
      await settled;
      await turnStep();
    }
    // "hangs" fails at 15 s and is due again at 25 s; b and c do not wait for that.
    assertEquals(events, [["hangs", 5], ["b", 15], ["c", 16], ["hangs", 25], [
      "hangs",
      55,
    ]]);
    for (const owner of vaults) owner.close();
  },
);

fixtureTest(
  "start retries: an attempt waiting for its turn is cancelled like one waiting for its delay",
  async (scope) => {
    for (const end of ["forget", "close"] as const) {
      const f = retries();
      const release = f.turns.take(
        () => fixtureGate<void>(scope).promise,
        new ObservedClock(new LivenessClock()),
      );
      f.lose();
      await f.advance(5_000);
      assertEquals(f.attempts, []);
      if (end === "forget") f.owner.forget("probe");
      else f.owner.close();
      release();
      await f.advance(MAX_RETRY_MS);
      assertEquals(f.attempts, []);
    }
  },
);

fixtureTest(
  "start turns: an attempt that is stuck keeps its turn for the start limit at most",
  async (scope) => {
    const f = turnFixture(scope);
    for (const name of ["stuck", "b", "c"]) f.take(name);
    await turnStep();
    const until = async (time: number) => {
      while (f.scheduler.time < time) {
        f.scheduler.tick(f.scheduler.time + 250, true);
        await turnStep();
      }
    };
    await until(9_750);
    assertEquals(f.events, ["stuck"]);
    await until(10_000);
    assertEquals(f.events, ["stuck", "b"]);
    await f.settle("stuck"); // Its late end frees nothing.
    assertEquals(f.events, ["stuck", "b"]);
    await f.settle("b");
    await f.settle("c");
    assertEquals(f.events, ["stuck", "b", "c"]);
    assertEquals([f.scheduler.timeouts.size, f.scheduler.intervals.size], [
      0,
      0,
    ]);
  },
);
