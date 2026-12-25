// SPDX-License-Identifier: LGPL-3.0-only
/** Keeps long work from blocking the process it runs in. */

/** Bytes handled before other work in this process gets a turn. */
const WORK_PER_TURN = 1024 * 1024;
/** What a step of work costs besides its bytes, counted as bytes. */
const WORK_PER_STEP = 1024;

/** Reports work that was done. Rejects when the signal was aborted meanwhile. */
export type Turns = (bytes: number, signal?: AbortSignal) => Promise<void>;

/** Lets timers and connections run. A message, because a promise that is
 * already settled would continue before them. */
function nextTurn(Channel: typeof MessageChannel): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new Channel();
    port1.onmessage = () => {
      // Deno keeps a channel's memory for good until both ends are closed.
      port1.close();
      port2.close();
      resolve();
    };
    port2.postMessage(null);
  });
}

/**
 * Counts work, and after enough of it gives up a turn and checks the signal.
 * All who share one count also wait for the same turn: otherwise each of ten
 * calls would do a whole turn's work before the process gets to anything else.
 */
export function createTurns(Channel = MessageChannel): Turns {
  let done = 0;
  let turn: Promise<void> | undefined;
  return async (bytes, signal) => {
    done += bytes + WORK_PER_STEP;
    if (done < WORK_PER_TURN) return;
    turn ??= nextTurn(Channel).then(() => {
      done = 0;
      turn = undefined;
    });
    await turn;
    signal?.throwIfAborted();
  };
}
