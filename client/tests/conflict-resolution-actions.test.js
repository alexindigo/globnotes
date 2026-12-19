import { afterEach, describe, expect, it, vi } from "vitest";
import { createConflictResolutionController, createIdentityConflictResolutionController } from "../conflictResolutionController.js";
import { TOPICS } from "../bus/index.js";
import { reactive } from "vue";
import { registerSessionParticipant, resolveParticipants } from "../sessionActions.js";
import { conflictIdentity } from "./helpers/conflict-identity.js";
import { accountProjection } from "./helpers/account-projection.js";
import { createReauthentication } from "../reauthentication.js";
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const member = (path, content = "\uFEFF# original\r\n", version = path) => ({ path, content, version, preview: "text" });
const pair = (id = "a") => ({ id, revision: 2, state: "open", original: member("A.md"), copy: member("A.conflict.md", "copy") });
const receipt = action => ({ id: "a", revision: 3, status: "settled", action, remaining: [{ path: "A.md", version: "saved" }], removed: action === "both" ? [] : ["A.conflict.md"] });
const storedMergeDrafts = () => Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
  .filter(key => key.startsWith("globnotes:conflict-draft:")).map(key => [key, localStorage.getItem(key)]);
const owners = [];
afterEach(() => { owners.splice(0).forEach(owner => owner.dispose()); localStorage.clear(); sessionStorage.clear(); vi.useRealTimers(); });
const refused = () => ({ response: { status: 401, data: { code: "credentials_refused", detail: "Invalid authentication credentials." } } });
function identityFixture(options = {}) {
  const get = vi.fn(async () => ({ data: pair() })), request = options.request ?? vi.fn(async () => ({ data: receipt("merge") }));
  const identity = conflictIdentity({ get, ...options, request });
  const navigate = vi.fn(), inbox = { resolved: vi.fn(), refresh: vi.fn() };
  const controller = createIdentityConflictResolutionController({ session: identity.session, inbox, navigate,
    subscribe: () => () => {}, registerParticipant: () => () => {}, unload: { set() {}, dispose() {} } });
  owners.push(controller); return { ...identity, controller, request, get, navigate, inbox };
}
function submitMerge(controller, text = "\uFEFFexact merge\r\n") {
  controller.editMerge(); controller.setDraft(text); controller.choose("merge");
  return controller.confirmResolution(controller.state.confirmation.identity);
}
function fixture(overrides = {}) {
  const handlers = new Map(), drafts = { load: vi.fn(() => null), save: vi.fn(), clear: vi.fn(), clearAcknowledged: vi.fn(), release: vi.fn() };
  let participant;
  const send = vi.fn(async (_, request) => receipt(request.action)), navigate = vi.fn(), read = vi.fn(async id => pair(id));
  const controller = createConflictResolutionController({ read, send, drafts, navigate, fileHref: path => `/prefix/${path}`,
    subscribe: (topic, fn) => { handlers.set(topic, fn); return () => handlers.delete(topic); },
    registerParticipant: (_, callbacks) => { participant = callbacks; return vi.fn(); }, unload: { set: vi.fn(), dispose: vi.fn() },
    getContext: () => ({ writable: true, scope: "/prefix:globnotes" }), ...overrides });
  owners.push(controller); return { controller, send: overrides.send ?? send, navigate, read, drafts, handlers, participant: () => participant };
}
describe("explicit conflict resolution and retained work", () => {
  it("releases a retired editor while reporting that its stored draft remains", async () => {
    const f = identityFixture();
    const original = f.state.projection;
    await f.controller.mount("a");
    f.controller.editMerge();
    f.controller.setDraft("retained merge");
    const stored = storedMergeDrafts();
    expect(stored).toHaveLength(1);
    expect(JSON.parse(stored[0][1]).content).toBe("retained merge");
    const departure = f.controller.gateNavigation();
    await flush();
    expect(f.controller.state.decision.canSave).toBe(true);
    f.renew(accountProjection({ login: "bob" }));
    expect(f.controller.state.decision).toMatchObject({ canSave: false, discardLabel: "Close merge editor",
      message: "Close the merge editor and leave the browser draft stored, or cancel? Vault files will not be changed." });
    f.controller.setDraft("must be ignored");
    expect(f.controller.state.draft).toBe("retained merge");
    f.controller.onDecision("discard");
    expect(await departure).toBe(true);
    expect(f.controller.state).toMatchObject({ merge: false, draft: "", message: "The merge editor was closed. The browser draft remains stored." });
    expect(f.controller.hasUnsavedChanges()).toBe(false);
    expect(storedMergeDrafts()).toEqual(stored);

    const returning = identityFixture({ projection: original });
    await returning.controller.mount("a");
    expect(returning.controller.state.recovered).toBe(true);
    expect(returning.controller.discard()).toBe(true);
    expect(storedMergeDrafts()).toEqual([]);
  });
  it.each(["open", "missing"])("closing a retired merge replaces A's comparison with B's %s comparison", async status => {
    const f = identityFixture();
    const { controller } = f;
    await controller.mount("a");
    controller.editMerge();
    controller.setDraft("vault A retained merge");
    const stored = storedMergeDrafts();
    const replacement = { ...pair(), original: member("Other.md", "vault B original") };
    if (status === "open") f.get.mockResolvedValue({ data: replacement });
    else f.get.mockRejectedValue({ response: { status: 404 } });
    f.renew({ ...accountProjection(), vaultId: "other_vault" });

    const closing = controller.cancelMerge();
    await flush();
    expect(controller.state.decision).toMatchObject({ canSave: false, discardLabel: "Close merge editor" });
    expect(f.get.mock.calls.map(([, request]) => request.params.vault)).toEqual(["fixture"]);
    controller.onDecision("discard");
    expect(await closing).toBe(true);
    await flush();

    expect(f.get.mock.calls.map(([, request]) => request.params.vault)).toEqual(["fixture", "other_vault"]);
    expect(controller.state).toMatchObject({ status, pair: status === "open" ? replacement : null,
      canKeep: status === "open", originalHref: status === "open" ? "/_/api/files/Other.md" : "", draft: "", merge: false });
    expect(storedMergeDrafts()).toEqual(stored);
    expect(f.request).not.toHaveBeenCalled();
  });
  it.each(["vault", "account"])("retires an early unknown resolution when its %s changes", async change => {
    vi.useFakeTimers();
    const f = identityFixture({ request: vi.fn(async () => { throw Error("lost response"); }) });
    const original = f.state.projection, { controller } = f;
    const draft = "vault A draft with unobserved resolution";
    await controller.mount("a");
    expect(await submitMerge(controller, draft)).toBe(false);
    const stored = storedMergeDrafts();
    expect(stored).toHaveLength(1);
    expect(JSON.parse(stored[0][1]).content).toBe(draft);

    f.renew(accountProjection({ generation: "same owner" }));
    expect(controller.state).toMatchObject({ unknown: true, resolutionRetired: false, canSaveMerge: false });
    expect(await controller.gateNavigation()).toBe(false);
    expect(await controller.cancelMerge()).toBe(false);
    expect(controller.discard()).toBe(false);
    expect(controller.choose("merge")).toBe(false);

    f.renew(change === "vault" ? { ...accountProjection(), vaultId: "other_vault" } : accountProjection({ login: "bob" }));
    expect(controller.state).toMatchObject({ busy: false, unknown: false, resolutionRetired: true,
      retainedFailure: true, canSaveMerge: false, draft });
    expect(await controller.settlePending()).toBe(true);
    const closing = controller.cancelMerge();
    await flush();
    expect(controller.state.decision).toMatchObject({ canSave: false, discardLabel: "Close merge editor" });
    controller.onDecision("discard");
    expect(await closing).toBe(true);
    expect(controller.state).toMatchObject({ merge: false, draft: "" });
    expect(storedMergeDrafts()).toEqual(stored);

    f.renew(original);
    await flush();
    expect(controller.state.recovered).toBe(true);
    controller.resumeDraft();
    await controller.reviewCurrent();
    expect(controller.state).toMatchObject({ draft, resolutionRetired: true, reviewRequired: false, canSaveMerge: false });
    expect(controller.choose("merge")).toBe(false);
    expect(storedMergeDrafts()).toEqual(stored);
    expect(f.request).toHaveBeenCalledOnce();
  });
  it("retires a pending resolution at the observation deadline after a vault change", async () => {
    vi.useFakeTimers();
    const held = deferred(), request = vi.fn(() => held.promise), authenticate = vi.fn();
    const f = identityFixture({ request, authenticate });
    const original = f.state.projection;
    await f.controller.mount("a");
    const writing = submitMerge(f.controller, "retained");
    const stored = storedMergeDrafts();
    expect(request).toHaveBeenCalledTimes(1);
    expect(f.controller.state.message).toBe("Resolving...");

    f.renew({ ...accountProjection(), vaultId: "other-vault" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await writing).toBe(false);
    expect(f.controller.state).toMatchObject({ busy: false, retainedFailure: true, draft: "retained" });
    expect(f.controller.state.message).toContain("Your choice and merge draft are retained");
    expect(await f.controller.settlePending()).toBe(true);

    f.renew(original);
    await f.controller.reviewCurrent();
    expect(f.controller.state.reviewRequired).toBe(false);
    expect(f.controller.choose("merge")).toBe(false);
    held.reject(refused());
    await flush();
    expect(f.controller.state.busy).toBe(false);
    expect(f.controller.state.draft).toBe("retained");
    expect(storedMergeDrafts()).toEqual(stored);
    expect(request).toHaveBeenCalledTimes(1);
    expect(authenticate).not.toHaveBeenCalled();
    expect(f.navigate).not.toHaveBeenCalled();
    expect(f.inbox.resolved).not.toHaveBeenCalled();
  });
  it("retires an already timed-out merge when its vault changes", async () => {
    vi.useFakeTimers();
    const held = deferred(), f = identityFixture({ request: vi.fn(() => held.promise) });
    const original = f.state.projection, { controller } = f;
    await controller.mount("a");
    const writing = submitMerge(controller, "retained after timeout");
    const stored = storedMergeDrafts();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await writing).toBe(false);
    controller.contextChanged();
    expect(controller.state).toMatchObject({ busy: false, unknown: true, resolutionRetired: false });
    expect(await controller.gateNavigation()).toBe(false);
    expect(await controller.cancelMerge()).toBe(false);

    f.renew({ ...accountProjection(), vaultId: "other_vault" });
    expect(controller.state).toMatchObject({ busy: false, unknown: false, resolutionRetired: true,
      retainedFailure: true, canSaveMerge: false, draft: "retained after timeout" });
    expect(await controller.settlePending()).toBe(true);
    const departure = controller.gateNavigation();
    await flush();
    expect(controller.state.decision).toMatchObject({ reason: "navigation", canSave: false, discardLabel: "Close merge editor" });
    controller.onDecision("cancel");
    expect(await departure).toBe(false);
    const closing = controller.cancelMerge();
    await flush();
    expect(controller.state.decision).toMatchObject({ reason: "cancel merge", canSave: false, discardLabel: "Close merge editor" });
    controller.onDecision("discard");
    expect(await closing).toBe(true);
    expect(storedMergeDrafts()).toEqual(stored);

    f.renew(original);
    await flush();
    controller.resumeDraft();
    await controller.reviewCurrent();
    expect(controller.state).toMatchObject({ draft: "retained after timeout", resolutionRetired: true, canSaveMerge: false });
    expect(controller.choose("merge")).toBe(false);
    held.resolve({ data: receipt("merge") });
    await flush();
    expect(storedMergeDrafts()).toEqual(stored);
    expect(f.request).toHaveBeenCalledOnce();
    expect(f.inbox.resolved).not.toHaveBeenCalled();
    expect(f.navigate).not.toHaveBeenCalled();
  });
  it("rebinds a closed retired editor without releasing the old conflict's resend barrier", async () => {
    vi.useFakeTimers();
    const held = deferred(), f = identityFixture({ request: vi.fn(() => held.promise) });
    const original = f.state.projection, { controller } = f;
    await controller.mount("a");
    const writing = submitMerge(controller, "retained across the switch");
    f.renew({ ...accountProjection(), vaultId: "other_vault" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await writing).toBe(false);

    const closing = controller.cancelMerge();
    await flush();
    controller.onDecision("discard");
    expect(await closing).toBe(true);
    await flush();
    expect(controller.state).toMatchObject({ canKeep: true, resolutionRetired: false });

    f.renew(original);
    await flush();
    expect(controller.state.recovered).toBe(true);
    controller.resumeDraft();
    await controller.reviewCurrent();
    expect(controller.state).toMatchObject({ draft: "retained across the switch", resolutionRetired: true, canSaveMerge: false });
    expect(controller.choose("merge")).toBe(false);
    held.resolve({ data: receipt("merge") });
    await flush();
    expect(controller.state.draft).toBe("retained across the switch");
    expect(f.request).toHaveBeenCalledOnce();
  });
  it.each([false, true])("confirmed closure rebinds only after the retired guest wire drains (already timed out: %s)", async timedOut => {
    vi.useFakeTimers(); const held = deferred();
    const guest = accountProjection({ guest: true });
    const f = identityFixture({ projection: guest, request: vi.fn(() => held.promise) });
    const { controller } = f, closed = { id: "a", revision: 3, state: "resolved" };
    const replacement = { ...pair(), original: member("Other.md", "account original") };
    await controller.mount("a"); const writing = controller.choose("both"); await flush();
    if (timedOut) { await vi.advanceTimersByTimeAsync(60_000); expect(await writing).toBe(false); }
    f.get.mockResolvedValueOnce({ data: closed }); await controller.refresh();
    expect(controller.state).toMatchObject({ status: "resolved", unknown: false, retainedFailure: false });
    f.get.mockResolvedValueOnce({ data: replacement });
    f.retire(); f.renew(accountProjection()); await flush();
    if (!timedOut) { await vi.advanceTimersByTimeAsync(60_000); expect(await writing).toBe(false); }
    expect(controller.select("a")).toBe(false);
    expect(controller.select(null)).toBe(false);
    expect(f.get).toHaveBeenCalledTimes(2); expect(f.request).toHaveBeenCalledTimes(1);
    expect(controller.state).toMatchObject({ status: "resolved", retainedFailure: false, resolutionRetired: false });
    held.resolve({ data: receipt("both") }); await flush();
    expect(f.get).toHaveBeenCalledTimes(3);
    expect(controller.state).toMatchObject({ status: "open", pair: replacement, canKeep: true, retainedFailure: false, resolutionRetired: false });
    expect(controller.hasUnsavedChanges()).toBe(false);
    f.get.mockResolvedValueOnce({ data: closed });
    f.renew(guest); await flush();
    expect(f.get).toHaveBeenCalledTimes(4);
    expect(controller.state).toMatchObject({ status: "resolved", retainedFailure: false, resolutionRetired: false });
    expect(f.inbox.resolved).not.toHaveBeenCalled(); expect(f.navigate).not.toHaveBeenCalled();
    controller.dispose(); expect(vi.getTimerCount()).toBe(0);
  });
  it("retains a retired merge draft even when a read confirmed closure", async () => {
    const held = deferred(), f = identityFixture({ request: vi.fn(() => held.promise) });
    const { controller } = f;
    await controller.mount("a");
    const writing = submitMerge(controller, "unacknowledged draft");
    const stored = storedMergeDrafts();
    f.get.mockResolvedValueOnce({ data: { id: "a", revision: 3, state: "resolved" } });
    await controller.refresh();
    f.renew({ ...accountProjection(), vaultId: "other_vault" });

    held.resolve({ data: receipt("merge") });
    expect(await writing).toBe(false);
    expect(controller.state).toMatchObject({ status: "resolved", draft: "unacknowledged draft",
      busy: false, unknown: false, retainedFailure: true, resolutionRetired: true });
    expect(controller.hasUnsavedChanges()).toBe(true);
    expect(storedMergeDrafts()).toEqual(stored);
    expect(f.get.mock.calls.map(([, request]) => request.params.vault)).toEqual(["fixture", "fixture"]);
    expect(f.request).toHaveBeenCalledOnce();
  });
  it("real identity wire retries exact captured bytes only after same-owner renewal", async () => {
    const auth = deferred(), authenticate = vi.fn(() => auth.promise);
    const request = vi.fn().mockRejectedValueOnce(refused()).mockResolvedValueOnce({ data: receipt("merge") });
    const f = identityFixture({ request, authenticate }); await f.controller.mount("a");
    const writing = submitMerge(f.controller); await flush();
    expect(f.state.live).toBeNull(); expect(f.controller.state.authenticationRequired).toBe(true);
    f.controller.contextChanged(); f.controller.select(null); f.controller.setDraft("cannot replace captured payload");
    f.renew(); auth.resolve(true); expect(await writing).toBe(true);
    expect(request).toHaveBeenCalledTimes(2); expect(authenticate).toHaveBeenCalledTimes(1);
    const [first, second] = request.mock.calls.map(([request]) => request);
    expect(first.data).toBe(second.data); expect(second.data.content).toBe("\uFEFFexact merge\r\n");
    expect(first.headers.Authorization).toBe("Bearer first-token"); expect(second.headers.Authorization).toBe("Bearer renewed-token");
    expect([f.get.mock.calls[0][1].params, first.params, second.params]).toEqual([
      { vault: "fixture" }, { vault: "fixture" }, { vault: "fixture" },
    ]);
    expect(f.controller.state.status).toBe("resolved"); expect(f.controller.hasUnsavedChanges()).toBe(false);
    expect(f.inbox.resolved).toHaveBeenCalledTimes(1); expect(f.navigate).toHaveBeenCalledTimes(1);
  });
  it.each(["cancel", "account", "vault", "closed", "dispose"])("%s during captured authentication never resends and finishes custody", async change => {
    vi.useFakeTimers(); const auth = deferred(), request = vi.fn().mockRejectedValue(refused());
    const f = identityFixture({ request, authenticate: () => auth.promise }); await f.controller.mount("a");
    const writing = submitMerge(f.controller, "retained"); await flush();
    if (change === "account") f.renew(accountProjection({ login: "bob" }));
    if (change === "vault") f.renew({ ...accountProjection(), vaultId: "other-vault" });
    if (change === "dispose") f.controller.dispose();
    if (change === "closed") {
      f.get.mockResolvedValue({ data: { id: "a", revision: 3, state: "resolved" } }); f.renew(); await f.controller.refresh();
    }
    auth.resolve(change !== "cancel"); expect(await writing).toBe(false); await flush();
    expect(request).toHaveBeenCalledTimes(1); expect(f.navigate).not.toHaveBeenCalled(); expect(f.inbox.resolved).not.toHaveBeenCalled();
    expect(f.controller.state.draft).toBe("retained"); f.controller.dispose(); expect(vi.getTimerCount()).toBe(0);
  });
  it("a captured refusal cannot reopen automatic authentication cancelled after admission", async () => {
    const held = deferred(); let presentation;
    const auth = createReauthentication({ changed: value => { presentation = value; } }), owner = Object.freeze({});
    const request = vi.fn(() => held.promise);
    const f = identityFixture({ request, authenticate: () => auth.request({ owner }), captureAuthentication: () => auth.captureAutomatic({ owner }) });
    await f.controller.mount("a"); const writing = submitMerge(f.controller); await flush();
    const explicit = auth.request({ owner }); await flush(); presentation.cancel(); expect(await explicit).toBe(false);
    held.reject(refused()); expect(await writing).toBe(false); await flush();
    expect(presentation).toBeNull(); expect(request).toHaveBeenCalledTimes(1); expect(f.controller.state.draft).toBe("\uFEFFexact merge\r\n");
  });
  it.each(["retire", "renew", "account", "dispose"])("a real admitted receipt drains after %s without old live effects", async change => {
    vi.useFakeTimers(); const held = deferred(), f = identityFixture({ request: vi.fn(() => held.promise) });
    await f.controller.mount("a"); const writing = submitMerge(f.controller); await flush(); f.retire();
    if (change === "renew") f.renew();
    if (change === "account") f.renew(accountProjection({ login: "bob" }));
    if (change === "dispose") f.controller.dispose();
    const before = [f.controller.state.busy, f.controller.state.retainedFailure, f.controller.state.draft];
    held.resolve({ data: receipt("merge") }); expect(await writing).toBe(false); await flush();
    expect(f.request).toHaveBeenCalledTimes(1); expect(f.navigate).not.toHaveBeenCalled(); expect(f.inbox.resolved).not.toHaveBeenCalled();
    if (change === "retire" || change === "renew") {
      expect(f.controller.state.status).toBe("resolved"); expect(f.controller.state.draft).toBe("");
    } else expect(f.controller.state.draft).toBe("\uFEFFexact merge\r\n");
    if (change === "dispose") {
      f.controller.setDraft("stale editor callback");
      expect([f.controller.state.busy, f.controller.state.retainedFailure, f.controller.state.draft]).toEqual(before);
    }
    f.controller.dispose(); expect(vi.getTimerCount()).toBe(0);
  });
  it.each(["bare", "prose", "partial", "timeout"])("%s cannot authenticate and replay an identity wire", async kind => {
    vi.useFakeTimers(); const held = deferred(), authenticate = vi.fn(async () => true);
    const request = vi.fn(() => held.promise), f = identityFixture({ request, authenticate }); await f.controller.mount("a");
    const writing = submitMerge(f.controller); await flush();
    if (kind === "timeout") await vi.advanceTimersByTimeAsync(60_000);
    held.reject(kind === "timeout" ? refused() : { response: { status: 401,
      data: kind === "partial" ? { code: "operation_partial" } : kind === "prose" ? { detail: "Invalid authentication credentials" } : {} } });
    expect(await writing).toBe(false); await flush();
    expect(f.controller.state.unknown).toBe(true); expect(authenticate).not.toHaveBeenCalled(); expect(request).toHaveBeenCalledTimes(1);
    f.controller.dispose(); expect(vi.getTimerCount()).toBe(0);
  });
  it("captures both shown bases/revision, confirms filenames, and sends only one wire", async () => {
    const held = deferred(), f = fixture({ send: vi.fn(() => held.promise) }); await f.controller.mount("a");
    f.controller.choose("copy"); expect(f.send).not.toHaveBeenCalled();
    expect(f.controller.state.confirmation.message).toBe("Replace A.md with A.conflict.md, then delete A.conflict.md?");
    const choice = f.controller.state.confirmation.identity;
    f.controller.confirmResolution(choice); f.controller.confirmResolution(choice); await flush(); expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.send.mock.calls[0]).toEqual(["a", { action: "copy", revision: 2, base: { original: { kind: "version", version: "A.md" }, copy: { kind: "version", version: "A.conflict.md" } } }]);
    held.resolve(receipt("copy")); await flush(); expect(f.navigate).toHaveBeenCalledTimes(1);
  });
  it("invalidates an open confirmation before it can send", async () => {
    const f = fixture(); await f.controller.mount("a"); f.controller.choose("original"); const choice = f.controller.state.confirmation.identity;
    await f.handlers.get(TOPICS.VAULT_CHANGE)({ path: "A.md" }); f.controller.confirmResolution(choice);
    expect(f.send).not.toHaveBeenCalled();
  });
  it("a delayed file notification for the already-shown versions does not strand initial actions", async () => {
    const f = fixture(); await f.controller.mount("a"); await f.handlers.get(TOPICS.VAULT_CHANGE)({ path: "A.md" });
    expect(f.controller.state.reviewRequired).toBe(false); expect(f.controller.state.canKeep).toBe(true);
  });
  it("merges exact visible text at fixed bases and clears only its acknowledged draft", async () => {
    const f = fixture(); await f.controller.mount("a"); f.controller.editMerge(); expect(f.controller.state.draft).toBe(pair().original.content);
    f.controller.setDraft("\uFEFF# new heading\r\nexact\r\n"); f.controller.choose("merge");
    const choice = f.controller.state.confirmation.identity; await f.controller.confirmResolution(choice); await flush();
    expect(f.send.mock.calls[0][1].content).toBe("\uFEFF# new heading\r\nexact\r\n");
    expect(f.drafts.clearAcknowledged).toHaveBeenCalledWith(1); expect(f.controller.hasUnsavedChanges()).toBe(false);
  });
  it("hides competing choices in merge mode, read-only hides all mutations, binary hides merge", async () => {
    const context = reactive({ writable: true }); const f = fixture({ getContext: () => context }); await f.controller.mount("a");
    f.controller.editMerge(); f.controller.choose("both"); expect(f.send).not.toHaveBeenCalled(); expect(f.controller.state.canKeep).toBe(false);
    context.writable = false; expect(f.controller.state.canResolve).toBe(false); f.controller.choose("merge"); expect(f.send).not.toHaveBeenCalled();
    const b = fixture({ read: async () => ({ ...pair(), copy: { ...member("binary"), preview: "binary", content: undefined } }) }); await b.controller.mount("a");
    expect(b.controller.state.canMerge).toBe(false); expect(b.controller.state.canKeep).toBe(true);
  });
  it("retains stale draft, requires fresh review and a separate new choice", async () => {
    const send = vi.fn().mockRejectedValue({ response: { status: 409, data: { code: "conflict_stale" } } });
    const f = fixture({ send }); await f.controller.mount("a"); f.controller.editMerge(); f.controller.setDraft("mine"); f.controller.choose("merge");
    await f.controller.confirmResolution(f.controller.state.confirmation.identity); expect(f.controller.state.reviewRequired).toBe(true);
    f.controller.choose("merge"); expect(send).toHaveBeenCalledTimes(1); await f.controller.reviewCurrent();
    expect(f.controller.state.draft).toBe("mine"); expect(f.controller.state.canResolve).toBe(true); expect(send).toHaveBeenCalledTimes(1);
  });
  it("the review flag owns stale presentation, which retires with explicit review", async () => {
    const f = fixture({ send: async () => { throw { response: { status: 409, data: { code: "conflict_stale" } } }; } });
    await f.controller.mount("a"); f.controller.choose("original"); await f.controller.confirmResolution(f.controller.state.confirmation.identity);
    expect(f.controller.state.reviewRequired).toBe(true); expect(f.controller.state.message).toBe("");
    await f.controller.reviewCurrent(); expect(f.controller.state.reviewRequired).toBe(false); expect(f.controller.state.message).toBe("");
    expect(f.controller.state.canKeep).toBe(true);
  });
  it("closed-state presentation retires unknown instructions without acknowledging the local draft", async () => {
    const f = fixture({ send: async () => { throw Error("lost"); } }); await f.controller.mount("a"); f.controller.editMerge(); f.controller.setDraft("retained"); f.controller.choose("merge");
    await f.controller.confirmResolution(f.controller.state.confirmation.identity); expect(f.controller.state.message).toContain("outcome is unknown");
    f.read.mockResolvedValue({ id: "a", revision: 3, state: "resolved" }); await f.controller.reviewCurrent();
    expect(f.controller.state.resolvedElsewhere).toBe(true); expect(f.controller.state.message).not.toContain("outcome is unknown");
    expect(f.controller.state.message).toContain("retained until you discard"); expect(f.controller.state.draft).toBe("retained");
    expect(f.drafts.clearAcknowledged).not.toHaveBeenCalled();
  });
  it.each(["network", "partial", "bare401", "malformed"])("%s retains unknown authority after an open review and blocks discard/departure/resend", async kind => {
    const send = vi.fn(kind === "malformed" ? async () => ({ status: "settled" }) : async () => { throw kind === "partial" ? { response: { data: { code: "operation_partial" } } } : kind === "bare401" ? { response: { status: 401 } } : Error("network"); });
    const f = fixture({ send }); await f.controller.mount("a"); f.controller.editMerge(); f.controller.setDraft("retained"); f.controller.choose("merge");
    await f.controller.confirmResolution(f.controller.state.confirmation.identity); await f.controller.reviewCurrent();
    expect(f.controller.state.unknown).toBe(true); expect(await f.controller.settlePending()).toBe(false); expect(f.controller.discard()).toBe(false);
    f.controller.choose("merge"); expect(send).toHaveBeenCalledTimes(1); expect(f.controller.state.draft).toBe("retained");
  });
  it("closed read ends unknown authority but still asks explicit Discard/Cancel for unacknowledged draft", async () => {
    const f = fixture({ send: async () => { throw Error("lost"); } }); await f.controller.mount("a"); f.controller.editMerge(); f.controller.setDraft("retained"); f.controller.choose("merge");
    await f.controller.confirmResolution(f.controller.state.confirmation.identity);
    f.read.mockResolvedValue({ id: "a", revision: 3, state: "resolved" }); await f.controller.reviewCurrent();
    expect(f.controller.state.status).toBe("resolved"); expect(await f.controller.settlePending()).toBe(true); expect(f.controller.hasUnsavedChanges()).toBe(true);
    const departure = f.controller.gateNavigation(); await flush(); expect(f.controller.state.decision.canSave).toBe(false); f.controller.onDecision("cancel");
    expect(await departure).toBe(false); expect(f.controller.state.draft).toBe("retained"); expect(f.drafts.clear).not.toHaveBeenCalled();
    const next = f.controller.gateNavigation(); await flush(); f.controller.onDecision("discard"); expect(await next).toBe(true); expect(f.drafts.clear).toHaveBeenCalledTimes(1);
  });
  it("a resolved caption alone does not release unknown authority before current review settles", async () => {
    const held = deferred(), review = deferred(), f = fixture({ send: () => held.promise });
    await f.controller.mount("a"); f.controller.editMerge(); f.controller.setDraft("retained"); f.controller.choose("merge");
    const write = f.controller.confirmResolution(f.controller.state.confirmation.identity);
    f.read.mockResolvedValue({ id: "a", revision: 3, state: "resolved" }); await f.handlers.get(TOPICS.VAULT_CONFLICTS)();
    held.reject(Error("lost response")); await write;
    expect(f.controller.state.resolvedElsewhere).toBe(true); expect(f.controller.state.unknown).toBe(true);
    f.read.mockReturnValueOnce(review.promise); const reviewing = f.controller.reviewCurrent(); await flush();
    expect(await f.controller.gateNavigation()).toBe(false); expect(f.controller.state.decision).toBe(null);
    review.resolve({ id: "a", revision: 3, state: "resolved" }); await reviewing;
    const departure = f.controller.gateNavigation(); await flush(); expect(f.controller.state.decision.canSave).toBe(false);
    f.controller.onDecision("cancel"); expect(await departure).toBe(false); expect(f.controller.state.draft).toBe("retained");
  });
  it("observation timeout aborts departure; late success never revives it or logout", async () => {
    vi.useFakeTimers(); const held = deferred(), f = fixture({ send: () => held.promise }); await f.controller.mount("a"); f.controller.choose("both");
    const attempt = f.controller.gateNavigation(); await flush(); await vi.advanceTimersByTimeAsync(60_000);
    expect(await attempt).toBe(false); expect(f.controller.discard()).toBe(false); held.resolve(receipt("both")); await flush();
    expect(f.navigate).not.toHaveBeenCalled(); expect(await f.controller.settlePending()).toBe(true);
    expect(f.controller.state.resolvedElsewhere).toBe(false); expect(f.controller.state.message).toContain("Kept A.md.");
  });
  it("a timed-out still-pending wire may retire only after authoritative closure, retaining explicit draft discard", async () => {
    vi.useFakeTimers(); const held = deferred(), f = fixture({ send: () => held.promise }); await f.controller.mount("a"); f.controller.editMerge(); f.controller.setDraft("retained"); f.controller.choose("merge");
    f.controller.confirmResolution(f.controller.state.confirmation.identity); await flush(); await vi.advanceTimersByTimeAsync(60_000);
    f.read.mockResolvedValue({ id: "a", revision: 3, state: "resolved" }); await f.controller.reviewCurrent();
    expect(await f.controller.settlePending()).toBe(true); expect(f.controller.hasUnsavedChanges()).toBe(true); expect(f.controller.discard()).toBe(true);
    held.resolve(receipt("merge")); await flush(); expect(f.navigate).not.toHaveBeenCalled(); expect(f.drafts.clearAcknowledged).not.toHaveBeenCalled();
  });
  it("detaches a confirmed-closed wire when selecting another conflict", async () => {
    vi.useFakeTimers();
    const first = deferred(), second = deferred(), send = vi.fn()
      .mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const f = fixture({ send }), { controller } = f;
    await controller.mount("a");
    const firstWrite = controller.choose("both");
    f.read.mockResolvedValueOnce({ id: "a", revision: 3, state: "resolved" });
    await controller.refresh();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await firstWrite).toBe(false);
    expect(await controller.gateNavigation()).toBe(true);

    await controller.select("b");
    controller.editMerge();
    controller.setDraft("conflict B draft");
    expect(controller.state.canSaveMerge).toBe(true);
    controller.choose("merge");
    const secondWrite = controller.confirmResolution(controller.state.confirmation.identity);
    first.resolve(receipt("both"));
    await first.promise;
    expect(controller.state).toMatchObject({ id: "b", status: "open", merge: true, draft: "conflict B draft",
      busy: true, unknown: false, retainedFailure: false, resolutionRetired: false });
    expect(send.mock.calls.map(([id]) => id)).toEqual(["a", "b"]);
    expect(f.drafts.clearAcknowledged).not.toHaveBeenCalled();
    expect(f.navigate).not.toHaveBeenCalled();

    second.resolve({ ...receipt("merge"), id: "b" });
    expect(await secondWrite).toBe(true);
    expect(controller.state).toMatchObject({ id: "b", status: "resolved", draft: "", busy: false });
    expect(f.drafts.clearAcknowledged).toHaveBeenCalledExactlyOnceWith(1);
  });
  it("a closure invalidation before its own receipt cannot steal merge acknowledgement", async () => {
    const held = deferred(), f = fixture({ send: () => held.promise }); await f.controller.mount("a"); f.controller.editMerge(); f.controller.setDraft("mine"); f.controller.choose("merge");
    const completion = f.controller.confirmResolution(f.controller.state.confirmation.identity);
    f.read.mockResolvedValue({ id: "a", revision: 3, state: "resolved" }); await f.handlers.get(TOPICS.VAULT_CONFLICTS)();
    held.resolve(receipt("merge")); expect(await completion).toBe(true); await flush();
    expect(f.drafts.clearAcknowledged).toHaveBeenCalledWith(1); expect(f.controller.hasUnsavedChanges()).toBe(false);
  });
  it("a pre-resolution read cannot reopen an acknowledged record", async () => {
    const old = deferred(), held = deferred(), f = fixture({ send: () => held.promise }); await f.controller.mount("a");
    f.controller.choose("both"); f.read.mockReturnValueOnce(old.promise); f.handlers.get(TOPICS.VAULT_CONFLICTS)(); await flush();
    held.resolve(receipt("both")); await flush(); old.resolve(pair()); await flush();
    expect(f.controller.state.status).toBe("resolved"); expect(f.controller.state.canKeep).toBe(false);
  });
  it("only exact sent middleware authentication rejection retries the same captured request", async () => {
    const auth = deferred(), send = vi.fn().mockRejectedValueOnce({ response: { status: 401, data: { code: "credentials_refused", detail: "Invalid authentication credentials." } } }).mockResolvedValue(receipt("merge"));
    const f = fixture({ send, requestAuthentication: () => auth.promise }); await f.controller.mount("a"); f.controller.editMerge(); f.controller.setDraft("captured"); f.controller.choose("merge");
    const attempt = f.controller.confirmResolution(f.controller.state.confirmation.identity); await flush();
    expect(f.controller.state.message).toContain("Sign in"); expect(f.controller.discard()).toBe(false); auth.resolve(true); await attempt; await flush();
    expect(send).toHaveBeenCalledTimes(2); expect(send.mock.calls[0][1]).toBe(send.mock.calls[1][1]); expect(f.controller.hasUnsavedChanges()).toBe(false);
  });
  it("cancelled sign-in retains text and requires review before another explicit choice", async () => {
    const send = vi.fn().mockRejectedValue({ response: { status: 401, data: { code: "credentials_refused", detail: "Invalid authentication credentials." } } });
    const f = fixture({ send, requestAuthentication: async () => false }); await f.controller.mount("a"); f.controller.editMerge(); f.controller.setDraft("retained"); f.controller.choose("merge");
    expect(await f.controller.confirmResolution(f.controller.state.confirmation.identity)).toBe(false); await flush();
    expect(f.controller.state.reviewRequired).toBe(true); expect(f.controller.state.draft).toBe("retained"); expect(f.controller.state.unknown).toBe(false);
    expect(await f.controller.settlePending()).toBe(true); expect(send).toHaveBeenCalledTimes(1);
  });
  it("a read 401 recovers the unsent read without a resolution or draft acknowledgement", async () => {
    const auth = deferred(), read = vi.fn().mockRejectedValueOnce({ response: { status: 401 } }).mockResolvedValue(pair());
    const f = fixture({ read, requestAuthentication: () => auth.promise }); await f.controller.mount("a");
    expect(f.controller.state.status).toBe("error"); expect(f.send).not.toHaveBeenCalled(); auth.resolve(true); await flush();
    expect(f.controller.state.status).toBe("open"); expect(read).toHaveBeenCalledTimes(2); expect(f.drafts.clearAcknowledged).not.toHaveBeenCalled();
  });
  it("waiting for sign-in is known-unsent, and an expired departure never revives after recovery", async () => {
    vi.useFakeTimers(); const auth = deferred(), send = vi.fn().mockRejectedValueOnce({ response: { status: 401, data: { code: "credentials_refused", detail: "Invalid authentication credentials." } } }).mockResolvedValue(receipt("both"));
    const f = fixture({ send, requestAuthentication: () => auth.promise }); await f.controller.mount("a"); f.controller.choose("both"); await flush();
    const departure = f.controller.gateNavigation(); await flush(); await vi.advanceTimersByTimeAsync(60_000);
    expect(await departure).toBe(false); expect(f.controller.state.unknown).toBe(false); auth.resolve(true); await flush();
    expect(send).toHaveBeenCalledTimes(2); expect(f.navigate).not.toHaveBeenCalled(); expect(await f.controller.settlePending()).toBe(true);
  });
  it("a browser draft-clear error cannot replay an already acknowledged merge", async () => {
    const f = fixture(); f.drafts.clearAcknowledged.mockImplementation(() => { throw Error("storage blocked"); });
    await f.controller.mount("a"); f.controller.editMerge(); f.controller.setDraft("retained"); f.controller.choose("merge");
    expect(await f.controller.confirmResolution(f.controller.state.confirmation.identity)).toBe(false);
    expect(f.controller.state.status).toBe("resolved"); expect(f.controller.state.unknown).toBe(false); expect(f.controller.state.draft).toBe("retained");
    expect(await f.controller.settlePending()).toBe(true); expect(f.navigate).not.toHaveBeenCalled();
  });
  it("recovered draft needs Resume then a fresh explicit review and owns session decisions", async () => {
    const f = fixture(); f.drafts.load.mockReturnValue({ content: "saved browser draft", revision: 1, base: { original: {}, copy: {} } }); await f.controller.mount("a");
    expect(f.controller.state.recovered).toBe(true); expect(f.controller.state.canResolve).toBe(false); f.controller.resumeDraft();
    expect(f.controller.state.draft).toBe("saved browser draft"); expect(f.controller.state.reviewRequired).toBe(true);
    await f.controller.reviewCurrent(); expect(f.controller.state.canResolve).toBe(true); expect(f.participant().hasUnsavedChanges()).toBe(true);
    const decision = f.participant().requestDecision("logout"); f.controller.onDecision("cancel"); expect(await decision).toBe("cancel");
    const cancel = f.controller.cancelMerge(); await flush(); f.controller.onDecision("cancel"); expect(await cancel).toBe(false); expect(f.controller.state.draft).toBe("saved browser draft");
  });
  it.each(["logout", "access"])("%s uses the real participant coordinator for Cancel, Save and Discard", async reason => {
    const f = fixture({ registerParticipant: registerSessionParticipant }); await f.controller.mount("a"); f.controller.editMerge(); f.controller.setDraft("mine");
    let attempt = resolveParticipants(reason); await flush(); f.controller.onDecision("cancel"); expect(await attempt).toBe("cancel"); expect(f.controller.state.draft).toBe("mine");
    attempt = resolveParticipants(reason); await flush(); f.controller.onDecision("save"); expect(await attempt).toBe("proceed");
    expect(f.send.mock.calls[0][1].content).toBe("mine"); expect(f.navigate).not.toHaveBeenCalled();
    f.controller.dispose();
    const other = fixture({ registerParticipant: registerSessionParticipant }); await other.controller.mount("b"); other.controller.editMerge(); other.controller.setDraft("discard only local");
    attempt = resolveParticipants(reason); await flush(); other.controller.onDecision("discard"); expect(await attempt).toBe("proceed"); expect(other.send).not.toHaveBeenCalled();
  });
  it("known guard failure aborts the waiting departure, then permits an explicit local discard", async () => {
    const held = deferred(), f = fixture({ send: () => held.promise }); await f.controller.mount("a"); f.controller.editMerge(); f.controller.setDraft("mine"); f.controller.choose("merge");
    f.controller.confirmResolution(f.controller.state.confirmation.identity); const departure = f.controller.gateNavigation();
    held.reject({ response: { data: { code: "plugin_cancelled", detail: "guard said no" } } }); await flush();
    expect(await departure).toBe(false); expect(f.controller.state.message).toBe("guard said no"); expect(f.controller.state.unknown).toBe(false);
    const next = f.controller.gateNavigation(); await flush(); expect(f.controller.state.decision.canSave).toBe(false); f.controller.onDecision("discard");
    expect(await next).toBe(true); expect(f.drafts.clear).toHaveBeenCalledTimes(1);
  });
  it("file links and dirty selection use the same decision without touching files", async () => {
    const openFile = vi.fn(), event = { preventDefault: vi.fn() }, f = fixture({ openFile }); await f.controller.mount("a"); f.controller.editMerge(); f.controller.setDraft("mine");
    expect(f.controller.select("b")).toBe(false); expect(f.controller.state.id).toBe("a");
    let link = f.controller.followFile(event, "/file"); await flush(); f.controller.onDecision("cancel"); await link;
    expect(event.preventDefault).toHaveBeenCalledTimes(1); expect(openFile).not.toHaveBeenCalled(); expect(f.controller.state.draft).toBe("mine");
    link = f.controller.followFile(event, "/file"); await flush(); f.controller.onDecision("discard"); await link; expect(openFile).toHaveBeenCalledWith("/file"); expect(f.send).not.toHaveBeenCalled();
  });
  it("unchanged seeded merge can close immediately; dirty Cancel merge cannot discard without explicit choice", async () => {
    const f = fixture(); await f.controller.mount("a"); f.controller.editMerge(); expect(await f.controller.cancelMerge()).toBe(true);
    expect(f.controller.state.decision).toBeNull(); f.controller.editMerge(); f.controller.setDraft("changed");
    const cancel = f.controller.cancelMerge(); await flush(); expect(f.controller.state.decision.canSave).toBe(false);
    f.controller.onDecision("discard"); expect(await cancel).toBe(true); expect(f.controller.state.merge).toBe(false); expect(f.send).not.toHaveBeenCalled();
  });
  it("a late acknowledgement never clears newer text retained after timeout", async () => {
    vi.useFakeTimers(); const held = deferred(), f = fixture({ send: () => held.promise }); await f.controller.mount("a"); f.controller.editMerge(); f.controller.setDraft("A"); f.controller.choose("merge");
    f.controller.confirmResolution(f.controller.state.confirmation.identity); await vi.advanceTimersByTimeAsync(60_000); f.controller.setDraft("B");
    held.resolve(receipt("merge")); await flush(); expect(f.controller.state.draft).toBe("B"); expect(f.drafts.clearAcknowledged).not.toHaveBeenCalled(); expect(f.controller.hasUnsavedChanges()).toBe(true);
  });
});
