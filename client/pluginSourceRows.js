// SPDX-License-Identifier: LGPL-3.0-only

/** What the plugin list (`GET plugin-host`) and the lists of the sources say about
 * plugins: groups, sources, and what each row says and offers. The server decided
 * what is offered; nothing here compares versions. */
import { sourceName } from "../shared/plugin_source.ts";
import { pluginFailureText } from "./pluginFailureText.js";
import { presentOf } from "./pluginReviewText.js";
import { lastCheckText, lostText, NEEDS_RESTART } from "./pluginSourceText.js";

const GROUPS = [
  { id: "source", title: "Installed from sources" },
  { id: "folder", title: "Placed on the server" },
  { id: "built-in", title: "Built in" },
];
const byName = (left, right) => left.name.localeCompare(right.name);

/** One group needs no heading. */
export function pluginGroups(rows) {
  const groups = GROUPS.map(({ id, title }) => ({ id, title, rows: rows.filter(({ group }) => group === id) })).filter(({ rows }) => rows.length);
  for (const group of groups) if (group.id === "source") group.rows.sort(byName);
  return groups.length > 1 ? groups : groups.map(({ id, rows }) => ({ id, rows }));
}

const sentenceList = names => names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];

/** What is known of one plugin in this vault. An offer of a source's list counts
 * only while this is as it was when the list was read. */
export function entryOf(id, catalog) {
  if (!catalog) return null;
  const { origin, source } = catalog.plugins.find(plugin => plugin.id === id) ?? {}, waiting = catalog.notAccepted?.find(item => item.id === id);
  return JSON.stringify([origin, source && [source.id, source.version, source.commit, source.code, source.review?.version, source.review?.fingerprint], waiting && [waiting.source, waiting.version, waiting.fingerprint]]);
}
/** The lists that can be used, also while their source is read again. */
function usableLists(catalog, lists) {
  return (catalog?.sources ?? []).filter(({ usable }) => usable).flatMap(({ id }) => {
    const state = lists[id], list = state?.name === "listed" ? state : state?.last;
    return list ? [{ source: id, list }] : [];
  });
}
/** What a review is opened with: a version on this server, or one at a source. */
const storedTarget = ({ id, name }, { version, fingerprint }) => ({ id, name, version, fingerprint });
const offeredTarget = ({ id, name, version }, { offer, source, commit }) =>
  offer.kind === "stored" ? storedTarget({ id, name }, offer) : { id, name, version, source, commit };

/** The update of a plugin in this vault's list, or null. `again`: more than one
 * source has it, so Browse has to ask which. */
function updateOf(plugin, catalog, lists) {
  const offered = usableLists(catalog, lists).flatMap(({ source, list }) => list.plugins
    .filter(({ id, offer }) => id === plugin.id && ["download", "stored"].includes(offer.kind) && list.entries[id] === entryOf(id, catalog))
    .map(listed => offeredTarget({ ...listed, name: plugin.name }, { offer: listed.offer, source, commit: list.commit })));
  if (offered.length === 1) return { version: offered[0].version, target: offered[0] };
  const review = plugin.source?.review;
  if (review) return { version: review.version, target: storedTarget(plugin, review) };
  return offered.length ? { again: true } : null;
}
const isFromSource = ({ source }) => !!source && source.code !== "hidden";

/** The row "Plugin sources", or null while nothing is known about them. */
export function sourcesSummary(catalog, { lists = {}, checked = "none" } = {}) {
  if (!catalog?.sources) return null;
  const usable = catalog.sources.filter(source => source.usable).map(({ id }) => id);
  return { usable: usable.length > 0, restart: catalog.storage === "needs-restart" ? NEEDS_RESTART : "",
    text: usable.length ? `${sentenceList(usable.map(sourceName))}. Set by the server configuration.`
      : "No source is set up on this server yet, so there are no other plugins to browse. Sources are added in the server configuration.",
    checks: catalog.sources.filter(source => source.lastCheck).map(({ id, lastCheck }) => ({ id, text: lastCheckText(id, { when: new Date(lastCheck.at).toLocaleString(), failure: lastCheck.failure }) })),
    checking: checked === "running", ...checkResult(catalog, usable, lists, checked) };
}
function checkResult(catalog, usable, lists, checked) {
  if (checked !== "done") return { result: checked === "running" ? "Looking for updates..." : "", failures: [] };
  const failures = usable.filter(id => lists[id]?.name === "failed").map(id => ({ id, text: lists[id].text }));
  const found = catalog.plugins.filter(plugin => isFromSource(plugin) && updateOf(plugin, catalog, lists)).length;
  // If no source answered, nobody knows that there are none.
  if (!found && failures.length === usable.length) return { result: "", failures };
  return { result: found ? `${found} update${found === 1 ? "" : "s"} found.` : "No updates found.", failures };
}

const fromLine = (version, source) => version && source ? `Version ${version} from ${sourceName(source)}` : "";
const action = (label, verb, target) => ({ label, name: `${verb} ${target.name}`, target });

/** A stored plugin that this vault does not use yet. */
export function waitingRow(item, { canOffer }) {
  return { group: "source", sourceLine: fromLine(item.version, item.source), failure: null, notes: [],
    offer: { text: "Installed, but not used in this vault yet.", turnOn: canOffer ? action("Turn on", "Turn on", storedTarget(item, item)) : null, update: null } };
}

function offerText({ version, code }, update) {
  if (update.again) return "It can be installed again from Browse.";
  return code === "ready" ? `Version ${update.version} is available. This vault keeps ${version} until you accept the update.`
    : `Version ${update.version} can replace it.`;
}

