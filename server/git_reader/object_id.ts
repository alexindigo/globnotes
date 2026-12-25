// SPDX-License-Identifier: LGPL-3.0-only
/** Git object ids: a hash of an object's type, size and content. */

import { createHash } from "node:crypto";
import type { ObjectFormat, ObjectType } from "./contract.ts";

/** Length of an id, and of a pack's checksum, in bytes. */
export const ID_BYTES: Readonly<Record<ObjectFormat, number>> = Object.freeze({
  sha1: 20,
  sha256: 32,
});

const HEX_PAIRS = Array.from(
  { length: 256 },
  (_, byte) => byte.toString(16).padStart(2, "0"),
);

export function hex(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += HEX_PAIRS[byte];
  return text;
}

/** The id git computes for this object ("Object encoding" in gitformat-pack). */
export function objectId(
  format: ObjectFormat,
  type: ObjectType,
  data: Uint8Array,
): string {
  return createHash(format).update(`${type} ${data.length}\0`).update(data)
    .digest("hex");
}

/** Whether the text is a full id as git writes it: lowercase, never short. */
export function isObjectId(format: ObjectFormat, text: string): boolean {
  return text.length === ID_BYTES[format] * 2 && /^[0-9a-f]+$/.test(text);
}
