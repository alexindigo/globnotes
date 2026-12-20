import { afterEach, expect, it, vi } from "vitest";
import { createMemoryHistory, isNavigationFailure, NavigationFailureType } from "vue-router";
import router, { createClientRouter } from "../router.js";
import { stageRouteCommitCheck } from "../routeCommitChecks.js";
import { TOPICS, publish } from "../bus/index.js";
import { setDocTitleBase } from "../title.js";
import { boundedMilestone as bounded } from "./helpers/bounded-milestone.js";
import { handleAnchorClick } from "../anchorClicks.js";
import { normalizeNoteRoute } from "../notePath.js";
import { createVaultState } from "../vaultState.js";
import { showVaultLanding, vaultPickerPresentation } from "../vaultPickerState.js";
import { clearLastVault, readLastVault, writeLastVault } from "../vaultPreferenceScope.js";

vi.mock("vue-router", async importOriginal => {
  const api = await importOriginal();
  return { ...api, createWebHistory: api.createMemoryHistory };
});
vi.mock("../api.js", async importOriginal => ({
  ...await importOriginal(),
  getConfig: async () => ({ principal: { kind: "guest" }, capabilities: { canRead: true } }),
}));
vi.mock("../bus/index.js", async importOriginal => ({ ...await importOriginal(), publish: vi.fn() }));
vi.mock("../title.js", () => ({ setDocTitleBase: vi.fn() }));
vi.mock("../pathPrefix.js", async importOriginal => ({ ...await importOriginal(), readPathPrefix: () => "/notes" }));
vi.mock("../views/Home.vue", () => ({ default: {} }));
vi.mock("../views/Note.vue", () => ({ default: {} }));
vi.mock("../views/SearchResults.vue", () => ({ default: {} }));

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it.each(["#source:L2-4", "#view:L3", "#edit"])("real click and installed router apply the history base once for %s", async hash => {
  const path = "/work/A%252F%3F%23";
  const query = "?x=%2F&x=two";
  await router.push(path + query);
  vi.stubGlobal("location", { href: `http://globnotes.home/notes${path}${query}` });
  const link = document.createElement("a");
  link.setAttribute("href", hash);
  const event = { target: link, preventDefault: vi.fn() };
  await handleAnchorClick(event);
  expect(event.preventDefault).toHaveBeenCalledOnce();
  expect(router.currentRoute.value.fullPath).toBe(path + query + hash);
  expect(router.resolve(router.currentRoute.value.fullPath).href).toBe(`/notes${path}${query}${hash}`);
});

it.each(["https://globnotes.home", "http://globnotes.home:8081", "http://elsewhere.home"])("real router ignores a matching path on another origin: %s", async origin => {
  await router.push("/A?x=1");
  vi.stubGlobal("location", { href: "http://globnotes.home/notes/A?x=1" });
  const link = document.createElement("a");
  link.href = `${origin}/notes/A?x=1#source`;
  const event = { target: link, preventDefault: vi.fn() };
  await handleAnchorClick(event);
  expect(event.preventDefault).not.toHaveBeenCalled();
  expect(router.currentRoute.value.fullPath).toBe("/A?x=1");
});

it("normalizes an encoded md suffix without decoding pathname separators", async () => {
  await router.push("/a%2Fb%2E%6D%64?keep=1#source:L2");
  expect(router.currentRoute.value.fullPath).toBe("/a%2Fb?keep=1#source:L2");
});

it("leaves other routes and canonical note paths alone", () => {
  expect(normalizeNoteRoute({ name: "search", path: "/_/search.md" })).toBeUndefined();
  expect(normalizeNoteRoute({ name: "note", path: "/Already" })).toBeUndefined();
  expect(normalizeNoteRoute({ name: "note", path: "/Already.MD" })).toBeUndefined();
});

it.each(["#source:L2-4", "#view:L3", "#edit", "#heading"])("installed md guard retains encoded identity, query and %s", async hash => {
  await router.push("/");
  await router.push(`/folder/a%2Fb%252F%3F%23.md?x=%2F&x=two${hash}`);
  const route = router.currentRoute.value;
  expect([route.path, route.params.path, route.query, route.hash]).toEqual([
    "/folder/a%2Fb%252F%3F%23", "folder/a/b%2F?#", { x: ["/", "two"] }, hash,
  ]);
});

