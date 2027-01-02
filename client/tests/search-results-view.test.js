// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { createMemoryHistory, createRouter } from "vue-router";
import SearchResults from "../views/SearchResults.vue";
import { apiErrorHandler, getNotes, rewriteRefs } from "../api.js";
import { includeNested } from "../searchPreferences.js";
import { params, searchSortOptions } from "../constants.js";
import { publish, TOPICS } from "../bus/index.js";
import { IDENTITY_APPLICATION } from "../identityApplication.js";
import { browseIdentity } from "./helpers/browse-identity.js";
import { titleOrderRows, titleOrderAscending } from "../../tests/helpers/search_order_fixture.ts";

const { toast } = vi.hoisted(() => ({ toast: { add: vi.fn() } }));
vi.mock("primevue/usetoast", () => ({ useToast: () => toast }));
vi.mock("../api.js", async original => ({
  ...await original(), getNotes: vi.fn(), rewriteRefs: vi.fn(), apiErrorHandler: vi.fn(),
}));
vi.mock("../bus/index.js", async importOriginal => ({ ...await importOriginal(), publish: vi.fn() }));

enableAutoUnmount(afterEach);

async function render(props = {}, query = {}, identity) {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: "/_/search", name: "search", component: { template: "<p>Search</p>" } },
    { path: "/:path(.*)", name: "note", component: { template: "<p>Note</p>" } },
  ] });
  await router.push({ name: "search", query }); await router.isReady();
  const wrapper = mount(SearchResults, { props: { searchTerm: "word", ...props }, global: {
    plugins: [router],
    ...(identity && { provide: { [IDENTITY_APPLICATION]: identity } }),
    stubs: {
      SearchInput: { props: ["initialSearchTerm"], template: '<input :value="initialSearchTerm">' },
      PrimeMenu: { props: ["model"], template: '<div><button v-for="item in model" @click="item.command()">{{item.label}}</button></div>' },
    },
  } });
  await flushPromises();
  return { wrapper, router };
}

