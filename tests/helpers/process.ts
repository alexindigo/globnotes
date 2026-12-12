// SPDX-License-Identifier: LGPL-3.0-only

import { spawn } from "node:child_process";
import { once } from "node:events";

/**
 * The one launcher for child processes started by server tests.
 *
 * `deno test --parallel` runs test modules as concurrent workers of one OS
 * process; a child that inherited that process's environment would receive
 * whatever another module is configuring at the moment. Every child therefore
 * starts with `clearEnv: true` and an explicit environment: the base below
 * (what a child process needs to run at all) plus exactly the caller's
 * variables. tests/test_isolation_contract_test.ts keeps `new Deno.Command(`
 * inside this file.
 */

/** Variables a child needs to run (tools, caches, scratch space, locale).
 * Copied from the test process only when set; never any GLOBNOTES_*. */
const BASE_KEYS = [
  "PATH",
  "HOME",
  "DENO_DIR",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "TZ",
];

export const DENO = Deno.execPath();

/** Inject only into restricted-Worker fixtures to assert run denial.
 * The caller must reject successful execution; this is not a host launcher. */
export const workerCommandDenialProbeSource =
  `() => new Deno.Command('/usr/bin/true', {clearEnv:true, env:{}}).output()`;

/** The complete environment a child receives. */
export function childEnvironment(
  env: Record<string, string> = {},
): Record<string, string> {
  const base: Record<string, string> = { NO_COLOR: "1" };
  for (const key of BASE_KEYS) {
    const value = Deno.env.get(key);
    if (value !== undefined) base[key] = value;
  }
  return { ...base, ...env };
}

export type ChildOptions = Omit<Deno.CommandOptions, "clearEnv" | "env"> & {
  env?: Record<string, string>;
};

/** A `Deno.Command` with a clean, explicit environment. */
export function command(
  program: string | URL,
  options: ChildOptions = {},
): Deno.Command {
  return new Deno.Command(program, {
    ...options,
    clearEnv: true,
    env: childEnvironment(options.env),
  });
}

/** Lock regression only: explicitly pass a duplicate as fd 3 so the child
 * retains the parent's open file description beyond exec. The child never
 * opens or locks the file itself. */
export function holdInheritedDescriptor(fd: number) {
  const child = spawn("/bin/sh", ["-c", "IFS= read -r release || :"], {
    env: childEnvironment(),
    stdio: ["pipe", "ignore", "inherit", fd],
  });
  const exited = once(child, "close");
  return {
    pid: child.pid,
    release() {
      child.stdin?.end();
      return exited;
    },
  };
}

/** Fence scoped launches after command construction, which can run getters. */
export function spawnCommand(
  program: string | URL,
  options: ChildOptions,
  signal: AbortSignal,
): Deno.ChildProcess {
  const launch = command(program, options);
  signal.throwIfAborted();
  return launch.spawn();
}

/** Start a command in its own POSIX session so its descendants inherit a
 * group that can be signalled even after the original process exits. */
export function spawnCommandGroup(
  program: string | URL,
  { args, cwd, env }: Pick<ChildOptions, "args" | "cwd" | "env">,
  signal: AbortSignal,
) {
  if (Deno.build.os === "windows") {
    throw new TypeError("Owned command groups require POSIX process groups");
  }
  const child = spawnCommand(program, {
    args,
    cwd,
    env,
    detached: true,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }, signal);
  return {
    child,
    kill() {
      try {
        Deno.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    },
  };
}
