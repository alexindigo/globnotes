// SPDX-License-Identifier: LGPL-3.0-only
import { createUuid } from "../shared/uuid.ts";
import { isVaultName, vaultUrls } from "../shared/vault_urls.ts";
import { settleRouteDeparture } from "./sessionActions.js";

const everybodyElseOptions = Object.freeze([
  Object.freeze({ value: "none", label: "None" }),
  Object.freeze({ value: "view", label: "View" }),
  Object.freeze({ value: "edit", label: "Edit" }),
]);
const everybodyElseChoices = Object.freeze(everybodyElseOptions.map(({ value }) => value));
const unavailableReasons = ["storage_unavailable", "open_failed", "activation_failed", "services_not_active"];
const blank = Object.freeze({ name: "", everybodyElse: "none", phase: "form", issue: null, adoption: null, receipt: null });

const blockedMessages = new Map([
  ["import_required", ["Folder needs an import", "This folder contains vault data from an earlier version. It needs to be imported before you can use it here. No files were changed."]],
  ["reconciliation_required", ["Folder needs attention", "This folder's vault data needs attention before it can be adopted."]],
  ["not_a_directory", ["Folder needs attention", "The server can't use the existing item as a vault folder."]],
  ["conflict", ["Vault creation status", "The server couldn't use this name for the vault."]],
  ["adoption_conflict", ["Vault creation status", "The folder is no longer available for this adoption request."]],
]);
const connectionLost = "The connection was lost before we could confirm whether the vault was created.";
const uncertainMessages = new Map([
  ["outcome_unknown", connectionLost],
  ["status_unavailable", "The server couldn't confirm the vault creation status. Check again to see whether it was created."],
  ["status_not_found", "The server couldn't find the request yet. That doesn't confirm whether the vault was created."],
  ["operation_pending", "The vault creation request is still pending."],
]);
const unavailableMessages = new Map([
  ["storage_unavailable", "The server can't access the vault's storage."],
  ["open_failed", "The server couldn't open the vault."],
  ["activation_failed", "The server couldn't start the vault's services."],
  ["services_not_active", "The vault's services aren't running."],
]);
const pendingMessages = new Map([
  ["create", "Creating vault..."],
  ["adopt", "Adopting folder..."],
  ["status", "Checking status..."],
  ["open", "Opening vault..."],
]);

export function vaultNameRules(name) {
  if (name === "") return { startsLowercase: "idle", allowedChars: "idle" };
  return {
    startsLowercase: /^[a-z]/.test(name) ? "ok" : "broken",
    allowedChars: /^[a-z0-9_]+$/.test(name) ? "ok" : "broken",
  };
}

function everybodyElseLabel(value) {
  return everybodyElseOptions.find(option => option.value === value)?.label;
}

export function vaultCreationPresentation(state) {
  const { phase, name, adoption, receipt, issue, busy, canLeave } = state;
  const rules = vaultNameRules(name);
  const presentation = {
    title: "Create a vault",
    locked: Boolean(busy) || !canLeave,
    everybodyElseOptions,
    everybodyElseLabel: everybodyElseLabel(state.everybodyElse),
    everybodyElseHelp: "Visitors and accounts without their own access setting.",
    adminNote: "You'll be an Admin of this vault.",
    rules,
    ruleLines: [
      { text: "Start with a lowercase letter.", status: rules.startsLowercase },
      { text: "Use only lowercase letters, digits, and underscores.", status: rules.allowedChars },
    ],
    nameInvalid: name !== "" && !state.nameValid,
    pending: pendingMessages.get(busy),
    returnToNameOnClose: phase === "adoption",
    isRefusal: false,
    messages: [],
  };

  if (phase === "created") {
    return { ...presentation, title: "Vault created", opening: `Opening ${name}...` };
  }
  if (busy) {
    return { ...presentation, showSummary: true };
  }
  switch (phase) {
    case "form":
      return { ...presentation, showForm: true,
        formError: issue === "request_refused" ? "The server refused the request. Check the vault details and try again." : null };
    case "adoption":
      return { ...presentation, title: "Adopt an existing folder", messages: [
        `A folder named ${adoption.name} already exists on the server.`,
        "Adopting uses that folder as your vault. Its files and compatible vault settings stay in place. You'll be an Admin.",
        `Existing access settings stay in place. If there aren't any, Everybody else starts at ${everybodyElseLabel(adoption.everybodyElse)}.`,
      ], chooseAnotherName: state.canChooseAnotherName, adopt: state.canAdopt };
    case "uncertain": {
      const blocked = blockedMessages.get(issue);
      if (blocked && canLeave) {
        const [title, message] = blocked;
        return { ...presentation, title, messages: [message], chooseAnotherName: state.canChooseAnotherName, isRefusal: true };
      }
      return { ...presentation, title: "Vault creation status",
        messages: [uncertainMessages.get(issue) ?? connectionLost],
        afterSummary: state.canRetry ? "Retrying won't create a second vault." : null,
        showSummary: true, review: state.canReview, retry: state.canRetry, inspectAgain: state.canInspectAgain };
    }
    case "created_unavailable":
      return { ...presentation, title: "Vault created", done: true, messages: [
        `${name} isn't available yet. ${unavailableMessages.get(receipt?.reason) ?? unavailableMessages.get("services_not_active")}`,
        "Ask the person running this server to check its storage.",
      ] };
    case "created_navigation_failed":
      return { ...presentation, title: "Vault created", done: true, openCreated: state.canOpenCreated,
        messages: [`${name} is ready, but this tab couldn't open it.`] };
    case "opened":
      return { ...presentation, title: "Vault created", done: true, messages: [`${name} is open.`] };
    default:
      return presentation;
  }
}

