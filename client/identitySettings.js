// SPDX-License-Identifier: LGPL-3.0-only
import { shallowRef, watch } from "vue";
import { createAccountSettingsState } from "./accountSettingsState.js";
import { accessPage, createIdentityAccessSettingsState } from "./identityAccessSettingsState.js";
import { blocked, KEPT, PROCEED, SETTLE } from "./settingsDeparture.js";
import { resolveParticipantSettlement } from "./sessionActions.js";
import { getToastOptions } from "./helpers.js";
import { createOwnershipScope } from "../shared/ownership.js";

// Authority revisions may change as a result of this very form's write. Its
// retained identity is the account, credential and concrete target, not that
// revision. New writes still require the controller's live permission checks.
function retainedScope(session, account, vault) {
  const token = session.tokens.getStoredToken();
  const credentialCurrent = session.captureCredential?.() ?? (() => session.tokens.getStoredToken() === token);
  const key = account == null ? null : JSON.stringify([account, vault]);
  return () => account != null && session.key() != null && session.snapshot().accountId === account &&
    credentialCurrent() &&
    (vault == null || session.snapshot().vaultId == null || session.snapshot().vaultId === vault) ? key : null;
}

function accountAdapters({ session, navigate, toast, account = {} }) {
  return { ...account, token: () => session.isDisposed?.() ? null : session.tokens.getStoredToken(),
    captureCredential: session.captureCredential,
    clearToken: () => session.tokens.clearStoredToken(), retire: session.invalidate,
    logout: session.logout, consumeProof: session.consumeLoginProof,
    beginHandoff: session.beginCredentialHandoff,
    signedOut: async value => {
      toast.add(getToastOptions(value.message, "Sign in", "info"));
      await navigate({ name: "login" });
    } };
}

/** Instance Account is independent of vault access, including at None. */
export function createIdentityAccountPage(options) {
  const { session } = options;
  return createAccountSettingsState({ ...accountAdapters(options),
    sessionKey: retainedScope(session, session.snapshot().accountId, null) });
}

function parseAuthorityRevision(revision) {
  const match = typeof revision === "string" && /^(0|[1-9]\d*):(0|[1-9]\d*)$/.exec(revision);
  return match ? { aclRevision: Number(match[1]), epoch: match[2] } : null;
}

const identityPages = Object.freeze({ account: Object.freeze({ id: "core:account", label: "Account" }), access: accessPage });

/** Prepared Settings composition. No production session or route is installed.
 * Excluding the submitter from a departure decision must not end its custody. */
