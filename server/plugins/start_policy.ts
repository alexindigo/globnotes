// SPDX-License-Identifier: LGPL-3.0-only
/** One policy for a failed plugin start or a lost Worker, shared by render
 * plugins, services and sync drivers: what is retried, when, and what the log
 * says. Owners keep admission; this module never starts or stops a host. */
import { logger } from "../logger.ts";
import type { ObservedClock } from "../observed_time.ts";
import { PLUGIN_LIMITS } from "./contracts.ts";

export type StartRole = "render" | "service" | "sync";
/** The host's own classification. Only the first four can pass by themselves. */
export type StartFailureKind =
  | "start-limit"
  | "crashed"
  | "silent"
  | "call-limit"
  | "plugin-error"
  | "refused";
/** `scheduled`: tried again by itself. `manual`: it could pass, but repeating
 * the plugin's startup work needs a person. `none`: trying again cannot help. */
export type StartRetry = "scheduled" | "manual" | "none";
export interface StartFailureView {
  detail: string;
  retry: StartRetry;
}

export class StartFailure extends Error {
  constructor(
    detail: string,
    readonly kind: StartFailureKind,
    /** False only when the host never told the Worker to run plugin code. */
    readonly activated = true,
  ) {
    super(detail);
    this.name = "StartFailure";
  }
}

export const FIRST_RETRY_MS = 5_000;
export const MAX_RETRY_MS = 300_000;

/** 5 s, doubling to 5 min. `failures` is the number of earlier failures. */
export function retryDelay(failures: number): number {
  return Math.min(FIRST_RETRY_MS * 2 ** failures, MAX_RETRY_MS);
}

export function startFailure(error: unknown, fallback: string): StartFailure {
  if (error instanceof StartFailure) return error;
  return new StartFailure(
    error instanceof Error ? error.message : fallback,
    "refused",
  );
}

export function startRetry(
  role: StartRole,
  failure: StartFailure,
  restartSafe = false,
): StartRetry {
  if (failure.kind === "plugin-error" || failure.kind === "refused") {
    return "none";
  }
  return role !== "service" || !failure.activated || restartSafe
    ? "scheduled"
    : "manual";
}

/** Plain wording for people. Refusals and plugin errors keep their own text. */
export function failureReason(failure: StartFailure): string {
  switch (failure.kind) {
    case "start-limit":
      return "it did not start in time";
    case "crashed":
      return "it crashed";
    case "silent":
      return "it stopped responding";
    case "call-limit":
      return "one of its tasks took too long";
    default:
      return failure.message;
  }
}

/** A plugin's own error text can quote notes or settings: never log it. */
function loggedReason(failure: StartFailure): string {
  return failure.kind === "plugin-error"
    ? "its own code failed"
    : failureReason(failure);
}

const label = (vault: string, id: string, role: StartRole) =>
  `plugin '${id}' (${role}) in vault '${vault}'`;

export function failureLine(
  vault: string,
  id: string,
  role: StartRole,
  failure: StartFailure,
  nextMs: number | null,
): string {
  return `${label(vault, id, role)} failed: ${loggedReason(failure)}; ${
    nextMs === null
      ? "not tried again by itself"
      : `next attempt in ${Math.round(nextMs / 1000)} s`
  }`;
}

export function runningLine(
  vault: string,
  id: string,
  role: StartRole,
  failures: number,
): string {
  return `${label(vault, id, role)} is running again after ${failures} failed ${
    failures === 1 ? "attempt" : "attempts"
  }`;
}

interface Turn {
  attempt(): Promise<unknown>;
  clock: ObservedClock;
  /** Cancels the turn's own time limit. */
  release?: () => void;
}
/** Later attempts run one at a time, first due first served: plugins that were
 * all too slow together would otherwise be too slow together again. A turn lasts
 * until its attempt settles, its owner ends it or the start limit has passed: a
 * vault whose queue or disk is stuck must not hold the other vaults' retries.
 * Such an attempt continues without the turn. */
export class StartTurns {
  #active: Turn | null = null;
  #waiting: Turn[] = [];
  #scheduled = false;

  /** Queue one attempt. The result ends it: out of the queue, or turn over. */
  take(attempt: () => Promise<unknown>, clock: ObservedClock): () => void {
    const turn: Turn = { attempt, clock };
    this.#waiting.push(turn);
    this.#schedule();
    return () => this.#end(turn);
  }
  #end(turn: Turn): void {
    turn.release?.();
    turn.release = undefined;
    if (this.#active === turn) this.#active = null;
    else this.#waiting = this.#waiting.filter((waiting) => waiting !== turn);
    this.#schedule();
  }
  /** The next turn starts after the current step, so a vault that closes ends
   * all of its attempts before any of them could get the turn it frees. */
  #schedule(): void {
    if (this.#scheduled) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      if (this.#active) return;
      const turn = this.#waiting.shift();
      if (!turn) return;
      this.#active = turn;
      const end = () => this.#end(turn);
      turn.release = turn.clock.deadline(PLUGIN_LIMITS.activationMs, end);
      (async () => await turn.attempt())().then(end, end);
    });
  }
}
/** Shared by every vault and by render plugins and services. */
const serverTurns = new StartTurns();

interface Track {
  failures: number;
  /** Failures since it last ran, for the "running again" line. */
  unreported: number;
  /** Ends the current stage: the delay, the wait for a turn, the attempt that
   * has the turn, or the steady period of a running plugin. */
  cancel?: () => void;
}

/** One owner's retry schedule: at most one later attempt per plugin. */
export class StartRetries {
  readonly #tracks = new Map<string, Track>();
  constructor(
    private readonly role: StartRole,
    private readonly vault: string,
    private readonly clock: ObservedClock,
    private readonly turns: StartTurns = serverTurns,
  ) {}

  /** Log one failed attempt or lost Worker; plan `retry` when it can pass. It
   * settles when that attempt is over, or at once if it was not admitted. */
  failed(
    id: string,
    failure: StartFailure,
    retry: () => Promise<unknown>,
    restartSafe = false,
  ): StartFailureView {
    const track = this.#tracks.get(id) ??
      { failures: 0, unreported: 0 };
    this.#tracks.set(id, track);
    track.cancel?.();
    track.cancel = undefined;
    const decision = startRetry(this.role, failure, restartSafe);
    const delay = decision === "scheduled" ? retryDelay(track.failures) : null;
    track.failures++;
    track.unreported++;
    logger.error(failureLine(this.vault, id, this.role, failure, delay));
    if (delay !== null) {
      track.cancel = this.clock.deadline(delay, () => {
        track.cancel = this.turns.take(retry, this.clock);
      });
    }
    return { detail: failureReason(failure), retry: decision };
  }

  /** The plugin reached ready. True when it came back after a failure. Only
   * five minutes without a loss reset the delays: a plugin that is lost right
   * after each start must not be started every 5 seconds. */
  running(id: string): boolean {
    const track = this.#tracks.get(id);
    if (!track) return false;
    track.cancel?.();
    track.cancel = this.clock.deadline(MAX_RETRY_MS, () => {
      track.cancel = undefined;
      track.failures = 0;
    });
    const failures = track.unreported;
    track.unreported = 0;
    if (!failures) return false;
    logger.info(runningLine(this.vault, id, this.role, failures));
    return true;
  }

  /** The owner ended or was replaced: its schedule and history end with it. */
  forget(id: string): void {
    this.#tracks.get(id)?.cancel?.();
    this.#tracks.delete(id);
  }

  close(): void {
    for (const id of [...this.#tracks.keys()]) this.forget(id);
  }
}
