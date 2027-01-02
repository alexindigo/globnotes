// SPDX-License-Identifier: LGPL-3.0-only
import type { InstanceConfig } from "../../config/schema.ts";
import { PluginSourceError } from "./errors.ts";

export type SourceAddresses = Pick<
  InstanceConfig["plugins"],
  "allowedsources" | "sources"
>;

/** The address of a source the operator allows, or why it can't be used. */
export function sourceAddress(
  { allowedsources, sources }: SourceAddresses,
  source: string,
): string {
  if (!allowedsources.includes(source)) {
    throw new PluginSourceError(
      "not-allowed",
      source,
      "This plugin source is not allowed.",
    );
  }
  if (!Object.hasOwn(sources, source)) {
    throw new PluginSourceError(
      "no-address",
      source,
      "This plugin source has no address.",
    );
  }
  return sources[source].url;
}
