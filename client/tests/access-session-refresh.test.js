// SPDX-License-Identifier: LGPL-3.0-only
import { afterEach, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { ref } from "vue";
import { createIdentityAppSession } from "../appSession.js";
import { createIdentitySettingsControllers } from "../identitySettings.js";
import { createPluginPermissionController } from "../pluginPermissionController.js";
import { retiredContext } from "../sessionContext.js";
import AccessSettings from "../components/settings/AccessSettings.vue";
import { accountProjection } from "./helpers/account-projection.js";

const plain = "Your session changed before this finished. Please try again.";
const reviewed = "Current access reviewed. Save explicitly to apply your remaining choices.";
const closes = [];
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close(); });

const accessView = (revision, everybody = "view") => ({ revision, signature: `signature-${revision}`, everybody,
  grants: { alice: "admin", sam: "view" }, named: [{ id: "alice", login: "alice" }, { id: "sam", login: "sam" }], declaredAdmin: null });

/** The real app session, transport and Access form. Only the wire is
 * controlled: every held GET is answered by the test. */
async function fixture() {
  const config = ref(accountProjection()), gets = [], arrivals = [];
  let hold = false;
  const answer = { access: accessView(1), "auth-check": {}, accounts: {} };
  const http = {
    get(path) {
      if (path === "config") return Promise.resolve({ data: config.value });
      const reply = Promise.withResolvers();
      gets.push({ path, reply }); arrivals.splice(0).forEach(resolve => resolve());
      if (!hold) reply.resolve({ data: answer[path], headers: {} });
      return reply.promise;
    },
    request: vi.fn(async () => { throw { response: { status: 409 } }; }),
  };
  const session = createIdentityAppSession({ config: () => config.value, setConfig: value => { config.value = value; },
    tokens: { getStoredToken: () => "alice-token" }, stopRuntime() {}, applyBrand() {}, http });
  closes.push(() => session.dispose());
  session.adopt(config.value);
  const vault = session.transport.bindVault({ id: "fixture", name: "globnotes", layout: { mode: "root", revision: 0 } }, () => true).http;
  const data = async reply => (await reply).data;
  const controllers = createIdentitySettingsControllers({ session, config: () => config.value, navigate() {}, toast: { add() {} },
    account: { read: async () => ({}) }, access: {
      read: () => data(vault.get("access")), write: body => data(vault.put("access", body)),
      readStatus: () => data(vault.get("auth-check")),
      createAccount: body => data(vault.post("accounts", body)), readCreation: () => data(vault.get("accounts")),
    } });
  closes.push(controllers.dispose);
  const { access } = controllers;
  await access.load();
  const wrapper = mount(AccessSettings, { props: { controller: access } }); closes.push(() => wrapper.unmount());
  // Release what is still held even if an assertion fails first.
  closes.push(() => { hold = false; for (const { path, reply } of gets) reply.resolve({ data: answer[path], headers: {} }); });
  return { session, access, http, gets, wrapper,
    hold() { hold = true; gets.length = 0; },
    answerTheRest() { hold = false; },
    async request(index) { while (gets.length <= index) await new Promise(resolve => arrivals.push(resolve)); return gets[index].reply; },
    async conflict() { access.setLevel("sam", "edit"); expect(await access.requestCommit()).toBe(false); expect(access.state.needsReview).toBe(true); },
  };
}

