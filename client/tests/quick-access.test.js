// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import { createQuickAccess, homeSearchTarget, quickAccessQuery, quickAccessTarget } from "../quickAccess.js";
import { apiErrorHandler, getNotes } from "../api.js";
import { TOPICS, publish } from "../bus/index.js";
import { createConnectionLifetime, HIDDEN_GRACE_MS } from "../connectionLifetime.js";
import { params, searchSortOptions } from "../constants.js";

vi.mock("../api.js", async original => ({ ...await original(), getNotes: vi.fn(), apiErrorHandler: vi.fn() }));

const config = { quickAccessTerm: "#inbox", quickAccessSort: "lastModified", quickAccessLimit: 4 };

describe("Home quick access", () => {
  beforeEach(() => vi.clearAllMocks());

  it("defers missing config and skips a hidden section without changing load state", async () => {
    let current = {};
    const loadNotes = vi.fn();
    const controller = createQuickAccess({ config: () => current, loadNotes });
    await controller.init();
    current = { ...config, quickAccessHide: true };
    await controller.init();
    expect(loadNotes).not.toHaveBeenCalled();
    expect(controller.snapshot()).toMatchObject({ notes: [], loaded: false, load: { status: "loading" } });
  });

  it.each(["title", "path", "score", "lastModified", undefined])("keeps the original order policy for %s", (sort) => {
    expect(quickAccessQuery({ ...config, quickAccessSort: sort }))
      .toEqual(["#inbox", sort, sort === "title" ? "asc" : "desc", 5]);
  });

  it("requests one extra row even at a zero limit", () => {
    expect(quickAccessQuery({ ...config, quickAccessLimit: 0 })).toEqual(["#inbox", "lastModified", "desc", 1]);
  });

  it("loads through the default adapter after config arrives and exposes all rows", async () => {
    let current = {};
    const rows = [{ path: "A" }, { path: "B" }];
    getNotes.mockResolvedValueOnce(rows);
    const controller = createQuickAccess({ config: () => current });
    await controller.init();
    current = config;
    await controller.init();
    expect(getNotes).toHaveBeenCalledExactlyOnceWith("#inbox", "lastModified", "desc", 5);
    expect(controller.snapshot()).toMatchObject({ notes: rows, loaded: true, load: { status: "loaded" } });
  });

  it("reports a load error while retaining earlier rows and marking the surface failed", async () => {
    const error = new Error("offline");
    const toast = { add: vi.fn() };
    getNotes.mockResolvedValueOnce([{ path: "Saved" }]).mockRejectedValueOnce(error);
    const controller = createQuickAccess({ config: () => config, toast });
    await controller.init();
    await controller.init();
    expect(controller.snapshot()).toMatchObject({ notes: [{ path: "Saved" }], loaded: true, load: { status: "failed" } });
    expect(apiErrorHandler).toHaveBeenCalledExactlyOnceWith(error, toast);
  });

  it("exposes loaded empty results for the empty-vault greeting", async () => {
    const controller = createQuickAccess({ config: () => config, loadNotes: vi.fn().mockResolvedValue([]) });
    await controller.init();
    expect(controller.snapshot()).toMatchObject({ notes: [], loaded: true, load: { status: "loaded" } });
  });

  it("builds Show more with the configured term and numeric route sort", () => {
    expect(quickAccessTarget(config)).toEqual({ name: "search", query: { [params.searchTerm]: "#inbox", [params.sortBy]: searchSortOptions.lastModified } });
  });

  it("maps Title to its own Show more mode in either vault layout", () => {
    const title = { ...config, quickAccessSort: "title" };
    expect(quickAccessTarget(title).query).toEqual({ term: "#inbox", sortBy: searchSortOptions.title });
    expect(quickAccessTarget(title, { name: "work", layout: { mode: "named" } }).query)
      .toEqual({ term: "#inbox", sortBy: searchSortOptions.title, vault: "work" });
  });

  it("keeps an unknown sort unmapped in Show more", () => {
    expect(quickAccessTarget({ ...config, quickAccessSort: "unknown" }).query[params.sortBy]).toBeUndefined();
  });

  it("trims submitted search text and ignores empty searches", () => {
    expect(homeSearchTarget(" \n ")).toBeNull();
    expect(homeSearchTarget("  a #tag  ")).toEqual({ name: "search", query: { [params.searchTerm]: "a #tag" } });
    expect(homeSearchTarget("inbox", { name: "globnotes", layout: { mode: "named" } }))
      .toEqual({ name: "search", query: { term: "inbox", vault: "globnotes" } });
  });
});

