import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reactive, ref } from "vue";
import { publish, TOPICS } from "../bus/index.js";
import { createConnectionLifetime, HIDDEN_GRACE_MS } from "../connectionLifetime.js";
import { createSearchResults } from "../searchResults.js";

// A search whose replies are lost. Every read is held until the test ends it.
const lost = () => Object.assign(Error("no reply"), { code: "ERR_NETWORK" });
const refused = status => Object.assign(Error("refused"), { response: { status } });
const settle = () => vi.advanceTimersByTimeAsync(0);
const repeat = () => vi.advanceTimersToNextTimerAsync();
const NONE = "No Results";

const owners = [];
beforeEach(() => vi.useFakeTimers());
afterEach(async () => { for (const owner of owners.splice(0)) void owner.dispose(); vi.useRealTimers(); });

function setup({ nested = true, ...overrides } = {}) {
  const input = reactive({ searchTerm: "word", folder: undefined }), session = ref("first"), reads = [], reportError = vi.fn();
  const preferences = { includeNested: ref(nested), setIncludeNested(value) { preferences.includeNested.value = value; } };
  const controller = createSearchResults({
    query: () => input, sessionKey: () => session.value, preferences, reportError,
    loadNotes: (term, _sort, _order, _limit, below) => new Promise((resolve, reject) => reads.push({ name: `${term}${below ? " below" : ""}`, resolve, reject })),
    ...overrides,
  });
  owners.push(controller);
  return {
    controller, input, session, reads, reportError,
    asked: () => reads.map(read => read.name),
    async start() { void controller.init(); await settle(); },
    /** Ends the last read of that name with rows or an error. */
    async end(name, outcome) {
      const read = reads.findLast(one => one.name === name);
      if (outcome instanceof Error) read.reject(outcome); else read.resolve(outcome.map(path => ({ path, score: 1 })));
      await settle();
    },
    seen() {
      const { load, results, currentSubdirs } = controller.snapshot();
      return [load.message ?? load.status, results.map(row => row.path), currentSubdirs];
    },
  };
}

it("is tried again until it is answered, and says nothing about results before that", async () => {
  const s = setup(); await s.start();
  expect(s.seen()).toEqual(["loading", [], []]);
  for (let tries = 1; tries < 4; tries++) {
    await s.end("word below", tries === 2 ? refused(503) : lost());
    expect([s.seen(), s.reads.length, vi.getTimerCount()]).toEqual([["retrying", [], []], tries, 1]);
    await repeat();
    expect([s.seen(), s.reads.length, vi.getTimerCount()]).toEqual([["retrying", [], []], tries + 1, 0]);
  }
  await s.end("word below", ["Found"]);
  expect([s.seen(), vi.getTimerCount(), s.reportError.mock.calls]).toEqual([["loaded", ["Found"], []], 0, []]);
});

it("says No Results only after an answer", async () => {
  const s = setup(); await s.start();
  await s.end("word below", lost()); expect(s.seen()[0]).toBe("retrying");
  await repeat(); await s.end("word below", []);
  expect([s.seen(), vi.getTimerCount()]).toEqual([[NONE, [], []], 0]);
});

it.each([["a 403", () => refused(403)], ["an error of our own", () => TypeError("ours")]])("is final after %s, with one message", async (_kind, error) => {
  const s = setup(), final = error(); await s.start(); await s.end("word below", final);
  expect([s.seen(), vi.getTimerCount(), s.reportError.mock.calls]).toEqual([["failed", [], []], 0, [[final, undefined]]]);
});

it.each([[["Old"], "loaded"], [[], NONE]])("keeps an answer (%j) while only its refresh is lost", async (rows, state) => {
  const s = setup(); await s.start(); await s.end("word below", rows);
  publish(TOPICS.VAULT_RESET, {}); await settle();
  expect([s.seen(), s.reads.length]).toEqual([[state, rows, []], 2]);
  await s.end("word below", lost());
  expect([s.seen(), vi.getTimerCount()]).toEqual([[state, rows, []], 1]);
  await repeat(); await s.end("word below", ["New"]);
  expect([s.seen(), s.reportError.mock.calls]).toEqual([["loaded", ["New"], []], []]);
});

it("shows the results without the folders below, and asks only for those again", async () => {
  const s = setup({ nested: false }); await s.start();
  await s.end("word", ["Here"]); await s.end("word below", lost());
  expect([s.seen(), vi.getTimerCount()]).toEqual([["loaded", ["Here"], []], 1]);
  await repeat(); expect(s.asked()).toEqual(["word", "word below", "word below"]);
  await s.end("word below", lost());
  expect([s.seen(), vi.getTimerCount()]).toEqual([["loaded", ["Here"], []], 1]);
  await repeat(); await s.end("word below", ["Here", "Folder/Below"]);
  expect([s.seen(), vi.getTimerCount(), s.reportError.mock.calls]).toEqual([["loaded", ["Here"], ["Folder"]], 0, []]);
});

it("doesn't deny results while the folders below are unknown", async () => {
  const s = setup({ nested: false }); await s.start();
  await s.end("word", []); await s.end("word below", lost());
  expect([s.seen(), vi.getTimerCount()]).toEqual([["retrying", [], []], 1]);
  await repeat(); await s.end("word below", []);
  expect([s.seen(), vi.getTimerCount()]).toEqual([[NONE, [], []], 0]);
});

