// SPDX-License-Identifier: LGPL-3.0-only
/** Packet framing: gitprotocol-common, "pkt-line format". */

import { GitReaderError } from "./contract.ts";

/** The special packets are those of gitprotocol-v2, "Packet-Line Framing". */
export type Packet = Uint8Array | "flush" | "delimiter" | "response-end";

export const FLUSH = "0000";
export const DELIMITER = "0001";

const LENGTH_BYTES = 4;
/** The longest packet allowed, with its length digits. */
const MAX_PACKET_BYTES = 65520;
const SPECIAL = ["flush", "delimiter", "response-end"] as const;

export function packetLine(text: string): string {
  const size = new TextEncoder().encode(text).length + LENGTH_BYTES;
  if (size > MAX_PACKET_BYTES) throw new RangeError("text too long for packet");
  return size.toString(16).padStart(LENGTH_BYTES, "0") + text;
}

/**
 * Splits a byte stream into packets, wherever the chunks are cut. Every byte
 * is copied at most once, so a server that sends single bytes costs no more
 * than its bytes. A packet may share memory with its chunk: copy what you keep.
 */
export async function* readPackets(
  chunks: AsyncIterable<Uint8Array>,
): AsyncGenerator<Packet> {
  let digits = 0;
  let size = 0;
  /** A payload that did not fit in one chunk, and how much of it is here. */
  let partial: Uint8Array | null = null;
  let filled = 0;
  for await (const chunk of chunks) {
    let at = 0;
    while (at < chunk.length) {
      if (partial) {
        const piece = chunk.subarray(at, at + partial.length - filled);
        partial.set(piece, filled);
        filled += piece.length;
        at += piece.length;
        if (filled < partial.length) break;
        yield partial;
        partial = null;
        continue;
      }
      size = size * 16 + hexDigit(chunk[at++]);
      if (++digits < LENGTH_BYTES) continue;
      const length = size - LENGTH_BYTES;
      digits = size = 0;
      if (length < 0) {
        const special = SPECIAL[length + LENGTH_BYTES];
        if (!special) throw malformed();
        yield special;
        continue;
      }
      if (length > MAX_PACKET_BYTES - LENGTH_BYTES) throw malformed();
      if (chunk.length - at >= length) {
        yield chunk.subarray(at, at += length);
        continue;
      }
      partial = new Uint8Array(length);
      filled = 0;
    }
  }
  if (digits > 0 || partial) {
    throw new GitReaderError("protocol", "the answer ends inside a packet");
  }
}

function hexDigit(byte: number): number {
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  const letter = byte | 0x20;
  if (letter >= 0x61 && letter <= 0x66) return letter - 0x61 + 10;
  throw malformed();
}

function malformed(): GitReaderError {
  return new GitReaderError("protocol", "the answer has a bad packet length");
}