describe("SearchResults controller wiring", () => {
  beforeEach(() => {
    vi.clearAllMocks(); includeNested.value = true;
    getNotes.mockReset().mockResolvedValue([]); rewriteRefs.mockReset().mockResolvedValue(undefined);
  });

  it("renders sorted titles/highlights, watches input and resorts without a fetch", async () => {
    getNotes.mockResolvedValue([
      { path: "F/Z", title: "Display Z", score: 9, lastModifiedAsString: "Today", contentHighlights: '<b class="match term0">hit</b>' },
      { path: "F/A", pathHighlights: '<b class="match term0">Highlighted A</b>', score: 1 },
    ]);
    const { wrapper } = await render({ folder: "F" });
    expect(wrapper.find('a[href="/F/Z"]').text()).toContain("Display Z");
    expect(wrapper.find('a[href="/F/Z"] b').text()).toBe("hit");
    expect(wrapper.find('a[href="/F/A"] b.match').text()).toBe("Highlighted A");
    await wrapper.setProps({ sortBy: searchSortOptions.path });
    expect(wrapper.findAll('a[href^="/F/"]').map(a => a.attributes("href"))).toEqual(["/F/A", "/F/Z"]);
    expect(getNotes).toHaveBeenCalledTimes(1);
    await wrapper.setProps({ searchTerm: "next" }); await flushPromises();
    expect(getNotes.mock.lastCall).toEqual(["next", undefined, undefined, undefined, true, "F"]);
    expect(wrapper.find("input").element.value).toBe("next");
    await wrapper.setProps({ folder: "G" }); await flushPromises();
    expect(getNotes.mock.lastCall[5]).toBe("G");
  });

  it("renders note markup as text in highlighted paths, snippets and fallback titles", async () => {
    const payload = '<img src=x onerror="window.searchXss=1"><script>window.searchXss=1</script>';
    const marked = payload + '<b class="match term0">hit</b>';
    getNotes.mockResolvedValue([
      { path: "Highlighted", pathHighlights: marked, contentHighlights: marked },
      { path: "Title", title: payload },
      { path: "Fallback" + payload },
    ]);
    const { wrapper } = await render();
    expect(wrapper.findAll("img,script")).toHaveLength(0);
    expect(wrapper.find('a[href="/Highlighted"]').text()).toContain(payload + "hit");
    expect(wrapper.findAll('a[href="/Highlighted"] b.match').map(b => b.text())).toEqual(["hit", "hit"]);
    expect(wrapper.find('a[href="/Title"]').text()).toContain(payload);
    expect(wrapper.text()).toContain("Fallback" + payload);
  });

  it("wires nested toggle, folder/up targets and sort menu navigation", async () => {
    const { wrapper, router } = await render({ folder: "F/sub" });
    getNotes.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { path: "F/sub/Child/n", title: "Invented/slash" }, { path: "F/sub/direct", title: "F/sub/Phantom/n" },
    ]);
    await wrapper.findComponent({ name: "Toggle" }).trigger("click"); await flushPromises();
    expect(localStorage.getItem("includeNested")).toBe("false");
    const child = wrapper.findAll("a").find(a => a.text() === "Child");
    expect(child).toBeDefined();
    expect(wrapper.text()).not.toContain("Phantom");
    expect(wrapper.text()).not.toContain("Invented");
    expect(router.resolve(child.attributes("href")).query).toMatchObject({ [params.folder]: "F/sub/Child", [params.searchTerm]: "word" });
    const up = wrapper.findAll("a").find(a => a.text() === "..");
    expect(router.resolve(up.attributes("href")).query[params.folder]).toBe("F");
    const sort = wrapper.findAll("button").find(b => b.text() === "Sort By: Path");
    await sort.trigger("click"); await flushPromises();
    expect(router.currentRoute.value.query).toEqual({ [params.searchTerm]: "word", [params.sortBy]: String(searchSortOptions.path) });
    await wrapper.findAll("button").find(b => b.text() === "Sort By: Title").trigger("click");
    await flushPromises();
    expect(router.currentRoute.value.query).toEqual({ [params.searchTerm]: "word", [params.sortBy]: String(searchSortOptions.title) });
  });

  it("renders Title order independently of path order", async () => {
    getNotes.mockResolvedValue([...titleOrderRows]);
    const { wrapper } = await render({ searchTerm: "*", sortBy: searchSortOptions.title });
    const paths = wrapper.findAll("a").map(a => decodeURIComponent(a.attributes("href").slice(1)));
    expect(paths.filter(path => titleOrderAscending.includes(path))).toEqual(titleOrderAscending);
  });

  it("forwards single and bulk reference actions and removes acknowledged banner rows", async () => {
    const files = ["A", "B", "C"].map(name => ({ oldPath: "old/" + name, newPath: "new/" + name }));
    const { wrapper } = await render({}, { rewriteFiles: JSON.stringify(files) });
    const fixes = wrapper.findAll("button").filter(b => b.text() === "Fix");
    await fixes[0].trigger("click"); await flushPromises();
    expect(wrapper.findAll("li")).toHaveLength(2);
    expect(rewriteRefs).toHaveBeenCalledWith("old/A", "new/A");
    const all = wrapper.findAll("button").find(b => b.text() === "Fix all");
    await all.trigger("click"); await flushPromises();
    expect(wrapper.text()).not.toContain("Fix broken references");
    expect(publish.mock.calls.filter(([topic]) => topic === TOPICS.NOTE_REFS_REWRITTEN)).toEqual(files.map(f => [TOPICS.NOTE_REFS_REWRITTEN, f]));
    expect(toast.add.mock.lastCall[0].summary).toBe("All fixed");
  });

  it("says that search can't be reached, and shows the results once they are there", async () => {
    vi.useFakeTimers();
    try {
      getNotes.mockRejectedValueOnce(Object.assign(Error("no reply"), { code: "ERR_NETWORK" })).mockResolvedValueOnce([{ path: "Back", title: "Back" }]);
      const { wrapper } = await render();
      expect([wrapper.get("[role=status]").text(), wrapper.text().includes("No Results")]).toEqual(["Search can't be reached right now. Trying again...", false]);
      await vi.advanceTimersByTimeAsync(1000);
      expect([wrapper.find('a[href="/Back"]').exists(), wrapper.find("[role=status]").exists(), apiErrorHandler.mock.calls]).toEqual([true, false, []]);
    } finally { vi.useRealTimers(); }
  });

  it("keeps the newest query rendered when an older request finishes last", async () => {
    let finishOld;
    getNotes.mockReturnValueOnce(new Promise(resolve => { finishOld = resolve; }))
      .mockResolvedValueOnce([{ path: "New", title: "Current result" }]);
    const { wrapper } = await render();
    await wrapper.setProps({ searchTerm: "new" }); await flushPromises();
    expect(wrapper.find('a[href="/New"]').text()).toContain("Current result");
    finishOld([{ path: "Old", title: "Retired result" }]); await flushPromises();
    expect(wrapper.find('a[href="/New"]').exists()).toBe(true);
    expect(wrapper.find('a[href="/Old"]').exists()).toBe(false);
  });

  it("keeps failed reference rows visible after Fix all and permits an explicit retry", async () => {
    const files = ["A", "B"].map(name => ({ oldPath: "old/" + name, newPath: "new/" + name }));
    rewriteRefs.mockRejectedValueOnce(new Error("failed A")).mockResolvedValue(undefined);
    const { wrapper } = await render({}, { rewriteFiles: JSON.stringify(files) });
    await wrapper.findAll("button").find(b => b.text() === "Fix all").trigger("click");
    await flushPromises();
    expect(wrapper.findAll("li")).toHaveLength(1);
    expect(wrapper.find("li").text()).toContain("old/A");
    expect(wrapper.text()).not.toContain("old/B");
    expect(toast.add.mock.lastCall[0]).toMatchObject({ severity: "warn", summary: "Partially fixed" });
    expect(rewriteRefs).toHaveBeenCalledTimes(2);
    await wrapper.findAll("button").find(b => b.text() === "Fix").trigger("click");
    await flushPromises();
    expect(wrapper.text()).not.toContain("Fix broken references");
    expect(rewriteRefs).toHaveBeenCalledTimes(3);
    expect(rewriteRefs.mock.lastCall).toEqual(["old/A", "new/A"]);
    expect(toast.add.mock.lastCall[0].summary).toBe("Fixed");
  });

  it.each(["success", "failure"])("withdraws mounted results and rewrite choices across a held %s", async outcome => {
    const identity = browseIdentity();
    let resolve, reject;
    const held = new Promise((yes, no) => { resolve = yes; reject = no; });
    try {
      getNotes.mockResolvedValueOnce([{ path: "Private", title: "Private result" }]);
      const files = [{ oldPath: "Old", newPath: "New" }];
      const { wrapper } = await render({}, { rewriteFiles: JSON.stringify(files) }, identity);
      expect(wrapper.find('a[href="/Private"]').exists()).toBe(true);
      expect(wrapper.text()).toContain("Fix broken references");
      getNotes.mockReturnValueOnce(held);
      await wrapper.setProps({ searchTerm: "held" }); await flushPromises();
      expect(getNotes).toHaveBeenCalledTimes(2);
      expect(identity.retire()).toBe(true);
      expect(identity.session.snapshot().capabilities.canRead).toBe(true);
      await flushPromises();
      expect(wrapper.find('a[href="/Private"]').exists()).toBe(false);
      expect(wrapper.text()).not.toContain("Fix broken references");
      getNotes.mockResolvedValue([{ path: "Renewed", title: "Renewed result" }]);
      identity.renew(); await flushPromises();
      expect(wrapper.find('a[href="/Renewed"]').exists()).toBe(true);
      if (outcome === "success") resolve([{ path: "Late", title: "Late private result" }]);
      else reject(new Error("retired query"));
      await flushPromises();
      expect(wrapper.find('a[href="/Late"]').exists()).toBe(false);
      expect(wrapper.find('a[href="/Renewed"]').exists()).toBe(true);
      expect(wrapper.text()).not.toContain("Fix broken references");
      expect(rewriteRefs).not.toHaveBeenCalled();
      expect(toast.add).not.toHaveBeenCalled();
      expect(apiErrorHandler).not.toHaveBeenCalled();
    } finally {
      resolve([]);
      await identity.close();
    }
  });
});