it.each(["a new access revision", "an interruption"])("a review goes on under the refreshed session after %s", async kind => {
  const f = await fixture(); await f.conflict(); f.hold();
  const review = f.access.review(), first = await f.request(0);
  if (kind === "an interruption") f.session.invalidate();
  else f.session.adopt(accountProjection({ revision: "2:1" }));
  first.resolve({ data: accessView(2, "none") });
  if (kind === "an interruption") {
    await Promise.resolve();
    expect([f.gets.length, f.access.state.reviewing]).toEqual([1, true]);
    f.session.adopt(accountProjection());
  }
  (await f.request(1)).resolve({ data: accessView(3, "edit") });
  expect(await review).toBe(true);
  // The retired reply said "none"; only the live one is shown.
  expect([f.access.state.view.revision, f.access.state.everybody, f.access.state.grants.sam, f.access.state.error, f.gets.length])
    .toEqual([3, "edit", "edit", reviewed, 2]);
  expect(f.wrapper.text()).toContain(reviewed);
});
it("a clean page keeps loading when the same session comes back", async () => {
  const f = await fixture(); f.hold();
  const load = f.access.load(), first = await f.request(0);
  f.session.invalidate(); f.session.adopt(accountProjection());
  first.resolve({ data: accessView(2, "none") });
  (await f.request(1)).resolve({ data: accessView(3, "edit") });
  await load;
  expect([f.access.state.view.revision, f.access.state.error, f.access.state.loading]).toEqual([3, "", false]);
});
it("the read after a refresh counts for the authority it was asked under", async () => {
  const f = await fixture(); await f.conflict(); f.hold();
  const review = f.access.review(), first = await f.request(0);
  f.session.adopt(accountProjection({ revision: "2:5" }));
  first.resolve({ data: accessView(2) });
  (await f.request(1)).resolve({ data: accessView(2) });
  await review;
  expect(f.access.loadedEpoch).toBe("5");
});
it.each([
  ["another vault", { vaultId: "other" }],
  ["no Admin access", { capabilities: { canRead: true, canEdit: true, canManageVault: false } }],
])("a reply is dropped and not asked for again after a change to %s", async (_, change) => {
  const f = await fixture(); await f.conflict(); f.hold();
  const review = f.access.review(), first = await f.request(0);
  f.session.adopt({ ...accountProjection({ revision: "2:1" }), ...change });
  first.resolve({ data: accessView(2, "none") });
  f.access.dispose();
  expect(await review).toBe(false);
  expect([f.access.state.view.revision, f.access.state.everybody, f.gets.length]).toEqual([1, "view", 1]);
  expect(f.wrapper.text()).not.toContain("retired");
});
it("an Admin who lost access during a review gets a plain sentence", async () => {
  const f = await fixture(); await f.conflict(); f.hold();
  const review = f.access.review(), first = await f.request(0), lost = accountProjection({ revision: "2:1" });
  f.session.adopt({ ...lost, capabilities: { ...lost.capabilities, canManageVault: false } });
  first.resolve({ data: accessView(2, "none") });
  expect([await review, f.access.state.error, f.gets.length]).toEqual([false, plain, 1]);
});
it("the check of an unknown access change goes on under the refreshed session", async () => {
  const f = await fixture();
  f.http.request.mockRejectedValue(Error("reply lost"));
  f.access.setLevel("sam", "edit"); await f.access.requestCommit();
  expect(f.access.state.unknown).toBe(true); f.hold();
  const review = f.access.review(), first = await f.request(0);
  f.session.adopt(accountProjection({ revision: "2:1" }));
  first.resolve({ data: { matched: false } });
  const second = await f.request(1); f.answerTheRest();
  second.resolve({ data: { matched: true } });
  expect([await review, f.access.state.unknown, f.access.state.status]).toEqual([true, false, "Access saved."]);
  expect(f.gets.map(get => get.path)).toEqual(["auth-check", "auth-check", "access"]);
});
it("the check of an unknown account creation goes on under the refreshed session", async () => {
  const f = await fixture();
  f.http.request.mockRejectedValue(Error("reply lost"));
  await f.access.openDialog("create"); f.access.setField("login", "jordan"); f.access.setField("temporaryPassword", "temporary");
  f.hold();
  const creating = f.access.submitDialog(), first = await f.request(0);
  f.session.adopt(accountProjection({ revision: "2:1" }));
  first.resolve({ data: {} });
  const { operationId } = f.http.request.mock.calls[0][0].data;
  const second = await f.request(1); f.answerTheRest();
  second.resolve({ data: { operationId, committed: true, accountId: "jordan" } });
  expect([await creating, f.access.state.status]).toEqual([true, "Account created and added."]);
});
it("a permission decision stopped by a session change says so in plain words", async () => {
  const view = { pluginId: "p", revision: 1, signature: "s", requestSourceKey: "k", requestSourceRevision: 1, source: { key: "k", revision: 1 },
    allowNetwork: false, approvedNetwork: [], approvedImports: [], pendingRequests: [], rows: [] };
  const permissions = createPluginPermissionController({ readView: async () => view, readPending: async () => [],
    writeView: async () => { throw retiredContext(); } });
  permissions.setSession("one", { active: true, canWrite: true });
  permissions.reconcile({ plugins: [{ id: "p", runtime: { server: "service.js" }, permissions: view }] });
  await permissions.setMaster("p", true);
  expect(permissions.permissionView("p").error).toBe(plain);
  permissions.dispose();
});
