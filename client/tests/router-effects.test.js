import { afterEach, expect, it, vi } from "vitest";
import { isNavigationFailure, NavigationFailureType } from "vue-router";
import router from "../router.js";
import { stageRouteCommitCheck } from "../routeCommitChecks.js";
import { TOPICS, publish } from "../bus/index.js";
import { setDocTitleBase } from "../title.js";
import { boundedMilestone as bounded } from "./helpers/bounded-milestone.js";

vi.mock("vue-router", async importOriginal => {
  const api = await importOriginal();
  return { ...api, createWebHistory: api.createMemoryHistory };
});
vi.mock("../api.js", () => ({ getConfig: async () => ({ principal: { kind: "guest" }, capabilities: { canRead: true } }) }));
vi.mock("../bus/index.js", async importOriginal => ({ ...await importOriginal(), publish: vi.fn() }));
vi.mock("../title.js", () => ({ setDocTitleBase: vi.fn() }));
vi.mock("../views/Home.vue", () => ({ default: {} }));
vi.mock("../views/Note.vue", () => ({ default: {} }));
vi.mock("../views/SearchResults.vue", () => ({ default: {} }));

afterEach(() => vi.clearAllMocks());

it.each([
  ["/Other", TOPICS.NOTE_OPEN, { path: "Other" }],
  [{ name: "search", query: { term: "seed" } }, TOPICS.SEARCH_PERFORM, { term: "seed" }],
])("only a committed destination publishes route facts for %j", async (target, topic, payload) => {
  await router.push("/");
  vi.clearAllMocks();
  let current = true;
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const unstage = router.beforeEach(to => { stageRouteCommitCheck(router, to, () => current); });
  const releaseGuard = router.beforeResolve(async to => { entered.resolve(to.fullPath); return await resume.promise; });
  const navigation = router.push(target);
  try {
    expect(await bounded(entered.promise, "destination admitted before commit")).toBe(router.resolve(target).fullPath);
    current = false;
  } finally { resume.resolve(true); await navigation; releaseGuard(); unstage(); }
  expect(isNavigationFailure(await navigation, NavigationFailureType.aborted)).toBe(true);
  expect([router.currentRoute.value.fullPath, setDocTitleBase.mock.calls, publish.mock.calls]).toEqual(["/", [], []]);
  expect(await router.push(target)).toBeUndefined();
  expect(setDocTitleBase.mock.calls).toEqual([[]]);
  expect(publish.mock.calls).toEqual([[topic, payload]]);
});
