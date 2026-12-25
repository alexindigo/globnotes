// SPDX-License-Identifier: LGPL-3.0-only
/** Reads a whole git pack in memory (gitformat-pack, version 2). */

import { createHash } from "node:crypto";
import { createInflate, inflateSync } from "node:zlib";
import {
  type GitObject,
  GitReaderError,
  type Limits,
  type ObjectFormat,
  type ObjectType,
} from "./contract.ts";
import {
  allocate,
  applyDelta,
  type Cursor,
  deltaResultSize,
  nextByte,
  nextSize,
} from "./delta.ts";
import { hex, ID_BYTES, objectId } from "./object_id.ts";
import { createTurns } from "./turns.ts";

const HEAD_BYTES = 12;
const SIGNATURE = 0x5041434b; // "PACK"

const OBJECT_TYPES: Readonly<Record<number, ObjectType>> = {
  1: "commit",
  2: "tree",
  3: "blob",
  4: "tag",
};
const OFS_DELTA = 6;
const REF_DELTA = 7;

/** Bytes of a pack that are hashed in one step. */
const HASH_STEP_BYTES = 1024 * 1024;

/** Objects above this size are unpacked in pieces, with turns between them. */
const LARGE_OBJECT_BYTES = 256 * 1024;
/** Bytes of a large object's zlib stream that are unpacked in one step. */
const PIECE_BYTES = 64 * 1024;
/** Work of unpacking one byte of a zlib stream. A few bytes can hold a whole
 * set of code tables, which cost far more than the bytes they give. */
const WORK_PER_INPUT_BYTE = 16;

/** Where a delta's base is: an offset in this pack, or an object id. */
type BaseKey = number | string;

interface Entry {
  /** Where the entry starts in the pack. */
  readonly offset: number;
  readonly data: Uint8Array;
  /** Set for a whole object. */
  readonly type?: ObjectType;
  /** Set for a delta. */
  readonly baseKey?: BaseKey;
}

interface Resolved extends GitObject {
  /** Deltas that were applied to make this object. */
  readonly depth: number;
}

type Work = (bytes: number) => Promise<void>;

export interface ReadPackOptions {
  readonly format: ObjectFormat;
  readonly limits: Limits;
  /** Called with every size before that many bytes are made. Throws to stop. */
  readonly spend: (inflatedBytes: number) => void;
  readonly signal?: AbortSignal;
}

/** Checks a pack's first 12 bytes, which arrive long before the rest. */
export function packObjectCount(head: Uint8Array, maxObjects: number): number {
  if (head.length < HEAD_BYTES) {
    throw new GitReaderError("bad-object", "The pack is cut off.");
  }
  const view = new DataView(head.buffer, head.byteOffset, HEAD_BYTES);
  if (view.getUint32(0) !== SIGNATURE) {
    throw new GitReaderError("bad-object", "The data is not a git pack.");
  }
  const version = view.getUint32(4);
  if (version !== 2) {
    throw new GitReaderError(
      "unsupported",
      `Git pack version ${version} is not supported.`,
    );
  }
  const count = view.getUint32(8);
  if (count > maxObjects) {
    throw new GitReaderError(
      "limit",
      `The pack has ${count} objects; the limit is ${maxObjects}.`,
    );
  }
  return count;
}

async function checkPackSum(
  pack: Uint8Array,
  end: number,
  format: ObjectFormat,
  work: Work,
): Promise<void> {
  const hash = createHash(format);
  for (let at = 0; at < end; at += HASH_STEP_BYTES) {
    const part = pack.subarray(at, Math.min(at + HASH_STEP_BYTES, end));
    hash.update(part);
    await work(part.length);
  }
  if (hash.digest("hex") !== hex(pack.subarray(end))) {
    throw new GitReaderError("bad-object", "The pack's checksum is wrong.");
  }
}

/** Reads the distance of an ofs-delta ("offset encoding" in gitformat-pack). */
function nextBaseOffset(
  cursor: Cursor,
  offset: number,
  starts: ReadonlySet<number>,
): number {
  let byte = nextByte(cursor);
  let distance = byte & 0x7f;
  // Every further byte multiplies the distance, so this ends after a few.
  while (byte & 0x80 && distance <= offset) {
    byte = nextByte(cursor);
    distance = (distance + 1) * 128 + (byte & 0x7f);
  }
  // Only earlier objects are in `starts`: not this one, and nothing between.
  if (!starts.has(offset - distance)) {
    throw new GitReaderError(
      "bad-object",
      "A delta's base is not an earlier object in the pack.",
    );
  }
  return offset - distance;
}

