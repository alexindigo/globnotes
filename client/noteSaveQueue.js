// SPDX-License-Identifier: LGPL-3.0-only
import { createSessionContext } from "./sessionContext.js";
// Pure per-edit-session FIFO. Transport and every application effect are injected.
export const NOTE_SAVE_OBSERVATION_MS = 60_000;

export function isCredentialsRefused(error) {
  return error?.response?.status === 401 && error.response.data?.code === "credentials_refused";
}

export function classifyNoteSaveFailure(error, phase) {
  if (phase === "sending" && error?.clientScopeRetired === true) return "known-unsent";
  if (phase === "preparing") return error?.cancelled ? "cancelled-unsent" : "known-unsent";
  const code = error?.response?.data?.code;
  if (["plugin_cancelled", "plugin_guard_failed", "operation_conflict", "write_failed", "credentials_refused", "operation_not_permitted", "setup_required", "mutation_authority_required"].includes(code)) return "known-no-write";
  return "unknown";
}

function immutable(value) {
  const clone = structuredClone(value);
  function freeze(item) {
    if (item && typeof item === "object") { Object.values(item).forEach(freeze); Object.freeze(item); }
    return item;
  }
  return freeze(clone);
}

export function createNoteSaveQueue(adapters) {
  const now = adapters.now ?? Date.now;
  const setTimer = adapters.setTimer ?? setTimeout;
  const clearTimer = adapters.clearTimer ?? clearTimeout;
  const sessionId = adapters.sessionId;
  const lifetime = createSessionContext();
  let serial = 0, failureSerial = 0;
  let status = "idle", active = null, failure = null, disposed = false, rebaseConflict = false;
  let acknowledged = adapters.initial ? immutable(adapters.initial) : null;
  let baseContent = adapters.baseContent ?? acknowledged?.content;
  let acknowledgedPathRevision = -1;
  const queued = [];
  const jobs = new Set();
  const waiters = new Set();
  let pumping = false;

  function state() {
    const describe = job => job && Object.freeze({ submissionId: job.snapshot.submissionId, snapshot: job.snapshot, phase: job.phase, outcome: job.outcome, inFlight: job.inFlight });
    return Object.freeze({ sessionId, status, disposed, rebaseConflict, active: describe(active), queued: Object.freeze(queued.map(describe)), jobs: Object.freeze([...jobs].map(describe)), acknowledged, acknowledgedPathRevision, failure: failure && Object.freeze({ ...failure }),
      unresolved: !!active || queued.length > 0 || !!failure || rebaseConflict,
      inFlight: !!active?.inFlight,
      canDiscard: !active?.inFlight && (!failure || failure.certainty !== "unknown"),
    });
  }
  function observationResult() {
    if (disposed) return { status: "disposed", safe: false };
    if (status === "paused") return { status: "paused", certainty: failure?.certainty, safe: false, canDiscard: state().canDiscard };
    if (rebaseConflict && !active) return { status: "blocked", safe: false, canDiscard: state().canDiscard };
    if (!active && !queued.length && status === "idle") return { status: "settled", safe: true };
    return null;
  }
  function notify() {
    if (disposed) return;
    adapters.changed?.(state());
    const result = observationResult();
    if (result) for (const waiter of [...waiters]) waiter.finish(result);
  }
  function finishReceipt(job, result) {
    if (job.receiptSettled) return;
    job.receiptSettled = true;
    job.resolve(Object.freeze(result));
  }
  function pause(job, error, certainty, phase, committedResult) {
    status = "paused";
    failureSerial++;
    // Preparation has not dispatched a write, regardless of the 401's body.
    // Once sent, only the inspected middleware rejection proves safe retry.
    const authenticationRequired = !job.timedOut &&
      (phase === "preparing" && error?.response?.status === 401 || phase === "sending" && isCredentialsRefused(error));
    failure = { submissionId: job.snapshot.submissionId, certainty, phase, message: error?.message ?? String(error), serial: failureSerial, authenticationRequired };
    job.outcome = Object.freeze(committedResult
      ? { status: "acknowledged", result: committedResult, late: job.timedOut }
      : { status: "failed", certainty, phase });
    if (!authenticationRequired) finishReceipt(job, job.outcome);
    notify();
    adapters.failed?.(error, job.snapshot, failure);
  }
  async function observe(job, phase, operation) {
    let timer;
    timer = setTimer(() => {
      if (!job.current()) return;
      job.timedOut = true;
      pause(job, new Error("Save observation deadline exceeded; work is retained."), phase === "sending" ? "unknown" : "known-unsent", phase);
    }, adapters.observationMs ?? NOTE_SAVE_OBSERVATION_MS);
    job.observationTimer = timer;
    try { return await operation(); }
    finally { clearTimer(timer); job.observationTimer = null; }
  }
  function validAck(result) {
    if (result?.committed === true) return immutable(result);
    if (!result || typeof result.path !== "string" || !result.path || typeof result.content !== "string") throw new Error("Malformed Save acknowledgement; write outcome is unknown.");
    return immutable(result);
  }
  function blockRebase() {
    if (rebaseConflict) return;
    rebaseConflict = true;
    if (!active) status = "idle";
    notify();
    adapters.failed?.(Object.assign(new Error("Rename changed the saved text while newer edits or queued saves exist. Autosave is stopped; your text and queued saves are retained. Review the attachment references, then press Save explicitly to write your text as-is, or choose Discard to keep the renamed saved text."), { code: "rename_rebase_conflict" }));
  }
  function admittedPath(snapshot) {
    return acknowledged && snapshot.pathRevision <= acknowledgedPathRevision
      ? acknowledged.path : snapshot.requestedPath;
  }
  async function release(job) {
    try { await adapters.releaseSend?.(job.snapshot); }
    catch (error) {
      // Cleanup is not another outcome of the write. A failed diagnostic
      // must not replace either the receipt or the FIFO's own state.
      if (!job.current()) return;
      try { (adapters.cleanupFailed ?? console.error)(error, job.snapshot); }
      catch (reportingError) { console.error(reportingError); }
    }
  }
  async function pump() {
    if (pumping || disposed || status === "paused" || rebaseConflict) return;
    pumping = true;
    const currentPump = lifetime.capture();
    let drainedJob = null;
    try {
      while (!disposed && status !== "paused" && !rebaseConflict && queued.length) {
        const job = queued.shift(); active = job; job.current = currentPump.bind(() => active);
        const snapshot = job.snapshot;
        const context = Object.freeze({ acknowledged, baseContent, sourcePath: acknowledged?.path ?? null,
          targetPath: acknowledged && snapshot.intent === "save" ? acknowledged.path : admittedPath(snapshot),
          isPreparationCurrent: () => job.current() && !job.timedOut && job.phase === "preparing" && status === "preparing" });
        job.phase = "preparing"; status = "preparing"; notify();
        let prepared;
        try {
          prepared = await observe(job, "preparing", () => adapters.prepare?.(snapshot, context) ?? { fileRefs: "none" });
        } catch (error) {
          if (context.isPreparationCurrent()) pause(job, error, classifyNoteSaveFailure(error, "preparing"), "preparing");
          break;
        }
        if (!context.isPreparationCurrent()) break;
        job.phase = "sending"; job.inFlight = true; status = "sending"; notify();
        let result;
        try {
          result = validAck(await observe(job, "sending", () => adapters.send(snapshot, context, prepared)));
        } catch (error) {
          await release(job);
          job.inFlight = false;
          if (job.current()) pause(job, error, classifyNoteSaveFailure(error, "sending"), "sending");
          break;
        }
        job.inFlight = false;
        if (!job.current()) { await release(job); break; }
        if (result.committed === true) {
          await release(job);
          if (!job.current()) break;
          // The effect succeeded but the current base cannot be disclosed.
          // Preserve the draft and block all queued saves until read-back.
          pause(job, new Error("Save committed, but the saved note is no longer available to this session. Read it again before editing."), "known-committed", "receipt", result);
          break;
        }
        // Known server success is recorded before applying fallible UI effects.
        acknowledged = result;
        baseContent = result.content;
        acknowledgedPathRevision = snapshot.pathRevision;
        const holdQueued = result.saveResult?.status !== "conflict" && context.sourcePath && context.sourcePath !== result.path && snapshot.content !== result.content && queued.length > 0;
        job.phase = "acknowledging";
        const acknowledgement = job.acknowledgement = new AbortController();
        const late = job.timedOut;
        let integration, integrationFailure;
        try { integration = await adapters.acknowledge?.(snapshot, result, { ...context, late, signal: acknowledgement.signal }); }
        catch (error) { integrationFailure = { error }; }
        finally { await release(job); }
        if (!job.current()) break;
        if (integrationFailure) { pause(job, integrationFailure.error, "known-committed", "acknowledging", result); break; }
        baseContent = integration?.baseContent ?? result.content;
        if (holdQueued || integration?.rebaseConflict) blockRebase();
        if (!job.current()) break;
        job.phase = "acknowledged";
        job.outcome = Object.freeze({ status: "acknowledged", result, late });
        finishReceipt(job, job.outcome);
        if (late) {
          // Never resume B or a transition aborted by the observation deadline.
          if (!queued.length && adapters.canResolveLate?.(snapshot, result) === true) {
            active = null; failure = null; status = "idle";
            jobs.delete(job);
          } else {
            failure = { ...failure, certainty: "known-committed" };
            status = "paused";
          }
          notify(); break;
        }
        active = null; drainedJob = job;
        if (rebaseConflict) { status = "idle"; notify(); }
        if (queued.length || rebaseConflict) { jobs.delete(job); drainedJob = null; }
      }
      if (currentPump() && status !== "paused" && !active && !queued.length) { status = "idle"; notify(); }
    } finally {
      if (currentPump()) pumping = false;
      if (currentPump() && status === "idle" && drainedJob) {
        Promise.resolve().then(async () => {
          if (currentPump() && status === "idle") return adapters.drained?.(drainedJob.snapshot, state());
        }).then(() => {
          jobs.delete(drainedJob);
          if (currentPump()) notify();
        })
          .catch(error => { if (currentPump()) pause(drainedJob, error, "known-committed", "integration"); });
      }
    }
  }
  return {
    submit(values) {
      if (disposed) throw new Error("Save owner disposed");
      const snapshot = immutable({ ...values, sessionId, ...(adapters.vaultId === undefined ? {} : { vaultId: adapters.vaultId }), submissionId: ++serial });
      if (typeof snapshot.content !== "string" || typeof snapshot.requestedPath !== "string" || !Number.isSafeInteger(snapshot.pathRevision)) throw new Error("Invalid Save snapshot");
      let resolve;
      const completion = new Promise(yes => { resolve = yes; });
      const job = { snapshot, resolve, phase: "queued", outcome: null, inFlight: false };
      jobs.add(job); queued.push(job);
      const receipt = Object.freeze({ sessionId, submissionId: snapshot.submissionId, completion, held: status === "paused" || rebaseConflict });
      notify(); pump();
      return receipt;
    },
    state,
    baseContent: () => baseContent,
    captureDeparture() {
      // Admission follows workflow changes, not publication of a new view
      // (e.g. removing a successfully drained job from the receipt roster).
      return lifetime.capture().bind(() => serial, () => status, () => active, () => failure,
        () => acknowledged, () => baseContent, () => rebaseConflict);
    },
    admittedPath,
    /** Only an unsent preparation or inspected pre-write auth rejection can release this barrier.
     * The failed snapshot, FIFO position and acknowledged base are unchanged.
     * A network/timeout/partial/integration failure never acquires this right. */
    resumeAfterAuthentication(serial) {
      if (disposed || status !== "paused" || !failure?.authenticationRequired || failure.serial !== serial ||
          !active || active.inFlight || active.timedOut || rebaseConflict) return false;
      const job = active;
      active = null; failure = null; job.outcome = null; job.phase = "queued";
      queued.unshift(job); status = "idle"; notify(); pump();
      return true;
    },
    adopt(note) {
      if (state().unresolved || disposed) return false;
      acknowledged = immutable(note); baseContent = note.content;
      notify(); return true;
    },
    // Explicit Save is the user's decision to keep conflicting text as-is. It
    // releases only this reconciliation barrier, never a failed/uncertain write.
    acceptRebaseConflict() {
      if (!rebaseConflict || status === "paused") return;
      rebaseConflict = false;
      notify(); pump();
    },
    awaitSettled({ deadline = now() + NOTE_SAVE_OBSERVATION_MS } = {}) {
      const immediate = observationResult();
      if (immediate) return Promise.resolve(immediate);
      return new Promise(resolve => {
        const waiter = { finish(result) { clearTimer(timer); waiters.delete(waiter); resolve(result); } };
        const timer = setTimer(() => waiter.finish({ status: "timeout", safe: false }), Math.max(0, deadline - now()));
        waiters.add(waiter);
      });
    },
    // Explicit, disclosed Discard is a separate permission, never disposal.
    discard() {
      if (disposed || !state().canDiscard) return false;
      lifetime.advanceProjection();
      for (const job of [active, ...queued].filter(Boolean)) { job.acknowledgement?.abort(); clearTimer(job.observationTimer); finishReceipt(job, { status: "discarded", safe: true }); }
      pumping = false;
      baseContent = acknowledged?.content;
      active = null; queued.length = 0; jobs.clear(); failure = null; rebaseConflict = false; status = "idle"; notify();
      return true;
    },
    dispose() {
      if (disposed) return;
      disposed = true; lifetime.dispose();
      for (const job of jobs) { job.acknowledgement?.abort(); clearTimer(job.observationTimer); finishReceipt(job, { status: "disposed", safe: false }); }
      for (const waiter of [...waiters]) waiter.finish({ status: "disposed", safe: false });
    },
  };
}