export function createIdentitySettingsControllers({ session, config = session.snapshot, navigate,
  toast, confirmDeparture = async () => "cancel", resolve = resolveParticipantSettlement,
  account: accountIO, access: accessIO } = {}) {
  let excluded = null, disposed = false, closing = null, resolvingDeparture = false;
  const custody = createOwnershipScope();
  const ownerFields = [() => config().accountId, () => config().sessionGeneration ?? null,
    () => config().vaultId ?? null, () => session.tokens.getStoredToken()];
  const identity = () => ownerFields.map(read => read());
  const authorityRevision = () => config().authorityRevision ?? null;
  let activeIdentity = identity(), activeRevision = authorityRevision();
  const active = shallowRef();
  async function before(kind) {
    excluded = kind;
    try { return await resolve(kind === "account" ? "changing your credentials" : "changing your access"); }
    finally { excluded = null; }
  }
  function create() {
    const id = config().accountId, vault = config().vaultId;
    const token = session.tokens.getStoredToken();
    const currentCredential = session.captureCredential?.() ?? (() => session.tokens.getStoredToken() === token);
    const account = createAccountSettingsState({
      ...accountAdapters({ session, navigate, toast, account: accountIO }),
      sessionKey: retainedScope(session, id, null),
      resolve: () => before("account"),
    });
    custody.defer(async () => { (await account.dispose()).throwIfFailed(); });
    const access = createIdentityAccessSettingsState({ ...accessIO,
      token: () => session.isDisposed?.() ? null : session.tokens.getStoredToken(), sessionKey: retainedScope(session, id, vault),
      canManage: () => session.key() != null && config().accountId === id && config().vaultId === vault && config().capabilities?.canManageVault === true,
      captureSession: session.capture,
      currentAccount: () => ({ id, login: config().principal?.login }),
      currentEpoch: () => parseAuthorityRevision(authorityRevision())?.epoch ?? null,
      canNotifyCreation: () => id != null && config().accountId === id && config().vaultId === vault && currentCredential(),
      beforeCommit: async () => {
        const settlement = await before("access");
        return (settlement?.outcome ?? settlement) === "proceed";
      }, confirmDeparture,
      completed: () => { void session.refresh(); },
      notify: value => toast.add(getToastOptions(value.detail, value.summary, "success")),
    });
    custody.defer(async () => { const reports = await access.dispose(); const errors = reports.flatMap(report => report.errors); if (errors.length) throw new AggregateError(errors, "Access cleanup failed"); });
    return { account, access };
  }
  active.value = create();
  const retainedWork = () => ["account", "access"].filter(kind => active.value[kind].retainedWork());
  const work = () => retainedWork().filter(kind => kind !== excluded);
  function shouldReload({ state }) {
    // A demoted Access form drops its view but still needs to reload on regrant.
    return Boolean(state.view || state.loading || state.demoted);
  }
  // Publish the clean replacement before invoking old cleanup, which may reenter.
  // G5 owns late reads; P02 joins their cleanup at whole-composition disposal.
  function replace(reload) {
    const previous = active.value;
    const visible = ["account", "access"].filter(kind => shouldReload(previous[kind]));
    active.value = create();
    void previous.account.dispose(); void previous.access.dispose();
    if (reload) for (const kind of visible) void active.value[kind].load();
  }
  function synchronize(reload = true) {
    if (disposed || resolvingDeparture || session.key() == null || retainedWork().length) return;
    const nextIdentity = identity(), revision = authorityRevision();
    if (!nextIdentity.every((value, index) => value === activeIdentity[index])) {
      activeIdentity = nextIdentity;
      activeRevision = revision;
      replace(reload);
    } else if (revision !== activeRevision) {
      activeRevision = revision;
      const { access } = active.value;
      const next = parseAuthorityRevision(revision);
      // The Access read can observe the ACL update before the authority stream does.
      if (next && access.loadedEpoch === next.epoch &&
        access.state.view?.revision === next.aclRevision && !access.state.loading && !access.state.error) return;
      if (shouldReload(access)) void access.load();
    }
  }
  const stop = watch([...ownerFields, session.key, authorityRevision,
    () => retainedWork().length], () => synchronize(), { flush: "sync" });
  const departurePages = () => work().map(kind => ({ page: { label: kind === "account" ? "Your account" : "Access" },
    canSave: kind === "access" && active.value.access.state.canSave,
    uncertain: kind === "access" && (active.value.access.state.unknown || active.value.access.state.provisioningUnknown) }));
  /** A sent write no decision may go around: still running, or unknown. */
  function blocker() {
    for (const kind of work()) {
      const reason = active.value[kind].departureBlocker();
      if (reason) return kind === "access" ? active.value.access.stopped(reason) : blocked(reason, identityPages[kind]);
    }
    return null;
  }
  async function settle() {
    const group = active.value;
    for (const kind of work()) if (!await group[kind].settle()) return false;
    synchronize(); return true;
  }
  return Object.freeze({ blocker, sessionKey: session.key, captureSession: session.capture, captureCredential: session.captureCredential,
    get account() { return active.value.account; }, get access() { return active.value.access; },
    retainedWork, work, hasWork: () => work().length > 0, departurePages,
    settle,
    async resolveDeparture(reason, decision) {
      for (const kind of work()) await active.value[kind][kind === "account" ? "waitForWrite" : "settle"]();
      const group = active.value, kinds = work();
      if (!kinds.length) { synchronize(); return PROCEED; }
      const waiting = blocker();
      if (waiting) return waiting;
      if (decision === SETTLE) return await settle() ? PROCEED : blocker() ?? PROCEED;
      const pages = departurePages();
      const choice = decision ?? await confirmDeparture({ reason, pages, canSave: pages.every(page => page.canSave) });
      if (!["save", "discard"].includes(choice)) return KEPT;
      if (disposed || active.value !== group) return blocked("changed", identityPages[kinds[0]]);
      if (choice === "save") {
        if (kinds.includes("account")) return blocked("failed", identityPages.account);
        const saved = await group.access.resolveDeparture(reason, "save");
        synchronize(); return saved;
      }
      resolvingDeparture = true;
      try { for (const kind of kinds) if (!await group[kind].discard()) return blocker() ?? blocked("busy", identityPages[kind]); }
      finally { resolvingDeparture = false; }
      synchronize(false); return PROCEED;
    },
    /** The Access page's own check of whatever outcome is still unknown. */
    async check() {
      const { access } = active.value;
      return access.presentation.canCheckCreation ? await access.reviewCreation() : await access.review();
    },
    dispose() {
      if (closing) return closing;
      disposed = true; stop();
      closing = Promise.resolve().then(() => custody.releaseAll());
      custody.retire();
      // Fence every child before P02 joins any one original wire. The registered
      // cached disposals still own all-attempt cleanup and its error report.
      void active.value.account.dispose(); void active.value.access.dispose();
      return closing;
    },
  });
}
