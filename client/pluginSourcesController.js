// SPDX-License-Identifier: LGPL-3.0-only
import { shallowRef, watch } from "vue";
import { postPluginAccept, postPluginBrowse, postPluginInstall, postPluginReview } from "./api.js";
import { presentOf, reviewRequest, startingTicks } from "./pluginReviewText.js";
import { createSourceLists } from "./pluginSourceLists.js";
import { alreadyOff, alreadyUses, CHECK_AGAIN, checkedText, failureText, NEWER_DAMAGED, NOT_REACHED, outcomeOf, replyText } from "./pluginSourceText.js";
import { blocked, PROCEED } from "./settingsDeparture.js";

const pluginsPage = Object.freeze({ id: "core:plugins", label: "Plugins" });
const IDLE = Object.freeze({ name: "idle" });

const idle = () => IDLE;
const inReview = ({ target, asked }, { note = null, ended = false } = {}) => ({ name: "review", target, asked, note, ended });
const ticked = (ticks, key) => ticks.includes(key) ? ticks.filter(one => one !== key) : [...ticks, key];

/** Every step and what can happen in it. Anything else changes nothing.
 * `asked` is the review on screen with its ticks; `opening` has one only while
 * that review is read again. */
const TRANSITIONS = {
  idle: {
    pressed: (_step, { target }) => ({ name: "opening", target, asked: null }),
  },
  opening: {
    pressed: (step, { target }) => step.asked ? step : { name: "opening", target, asked: null },
    reviewed: ({ target }, { asked, note, ended }) => inReview({ target, asked }, { note, ended }),
    closed: idle,
    cancelled: step => step.asked ? IDLE : step,
    dropped: idle,
  },
  review: {
    ticked: (step, { key }) => step.ended ? step : { ...step, asked: { ...step.asked, ticks: ticked(step.asked.ticks, key) } },
    sent: (step, { request }) => step.ended ? step : { name: "sending", target: step.target, asked: step.asked, request },
    cancelled: idle,
    dropped: idle,
  },
  sending: {
    outdated: ({ target, asked }) => ({ name: "opening", target, asked }),
    refused: (step, { note, ended }) => inReview(step, { note, ended }),
    closed: idle,
    lost: ({ target, asked, request }) => ({ name: "unknown", target, asked, request, left: false, checking: false, waiting: false }),
  },
  unknown: {
    closed: idle,
    checking: (step, { on }) => ({ ...step, checking: on, waiting: false }),
    waiting: (step, { on }) => ({ ...step, waiting: on }),
    left: step => ({ ...step, left: true }),
    opened: step => ({ ...step, left: false }),
  },
};
/** The step after `event`, or the same object if it can't happen now. */
export function nextStep(step, event) {
  const next = TRANSITIONS[step.name][event.type]?.(step, event) ?? step;
  return Object.keys({ ...step, ...next }).every(key => Object.is(step[key], next[key])) ? step : Object.freeze(next);
}

const isScopes = value => Array.isArray(value?.network) && Array.isArray(value?.imports);
/** A reply that can't be read is no answer. */
const isReply = (route, reply) => typeof reply?.accepted === "boolean" && (!reply.accepted || isScopes(reply.allowed)) &&
  (route === "accept" || typeof reply.version === "string" && typeof reply.fingerprint === "string");

/** Only the Admin's list names versions. A reader's answers nothing about them. */
const namesVersions = catalog => Array.isArray(catalog?.notAccepted);
const LATE = Object.freeze({ status: "late" });

/** Everything an Admin does with plugin versions in one vault. It is in exactly
 * one step at a time. What is installed, used and on is only in the plugin list,
 * which is read again after every write and after a lost connection. */