function conflictIssue(detail, action) {
  switch (detail) {
    case "Vault requires explicit v2 import.": return "import_required";
    case "Vault state requires reconciliation before adoption.": return "reconciliation_required";
    case "Vault destination is not an ordinary directory.": return "not_a_directory";
    default: return action === "adopt" ? "adoption_conflict" : "conflict";
  }
}

function readReceipt(body, payload, prefix) {
  const { operationId, status, layoutRevision, effects, vaultId, canonicalUrl, reason } = body ?? {};
  if (operationId !== payload.operationId || !Number.isSafeInteger(layoutRevision) || layoutRevision < 0 ||
      typeof effects?.directory !== "boolean" || typeof effects.acl !== "boolean") return null;
  const committed = status === "available" || status === "registered_unavailable";
  if ((!committed && status !== "pending") || effects.registered !== committed || effects.available !== (status === "available")) return null;
  const observed = Object.freeze({ directory: effects.directory, acl: effects.acl, registered: effects.registered, available: effects.available });
  const receipt = { operationId, status, layoutRevision, effects: observed };
  if (!committed) return Object.freeze(receipt);

  const { name } = payload;
  // The registration is a fact even if a destination is missing or unusable.
  const named = vaultUrls(prefix, { mode: "named", revision: layoutRevision }, name).note();
  const root = name === "globnotes" ? vaultUrls(prefix, { mode: "root", revision: layoutRevision }, name).note() : null;
  return Object.freeze({
    ...receipt,
    vaultId: typeof vaultId === "string" && vaultId ? vaultId : null,
    canonicalUrl: typeof canonicalUrl === "string" && (canonicalUrl === named || canonicalUrl === root) ? canonicalUrl : null,
    reason: status !== "registered_unavailable" ? null : (unavailableReasons.includes(reason) ? reason : "services_not_active"),
  });
}

/** One prepared form per credential lifetime. Composition supplies the instance
 * api.js port and the existing vault/router owners. captureRoute returns the
 * full prefixed href and a witness for that accepted route. navigate must honor
 * current at guarded commit and return true only for the requested vault ID.
 * If force is true, re-admit even an identical href without adding an entry.
 * The form's own departure check is separate from its pre-create settlement of
 * the note/settings participants (it must not wait for itself).
 */