it("fails, and doesn't deny results, when the folders below are refused and nothing else is found", async () => {
  const s = setup({ nested: false }), final = refused(403); await s.start();
  await s.end("word", []); await s.end("word below", final);
  expect([s.seen(), vi.getTimerCount(), s.reportError.mock.calls]).toEqual([["failed", [], []], 0, [[final, undefined]]]);
});

it("shows results without a message when only the folders below are refused", async () => {
  const s = setup({ nested: false }); await s.start();
  await s.end("word", ["Here"]); await s.end("word below", refused(403));
  expect([s.seen(), vi.getTimerCount(), s.reportError.mock.calls]).toEqual([["loaded", ["Here"], []], 0, []]);
});

it.each([[["Gone"], "retrying"], [[], NONE]])("a refresh that finds nothing here, with the folders below lost, after %j says %s", async (rows, state) => {
  const s = setup({ nested: false }); await s.start();
  await s.end("word", rows); await s.end("word below", []);
  await s.start(); await s.end("word", []); await s.end("word below", lost());
  expect([s.seen(), vi.getTimerCount()]).toEqual([[state, [], []], 1]);
  await repeat(); await s.end("word below", ["Folder/Below"]);
  expect([s.seen(), vi.getTimerCount()]).toEqual([["loaded", [], ["Folder"]], 0]);
});

it("keeps the folders below when only their refresh is lost", async () => {
  const s = setup({ nested: false }); await s.start();
  await s.end("word", []); await s.end("word below", ["Folder/Below"]);
  await s.start(); await s.end("word", ["Here"]); await s.end("word below", lost());
  expect([s.seen(), vi.getTimerCount()]).toEqual([["loaded", ["Here"], ["Folder"]], 1]);
});

it("asks for both again when the first read is lost", async () => {
  const s = setup({ nested: false }); await s.start();
  await s.end("word", lost()); await s.end("word below", ["Folder/Below"]);
  expect([s.seen(), vi.getTimerCount()]).toEqual([["retrying", [], []], 1]);
  await repeat(); expect(s.asked()).toEqual(["word", "word below", "word", "word below"]);
});

it("doesn't flash while it is tried again and a note changes", async () => {
  const s = setup(); await s.start(); await s.end("word below", lost());
  publish(TOPICS.VAULT_RESET, {}); await settle();
  expect([s.seen()[0], s.reads.length, vi.getTimerCount()]).toEqual(["retrying", 2, 0]);
});

it("another search ends the repeats and doesn't keep the rows of the old one", async () => {
  const s = setup({ nested: false }); await s.start();
  await s.end("word", ["Old"]); await s.end("word below", ["Folder/Old"]);
  s.input.searchTerm = "other"; await s.start();
  await s.end("other", lost()); await s.end("other below", lost());
  expect([s.seen(), vi.getTimerCount()]).toEqual([["retrying", [], []], 1]);
  s.input.searchTerm = "third"; await s.start();
  expect([s.seen()[0], vi.getTimerCount(), s.asked().slice(4)]).toEqual(["loading", 0, ["third", "third below"]]);
});

it("going back to a search before the next one is answered still says that it is tried again", async () => {
  const s = setup(); await s.start(); await s.end("word below", ["Old"]);
  s.input.searchTerm = "other"; await s.start();
  s.input.searchTerm = "word"; await s.start(); await s.end("word below", lost());
  expect([s.seen()[0], vi.getTimerCount()]).toEqual(["retrying", 1]);
  await repeat(); await s.end("word below", ["Old"]);
  expect(s.seen()).toEqual(["loaded", ["Old"], []]);
});

it.each(["another session", "a closed view"])("%s ends the repeats", async change => {
  const s = setup(); await s.start(); await s.end("word below", lost());
  if (change === "another session") s.session.value = "second"; else void s.controller.dispose();
  await settle();
  expect([vi.getTimerCount(), s.reads.length]).toEqual([0, change === "another session" ? 2 : 1]);
});

it.each(["answer", "loss"])("another session clears the rows at once, and a late %s changes nothing", async outcome => {
  const s = setup(); await s.start(); await s.end("word below", ["Private"]); await s.start();
  const late = s.reads.at(-1);
  s.session.value = "second";
  expect(s.seen()).toEqual(["loading", [], []]);
  await settle();
  if (outcome === "answer") late.resolve([{ path: "Private" }]); else late.reject(lost());
  await settle();
  expect([s.seen(), vi.getTimerCount(), s.reads.length]).toEqual([["loading", [], []], 0, 3]);
});

it("is not tried while the page is hidden", async () => {
  const lifetime = createConnectionLifetime(), s = setup({ lifetime }); await s.start();
  lifetime.setVisible(false); await vi.advanceTimersByTimeAsync(HIDDEN_GRACE_MS);
  await s.end("word below", lost()); expect([s.reads.length, vi.getTimerCount()]).toEqual([1, 0]);
  lifetime.setVisible(true); await repeat(); expect(s.reads.length).toBe(2);
});
