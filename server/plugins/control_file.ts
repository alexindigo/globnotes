// SPDX-License-Identifier: LGPL-3.0-only
import { readRegularStateText } from "../config/file_store.ts";
import { PLUGIN_LIMITS, PluginContractError } from "./contracts.ts";

/** Shared synchronous reader for the host's bounded JSON control files. */
export function readPluginControlFile(
  path: string,
  invalid: () => PluginContractError,
  tooLarge: () => PluginContractError,
): string | null {
  return readRegularStateText(
    path,
    PLUGIN_LIMITS.controlBytes,
    invalid,
    tooLarge,
  );
}
