// SPDX-License-Identifier: LGPL-3.0-only

/** What the review of a plugin version says, asks and sends. Everything here
 * follows from the server's review, and from what the vault's plugin list said
 * about the plugin when the review arrived (`presentOf`). */
import { sourceName } from "../shared/plugin_source.ts";
import { permissionScopeKey, scopeCovers, scopeName, scopesCover } from "./pluginScopes.js";

export const UNDESCRIBED = "Something this page can't describe";

const use = ({ version }) => `Use ${version}`;
const KINDS = {
  install: { route: "install", title: "Install plugin", confirm: () => "Install", busy: "Installing..." },
  "update-download": { route: "install", title: "Review update", ticks: true, keep: true, confirm: use, busy: "Updating..." },
  "store-update": { route: "install", title: "Review update", keep: true, confirm: () => "Install", busy: "Installing..." },
  "turn-on": { route: "accept", title: "Turn on plugin", ticks: true, confirm: () => "Turn on", busy: "Turning on..." },
  update: { route: "accept", title: "Review update", ticks: true, keep: true, confirm: use, busy: "Updating..." },
};

/** What a review is for: it follows from the review, not from the button. */
export function reviewKind({ fingerprint, accepted, enabled }) {
  if (fingerprint === null) return accepted === null ? "install" : enabled ? "update-download" : "store-update";
  return accepted === null || accepted === fingerprint ? "turn-on" : "update";
}

/** What the plugin list says about the version a vault runs now. */
export function presentOf(plugin) {
  const code = plugin?.source?.code, broken = code === "missing" || code === "damaged" ? code : null;
  const works = broken ? null : plugin?.permissions;
  return { broken, version: plugin?.source?.version ?? null,
    works: { network: works?.effectiveNetwork ?? [], imports: works?.effectiveImports ?? [] } };
}

/** The version this vault runs. It is unknown if its files are missing. */
export const presentVersion = (review, present) => review.runs ?? present.version;
const sameVersion = (review, present) => presentVersion(review, present) === review.version;

// --- Connections -----------------------------------------------------------

/** The addresses an Admin decides on. Approvals hold only for server code. */
const askedRows = review => KINDS[reviewKind(review)].ticks && review.facts.serverCode
  ? review.connections.filter(({ after }) => !after) : [];

/** For each kind that `row` asks for: the other ticked address that already
 * allows it, if there is one. */
const coversOf = (row, rows, ticks) => row.kinds.flatMap(kind => {
  const cover = rows.find(other => other !== row && ticks.includes(permissionScopeKey(other.scope)) && other.kinds.includes(kind) && scopeCovers(other.scope, row.scope));
  return cover ? [{ kind, name: scopeName(cover.scope) }] : [];
});
const isCovered = (row, rows, ticks) => coversOf(row, rows, ticks).length === row.kinds.length;

export const startingTicks = review => askedRows(review).filter(({ now }) => now === "allowed").map(({ scope }) => permissionScopeKey(scope));

/** The ticked and the unticked addresses. One that is allowed by others anyway
 * is neither: they decide. */
export function decisions(review, ticks) {
  const rows = askedRows(review), own = rows.filter(row => !isCovered(row, rows, ticks));
  const isTicked = ({ scope }) => ticks.includes(permissionScopeKey(scope));
  return { ticked: own.filter(isTicked), unticked: own.filter(row => !isTicked(row)) };
}
/** One tick stands for every kind that is asked for at its address. */
export function allowedBy(review, ticks) {
  const { ticked } = decisions(review, ticks);
  const of = kind => ticked.filter(({ kinds }) => kinds.includes(kind)).map(({ scope }) => scope);
  return { network: of("network"), imports: of("imports") };
}

/** The request of the main button. What the review was based on goes back as
 * it came, so the server can refuse a decision that is out of date. */
export function reviewRequest(review, ticks) {
  const kind = reviewKind(review), { route } = KINDS[kind], allow = allowedBy(review, ticks);
  const { id, shown } = review;
  if (route === "accept") {
    const { fingerprint, policy: { revision, signature } } = review;
    return { route, body: { id, fingerprint, revision, signature, allow, shown } };
  }
  const { source, commit, expected, accepted } = review;
  return { route, body: { source, commit, id, expected, accepted: kind === "update-download" ? accepted : null, allow, shown } };
}

