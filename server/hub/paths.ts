// SPDX-License-Identifier: LGPL-3.0-only
import { createHmac } from "node:crypto";
import * as path from "@std/path";

/** Staging names are reserved in every tracked namespace. */
export const STAGING_PREFIX = ".globnotes-staging-";
export const isStagingName = (name: string): boolean =>
  path.basename(name).startsWith(STAGING_PREFIX);
/** Exactly a name the server gives a staging file. Only such a file may be
 * removed as a leftover; the whole prefix is reserved. */
export const isStagingFileName = (name: string): boolean =>
  /^\.globnotes-staging-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(
    name,
  );

export const pathKey = (value: string): string => value.normalize("NFC");
export function anonymousPath(secret: string, value: string): string {
  return createHmac(
    "sha256",
    new Uint8Array(secret.match(/../g)!.map((v) => parseInt(v, 16))),
  ).update(pathKey(value)).digest("hex");
}
export function within(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.SEPARATOR}`) &&
      !path.isAbsolute(relative));
}
