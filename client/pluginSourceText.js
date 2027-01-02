// SPDX-License-Identifier: LGPL-3.0-only

/** What the Plugins page says about a step with a plugin version: why it
 * failed, what it did, and what is true after a lost connection. */
import { sourceName } from "../shared/plugin_source.ts";
import { permissionScopeKey, scopeName, scopesCover } from "./pluginScopes.js";
import { decisions, presentVersion, reviewKind } from "./pluginReviewText.js";

const KINDS = ["network", "imports"];
const sentence = detail => `${detail.replace(/\.$/, "")}.`;

export const NOT_REACHED = "globnotes can't be reached right now.";
export const CHECK_AGAIN = "This is how it is now. Please check it again.";
export const NEWER_DAMAGED = "A newer version is already on this server, but its copy is damaged.";
export const NEEDS_RESTART = "It could not be confirmed that a plugin was saved. Restart the server to install, update or turn on plugins. Plugins that are on keep running.";
const MAY_CHANGE = "If the server was still saving, this changes by itself.";

/** What a failed request says. A write is `known` if the server answered before
 * anything was written: with a code, or with a 4xx. */
export function outcomeOf(error) {
  const status = error?.response?.status, data = error?.response?.data;
  const code = data && typeof data === "object" && typeof data.code === "string" ? data.code : null;
  return { code, data, signIn: status === 401 || status === 403, known: code !== null || status >= 400 && status < 500 };
}

/** What follows a failure. `stay`: the same button can be pressed again.
 * `end`: the review can only be closed. `again`: the review is read again.
 * `list`: the review closes, and the source is read again. */
const fixed = (text, then = "end") => () => ({ text, then });
const versionsChanged = fixed("The versions of this plugin were changed meanwhile.", "again");
const connectionsChanged = fixed("This plugin's connections were changed meanwhile.", "again");
const notSetUp = ({ from }) => ({ text: `${from} is not set up on this server any more.`, then: "end" });
const FAILURES = {
  "unreachable": ({ from }) => ({ text: `${from} can't be reached right now.`, then: "stay" }),
  "not-allowed": notSetUp,
  "no-address": notSetUp,
  "unknown-commit": ({ from }) => ({ text: `The list from ${from} was out of date and has been read again.`, then: "list" }),
  "invalid": ({ from, file, detail }) => ({ text: file ? `There is a mistake in ${file} at ${from}: ${detail}` : `${from} can't be used: ${detail}`, then: "end" }),
  "refused": ({ from, wholeSource, detail }) => ({ text: wholeSource ? `${from} can't be used: ${detail}` : `This plugin can't be installed: ${detail}`, then: "end" }),
  "needs-newer-app": fixed("This plugin needs a newer globnotes."),
  "plugin_version_changed": versionsChanged,
  "stored_conflict": versionsChanged,
  "plugin_version_not_newer": versionsChanged,
  "plugin_version_missing": versionsChanged,
  "plugin_policy_conflict": fixed("Plugins in this vault were changed meanwhile.", "again"),
  "plugin_connections_changed": connectionsChanged,
  "permission_revision_conflict": connectionsChanged,
  "plugin_turned_off": fixed("The plugin was turned off meanwhile.", "again"),
  "plugin_source_mismatch": fixed("It was installed from another source."),
  "plugin_folder_exists": fixed("A folder on the server replaces it."),
  "plugin_built_in": fixed("It comes with globnotes."),
  "plugin_version_damaged": fixed("The copy on this server is damaged. Check for updates to install it again."),
  "plugin_version_differs": ({ from }) => ({ text: `${from} changed this version without a new number, so it can't be installed.`, then: "end" }),
  "invalid_plugin_package": ({ detail }) => ({ text: `The plugin's files are not valid: ${detail}`, then: "end" }),
  "invalid_plugin_settings_environment": ({ detail }) => ({ text: `The server configuration has a setting that this version does not accept: ${detail}`, then: "end" }),
  "recovery-required": fixed(NEEDS_RESTART),
};

/** `source` is the one the step is about. `wholeSource`: its list was read. */
export function failureText({ code, detail = "", file, source }, { wholeSource = false } = {}) {
  const about = { detail: sentence(detail), file, from: source ? sourceName(source) : "The source", wholeSource };
  return Object.hasOwn(FAILURES, code) ? FAILURES[code](about) : { text: about.detail, then: "end" };
}

const versionsChangedMeanwhile = () => "The versions of a plugin were changed meanwhile.";
/** Why a check failed that the server made by itself. Its record has only a
 * code: no detail, and not which plugin it was. */
const CHECK_FAILURES = {
  "unreachable": from => `${from} can't be reached right now.`,
  "not-allowed": from => `${from} is not set up on this server any more.`,
  "no-address": from => `${from} is not set up on this server any more.`,
  "unknown-commit": from => `${from} was changed during the check.`,
  "invalid": from => `There is a mistake in a file at ${from}.`,
  "refused": from => `${from} has files that can't be used, for example because they are too large.`,
  "needs-newer-app": () => "A new version needs a newer globnotes.",
  "plugin_version_changed": versionsChangedMeanwhile,
  "plugin_version_not_newer": versionsChangedMeanwhile,
  "stored_conflict": versionsChangedMeanwhile,
  "plugin_source_mismatch": () => "A plugin was installed from another source.",
  "plugin_folder_exists": () => "A folder on the server replaces a plugin.",
  "plugin_built_in": () => "A plugin comes with globnotes.",
  "plugin_version_differs": from => `${from} changed a version without a new number, so it can't be installed.`,
  "invalid_plugin_package": () => "The files of a new version are not valid.",
  "recovery-required": () => "It could not be confirmed that a new version was saved.",
  "check-failed": () => "There was an error on this server. Its log says more.",
};
/** The last check that the server made of a source by itself; `when` is its local
 * time. `postponed`: it made none, and waits for another day. */