function connectionText({ scope, kinds }) {
  const where = scope.type === "all" ? "any address, also in your own network" : scopeName(scope);
  if (!kinds.includes("network")) return `Run code from ${where}`;
  return `Connect to ${where}${kinds.includes("imports") ? `${scope.type === "all" ? "," : ""} and run code from it` : ""}`;
}

const PARTS = { network: ["Connecting", "connecting to it"], imports: ["Running code", "running code from it"] };
function tickDetail({ now, kinds, scope }, { works }, covers) {
  if (covers.length === kinds.length) return `Included in ${[...new Set(covers.map(({ name }) => name))].join(" and ")}.`;
  if (covers.length) {
    const [{ kind, name }] = covers, other = kinds.find(one => one !== kind);
    return `${PARTS[kind][0]} is included in ${name}. If you ${now === "allowed" ? "untick it" : "leave it unticked"}, ${PARTS[other][1]} is blocked.`;
  }
  if (now === "allowed") return "Allowed now. If you untick it, the connection is blocked.";
  return kinds.some(kind => scopesCover(works[kind], scope))
    ? "Partly allowed now. If you leave it unticked, the connection is blocked."
    : "If you leave it unticked, the connection stays blocked.";
}

/** Unticked addresses that an earlier, wider approval would still allow. The
 * server ends such an approval. */
function blockedInside(row, review, ticks) {
  const allow = allowedBy(review, ticks);
  return decisions(review, ticks).unticked.filter(({ scope, kinds }) => scopeCovers(row.scope, scope) &&
    kinds.some(kind => row.kinds.includes(kind) && !scopesCover(allow[kind], scope)));
}

/** The server decides on each kind of an earlier approval. If only one of them
 * ends, each gets its own line. */
function byOutcome(row, review, ticks) {
  const ends = row.kinds.filter(kind => row.after === "kept" && blockedInside({ ...row, kinds: [kind] }, review, ticks).length);
  return ends.length && ends.length < row.kinds.length
    ? [{ ...row, kinds: ends }, { ...row, kinds: row.kinds.filter(kind => !ends.includes(kind)) }] : [row];
}

/** What happens to a connection that has no tick. */
function settledDetail(row, review, present, ticks) {
  const kind = reviewKind(review);
  if (row.after === "blocked-until-asked") return "Blocked until the plugin asks again.";
  if (!row.after && !review.facts.serverCode) return review.facts.browserCode ? "Its browser code can connect to any address." : "";
  if (kind === "store-update" && sameVersion(review, present)) return "Your earlier choice for this connection stays.";
  const inside = row.after ? blockedInside(row, review, ticks) : [];
  if (inside.length) return `Will be blocked, because it includes ${inside.map(({ scope }) => scopeName(scope)).join(", ")}, which ${inside.length > 1 ? "are" : "is"} not ticked.`;
  if (row.after) return review.shown.allowNetwork ? "Stays allowed." : "Allowed again if you allow any connection here.";
  return kind === "install" ? "Blocked. You choose when you turn the plugin on." : `You choose when you change to ${review.version}.`;
}

/** Approvals of a damaged copy that the same version replaces. The server
 * keeps them, but its review can't tell them from the code. */
function keptRows(review, present) {
  if (review.fingerprint !== null || !present.broken || !sameVersion(review, present)) return [];
  const rows = new Map();
  for (const kind of ["network", "imports"]) for (const scope of review.shown[kind]) {
    if (review.connections.some(row => row.kinds.includes(kind) && scopeCovers(row.scope, scope))) continue;
    const key = permissionScopeKey(scope), row = rows.get(key) ?? { scope, kinds: [], now: "blocked", after: "kept" };
    row.kinds.push(kind); rows.set(key, row);
  }
  return [...rows.values()];
}

function connectionLines(review, present, ticks, take) {
  const asked = askedRows(review);
  return [...review.connections, ...keptRows(review, present)].flatMap(row => byOutcome(row, review, ticks)).map(row => {
    const key = permissionScopeKey(row.scope);
    const line = { text: connectionText(row), ends: row.after === "blocked-until-asked",
      isNew: take(({ kind, scope }) => (kind === "network" || kind === "imports") && permissionScopeKey(scope) === key) };
    if (!asked.includes(row)) return { ...line, detail: settledDetail(row, review, present, ticks) };
    const covers = coversOf(row, asked, ticks), covered = covers.length === row.kinds.length;
    return { ...line, detail: tickDetail(row, present, covers),
      tick: { key, on: covered || ticks.includes(key), disabled: covered, label: "Allow this connection" } };
  });
}

