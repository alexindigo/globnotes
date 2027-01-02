// SPDX-License-Identifier: LGPL-3.0-only
/** Time for the daily check of plugin sources, moved by the test. */
import { assert } from "@std/assert";
import type { UpdateCheckClock } from "../../server/plugins/update_checks.ts";

export const MINUTE = 60 * 1000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

interface Timer {
  readonly callback: () => unknown;
  readonly every: number;
  due: number;
}

export class UpdateClock implements UpdateCheckClock {
  /** Timers that exist now, and how many ever did. */
  readonly timers = new Map<number, Timer>();
  created = 0;
  #elapsed = 0;

  /** `date` is the date at this start, 2027-01-10T08:00:00Z by default. Change
   * it for a clock that is set. */
  constructor(public date = Date.UTC(2027, 0, 10, 8)) {}

  wall = () => this.date;
  readonly scheduler: UpdateCheckClock["scheduler"] = {
    now: () => this.#elapsed,
    setInterval: (callback, every) => {
      const id = ++this.created;
      this.timers.set(id, { callback, every, due: this.#elapsed + every });
      return id as unknown as ReturnType<typeof setInterval>;
    },
    clearInterval: (id) => void this.timers.delete(id as unknown as number),
    setTimeout: () => {
      throw new Error("The daily check uses one interval");
    },
    clearTimeout() {},
  };

  #move(milliseconds: number): void {
    assert(milliseconds >= 0);
    this.#elapsed += milliseconds;
    this.date += milliseconds;
  }

  /** Lets time pass. What a timer starts has ended before the next moment. */
  async pass(milliseconds: number): Promise<void> {
    const end = this.#elapsed + milliseconds;
    for (;;) {
      const [next] = [...this.timers.values()]
        .filter(({ due }) => due <= end).sort((a, b) => a.due - b.due);
      if (!next) break;
      this.#move(next.due - this.#elapsed);
      next.due += next.every;
      await next.callback();
    }
    this.#move(end - this.#elapsed);
  }
}
