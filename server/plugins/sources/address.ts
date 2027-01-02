// SPDX-License-Identifier: LGPL-3.0-only
import type { InstanceConfig } from "../../config/schema.ts";
import { PluginSourceError } from "./errors.ts";

export type SourceAddresses = Pick<
  InstanceConfig["plugins"],
  "allowedsources" | "sources"
>;

/** Why a source brings nothing new to this server: the operator does not allow
 * it, or it has no address. */
export function sourceProblem(
  { allowedsources, sources }: SourceAddresses,
  source: string,
): PluginSourceError | undefined {
  if (!allowedsources.includes(source)) {
    return new PluginSourceError(
      "not-allowed",
      source,
      "This plugin source is not allowed.",
    );
  }
  if (!Object.hasOwn(sources, source)) {
    return new PluginSourceError(
      "no-address",
      source,
      "This plugin source has no address.",
    );
  }
}

/** The address of a source the operator allows, or why it can't be used. */
export function sourceAddress(
  addresses: SourceAddresses,
  source: string,
): string {
  const problem = sourceProblem(addresses, source);
  if (problem) throw problem;
  return addresses.sources[source].url;
}
