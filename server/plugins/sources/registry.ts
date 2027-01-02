// SPDX-License-Identifier: LGPL-3.0-only
/** The `registry.json` at the root of a plugin source. */
import { pluginId, record, text } from "../contracts.ts";

export const REGISTRY_FILE = "registry.json";

export interface RegistryPlugin {
  /** Also the name of the plugin's folder. */
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly author: string;
  readonly description: string;
  readonly minAppVersion?: string;
  /** This globnotes is older than `minAppVersion`. */
  readonly needsNewerApp: boolean;
}

const NUMBER = "(?:0|[1-9][0-9]*)";
const VERSION = new RegExp(`^${NUMBER}\\.${NUMBER}\\.${NUMBER}$`);

/** Exactly `x.y.z`. */
export function pluginVersion(value: unknown, label: string): string {
  if (typeof value !== "string" || !VERSION.test(value)) {
    throw new Error(`${label} must be x.y.z`);
  }
  return value;
}

/** The three numbers without leading zeros. A missing third one is 0. They
 * stay text, because a source may send any number of digits. */
function versionNumbers(version: string): string[] {
  return [...version.split("."), "0"].slice(0, 3)
    .map((number) => number.replace(/^0+(?=[0-9])/, ""));
}

/** Negative when `left` is older. */
export function compareVersions(left: string, right: string): number {
  const others = versionNumbers(right);
  for (const [at, one] of versionNumbers(left).entries()) {
    const other = others[at];
    if (one.length !== other.length) return one.length - other.length;
    if (one !== other) return one < other ? -1 : 1;
  }
  return 0;
}

/** Every plugin the registry lists, or an error that says what is wrong. */
export function parseRegistry(
  json: string,
  appVersion: string,
): readonly RegistryPlugin[] {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (cause) {
    throw new Error("The registry is not valid JSON.", { cause });
  }
  const { version, plugins } = record(value, "registry");
  if (version !== 1) throw new Error("registry version must be 1");
  if (!Array.isArray(plugins)) throw new Error("plugins must be a list");
  const ids = new Set<string>();
  return plugins.map((input, index) => {
    const label = `plugins[${index}]`;
    const raw = record(input, label);
    const id = pluginId(raw.id);
    if (ids.has(id)) throw new Error(`${label}.id '${id}' is listed twice`);
    ids.add(id);
    const minAppVersion = raw.minAppVersion === undefined
      ? undefined
      : pluginVersion(raw.minAppVersion, `${label}.minAppVersion`);
    return {
      id,
      name: text(raw.name, `${label}.name`),
      version: pluginVersion(raw.version, `${label}.version`),
      author: text(raw.author, `${label}.author`),
      description: text(raw.description, `${label}.description`),
      ...(minAppVersion === undefined ? {} : { minAppVersion }),
      needsNewerApp: minAppVersion !== undefined &&
        compareVersions(appVersion, minAppVersion) < 0,
    };
  });
}
