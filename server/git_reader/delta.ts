// SPDX-License-Identifier: LGPL-3.0-only
/** Git deltas: an object written as copies from another object plus new bytes
 * ("Deltified representation" in gitformat-pack). */

import { GitReaderError } from "./contract.ts";

/** A position in bytes from the network. Nothing reads at or after `end`. */
export interface Cursor {
  readonly bytes: Uint8Array;
  readonly end: number;
  at: number;
}

export function nextByte(cursor: Cursor): number {
  if (cursor.at >= cursor.end) {
    throw new GitReaderError("bad-object", "The pack data ends too early.");
  }
  return cursor.bytes[cursor.at++];
}

/**
 * Reads a number in git's "size encoding": seven bits a byte, lowest first.
 * `value` and `shift` continue a number whose first bits were already read.
 * It multiplies because `<<` would wrap at 32 bits and turn a huge size into a
 * small or negative one.
 */
export function nextSize(
  cursor: Cursor,
  maxBytes: number,
  value = 0,
  shift = 0,
): number {
  for (;; shift += 7) {
    // Below 2^53 every sum is exact. Zero bytes could go on forever.
    if (shift > 46) {
      throw new GitReaderError("bad-object", "A size in the pack is too long.");
    }
    const byte = nextByte(cursor);
    value += (byte & 0x7f) * 2 ** shift;
    if (value > maxBytes) {
      throw new GitReaderError(
        "limit",
        `An object in the pack is larger than ${maxBytes} bytes.`,
      );
    }
    if (byte < 0x80) return value;
  }
}

function deltaSizes(
  delta: Uint8Array,
  maxBytes: number,
): { cursor: Cursor; baseSize: number; resultSize: number } {
  const cursor = { bytes: delta, end: delta.length, at: 0 };
  // A wrong base size is damage, not a limit: applyDelta compares it.
  const baseSize = nextSize(cursor, Infinity);
  return { cursor, baseSize, resultSize: nextSize(cursor, maxBytes) };
}

/** The size a delta says its result has, to be checked before making it. */
export function deltaResultSize(delta: Uint8Array, maxBytes: number): number {
  return deltaSizes(delta, maxBytes).resultSize;
}

/** A caller may set limits above what this process can hold. */
export function allocate(size: number): Uint8Array {
  try {
    return new Uint8Array(size);
  } catch (cause) {
    throw new GitReaderError(
      "limit",
      `An object of ${size} bytes does not fit in memory.`,
      { cause },
    );
  }
}

/** Below this length a loop is much faster than a view for every copy, which a
 * delta made of one-byte copies would need millions of. */
const SHORT_COPY = 64;

function copyBytes(
  from: Uint8Array,
  start: number,
  length: number,
  to: Uint8Array,
  at: number,
): void {
  if (length >= SHORT_COPY) {
    to.set(from.subarray(start, start + length), at);
  } else {
    for (let i = 0; i < length; i++) to[at + i] = from[start + i];
  }
}

/** Reads the bytes of a copy instruction that `flags` says are present. */
function nextCopyNumber(cursor: Cursor, flags: number, count: number): number {
  let value = 0;
  for (let i = 0; i < count; i++) {
    if (flags & (1 << i)) value += nextByte(cursor) * 2 ** (8 * i);
  }
  return value;
}

/**
 * Applies a delta. Every instruction adds at least one byte, so the work is
 * bounded by the size of the result.
 */
export function applyDelta(
  base: Uint8Array,
  delta: Uint8Array,
  maxBytes: number,
): Uint8Array {
  const { cursor, baseSize, resultSize } = deltaSizes(delta, maxBytes);
  if (baseSize !== base.length) {
    throw new GitReaderError("bad-object", "A delta does not fit its base.");
  }
  const result = allocate(resultSize);
  let filled = 0;
  while (cursor.at < cursor.end) {
    const instruction = nextByte(cursor);
    if (instruction === 0) {
      throw new GitReaderError(
        "bad-object",
        "A delta has an unknown instruction.",
      );
    }
    let source = delta, start: number, length: number;
    if (instruction & 0x80) {
      source = base;
      start = nextCopyNumber(cursor, instruction, 4);
      length = nextCopyNumber(cursor, instruction >> 4, 3) || 0x10000;
    } else {
      length = instruction;
      start = cursor.at;
      cursor.at += length;
    }
    if (start + length > source.length || filled + length > resultSize) {
      throw new GitReaderError(
        "bad-object",
        "A delta reaches outside its base or its result.",
      );
    }
    copyBytes(source, start, length, result, filled);
    filled += length;
  }
  if (filled !== resultSize) {
    throw new GitReaderError(
      "bad-object",
      "A delta makes less than the size it declares.",
    );
  }
  return result;
}