export function lastCheckText(source, { when, failure }) {
  const from = sourceName(source);
  // The time is saved before the source is contacted, and a check can be cut off.
  if (failure === null) return `${from}: the last automatic check started on ${when}.`;
  if (failure === "postponed") return `${from}: not checked on ${when}, because the saved time of the last check could not be used. The next check is a day later.`;
  const reason = Object.hasOwn(CHECK_FAILURES, failure) ? CHECK_FAILURES[failure](from) : "The server's log says more.";
  return `${from}: the check on ${when} failed. ${reason} The next one is a day later.`;
}

const status = text => ({ text, tone: "status" });
const problem = text => ({ text, tone: "alert" });

export const alreadyUses = version => status(`This vault already uses ${version}.`);
export const alreadyOff = version => status(`This vault already has ${version}, turned off.`);
/** `inBrowse`: it sends to Plugins, so it ends there. */
export const installedText = (version, browsing) => browsing
  ? { ...status(`Version ${version} is installed. Turn it on in Plugins to use it in this vault.`), inBrowse: true }
  : status(`Version ${version} is on this server now.`);

const keysOf = scopes => new Set(KINDS.flatMap(kind => scopes[kind]).map(permissionScopeKey));
const names = rows => rows.map(({ scope }) => scopeName(scope)).join(", ");
const them = rows => rows.length > 1 ? "them" : "it";

/** How the connections differ from the ticks. */
export function connectionDifferences(review, ticks, allowed) {
  const { ticked, unticked } = decisions(review, ticks);
  const byTick = kind => ticked.filter(({ kinds }) => kinds.includes(kind)).map(({ scope }) => scope);
  return {
    missing: ticked.filter(({ scope, kinds }) => kinds.some(kind => !scopesCover(allowed[kind], scope))),
    extra: unticked.filter(({ scope, kinds }) => kinds.some(kind => scopesCover(allowed[kind], scope) && !scopesCover(byTick(kind), scope))),
  };
}

/** The version is used. `dropped`: what ended that the review did not show. */
export function acceptedText({ review, ticks }, { allowed, dropped }) {
  const { missing, extra } = connectionDifferences(review, ticks, allowed), shown = new Set(review.connections.map(({ scope }) => permissionScopeKey(scope)));
  const unseen = [...keysOf(dropped ?? { network: [], imports: [] })].filter(key => !shown.has(key))
    .map(key => ({ scope: key === "all" ? { type: "all" } : { type: "host", authority: key.slice("host:".length) } }));
  return status([
    reviewKind(review) === "turn-on" ? "The plugin is on." : `This vault uses ${review.version} now.`,
    missing.length && `Still blocked: ${names(missing)}. Open this plugin's row to allow ${them(missing)}.`,
    extra.length && `Still allowed: ${names(extra)}. Open this plugin's row to block ${them(extra)}.`,
    unseen.length && `Now blocked: ${names(unseen)}.`,
  ].filter(Boolean).join(" "));
}

/** What a reply that is not an error means. `then` is there if the review has
 * to be read again. `asked`: the review, its ticks, and `browsing` if
 * Browse is on screen. */
export function replyText(asked, reply) {
  const { review, present, browsing } = asked;
  if (reply.state === "recovery-required") return problem(NEEDS_RESTART);
  if (reply.accepted) return acceptedText(asked, reply);
  if (reviewRoute(review) === "accept") return problem("This vault was changed again meanwhile. This is how it is now.");
  if (!reply.code) return installedText(review.version, browsing);
  const reason = failureText({ ...reply, source: review.source });
  const still = present.broken ? "this vault does not use it" : `this vault still uses ${presentVersion(review, present)}`;
  return { ...problem(`Version ${review.version} is on this server now, but ${still}. ${reason.text}`),
    ...reason.then === "again" ? { again: reason.text } : {} };
}
const reviewRoute = review => review.fingerprint === null ? "install" : "accept";

/** The plugin list after a step whose outcome is unknown. `provisional`: the
 * server may still have been saving, so the next list can say something else. */
export function checkedText(asked, catalog) {
  const { review, browsing } = asked, { id, version } = review, kind = reviewKind(review);
  if (catalog.storage === "needs-restart") return problem(NEEDS_RESTART);
  const plugin = catalog.plugins.find(plugin => plugin.id === id), source = plugin?.source;
  const uses = source?.version === version && source.code === "ready";
  const changes = kind !== "install" && kind !== "store-update";
  if (changes && uses && plugin.enabled) {
    return acceptedText(asked, { allowed: { network: plugin.permissions?.effectiveNetwork ?? [], imports: plugin.permissions?.effectiveImports ?? [] } });
  }
  const stored = uses || source?.review?.version === version || catalog.notAccepted.some(one => one.id === id && one.version === version);
  if (stored && !changes) return installedText(version, browsing);
  const text = !stored ? `This page can't confirm that version ${version} was saved.`
    : kind === "turn-on" ? "The plugin is not on." : `Version ${version} is on this server now, but this vault does not use it.`;
  return { ...problem(`${text} ${MAY_CHANGE}`), provisional: true };
}

export const lostText = name => `The connection was lost. It is not known whether your change to ${name} was saved.`;