export function createVaultCreationState({ postVault, vaults, captureCredential, captureRoute, navigate, prefix = "",
  newOperationId = createUuid, resolveDeparture = () => settleRouteDeparture(true) }) {
  const credential = captureCredential();
  const listeners = new Set();
  let view = blank, disposed = false, task = null, sequence = 0;
  let createPayload = null, exact = null, confirmation = null, transportUncertain = false, adoptionRefused = false;
  const live = () => !disposed && credential();
  const allowed = () => live() && vaults.snapshot().canCreateVault === true;

  function snapshot() {
    const current = live(), state = current ? view : blank;
    const canCreateVault = current && vaults.snapshot().canCreateVault === true, idle = !task;
    const editable = canCreateVault && idle && state.phase === "form";
    const canReview = canCreateVault && idle && state.phase === "uncertain";
    const confirmedBlocked = state.phase === "uncertain" && !transportUncertain && blockedMessages.has(state.issue);
    const canChooseAnotherName = canCreateVault && idle && (state.phase === "adoption" || confirmedBlocked);
    const canOpenCreated = canCreateVault && idle && state.phase === "created_navigation_failed" &&
      Boolean(state.receipt?.vaultId && state.receipt?.canonicalUrl);
    return Object.freeze({ ...state, operationId: current ? createPayload?.operationId ?? null : null,
      everybodyElseChoices, canCreateVault, nameValid: isVaultName(state.name), editable,
      canSubmit: editable && isVaultName(state.name), canAdopt: canCreateVault && idle && state.phase === "adoption",
      canChooseAnotherName, canOpenCreated, canReview, canRetry: canReview && transportUncertain && exact !== null && !adoptionRefused,
      canInspectAgain: canReview && adoptionRefused && state.issue === "status_not_found",
      busy: current ? task?.action ?? null : null, canLeave: !current || idle && (state.phase !== "uncertain" || confirmedBlocked) });
  }

  function publish() {
    if (!live()) return;
    for (const listener of listeners) {
      if (!live()) break;
      listener(snapshot());
    }
  }

  function update(fields) {
    view = { ...view, ...fields };
    publish();
  }

  function setField(key, value) {
    if (!snapshot().editable || view[key] === value) return false;
    createPayload = null;
    update({ [key]: value, issue: null, receipt: null });
    return true;
  }

  function dismissAdoption(ticket) {
    if (!live() || task || !ticket || ticket !== view.adoption) return false;
    confirmation = exact = null;
    update({ phase: "form", adoption: null, issue: null });
    return true;
  }

  function chooseAnotherName(ticket) {
    const state = snapshot();
    if (state.phase === "adoption") return dismissAdoption(ticket);
    if (!state.canChooseAnotherName) return false;
    confirmation = exact = createPayload = null;
    adoptionRefused = false;
    update({ phase: "form", adoption: null, issue: null, receipt: null });
    return true;
  }

  function run(action, work) {
    const id = ++sequence;
    const current = () => live() && id === sequence;
    const pending = Promise.resolve().then(() => current() && work(current)).finally(() => {
      task = null;
      publish();
    });
    task = { action, pending };
    publish();
    return pending;
  }

  async function followReceipt(receipt, name, origin, current) {
    const failed = issue => {
      if (current()) update({ phase: receipt.effects.available ? "created_navigation_failed" : "created_unavailable", issue });
      return false;
    };
    // Separate receipt from navigation before attempting any follow-up.
    update({ phase: receipt.effects.available ? "created" : "created_unavailable", receipt, issue: null, adoption: null });
    if (!current() || !origin.current()) return failed("route_changed");
    try {
      if (!await vaults.refresh() || !current() || !(vaults.snapshot().layout?.revision >= receipt.layoutRevision)) {
        return failed("refresh_failed");
      }
    } catch { return failed("refresh_failed"); }

    let route = origin;
    try {
      if (!current() || !route.current()) return failed("route_changed");
      const oldId = vaults.snapshot().selected?.id;
      const canonical = oldId && vaults.canonical();
      if (oldId && !canonical) return failed("retained_route_unavailable");
      if (canonical && canonical !== route.href) {
        const canReplace = () => current() && route.current() && vaults.locate(canonical).target?.id === oldId;
        if (!canReplace() || !await navigate(canonical, { replace: true, vaultId: oldId, current: canReplace }) || !current()) {
          return failed("retained_route_failed");
        }
        route = captureRoute();
        if (route.href !== canonical || vaults.snapshot().selected?.id !== oldId) return failed("route_changed");
      }
      if (!receipt.effects.available) return true;
      const canOpen = () => {
        if (!current() || !route.current() || !receipt.vaultId || !receipt.canonicalUrl) return false;
        const target = vaults.locate(receipt.canonicalUrl);
        return target.kind === "home" && target.target.id === receipt.vaultId && target.target.name === name;
      };
      // The empty picker and a first sole globnotes vault share the same href.
      // Re-run guards on that entry; URL equality is not target acceptance.
      const sameEntry = route.href === receipt.canonicalUrl;
      if (!canOpen() || !await navigate(receipt.canonicalUrl, { replace: sameEntry, force: sameEntry, vaultId: receipt.vaultId, current: canOpen }) ||
          !current() || captureRoute().href !== receipt.canonicalUrl || vaults.snapshot().selected?.id !== receipt.vaultId) {
        return failed("navigation_failed");
      }
      update({ phase: "opened" });
      return true;
    } catch { return failed("navigation_failed"); }
  }

  async function receive(payload, origin, current) {
    let body;
    try {
      body = await postVault(payload);
    } catch (error) {
      if (!current()) return false;
      const { status, data } = error?.response ?? {};
      if (status === 409 && data?.status === "adoption_required") body = data;
      else {
        const review = payload.action === "status";
        if (review && status === 404) {
          // A missing receipt after a lost reply is not proof the write failed.
          // Only a known refusal with no earlier uncertain send can reopen the form.
          if (!transportUncertain) {
            exact = confirmation = null;
            update({ phase: "form", adoption: null, receipt: null });
          } else update({ issue: "status_not_found" });
        } else if (!review && status === 409) {
          confirmation = null;
          const issue = conflictIssue(data?.detail, payload.action);
          adoptionRefused = issue === "adoption_conflict";
          update({ phase: "uncertain", adoption: null, issue });
        } else if (!review && !transportUncertain && [400, 422, 429].includes(status)) {
          exact = confirmation = null;
          update({ phase: "form", adoption: null, issue: "request_refused" });
        } else {
          if (!review) transportUncertain = true;
          update({ phase: "uncertain", adoption: null, issue: review ? "status_unavailable" : "outcome_unknown" });
        }
        return false;
      }
    }
    if (!current()) return false;
    const { operationId, name, everybodyElse } = createPayload;
    if (payload.action !== "status" && body?.operationId === operationId && body.status === "adoption_required" &&
        body.name === name && typeof body.confirmation === "string" && body.confirmation) {
      confirmation = body.confirmation;
      exact = null;
      transportUncertain = false;
      update({ phase: "adoption", issue: null, receipt: null, adoption: Object.freeze({ operationId, name, everybodyElse }) });
      return true;
    }
    const receipt = readReceipt(body, createPayload, prefix);
    if (!receipt || !receipt.effects.registered) {
      transportUncertain = true;
      if (receipt) adoptionRefused = false;
      update({ phase: "uncertain", adoption: null, receipt, issue: receipt ? "operation_pending" : "outcome_unknown" });
      return false;
    }
    confirmation = exact = null;
    return await followReceipt(receipt, name, origin, current);
  }

  function mutate(payload) {
    return run(payload.action, async current => {
      // A Save may legitimately rename the outgoing note. Capture its route
      // after settlement, while checking the original vault lineage survived.
      const originVault = vaults.currentScope();
      if (!allowed() || await resolveDeparture() !== true || !current() || !allowed() ||
          (originVault ? !originVault.current() : vaults.currentScope())) return false;
      const origin = captureRoute();
      if (!origin.current()) return false;
      adoptionRefused = false;
      exact = payload;
      return await receive(payload, origin, current);
    });
  }

  return Object.freeze({ snapshot,
    subscribe(listener) { if (!live()) return () => {}; listeners.add(listener); listener(snapshot()); return () => listeners.delete(listener); },
    setName: value => typeof value === "string" && setField("name", value),
    setEverybodyElse: value => everybodyElseChoices.includes(value) && setField("everybodyElse", value),
    submit() {
      if (!snapshot().canSubmit) return false;
      createPayload ??= Object.freeze({ action: "create", operationId: newOperationId(), name: view.name, everybodyElse: view.everybodyElse });
      return mutate(createPayload);
    },
    adopt(ticket) {
      if (!snapshot().canAdopt || ticket !== view.adoption) return false;
      return mutate(Object.freeze({ ...createPayload, action: "adopt", confirmation }));
    },
    chooseAnotherName,
    cancel: dismissAdoption,
    review() {
      if (!snapshot().canReview) return false;
      const origin = captureRoute();
      const payload = Object.freeze({ action: "status", operationId: createPayload.operationId });
      return run(payload.action, current => allowed() && receive(payload, origin, current));
    },
    retry() { return snapshot().canRetry ? mutate(exact) : false; },
    // After explicit refusal of adopt and a missing journal receipt, the user
    // can start with the original create intent again. Never mint a new ID or
    // imply this is read-only if the destination has since become empty.
    inspectAgain() { return snapshot().canInspectAgain ? mutate(createPayload) : false; },
    openCreated() {
      if (!snapshot().canOpenCreated) return false;
      return run("open", current => allowed() && followReceipt(view.receipt, view.name, captureRoute(), current));
    },
    hasWork: () => !snapshot().canLeave,
    async settle() { await task?.pending; return snapshot().canLeave; },
    dispose() {
      disposed = true; sequence++; listeners.clear();
      view = blank; createPayload = exact = confirmation = null;
      return task?.pending;
    },
  });
}