/** What the row of a plugin in this vault's list says about its source. */
export function sourceRow(plugin, catalog, { canOffer, lists = {} }) {
  const { source } = plugin, group = GROUPS.some(({ id }) => id === plugin.origin) ? plugin.origin : "built-in";
  const row = { group, sourceLine: "", failure: pluginFailureText(plugin), notes: [], offer: null };
  if (!source) return row;
  if (!isFromSource(plugin)) {
    row.notes.push(`A folder on the server replaces the ${source.id ? `version from ${sourceName(source.id)}` : "installed version"}.`);
    return row;
  }
  row.sourceLine = fromLine(source.version, source.id);
  // Also while it is off: its switch can't start code that is not there.
  if (source.code !== "ready") row.failure = pluginFailureText({ ...plugin, status: "failed" });
  if (source.id && !catalog?.sources?.some(({ id, usable }) => id === source.id && usable)) {
    row.notes.push(`${sourceName(source.id)} is not set up on this server any more, so there are no updates.`);
  }
  const update = updateOf(plugin, catalog, lists);
  if (update) row.offer = { text: offerText(source, update), turnOn: null,
    update: canOffer && update.target ? action("Review update", "Review update of", update.target) : null };
  return row;
}

/** What the step in hand says at the row of a plugin. `isShown`: more than one
 * row can have that plugin, and only one of them says it. */
export function stepAtRow(id, { step, notice, isShown = () => true }) {
  const isHere = target => target.id === id && isShown(target);
  return { opening: step.name === "opening" && !step.asked && isHere(step.target),
    unknown: step.name === "unknown" && isHere(step.target) ? { text: lostText(step.target.name), checking: step.checking } : null,
    notice: notice && isHere(notice) ? notice : null };
}

// --- Browse ------------------------------------------------------------------

/** What the plugin list alone says: after a change, the list of the source is old. */
function offerNow({ id, offer }, source, catalog) {
  const plugin = catalog.plugins.find(plugin => plugin.id === id), waiting = catalog.notAccepted.find(item => item.id === id);
  if (plugin?.origin === "folder") return { kind: "none", reason: "operator-folder" };
  if (plugin?.origin === "built-in") return { kind: "none", reason: "built-in" };
  const owner = plugin?.source?.id ?? waiting?.source;
  if (owner && owner !== source) return { kind: "none", reason: "other-source" };
  if (plugin?.source?.review) return { kind: "stored", ...plugin.source.review };
  if (plugin) return plugin.source?.code === "ready" ? { kind: "current" } : { kind: "gone" };
  if (waiting) return { kind: "stored", version: waiting.version, fingerprint: waiting.fingerprint };
  return offer.reason === "needs-newer-app" ? offer : { kind: "download" };
}
const REASONS = { "operator-folder": "A folder on the server replaces this plugin.", "built-in": "Comes with globnotes.", "other-source": "Already installed from another source." };

function browseRow(listed, { source, list, catalog, canOffer, appVersion, ...at }) {
  const { id, name, version, author, description, minAppVersion } = listed, plugin = catalog.plugins.find(plugin => plugin.id === id);
  const offer = list.entries[id] === entryOf(id, catalog) ? listed.offer : offerNow(listed, source, catalog);
  // Its review opens that version, or the vault runs it; the source can list another.
  const about = offer.version ?? (offer.kind === "current" ? plugin?.source?.version : null) ?? version;
  const row = { id, name, line: `Version ${about} by ${author}`, description, note: "", problem: "", status: "", action: null, ...stepAtRow(id, at) };
  const isUpdate = plugin && ["download", "stored", "gone"].includes(offer.kind);
  if (isUpdate) {
    const { broken } = presentOf(plugin), runs = plugin.source?.version;
    row.note = broken === "missing" ? "The version this vault used is missing on this server." : broken ? `The copy of ${runs} on this server is damaged.` : runs ? `This vault uses ${runs}.` : "";
  }
  if (offer.kind === "current" || offer.kind === "stored" && !plugin) row.status = "Installed";
  else if (offer.kind === "none" && offer.reason === "needs-newer-app") row.problem = `Needs globnotes ${minAppVersion} or later.${appVersion ? ` This server runs ${appVersion}.` : ""}`;
  else if (offer.kind === "none") row.note = REASONS[offer.reason];
  else if (offer.kind !== "gone" && canOffer) {
    const target = { ...offeredTarget(listed, { offer, source, commit: list.commit }), browsing: source };
    row.action = isUpdate ? action("Review update", "Review update of", target) : action("Install", "Install", target);
  }
  // Nobody knows now whether it is still true.
  return row.unknown ? { ...row, note: "", status: "" } : row;
}
/** One section for each usable source that was read, in the order of the configuration. */
export function browseSections({ catalog, lists, ...options }) {
  // What was said stays in the section it came from. From the Plugins page it
  // came from none: then the first one with that plugin.
  const firstWith = id => catalog.sources.find(source => source.usable && lists[source.id]?.name === "listed" && lists[source.id].plugins.some(plugin => plugin.id === id))?.id;
  return (catalog?.sources ?? []).filter(({ id, usable }) => usable && lists[id]).map(({ id }) => {
    const state = lists[id], name = sourceName(id), section = { id, name, status: "", failure: "", rows: [], retryName: `Retry ${name}` };
    if (state.name === "reading") return { ...section, status: `Looking in ${name}...` };
    if (state.name === "failed") return { ...section, failure: state.text };
    if (!state.plugins.length) return { ...section, status: `${name} has no plugins yet.` };
    return { ...section, rows: state.plugins.map(plugin => browseRow(plugin, { source: id, list: state, catalog, isShown: target => (target.browsing ?? firstWith(target.id)) === id, ...options })) };
  });
}
