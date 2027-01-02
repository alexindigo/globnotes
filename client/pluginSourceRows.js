// SPDX-License-Identifier: LGPL-3.0-only

/** What the plugin list (`GET plugin-host`) says about where plugins come from:
 * groups, sources, and what each row says and offers. */
import { sourceName } from "../shared/plugin_source.ts";
import { pluginFailureText } from "./pluginFailureText.js";
import { lastCheckText, NEEDS_RESTART } from "./pluginSourceText.js";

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

/** The row "Plugin sources", or null while nothing is known about them. */
export function sourcesSummary(catalog) {
  if (!catalog?.sources) return null;
  const usable = catalog.sources.filter(source => source.usable).map(({ id }) => sourceName(id));
  return { usable: usable.length > 0, restart: catalog.storage === "needs-restart" ? NEEDS_RESTART : "",
    checks: catalog.sources.filter(source => source.lastCheck).map(({ id, lastCheck }) => ({ id, text: lastCheckText(id, { when: new Date(lastCheck.at).toLocaleString(), failure: lastCheck.failure }) })),
    text: usable.length ? `${sentenceList(usable)}. Set by the server configuration.`
      : "No source is set up on this server yet, so there are no other plugins to browse. Sources are added in the server configuration." };
}

const fromLine = (version, source) => version && source ? `Version ${version} from ${sourceName(source)}` : "";
const action = (label, verb, { id, name }, { version, fingerprint }) =>
  ({ label, name: `${verb} ${name}`, target: { id, name, version, fingerprint } });

/** A stored plugin that this vault does not use yet. */
export function waitingRow(item, { canOffer }) {
  return { group: "source", sourceLine: fromLine(item.version, item.source), failure: null, notes: [],
    offer: { text: "Installed, but not used in this vault yet.", turnOn: canOffer ? action("Turn on", "Turn on", item, item) : null, update: null } };
}

function offerText({ version, code }, review) {
  return code === "ready" ? `Version ${review.version} is available. This vault keeps ${version} until you accept the update.`
    : `Version ${review.version} can replace it.`;
}

/** What the row of a plugin in this vault's list says about its source. */
export function sourceRow(plugin, catalog, { canOffer }) {
  const { source } = plugin, group = GROUPS.some(({ id }) => id === plugin.origin) ? plugin.origin : "built-in";
  const row = { group, sourceLine: "", failure: pluginFailureText(plugin), notes: [], offer: null };
  if (!source) return row;
  if (source.code === "hidden") {
    row.notes.push(`A folder on the server replaces the ${source.id ? `version from ${sourceName(source.id)}` : "installed version"}.`);
    return row;
  }
  row.sourceLine = fromLine(source.version, source.id);
  // Also while it is off: its switch can't start code that is not there.
  if (source.code !== "ready") row.failure = pluginFailureText({ ...plugin, status: "failed" });
  if (source.id && !catalog?.sources?.some(({ id, usable }) => id === source.id && usable)) {
    row.notes.push(`${sourceName(source.id)} is not set up on this server any more, so there are no updates.`);
  }
  if (source.review) row.offer = { text: offerText(source, source.review), turnOn: null,
    update: canOffer ? action("Review update", "Review update of", plugin, source.review) : null };
  return row;
}
