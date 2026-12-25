// SPDX-License-Identifier: LGPL-3.0-only
import { computed, ref, shallowRef } from "vue";

/** Leaving Settings, one of its pages or a vault. Every controller answers with
 * an outcome that carries its reason; `leave` is the only place that reads it,
 * so a refusal cannot go unseen. */
export const PROCEED = Object.freeze({ status: "proceed" });
/** The user chose to keep editing. */
export const KEPT = Object.freeze({ status: "kept" });

/** unconfirmed: a write's result is unknown. busy: a write or check still runs
 * after the wait. failed: Save was chosen and did not work. changed: the
 * account, access or vault changed meanwhile. */
const REASONS = new Set(["unconfirmed", "busy", "failed", "changed"]);

/** `page` is what the notice names and can lead to. Details: `saved` (the write
 * is known to be saved, only its result was not read), `edits` ("kept" or
 * "lost", what a change of context did to the user's edits) and `note` (why
 * this page can't be left). */
export function blocked(reason, page, details = {}) {
  if (!REASONS.has(reason)) throw new TypeError(`Unknown departure reason: ${reason}`);
  return Object.freeze({ status: "blocked", reason, page, ...details });
}

export const departurePage = page => ({ id: page.id, label: page.plugin?.name ?? page.label });

function checkedOutcome(outcome) {
  if (outcome?.status === "proceed" || outcome?.status === "kept" ||
      outcome?.status === "blocked" && REASONS.has(outcome.reason)) return outcome;
  throw new TypeError("A departure step must return an outcome");
}
export const canLeave = outcome => checkedOutcome(outcome).status === "proceed";

/** Run the steps in order until one does not proceed. */
export async function runDeparture(steps, reason) {
  for (const step of steps) {
    const outcome = checkedOutcome(await step.resolve(reason));
    if (outcome.status !== "proceed") return { outcome, check: step.check, leaveUnconfirmed: step.leaveUnconfirmed };
  }
  return { outcome: PROCEED };
}

const TITLES = {
  "closing Settings": "Settings can't close yet",
  "changing pages": "This page can't be left yet",
  "creating a vault": "A vault can't be created yet",
  "switching vaults": "The vault can't be switched yet",
  reloading: "This page can't be reloaded yet",
  "collapsing plugin permissions": "These permissions can't be closed yet",
};
const ACTIONS = { check: "Check again", page: "Go to page" };
const LEAVE_MEANING = " If you close anyway, it may or may not have been saved, and that page will still offer to check.";
const EDITS = {
  kept: label => ` Your edits to ${label} are kept.`,
  lost: label => ` Your edits to ${label} could not be kept.`,
};

function noticeMessage({ reason, page, saved, edits, note }, elsewhere, canLeaveUnconfirmed) {
  const label = page?.label;
  if (reason === "changed") {
    return `Your account, access or vault changed in the meantime.${label && EDITS[edits]?.(label) || ""}`;
  }
  if (reason === "busy") return `Your change to ${label} is still being saved or checked.`;
  if (reason === "failed") {
    return `Your change to ${label} was not saved. ${elsewhere ? `Go to ${label} to see why.` : "See the message on this page."}`;
  }
  return saved ? `Your change to ${label} was saved, but the result could not be read yet.`
    : `It is not known whether your change to ${label} was saved.${canLeaveUnconfirmed ? LEAVE_MEANING : note ? ` ${note}` : ""}`;
}

/** What the notice says and offers for one blocked outcome. */
export function departureNotice(outcome, reason, currentPageId, canLeaveUnconfirmed = false) {
  const elsewhere = !!outcome.page && outcome.page.id !== currentPageId;
  const action = ["unconfirmed", "busy"].includes(outcome.reason) ? "check"
    : outcome.reason === "failed" && elsewhere ? "page" : null;
  return { title: TITLES[reason] ?? "This can't be left yet", message: noticeMessage(outcome, elsewhere, canLeaveUnconfirmed),
    action, actionLabel: ACTIONS[action] ?? "",
    leaveLabel: canLeaveUnconfirmed ? "Close anyway" : "" };
}

/** Owns the notice about the latest blocked departure. */
export function createSettingsDepartures({ currentPageId, showPage }) {
  const shown = shallowRef(null), checking = ref(false);
  const dismiss = () => { shown.value = null; };

  /** `current` guards the context the user acted in, `commit` runs in the same
   * turn as that check, `relevant` is false when the goal was met elsewhere. */
  async function leave(departure, wanted = () => true) {
    const { reason, steps, current = () => true, commit = () => {}, relevant = () => true } = departure;
    let { outcome, check, leaveUnconfirmed } = await runDeparture(steps(), reason);
    if (!wanted()) return false;
    if (canLeave(outcome) && !current()) outcome = blocked("changed");
    if (canLeave(outcome)) { dismiss(); commit(); return true; }
    shown.value = outcome.status === "blocked" && relevant() ? { departure, outcome, check, leaveUnconfirmed: outcome.reason === "unconfirmed" ? leaveUnconfirmed : undefined } : null;
    return false;
  }
  /** Run the named page's own check, then leave as the user asked. */
  async function checkAgain() {
    const own = shown.value, wanted = () => shown.value === own;
    if (!own || checking.value) return false;
    checking.value = true;
    try {
      if (own.outcome.reason === "unconfirmed") await own.check?.(own.outcome.page);
      return wanted() && await leave(own.departure, wanted);
    } finally { checking.value = false; }
  }
  /** Leave as the user asked, with the named page's write still unconfirmed. */
  async function leaveAnyway() {
    const own = shown.value;
    // A check may still send the write again, so it finishes first.
    if (!own?.leaveUnconfirmed || checking.value) return false;
    own.leaveUnconfirmed(own.outcome.page);
    dismiss();
    return await leave(own.departure);
  }
  function goToPage() {
    const page = shown.value?.outcome.page;
    dismiss();
    return page ? showPage(page) : false;
  }
  const notice = computed(() => {
    if (!shown.value) return null;
    const { outcome, departure, leaveUnconfirmed } = shown.value;
    const view = departureNotice(outcome, departure.reason, currentPageId(), !!leaveUnconfirmed);
    return checking.value ? { ...view, checking: true, actionLabel: "Checking..." } : { ...view, checking: false };
  });
  const act = () => notice.value?.action === "page" ? goToPage() : checkAgain();
  return { notice, leave, stay: dismiss, act, leaveAnyway };
}
