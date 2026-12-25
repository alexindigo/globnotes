// SPDX-License-Identifier: LGPL-3.0-only
/**
 * Builds git objects and packs byte by byte (gitformat-pack), valid ones and
 * deliberately wrong ones. It shares no code with server/git_reader, so a test
 * that compares the two notices when either misreads the format.
 */

import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import type {
  ObjectFormat,
  ObjectType,
} from "../../server/git_reader/contract.ts";

type Bytes = Uint8Array<ArrayBuffer>;

const encoder = new TextEncoder();

/** Joins byte arrays and texts (as UTF-8). */
export function bytes(...parts: (Uint8Array | string)[]): Bytes {
  const arrays = parts.map((part) =>
    typeof part === "string" ? encoder.encode(part) : part
  );
  const joined = new Uint8Array(
    arrays.reduce((length, part) => length + part.length, 0),
  );
  let at = 0;
  for (const part of arrays) {
    joined.set(part, at);
    at += part.length;
  }
  return joined;
}

/** The raw bytes of a hexadecimal object id. */
export function idBytes(id: string): Bytes {
  return Uint8Array.from(
    id.match(/../g) ?? [],
    (pair) => Number.parseInt(pair, 16),
  );
}

/** The id git gives this object. */
export function gitId(
  format: ObjectFormat,
  type: ObjectType,
  data: Uint8Array,
): string {
  return createHash(format).update(`${type} ${data.length}\0`).update(data)
    .digest("hex");
}

export interface TreeEntry {
  /** As git writes it: "100644", "100755", "40000", "120000", "160000". */
  mode: string;
  name: string | Uint8Array;
  id: string;
}

/** A tree's content, with the entries in the given order. */
export function treeData(entries: readonly TreeEntry[]): Bytes {
  return bytes(
    ...entries.flatMap(({ mode, name, id }) => [
      `${mode} `,
      name,
      "\0",
      idBytes(id),
    ]),
  );
}

/** A commit's content, with a fixed author and time. */
export function commitData(
  tree: string,
  { parents = [], message = "test\n" }: {
    parents?: readonly string[];
    message?: string;
  } = {},
): Bytes {
  const person = "Test <test@example.invalid> 1700000000 +0000";
  return bytes(
    `tree ${tree}\n`,
    ...parents.map((parent) => `parent ${parent}\n`),
    `author ${person}\ncommitter ${person}\n\n${message}`,
  );
}

/** A zlib stream (RFC 1950, 1951) of stored blocks: first `emptyBlocks` that
 * give nothing and take five bytes each, then the data. */
export function storedStream(data: Uint8Array, emptyBlocks = 0): Bytes {
  const block = (part: Uint8Array, last: boolean) => {
    const head = new Uint8Array(5);
    const view = new DataView(head.buffer);
    view.setUint8(0, last ? 1 : 0);
    view.setUint16(1, part.length, true);
    view.setUint16(3, ~part.length & 0xffff, true);
    return [head, part];
  };
  const empty = new Uint8Array(emptyBlocks * 5);
  for (let at = 0; at < empty.length; at += 5) {
    empty.set([0, 0, 0, 255, 255], at);
  }
  const blocks: Uint8Array[] = [];
  for (let at = 0; at === 0 || at < data.length; at += 0xffff) {
    blocks.push(
      ...block(data.subarray(at, at + 0xffff), at + 0xffff >= data.length),
    );
  }
  const sum = deflateSync(data).subarray(-4);
  return bytes(Uint8Array.of(0x78, 0x01), empty, ...blocks, sum);
}

const TYPE_NUMBERS = {
  commit: 1,
  tree: 2,
  blob: 3,
  tag: 4,
  "ofs-delta": 6,
  "ref-delta": 7,
} as const;

export interface PackEntry {
  /** A number writes that type as is, such as the invalid 0 and 5. */
  type: keyof typeof TYPE_NUMBERS | number;
  /** The object, or the instructions of a delta (see `deltaData`). */
  data: Uint8Array;
  /** ofs-delta: position of the base in the entry list. */
  baseIndex?: number;
  /** ofs-delta: distance to write instead of the one to `baseIndex`. */
  distance?: number;
  /** ref-delta: id of the base. */
  base?: string;
  /** Size to declare instead of the real one. */
  size?: number;
  /** Bytes to write instead of `data` compressed by zlib. */
  compressed?: Uint8Array;
  /** Bytes to write instead of the type, the size and the base. */
  header?: Uint8Array;
}

