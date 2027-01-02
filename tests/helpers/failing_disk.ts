// SPDX-License-Identifier: LGPL-3.0-only
/** Ways to make a file write fail: a disk that is really full, and a write
 * that the system refuses part way. */
import { fromFileUrl } from "@std/path";
import type { FixtureScope } from "./fixture_scope.ts";
import { captureOwnedCommand } from "./owned_child.ts";
import { DENO } from "./process_values.ts";

/** What one scenario of full_disk_child.ts saw. It runs in its own process:
 * only full permissions open the container's small memory disk. */
export async function onFullDisk(scope: FixtureScope, scenario: string) {
  const { status, stdout, stderr } = await captureOwnedCommand(scope, DENO, {
    args: [
      "run",
      "--cached-only",
      "--unstable-worker-options",
      "--allow-all",
      fromFileUrl(new URL("./full_disk_child.ts", import.meta.url)),
      scenario,
    ],
  });
  const result = /^RESULT (.*)$/m.exec(stdout)?.[1];
  if (!status.success || result === undefined) {
    throw new Error(`Full disk scenario '${scenario}' failed: ${stderr}`);
  }
  return JSON.parse(result);
}

export function systemError(code: string, number: number): Error {
  return Object.assign(new Error(`${code} (os error ${number})`), { code });
}

/** While `run` works, writing to `file` fails once for each fault: after
 * `after` more bytes with its error, and after its `first` effect. Later
 * writes work normally. */
export async function withWriteFaults<T>(
  file: string,
  faults: { after: number; error: Error; first?: () => void }[],
  run: () => T | Promise<T>,
): Promise<T> {
  const pending = faults.map((fault) => ({ ...fault }));
  const open = Deno.openSync;
  Deno.openSync = (name, options) => {
    const handle = open(name, options);
    if (!options?.write || String(name) !== file) return handle;
    const write = handle.writeSync.bind(handle);
    handle.writeSync = (bytes) => {
      const [fault] = pending;
      if (!fault) return write(bytes);
      if (fault.after <= 0) {
        pending.shift();
        fault.first?.();
        throw fault.error;
      }
      const count = write(bytes.subarray(0, fault.after));
      fault.after -= count;
      return count;
    };
    return handle;
  };
  try {
    const result = await run();
    if (pending.length) throw new Error("A planned write fault never happened");
    return result;
  } finally {
    Deno.openSync = open;
  }
}

/** While `run` works, hard links are refused with `error` (if any), after
 * `first`: what another program does at that moment. */
export async function withLinks<T>(
  { first, error }: { first?: (target: string) => void; error?: Error },
  run: () => T | Promise<T>,
): Promise<T> {
  const link = Deno.linkSync;
  Deno.linkSync = (from, to) => {
    first?.(String(to));
    if (error) throw error;
    link(from, to);
  };
  try {
    return await run();
  } finally {
    Deno.linkSync = link;
  }
}