function nextBaseId(cursor: Cursor, format: ObjectFormat): string {
  const start = cursor.at;
  cursor.at += ID_BYTES[format];
  if (cursor.at > cursor.end) {
    throw new GitReaderError("bad-object", "The pack data ends too early.");
  }
  return hex(cursor.bytes.subarray(start, cursor.at));
}

function notUnpacked(cause: unknown): GitReaderError {
  return new GitReaderError(
    "bad-object",
    "An object in the pack cannot be unpacked.",
    { cause },
  );
}

function wrongSize(): GitReaderError {
  return new GitReaderError(
    "bad-object",
    "An object in the pack does not have its declared size.",
  );
}

interface Inflated {
  readonly data: Uint8Array;
  /** Bytes of the input that the zlib stream took. */
  readonly used: number;
}

/** Inflates the zlib stream at the start of `input` in one step. */
function inflateAtOnce(input: Uint8Array, size: number): Inflated {
  let inflated: { buffer: Uint8Array; engine: { bytesWritten: number } };
  try {
    // One byte more than declared is enough to notice a longer stream, so a
    // small declared size cannot hide a large one. `info` also returns the
    // engine, which knows how much input it used; its types omit that.
    inflated = inflateSync(input, {
      info: true,
      chunkSize: Math.max(64, size + 1),
      maxOutputLength: size + 1,
    }) as unknown as typeof inflated;
  } catch (cause) {
    throw notUnpacked(cause);
  }
  if (inflated.buffer.length !== size) throw wrongSize();
  // A copy: zlib's result is part of a larger shared buffer, which a small
  // object would otherwise keep in memory.
  return {
    data: new Uint8Array(inflated.buffer),
    used: inflated.engine.bytesWritten,
  };
}

/**
 * Does the same with other work of this process between the pieces. Only the
 * events of the zlib stream say how it went: the callback of a write also comes
 * after an error, and a stream whose last byte ends a piece looks unfinished
 * until `end()` asks.
 */
async function inflateInPieces(
  input: Uint8Array,
  size: number,
  work: Work,
): Promise<Inflated> {
  const data = allocate(size);
  let filled = 0;
  let complete = false;
  let failure: unknown;
  const engine = createInflate({ chunkSize: PIECE_BYTES });
  const closed = new Promise<void>((resolve) => engine.once("close", resolve));
  engine.on("error", (error) => failure = error);
  engine.on("end", () => complete = true);
  engine.on("data", (part: Uint8Array) => {
    if (filled + part.length <= size) data.set(part, filled);
    else engine.destroy();
    filled += part.length;
  });
  try {
    // It takes less than it was given once its stream has ended or failed.
    for (
      let given = 0;
      given < input.length && engine.bytesWritten === given &&
      !engine.destroyed;
    ) {
      const piece = input.subarray(given, given + PIECE_BYTES);
      const filledBefore = filled;
      const written = new Promise<void>((resolve) =>
        engine.write(piece, () => resolve())
      );
      await Promise.race([written, closed]);
      given += piece.length;
      await work(piece.length * WORK_PER_INPUT_BYTE + filled - filledBefore);
    }
    engine.end();
    await closed;
  } finally {
    engine.destroy();
  }
  if (filled > size || complete && filled < size) throw wrongSize();
  if (!complete) throw notUnpacked(failure);
  return { data, used: engine.bytesWritten };
}

/** Inflates the next zlib stream, which must give exactly `size` bytes. */
async function nextInflated(
  cursor: Cursor,
  size: number,
  work: Work,
): Promise<Uint8Array> {
  // zlib needs little more than the size of what cannot be compressed. Without
  // a bound, a stream of empty blocks could go on through the whole pack.
  const bound = Math.min(cursor.end, cursor.at + 2 * size + 1024);
  const input = cursor.bytes.subarray(cursor.at, bound);
  if (size > LARGE_OBJECT_BYTES) {
    const { data, used } = await inflateInPieces(input, size, work);
    cursor.at += used;
    return data;
  }
  const { data, used } = inflateAtOnce(input, size);
  cursor.at += used;
  await work(size + used * WORK_PER_INPUT_BYTE);
  return data;
}

async function nextEntry(
  cursor: Cursor,
  starts: ReadonlySet<number>,
  { format, limits, spend }: ReadPackOptions,
  work: Work,
): Promise<Entry> {
  const offset = cursor.at;
  const first = nextByte(cursor);
  const typeNumber = (first >> 4) & 7;
  // The first byte holds four bits of the size; the rest follow.
  const size = first & 0x80
    ? nextSize(cursor, limits.objectBytes, first & 15, 4)
    : first & 15;
  const type = OBJECT_TYPES[typeNumber];
  let baseKey: BaseKey | undefined;
  if (typeNumber === OFS_DELTA) {
    baseKey = nextBaseOffset(cursor, offset, starts);
  } else if (typeNumber === REF_DELTA) {
    baseKey = nextBaseId(cursor, format);
  } else if (type === undefined) {
    throw new GitReaderError(
      "bad-object",
      `The pack has an object of unknown type ${typeNumber}.`,
    );
  }
  if (size > limits.objectBytes) {
    throw new GitReaderError(
      "limit",
      `An object in the pack is larger than ${limits.objectBytes} bytes.`,
    );
  }
  spend(size);
  const data = await nextInflated(cursor, size, work);
  return { offset, type, baseKey, data };
}