export function createPluginSourcesController({ readReview = (version, options) => postPluginReview(version, options),
  browse = (source, options) => postPluginBrowse(source, options), install = request => postPluginInstall(request), accept = request => postPluginAccept(request),
  getCatalog, getSession, writable, captureOwner, acknowledge, refreshCatalog, clock = globalThis, timeout = 5000, replyTimeout = 180_000 }) {
  const step = shallowRef(IDLE), notice = shallowRef(null);
  // `checked` is "running" or "done" after Check for updates, until Settings closes.
  const browsing = shallowRef(false), checked = shallowRef("none");
  let latestCheck = null;
  let reading = null, sending = null, checking = null, disposed = false;

  function go(type, details) {
    const next = nextStep(step.value, { type, ...details });
    if (disposed || next === step.value) return false;
    step.value = next;
    return true;
  }
  /** The step ends. `result` is said at the plugin's row. */
  function close(result) {
    const { target, asked } = step.value;
    if (!go("closed") || !result) return;
    say(target, result, asked);
  }
  function say({ id, name, browsing }, { text, tone, inBrowse, provisional }, asked) {
    notice.value = Object.freeze({ id, name, browsing, text, tone, inBrowse, asked: provisional ? asked : null });
  }
  /** `promise` or `late`, after at most `ms`. The promise itself goes on. */
  async function within(promise, ms, late) {
    let timer;
    try { return await Promise.race([promise, new Promise(resolve => { timer = clock.setTimeout(() => resolve(late), ms); })]); }
    finally { clock.clearTimeout(timer); }
  }
  const refresh = () => within(Promise.resolve().then(() => refreshCatalog()).catch(() => null), timeout, LATE);
  const pluginOf = (id, catalog = getCatalog()) => catalog?.plugins.find(plugin => plugin.id === id);

  const lists = createSourceLists({ browse, getCatalog, getSession, refresh });

  // --- Reading what sources offer ------------------------------------------

  const canRead = () => !disposed && writable() && getSession() != null;
  const readAll = () => Promise.all((getCatalog()?.sources ?? []).filter(({ usable }) => usable).map(({ id }) => lists.read(id)));
  /** Between Plugins and Browse: a review must not open on the other page. */
  function dropOpening() { if (step.value.name === "opening" && !step.value.asked) drop(); }
  async function openBrowse() {
    if (!canRead()) return;
    dropOpening();
    browsing.value = true; checked.value = "none";
    await readAll();
  }
  async function checkForUpdates() {
    if (!canRead() || checked.value === "running") return;
    const own = latestCheck = {};
    checked.value = "running";
    await readAll();
    // Leaving ends it, and only the newest one says that it is done.
    if (latestCheck === own && checked.value === "running") checked.value = "done";
  }
  async function retrySource(source) { if (canRead()) await lists.read(source); }
  function stopReading() {
    lists.stop();
    if (checked.value === "running") checked.value = "none";
  }
  function closeBrowse() {
    if (!browsing.value) return;
    dropOpening();
    browsing.value = false; stopReading();
    if (notice.value?.inBrowse) notice.value = null;
  }
  /** The list a review came from is out of date. Its text is already there. */
  async function readListAgain(source) {
    const said = notice.value, state = await lists.read(source);
    if (state?.name === "failed" && said && notice.value === said) say(said, { text: state.text, tone: "alert" });
  }

  // --- Reading a review ----------------------------------------------------

  function cancelReading() { reading?.abort(); reading = null; }
  /** One read at a time. `current` is false once another step took its place. */
  function beginReading() {
    cancelReading();
    const own = reading = new AbortController(), session = getSession();
    return { signal: own.signal, current: () => !disposed && reading === own && session === getSession() };
  }
  /** `outdated`: the review the server refused, and why. */
  async function readVersion(read, target, outdated) {
    const version = target.fingerprint ? { id: target.id, fingerprint: target.fingerprint } : { source: target.source, commit: target.commit, id: target.id };
    try {
      const review = await readReview(version, { signal: read.signal });
      if (!read.current()) return;
      reading = null;
      if (review.fingerprint !== null && review.fingerprint === review.accepted && review.enabled) return close(alreadyUses(review.version));
      const asked = { review, present: getCatalog() ? presentOf(pluginOf(review.id)) : target.present, ticks: startingTicks(review) };
      // The same review of a download would only be refused again.
      const stuck = outdated && review.fingerprint === null && review.expected === outdated.review.expected;
      go("reviewed", { asked, ended: !!stuck, note: stuck ? { text: NEWER_DAMAGED, tone: "alert" } : outdated ? { text: `${outdated.text} ${CHECK_AGAIN}`, tone: "alert" } : null });
    } catch (error) {
      if (!read.current()) return;
      reading = null;
      const { code, data, signIn } = outcomeOf(error);
      const source = data?.source ?? target.source ?? pluginOf(target.id)?.source?.id;
      const { text, then } = code ? failureText({ ...data, source }) : { text: NOT_REACHED };
      close(signIn ? null : { text, tone: "alert" });
      if (then === "list") void readListAgain(source);
    }
  }
  /** Turn on, Review update or Install was pressed. `target` has the plugin's ID
   * and name, and the version: its fingerprint, or its source and commit. */
  function openReview(target) {
    if (disposed || !writable() || getSession() == null || step.value.name === "opening" && step.value.target.id === target.id) return Promise.resolve();
    const own = Object.freeze({ ...target, present: presentOf(pluginOf(target.id)) });
    if (!go("pressed", { target: own })) return Promise.resolve();
    notice.value = null;
    return readVersion(beginReading(), own);
  }
  /** The server refused a review that is out of date: read it again. */
  async function readAgain({ target, asked: { review } }, text, stored) {
    const read = beginReading(), outdated = { review, text }, { id, version } = review;
    if (review.fingerprint !== null) return readVersion(read, { ...target, fingerprint: review.fingerprint }, outdated);
    await refresh();
    if (!read.current()) return;
    const catalog = getCatalog(), plugin = pluginOf(id, catalog), source = plugin?.source;
    if (source?.version === version && source.code === "ready") { reading = null; return close(plugin.enabled ? alreadyUses(version) : alreadyOff(version)); }
    const fingerprint = stored ?? [source?.review, catalog?.notAccepted?.find(one => one.id === id)].find(one => one?.version === version)?.fingerprint;
    return readVersion(read, fingerprint ? { ...target, fingerprint } : { ...target, fingerprint: undefined, source: review.source, commit: review.commit }, outdated);
  }

  /** What was asked, for a text on the page that is on screen now. */
  const onThisPage = asked => ({ ...asked, browsing: browsing.value });

  // --- Writing -------------------------------------------------------------

  const owns = request => ["sending", "unknown"].includes(step.value.name) && step.value.request === request;

  /** The server answered that something was written, or that nothing changed. */
  async function written(work, reply) {
    // A page that was hidden has a new owner, and its next list is newer anyway.
    if (reply.policy && work.owner?.current()) acknowledge(reply.policy, work.owner);
    await refresh();
    if (!owns(work.request)) return;
    const result = replyText(onThisPage(work.asked), reply);
    if (!result.again || !go("outdated")) return close(result);
    return readAgain(work, result.again, reply.fingerprint);
  }
  function refusedWrite(work, { code, data, signIn }) {
    if (!owns(work.request)) return;
    if (signIn) return close(null);
    const { text, then } = code ? failureText({ ...data, source: data.source ?? work.asked.review.source }) : { text: NOT_REACHED, then: "stay" };
    if (then === "again" && go("outdated")) return readAgain(work, text);
    if (then === "list" || !go("refused", { note: { text, tone: "alert" }, ended: then === "end" })) close({ text, tone: "alert" });
    if (then === "list") void readListAgain(data.source ?? work.asked.review.source);
  }
  /** An answer counts only in the account, vault and session that asked. */
  function answered(work, { reply, error }) {
    if (disposed) return;
    if (work.session === getSession()) {
      if (isReply(work.route, reply)) return written(work, reply);
      const outcome = error && outcomeOf(error);
      if (outcome?.known) return refusedWrite(work, outcome);
    }
    if (owns(work.request) && go("lost")) void check();
  }
  /** The main button of the review. */
  function confirm() {
    const { target, asked } = step.value, request = Symbol("plugin version");
    if (!writable() || !go("sent", { request })) return Promise.resolve();
    const { route, body } = reviewRequest(asked.review, asked.ticks);
    const work = { target, asked, request, route, session: getSession(), owner: captureOwner() };
    const answer = Promise.resolve().then(() => (route === "install" ? install : accept)(body)).then(reply => ({ reply }), error => ({ error }));
    const run = (async () => {
      const first = await within(answer, replyTimeout, null);
      if (first) return await answered(work, first);
      answer.then(late => answered(work, late));
      if (go("lost")) void check();
    })().finally(() => { if (sending === run) sending = null; });
    return sending = run;
  }

  // --- After a lost connection ---------------------------------------------

  const answerFrom = catalog => close(checkedText(onThisPage(step.value.asked), catalog));
  async function readState() {
    const { request } = step.value;
    go("checking", { on: true });
    const session = getSession(), receipt = await refresh();
    if (disposed || !owns(request)) return;
    go("checking", { on: false });
    if (session !== getSession()) return;
    if (receipt?.status === "accepted") { if (namesVersions(receipt.catalog)) answerFrom(receipt.catalog); }
    // A hidden page reads nothing, and a slow server still reads: the next list answers.
    else if (receipt === LATE || !getCatalog()) go("waiting", { on: true });
  }
  /** Check current status. */
  function check() {
    if (disposed || step.value.name !== "unknown" || getSession() == null) return Promise.resolve();
    return checking ??= readState().finally(() => { checking = null; });
  }
  const stopCatalog = watch(getCatalog, catalog => {
    if (!namesVersions(catalog) || disposed) return;
    if (step.value.name === "unknown" && step.value.waiting) answerFrom(catalog);
    else if (notice.value?.asked) say(notice.value, checkedText(onThisPage(notice.value.asked), catalog), notice.value.asked);
  }, { flush: "sync" });
  const stopContext = watch([getSession, writable], () => {
    // Another vault's list must not answer.
    go("waiting", { on: false });
    drop(); closeBrowse(); stopReading();
  }, { flush: "sync" });

  // --- The page ------------------------------------------------------------

  const retains = () => ["sending", "unknown"].includes(step.value.name);
  /** Leaving Settings, a page or the vault. Ticks are not saved work. */
  async function resolveDeparture() {
    if (step.value.name === "sending") await within(sending, timeout);
    if (step.value.name === "unknown") await within(checking, timeout);
    if (step.value.name === "sending") return blocked("busy", pluginsPage);
    if (step.value.name === "unknown") return step.value.left ? PROCEED : blocked("unconfirmed", pluginsPage);
    drop(); stopReading();
    return PROCEED;
  }
  /** Cancel, Keep, X or Escape. */
  function cancel() { if (go("cancelled")) cancelReading(); }
  function drop() { if (go("dropped")) cancelReading(); }
  return {
    snapshot: () => ({ step: step.value, notice: notice.value, lists: lists.snapshot(), browsing: browsing.value, checked: checked.value }),
    openBrowse, closeBrowse, checkForUpdates, retrySource,
    /** Settings closed: what was said there ends. An unknown outcome stays. */
    closed() { closeBrowse(); stopReading(); checked.value = "none"; notice.value = null; },
    openReview, confirm, cancel, check, resolveDeparture, retains,
    tick: key => go("ticked", { key }),
    hasWork: () => retains() && !step.value.left,
    leaveUnconfirmed: () => go("left"),
    open: () => go("opened"),
    dispose() { disposed = true; cancelReading(); lists.stop(); stopCatalog(); stopContext(); },
  };
}
