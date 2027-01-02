// SPDX-License-Identifier: LGPL-3.0-only
/** Blocking hooks: the ones that can refuse a save or another change. */
import { HOOK_NAMES, type HookName, uniqueStrings } from "./contracts.ts";

export const isBlocking = (name: string) => name.startsWith("pre-");

/** The blocking hooks among a plugin's declared ones. */
export function guardsOf(hooks: readonly HookName[]): HookName[] {
  return hooks.filter(isBlocking);
}

/** A stored list of blocking hooks. A name this version does not know is an
 * error: ignoring it would drop a guard silently. */
export function blockingHooks(value: unknown): HookName[] {
  const names = uniqueStrings(value, "guards");
  if (
    names.some((name) =>
      !isBlocking(name) || !HOOK_NAMES.includes(name as HookName)
    )
  ) throw new Error("unsupported blocking hook name");
  return names as HookName[];
}
