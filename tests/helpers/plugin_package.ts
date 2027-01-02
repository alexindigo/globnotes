// SPDX-License-Identifier: LGPL-3.0-only
import type { PluginPackage } from "../../server/plugins/source_versions.ts";

const COMMIT = "c".repeat(40);

/** A plugin in memory, as `readPluginFiles` returns one. */
export function pluginPackage(
  id: string,
  version: string,
  { manifest = {}, files = {}, sourceId = "official", commit = COMMIT }: {
    manifest?: Record<string, unknown>;
    files?: Record<string, string>;
    sourceId?: string;
    commit?: string;
  } = {},
): PluginPackage {
  const contents = {
    "manifest.json": JSON.stringify({ id, version, ...manifest }),
    "client.js": `export const version = ${JSON.stringify(version)};`,
    ...files,
  };
  return {
    sourceId,
    commit,
    author: "globnotes",
    description: "A plugin of a test.",
    files: Object.entries(contents).map(([path, text]) => ({
      path,
      data: new TextEncoder().encode(text),
    })),
  };
}