describe("Home's notes after a lost reply", () => {
  const lost = () => Object.assign(Error("no reply"), { code: "ERR_NETWORK" });
  const refused = status => Object.assign(Error("refused"), { response: { status } });
  const owners = [];
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { for (const owner of owners.splice(0)) owner.dispose(); vi.useRealTimers(); });
  const settle = () => vi.advanceTimersByTimeAsync(0);

  /** Every read is held until the test ends it. */
  function setup(overrides = {}) {
    const reads = [], reportError = vi.fn();
    const controller = createQuickAccess({ config: () => config, reportError,
      loadNotes: () => new Promise((resolve, reject) => reads.push({ resolve, reject })), ...overrides });
    owners.push(controller);
    return { controller, reads, reportError,
      seen: () => { const { notes, loaded, load } = controller.snapshot(); return [load.status, loaded, notes.map(row => row.path)]; } };
  }

  it("are asked for again until they arrive, and nothing says before that there are none", async () => {
    const s = setup(); s.controller.init();
    expect(s.seen()).toEqual(["loading", false, []]);
    for (let tries = 1; tries < 4; tries++) {
      s.reads.at(-1).reject(tries === 2 ? refused(503) : lost()); await settle();
      expect([s.seen(), s.reads.length, vi.getTimerCount()]).toEqual([["retrying", false, []], tries, 1]);
      await vi.advanceTimersToNextTimerAsync();
      expect([s.seen(), s.reads.length, vi.getTimerCount()]).toEqual([["retrying", false, []], tries + 1, 0]);
    }
    s.reads.at(-1).resolve([{ path: "A" }]); await settle();
    expect([s.seen(), vi.getTimerCount(), s.reportError.mock.calls]).toEqual([["loaded", true, ["A"]], 0, []]);
  });

  it("stay while only their refresh is lost", async () => {
    const s = setup(); s.controller.init(); s.reads[0].resolve([{ path: "Old" }]); await settle();
    s.controller.init(); s.reads[1].reject(lost()); await settle();
    expect([s.seen(), vi.getTimerCount()]).toEqual([["loaded", true, ["Old"]], 1]);
    await vi.advanceTimersToNextTimerAsync(); s.reads[2].resolve([{ path: "New" }]); await settle();
    expect([s.seen(), s.reportError.mock.calls]).toEqual([["loaded", true, ["New"]], []]);
  });

  it.each([["a 403", () => refused(403)], ["an error of our own", () => TypeError("ours")]])("are final after %s, with one message", async (_kind, error) => {
    const s = setup(), final = error(); s.controller.init(); s.reads[0].reject(final); await settle();
    expect([s.seen(), vi.getTimerCount(), s.reportError.mock.calls]).toEqual([["failed", false, []], 0, [[final, undefined]]]);
  });

  it.each(["a changed note", "another session", "a closed view", "a hidden section"])("are not asked for again by the old read after %s", async change => {
    const session = ref("first"); let current = config;
    const s = setup({ sessionKey: () => session.value, config: () => current });
    s.controller.init(); s.reads[0].reject(lost()); await settle(); expect(vi.getTimerCount()).toBe(1);
    if (change === "a changed note") publish(TOPICS.VAULT_RESET, {});
    if (change === "another session") session.value = "second";
    if (change === "a closed view") s.controller.dispose();
    if (change === "a hidden section") { current = { ...config, quickAccessHide: true }; s.controller.init(); }
    await settle();
    const asks = ["a changed note", "another session"].includes(change);
    expect([s.reads.length, vi.getTimerCount(), s.seen()[0]]).toEqual([asks ? 2 : 1, 0, change === "a changed note" || change === "a closed view" ? "retrying" : "loading"]);
  });

  it.each(["resolve", "reject"])("ignore a late reply (%s) of an older read", async outcome => {
    const session = ref("first"), s = setup({ sessionKey: () => session.value });
    s.controller.init(); session.value = "second";
    s.reads[0][outcome](outcome === "resolve" ? [{ path: "Private" }] : lost()); await settle();
    expect([s.seen(), s.reads.length, vi.getTimerCount()]).toEqual([["loading", false, []], 2, 0]);
    s.reads[1].resolve([{ path: "Own" }]); await settle();
    expect(s.seen()).toEqual(["loaded", true, ["Own"]]);
  });

  it("are cleared at once by another session", async () => {
    const session = ref("first"), s = setup({ sessionKey: () => session.value });
    s.controller.init(); s.reads[0].resolve([{ path: "Private" }]); await settle();
    session.value = "second";
    expect(s.seen()).toEqual(["loading", false, []]);
  });

  it("are not asked for while the page is hidden", async () => {
    const lifetime = createConnectionLifetime(), s = setup({ lifetime }); s.controller.init();
    lifetime.setVisible(false); await vi.advanceTimersByTimeAsync(HIDDEN_GRACE_MS);
    s.reads[0].reject(lost()); await settle(); expect([s.reads.length, vi.getTimerCount()]).toEqual([1, 0]);
    lifetime.setVisible(true); await vi.advanceTimersToNextTimerAsync(); expect(s.reads.length).toBe(2);
  });
});