function applyEntry(
  base: Resolved,
  delta: Uint8Array,
  { limits, spend }: ReadPackOptions,
): Resolved {
  const depth = base.depth + 1;
  if (depth > limits.deltaDepth) {
    throw new GitReaderError(
      "limit",
      `An object in the pack needs more than ${limits.deltaDepth} deltas.`,
    );
  }
  spend(deltaResultSize(delta, limits.objectBytes));
  return {
    type: base.type,
    data: applyDelta(base.data, delta, limits.objectBytes),
    depth,
  };
}

/** Objects made so far, and the deltas that wait for one that is not. */
interface Progress {
  readonly made: Map<BaseKey, Resolved>;
  readonly waiting: Map<BaseKey, Entry[]>;
}

/** Records an object under its offset and its id. If the pack repeats an
 * object, the copy made with fewer deltas serves both, and is given back. */
function record(
  made: Map<BaseKey, Resolved>,
  offset: number,
  object: Resolved,
  format: ObjectFormat,
): { readonly id: string; readonly kept: Resolved } {
  const id = objectId(format, object.type, object.data);
  const known = made.get(id);
  const kept = known && known.depth <= object.depth ? known : object;
  made.set(offset, kept);
  made.set(id, kept);
  return { id, kept };
}

/**
 * Records an object and makes every delta that waited for it, and for those in
 * turn. A list instead of recursion, because the pack decides how long the
 * chain is. Every entry is made once, so the work follows what was spent.
 */
async function recordWithWaiting(
  offset: number,
  object: Resolved,
  { made, waiting }: Progress,
  options: ReadPackOptions,
  work: Work,
): Promise<void> {
  const next: { entry: Entry; base: Resolved }[] = [];
  for (;;) {
    const { id, kept } = record(made, offset, object, options.format);
    await work(object.data.length);
    for (const key of [offset, id]) {
      for (const entry of waiting.get(key) ?? []) {
        next.push({ entry, base: kept });
      }
      waiting.delete(key);
    }
    const ready = next.pop();
    if (!ready) return;
    offset = ready.entry.offset;
    object = applyEntry(ready.base, ready.entry.data, options);
  }
}

/**
 * Reads every object of a pack. The keys are computed from the objects' own
 * bytes, so looking up a trusted id can only give the content it names.
 */
export async function readPack(
  pack: Uint8Array,
  options: ReadPackOptions,
): Promise<ReadonlyMap<string, GitObject>> {
  const { format, limits, signal } = options;
  signal?.throwIfAborted();
  const count = packObjectCount(pack, limits.objects);
  const end = pack.length - ID_BYTES[format];
  if (end < HEAD_BYTES) {
    throw new GitReaderError("bad-object", "The pack is cut off.");
  }
  const turns = createTurns();
  const work: Work = (bytes) => turns(bytes, signal);
  await checkPackSum(pack, end, format, work);

  const cursor: Cursor = { bytes: pack, at: HEAD_BYTES, end };
  const starts = new Set<number>();
  const progress: Progress = { made: new Map(), waiting: new Map() };
  const { made, waiting } = progress;
  for (let n = 0; n < count; n++) {
    const entry = await nextEntry(cursor, starts, options, work);
    starts.add(entry.offset);
    let object: Resolved;
    if (entry.type !== undefined) {
      object = { type: entry.type, data: entry.data, depth: 0 };
    } else {
      const base = made.get(entry.baseKey!);
      if (!base) {
        const others = waiting.get(entry.baseKey!);
        if (others) others.push(entry);
        else waiting.set(entry.baseKey!, [entry]);
        continue;
      }
      object = applyEntry(base, entry.data, options);
    }
    await recordWithWaiting(entry.offset, object, progress, options, work);
  }
  if (cursor.at !== end) {
    throw new GitReaderError(
      "bad-object",
      "The pack has data after its last object.",
    );
  }
  if (waiting.size > 0) {
    throw new GitReaderError(
      "bad-object",
      "A delta's base is missing from the pack.",
    );
  }
  const objects = new Map<string, GitObject>();
  for (const [key, { type, data }] of made) {
    if (typeof key === "string") objects.set(key, { type, data });
  }
  return objects;
}