// --- The other access ------------------------------------------------------

/** A path as the server resolves it against the vault. */
function placeOf(grant) {
  if (typeof grant !== "string") return "files in the folder chosen in its settings";
  if (grant === "vault") return null;
  const outside = grant.startsWith("/"), parts = [];
  for (const part of grant.split("/")) {
    if (!part || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (parts.length && parts.at(-1) !== "..") parts.pop();
    else if (!outside) parts.push(part);
  }
  if (!outside && !parts.length) return null;
  const path = `${outside ? "/" : ""}${parts.join("/")}`, isFile = /.\.[a-z][a-z0-9]*$/i.test(parts.at(-1) ?? "");
  if (outside || parts[0] === "..") return `${isFile ? "the file" : "files in"} ${path} on the server, outside this vault`;
  return isFile ? `the file ${path}` : `files in the ${path} folder`;
}

function fileLines(grants, list, everywhere, verb, take) {
  const lines = new Map();
  for (const grant of grants) {
    const place = placeOf(grant), text = place === null ? everywhere : `${verb} ${place}`;
    const isNew = take(access => access.kind === "files" && access.list === list && JSON.stringify(access.grant) === JSON.stringify(grant));
    lines.set(text, { text, isNew: isNew || !!lines.get(text)?.isNew, whole: place === null });
  }
  return [...lines.values()].sort((left, right) => Number(right.whole) - Number(left.whole)).map(({ text, isNew }) => ({ text, isNew }));
}

const BLOCKS = [
  { words: { create: "created", save: "saved", rename: "renamed", delete: "deleted" }, text: words => `Stop a note from being ${words}` },
  { words: { upload: "uploaded", "file-write": "changed" }, text: words => `Stop a file from being ${words}` },
  { words: { "rewrite-refs": "" }, text: () => "Stop links from being updated after a rename" },
];
const either = words => words.length > 1 ? `${words.slice(0, -1).join(", ")} or ${words.at(-1)}` : words[0];
function blockLines(blocks, take) {
  return BLOCKS.flatMap(({ words, text }) => {
    const actions = Object.keys(words).filter(action => blocks.includes(action));
    const added = actions.filter(action => take(({ kind, hook }) => kind === "hook" && hook === `pre-${action}`));
    return [[added, true], [actions.filter(action => !added.includes(action)), false]]
      .filter(([some]) => some.length).map(([some, isNew]) => ({ text: text(either(some.map(action => words[action]))), isNew }));
  });
}

const BROWSER_PARTS = { editor: "Run in the editor", app: "Run in the browser all the time" };
const SERVER_PARTS = { rendering: "Change how notes are shown, on the server", service: "Run on the server all the time", endpoints: "Answer web requests on the server" };
/** `more` names parts, the facts don't. So if only some parts are new, nobody
 * can tell whether the plugin had another one before: the lines name the new
 * ones, and nothing is said about the others. */
function codeLines(kind, parts, whole, detail, take, comparing) {
  const added = Object.keys(parts).filter(part => take(access => access.kind === kind && access.part === part));
  const all = added.length === Object.keys(parts).length;
  if (!comparing || !added.length || all) return [{ text: whole, detail, isNew: all }];
  return added.map(part => ({ text: parts[part], detail, isNew: true }));
}

/** Each access of the version, in the order of the page. `comparing` is false
 * if this vault has nothing to compare it with; then nothing is new. */
function accessLines(review, present, ticks, comparing) {
  const { facts } = review, left = new Set(review.more);
  // Claims the entries of `more` that a line describes. Any of them makes it new.
  const take = matches => {
    const found = [...left].filter(matches);
    found.forEach(access => left.delete(access));
    return comparing && found.length > 0;
  };
  const isHook = (access, hooks) => access.kind === "hook" && hooks.includes(access.hook);
  const hears = facts.hears.filter(hook => hook !== "on-settings-change");
  // The plugin's own settings tell nothing. Nor do events to a plugin that
  // reads the whole vault: that line says more.
  const silent = ({ kind, hook }) => kind === "hook" && (hook === "on-settings-change" || hook.startsWith("on-") && facts.filesRead.includes("vault") && !hears.includes(hook));
  const newSync = comparing && review.more.some(({ kind }) => kind === "sync");
  const newServerPart = review.more.some(({ kind }) => kind === "server-code");
  const lines = [
    ...fileLines(facts.filesRead, "read", "Read everything in this vault", "Read", take),
    ...fileLines(facts.filesWritten, "write", "Create, change and delete files everywhere in this vault", "Create, change and delete", take),
    ...hears.length ? [{ text: "See the names and times of changed files", detail: "Also of files it may not read.", isNew: take(access => isHook(access, hears)) }] : [],
    ...blockLines(facts.blocks, take),
    ...connectionLines(review, present, ticks, take),
    ...facts.browserCode ? codeLines("browser-code", BROWSER_PARTS, "Run in the browser", "There it can do everything you can do in globnotes.", take, comparing) : [],
    ...facts.styles ? [{ text: "Change how globnotes looks", detail: "For everyone who opens this vault. It can also load pictures and fonts from the internet.", isNew: take(({ kind, part }) => kind === "browser-code" && part === "styles") }] : [],
    // A new sync driver is server code too. Its own line says so.
    ...facts.serverCode && (newServerPart || !newSync) ? codeLines("server-code", SERVER_PARTS, "Run on the server", undefined, take, comparing) : [],
    ...facts.sync ? [{ text: "Sync this vault with another place", detail: "On the server it reads and writes every file in this vault.", isNew: take(({ kind }) => kind === "sync") }] : [],
    ...facts.keepsVersions ? [{ text: "Keep older versions of files", isNew: take(({ kind }) => kind === "keeps-versions") }] : [],
  ];
  return [...left].every(silent) ? lines : [...lines, { text: UNDESCRIBED, isNew: comparing }];
}

// --- The page --------------------------------------------------------------

function aboutText(kind, review, present) {
  const runs = presentVersion(review, present);
  if (kind === "install" || kind === "turn-on") return review.description;
  if (present.broken) {
    const what = present.broken === "missing" ? "The version this vault used is missing on this server." : `The copy of ${runs} on this server is damaged.`;
    return sameVersion(review, present) ? `${what} This installs it again.` : what;
  }
  if (kind === "update-download") return `This vault uses ${runs}.`;
  return kind === "update" ? `Version ${review.version} is already on this server, for example because another vault updated. This vault still uses ${runs}.` : "";
}

function endText(kind, review, present) {
  const { version, expected, enabled } = review;
  switch (kind) {
    case "install": return expected === null
      ? "The plugin is added to this server, but no vault uses it yet. To use it in this vault, turn it on after installing."
      : `Version ${version} is added to this server. To use it in this vault, turn it on after installing.`;
    case "store-update": return `The plugin is off in this vault and stays off.${sameVersion(review, present) ? "" : ` Version ${version} is added to this server; you can change to it afterwards.`}`;
    case "update-download": return `Version ${version} is added to this server, and this vault changes to it. Other vaults decide for themselves.`;
    default: return `This changes only this vault.${kind === "update" && !enabled ? " The plugin is off now; this also turns it on." : ""}`;
  }
}

/** The whole dialog for one review. */
export function reviewView({ review, present, ticks }) {
  const kind = reviewKind(review), { title, keep, confirm, busy } = KINDS[kind], { version } = review;
  const runs = presentVersion(review, present), comparing = review.runs !== null && !present.broken;
  const lines = accessLines(review, present, ticks, comparing);
  const item = ({ text, detail, tick }) => ({ text, ...detail ? { detail } : {}, ...tick ? { tick } : {} });
  const group = (title, matches, tone) => ({ title, ...tone ? { tone } : {}, items: lines.filter(matches).map(item) });
  const groups = comparing ? [
    group(`New access in ${version}`, ({ isNew, ends }) => isNew && !ends, "warning"),
    group(`Same access as in ${runs}`, ({ isNew, ends }) => !isNew && !ends),
    group("No longer allowed", ({ ends }) => ends),
  ] : [group("What it can do", () => true)];
  return { title, name: `${review.name} ${version}`, origin: `By ${review.author}, from ${sourceName(review.source)}`,
    about: aboutText(kind, review, present), groups: groups.filter(({ items }) => items.length), end: endText(kind, review, present),
    cancel: keep && !present.broken && runs !== null ? `Keep ${runs}` : "Cancel", confirm: confirm(review), busy };
}