export function entry(
  type: ObjectType,
  data: Uint8Array | string,
): PackEntry {
  return { type, data: bytes(data) };
}

export type DeltaInstruction =
  | { copy: readonly [offset: number, length: number] }
  | { insert: Uint8Array | string };

/** A size as deltas write it: seven bits a byte, lowest first. */
export function sizeNumber(value: number): Bytes {
  const out = [value % 128];
  while ((value = Math.floor(value / 128)) > 0) {
    out[out.length - 1] |= 0x80;
    out.push(value % 128);
  }
  return Uint8Array.from(out);
}

/** A copy instruction in its shortest form: zero bytes are left out. */
function copyInstruction(offset: number, length: number): Bytes {
  // A length of 0x10000 is written as no length at all.
  const size = length === 0x10000 ? 0 : length;
  const out = [0x80];
  for (let bit = 0; bit < 7; bit++) {
    const byte = bit < 4
      ? Math.floor(offset / 2 ** (8 * bit)) % 256
      : Math.floor(size / 2 ** (8 * (bit - 4))) % 256;
    if (byte === 0) continue;
    out[0] |= 1 << bit;
    out.push(byte);
  }
  return Uint8Array.from(out);
}

/** A delta. An insert is at most 127 bytes and a copy below 16 MiB. */
export function deltaData(
  baseSize: number,
  resultSize: number,
  instructions: readonly DeltaInstruction[],
): Bytes {
  return bytes(
    sizeNumber(baseSize),
    sizeNumber(resultSize),
    ...instructions.flatMap((instruction) => {
      if ("copy" in instruction) return [copyInstruction(...instruction.copy)];
      const inserted = bytes(instruction.insert);
      return [Uint8Array.of(inserted.length), inserted];
    }),
  );
}

/** The type and size that start an entry. */
function entryStart(type: number, size: number): Bytes {
  const out = [(type << 4) | (size % 16)];
  for (let rest = Math.floor(size / 16); rest > 0;) {
    out[out.length - 1] |= 0x80;
    out.push(rest % 128);
    rest = Math.floor(rest / 128);
  }
  return Uint8Array.from(out);
}

/** The distance of an ofs-delta: highest seven bits first, with one added for
 * every continued byte ("offset encoding" in gitformat-pack). */
function distanceNumber(value: number): Bytes {
  const out = [value % 128];
  while ((value = Math.floor(value / 128)) > 0) {
    value--;
    out.unshift(0x80 | (value % 128));
  }
  return Uint8Array.from(out);
}

function entryHeader(
  { type, data, baseIndex = 0, distance, base = "", size, header }: PackEntry,
  offset: number,
  offsets: readonly number[],
): Bytes {
  if (header) return bytes(header);
  const start = entryStart(
    typeof type === "number" ? type : TYPE_NUMBERS[type],
    size ?? data.length,
  );
  if (type === "ofs-delta") {
    return bytes(
      start,
      distanceNumber(distance ?? offset - offsets[baseIndex]),
    );
  }
  return type === "ref-delta" ? bytes(start, idBytes(base)) : start;
}

export interface PackFaults {
  signature?: string;
  version?: number;
  /** Number of objects to announce instead of the real one. */
  count?: number;
  /** Bytes between the last object and the checksum. */
  trailing?: Uint8Array;
}

/** A whole pack, with a checksum that is right even when the rest is not. */
export function buildPack(
  format: ObjectFormat,
  entries: readonly PackEntry[],
  faults: PackFaults = {},
): Bytes {
  const head = bytes(faults.signature ?? "PACK", new Uint8Array(8));
  const view = new DataView(head.buffer);
  view.setUint32(4, faults.version ?? 2);
  view.setUint32(8, faults.count ?? entries.length);
  const parts: Uint8Array[] = [head];
  const offsets: number[] = [];
  let offset = head.length;
  for (const item of entries) {
    const header = entryHeader(item, offset, offsets);
    const compressed = item.compressed ?? deflateSync(item.data);
    offsets.push(offset);
    parts.push(header, compressed);
    offset += header.length + compressed.length;
  }
  return sealPack(format, bytes(...parts, faults.trailing ?? ""));
}

/** Appends the checksum of everything before it. */
export function sealPack(format: ObjectFormat, body: Uint8Array): Bytes {
  return bytes(body, createHash(format).update(body).digest());
}