it.each([
  ["root", "globnotes", ""],
  ["named", "work", "/work"],
])("multi-vault md redirect keeps encoded paths and fragment intent in the %s layout", async (mode, name, vaultRoot) => {
  const prefix = "/notes";
  const capabilities = { canRead: true, canEdit: true, canManageVault: false };
  const vaults = createVaultState({
    prefix,
    captureCredential: () => () => true,
    io: {
      getVaults: () => ({
        layout: { mode, revision: 1 },
        vaults: [{ id: "vault-id", name, status: "active", capabilities }],
        canCreateVault: false,
      }),
      bindVault: target => ({ getConfig: () => ({ vaultId: target.id, capabilities }) }),
    },
  });
  const publishFact = vi.fn();
  const history = createMemoryHistory(prefix);
  const vaultRouter = createClientRouter({ history, prefix, vaults: () => vaults, publishFact });
  const path = `${vaultRoot}/Route%25%3F%23`;
  const suffix = "?option=one&option=two#source:L3";
  clearLastVault(prefix, null);
  try {
    const unblock = vaultRouter.beforeResolve(() => false);
    expect(isNavigationFailure(await vaultRouter.push(path), NavigationFailureType.aborted)).toBe(true);
    expect(readLastVault(prefix, null)).toBeNull();
    unblock();
    expect(await vaultRouter.push(`${path}.md${suffix}`)).toBeUndefined();
    const route = vaultRouter.currentRoute.value;
    expect([route.path, route.fullPath, route.href, route.query, route.hash, route.meta.vaultRoute.path]).toEqual([
      path, path + suffix, prefix + path + suffix, { option: ["one", "two"] }, "#source:L3", "Route%?#",
    ]);
    expect(publishFact).toHaveBeenCalledExactlyOnceWith(TOPICS.NOTE_OPEN, { path: "Route%?#", vaultId: "vault-id" });
    expect(readLastVault(prefix, null)).toBe(mode === "named" ? "vault-id" : null);
  } finally {
    clearLastVault(prefix, null);
    history.destroy();
    await vaults.dispose();
  }
});

it.each([false, true])("commits the picker when the remembered vault fails admission (401: %s)", async unauthorized => {
  const prefix = "/notes";
  const principal = { kind: "guest" };
  const capabilities = { canRead: true, canEdit: false, canManageVault: false };
  const recipes = { id: "recipes-id", name: "recipes", status: "active", capabilities };
  const work = { ...recipes, id: "work-id", name: "work" };
  const captureCredential = () => () => true;
  const identity = {
    state: { ready: true },
    captureCredential,
    routeStatus: () => ({ config: { principal, capabilities }, current: () => true }),
  };
  let registry = { layout: { mode: "named", revision: 1 }, vaults: [work, recipes], canCreateVault: false };
  const getRememberedConfig = vi.fn(async () => {
    registry = { ...registry, vaults: [{ ...work, status: "unavailable" }, recipes] };
    await vaults.refresh();
    if (unauthorized) throw Object.assign(new Error("Vault access refused"), { status: 401 });
    return { vaultId: work.id, capabilities: { ...capabilities, canRead: false } };
  });
  const vaults = createVaultState({
    prefix,
    captureCredential,
    io: {
      getVaults: () => registry,
      getStatus: () => ({ principal, capabilities }),
      bindVault: () => ({ getConfig: getRememberedConfig }),
    },
  });
  const history = createMemoryHistory(prefix);
  const vaultRouter = createClientRouter({ history, prefix, session: () => identity, vaults: () => vaults });
  writeLastVault(prefix, null, work.id);
  try {
    expect(await vaultRouter.push("/")).toBeUndefined();
    const route = vaultRouter.currentRoute.value;
    const picker = vaultPickerPresentation(vaults.snapshot(), principal);
    expect([route.name, route.fullPath, route.href, route.meta.vaultRoute?.kind, showVaultLanding(route)])
      .toEqual(["home", "/", `${prefix}/`, "picker", true]);
    expect(picker.items.map(({ name, available }) => [name, available])).toEqual([["recipes", true]]);
    expect(vaults.currentScope()?.target).toBeNull();
    expect(getRememberedConfig).toHaveBeenCalledOnce();
  } finally {
    clearLastVault(prefix, null);
    history.destroy();
    await vaults.dispose();
  }
});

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
