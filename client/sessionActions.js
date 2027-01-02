// SPDX-License-Identifier: LGPL-3.0-only

/** Guarded session handoff coordinator. The Note view (or any dirty
 * participant) registers its own unsaved-state/save/discard callbacks
 * using its existing logic; the coordinator requests permission but never
 * reads editor internals. Logout and the optional access wizard resolve
 * every participant BEFORE credentials clear or access changes. */

const participants = new Map();
let handoff = null;
const cancelled = Object.freeze({ outcome: "cancel", saved: false, discarded: false });

export function registerSessionParticipant(id, callbacks) {
  participants.get(id)?.abandon();
  let resolveAbandoned;
  const entry = {
    callbacks, active: true,
    abandoned: new Promise(resolve => { resolveAbandoned = resolve; }),
    abandon() {
      if (!entry.active) return;
      entry.active = false;
      resolveAbandoned("cancel");
    },
  };
  participants.set(id, entry);
  return () => {
    entry.abandon();
    if (participants.get(id) === entry) participants.delete(id);
  };
}

/** Resolve one participant: "save" | "discard" | "cancel" — the
 * participant's own UI decides (its confirmation modal); cancel aborts
 * the whole handoff and preserves credentials and work. */
async function collectAndResolve(action, admitted, departing) {
  const decisions = [];
  const current = (id, entry) => entry.active && participants.get(id) === entry;
  for (const [id, entry] of admitted) {
    if (!current(id, entry)) return "cancel";
    const { callbacks } = entry;
    if (callbacks.settlePending) {
      const settled = await Promise.race([callbacks.settlePending(action), entry.abandoned.then(() => false)]);
      if (!current(id, entry) || settled !== true) return "cancel";
    }
    if (typeof callbacks.hasUnsavedChanges === "function" &&
      !callbacks.hasUnsavedChanges()) {
      continue;
    }
    const decision = await Promise.race([callbacks.requestDecision(action), entry.abandoned]);
    if (!current(id, entry) || !["save", "discard"].includes(decision)) return "cancel";
    decisions.push({ id, entry, decision });
  }
  // Permission collection never mutates a buffer. Finish every Save before
  // applying any explicit Discard, so a later rejection cannot erase work.
  for (const { id, entry, decision } of decisions) {
    if (!current(id, entry)) return "cancel";
    if (decision === "save") {
      if (typeof entry.callbacks.save !== "function" || await Promise.race([entry.callbacks.save(), entry.abandoned.then(() => false)]) !== true) return "cancel";
      if (!current(id, entry)) return "cancel";
    }
  }
  for (const { id, entry, decision } of decisions) {
    if (!current(id, entry)) return "cancel";
    if (decision === "discard" && await entry.callbacks.discard?.({ departing }) === false) return "cancel";
  }
  for (const [id, entry] of admitted) {
    if (!current(id, entry)) return "cancel";
    if (entry.callbacks.settlePending && await Promise.race([entry.callbacks.settlePending(action), entry.abandoned.then(() => false)]) !== true) return "cancel";
    if (entry.callbacks.settlePending && entry.callbacks.hasUnsavedChanges?.()) return "cancel";
  }
  return Object.freeze({ outcome: "proceed", saved: decisions.some(({ decision }) => decision === "save"),
    discarded: decisions.some(({ decision }) => decision === "discard") });
}

/** `departing`: another page opens next. It can still be refused, so a
 * discard drops the work but leaves what is open to that page's arrival. */
function resolveHandoff(action, { onlyNote = false, departing = false } = {}) {
  const previous = handoff;
  if (previous && (onlyNote || !previous.onlyNote)) return previous;
  const entry = { onlyNote };
  // An all-participant request owns the next turn, and captures its cohort
  // only after the current note-only decisions and effects have finished.
  function collect() {
    const admitted = [...participants.entries()].filter(([id]) => !onlyNote || id === "note");
    return Promise.resolve().then(() => collectAndResolve(action, admitted, departing));
  }
  const work = previous ? previous.settled.then(collect) : collect();
  const settled = work
    .then(result => result === "cancel" ? cancelled : result, () => cancelled)
    .finally(() => { if (handoff === entry) handoff = null; });
  entry.settled = settled;
  entry.decision = settled.then(result => result.outcome);
  return handoff = entry;
}

export const resolveParticipants = action => resolveHandoff(action).decision;
export const resolveParticipantSettlement = action => resolveHandoff(action).settled;

export function noteRouteHasWork(to) {
  return participants.get("note")?.callbacks.needsRouteSettlement?.(to) === true;
}

export async function settleRouteDeparture(crossVault) {
  // Never borrow the result of a different departure (logout, settings,
  // or a superseded pop). The originating attempt keeps custody of its work.
  if (handoff) return false;
  return await resolveHandoff(crossVault ? "switching vaults" : "leaving this note", { onlyNote: !crossVault, departing: true }).decision === "proceed";
}

/** True when any participant reports unsaved work. */
export function hasUnsavedWork() {
  for (const { callbacks } of participants.values()) {
    if (typeof callbacks.hasUnsavedChanges === "function" &&
      callbacks.hasUnsavedChanges()) {
      return true;
    }
  }
  return false;
}

/** Flush each owner's existing draft persistence without attempting a save,
 * changing credentials, asking for departure, or abandoning the editor. */
export function retainUnsavedWork() {
  for (const { callbacks } of participants.values()) {
    if (callbacks.hasUnsavedChanges?.()) callbacks.retainForAuthentication?.();
  }
}
