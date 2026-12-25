// SPDX-License-Identifier: LGPL-3.0-only
/** Commits, folder listings and the names in them. Everything here is hostile. */

import { GitReaderError, type Limits, type ObjectFormat } from "./contract.ts";
import { hex, ID_BYTES, isObjectId } from "./object_id.ts";

/** `other` is a link, a submodule or a mode git does not define. */
type EntryKind = "file" | "executable" | "folder" | "other";

export interface TreeEntry {
  readonly name: string;
  readonly kind: EntryKind;
  readonly id: string;
}

/** An entry as stored. The bytes are views into the tree object. */
interface RawEntry {
  readonly mode: number;
  readonly name: Uint8Array;
  readonly id: Uint8Array;
  /** Bytes of the whole entry. */
  readonly size: number;
}

const NAME_BYTES = 255;
/** Six, and a leading zero. */
const MODE_DIGITS = 7;
const SPACE = 0x20;
const encoder = new TextEncoder();
// ignoreBOM keeps a leading U+FEFF: dropping it would hide part of a name.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const lossy = new TextDecoder("utf-8", { ignoreBOM: true });
const latin1 = new TextDecoder("latin1");

const damaged = (message: string) => new GitReaderError("bad-object", message);
const unsafe = (message: string) => new GitReaderError("unsafe-path", message);

/**
 * A name for an error message, short whatever its length. JSON alone leaves
 * characters as they are that control a terminal or change the text's order.
 */
export function quoted(name: string): string {
  return JSON.stringify(name.length > 100 ? `${name.slice(0, 100)}...` : name)
    .replace(
      /[\p{C}\p{Zl}\p{Zp}]/gu,
      (character) => `\\u{${character.codePointAt(0)!.toString(16)}}`,
    );
}

export const utf8Length = (text: string): number => encoder.encode(text).length;

/** The id of the commit's root folder: its first line, always (git's fsck.c). */
export function commitTree(data: Uint8Array, format: ObjectFormat): string {
  const end = 5 + ID_BYTES[format] * 2;
  const line = latin1.decode(data.subarray(0, end + 1));
  const id = line.slice(5, end);
  if (line !== `tree ${id}\n` || !isObjectId(format, id)) {
    throw damaged("The commit does not name its root folder.");
  }
  return id;
}

/**
 * Splits a tree object: `<octal mode> <name>\0<raw id>`, repeated. Lazy, so
 * that a caller's limits stop the work and not only its result.
 *
 * Git writes entries in a fixed order. That is not required here: every entry
 * is looked at, and results are sorted, so the order cannot change an answer.
 */
function* rawEntries(
  data: Uint8Array,
  format: ObjectFormat,
): Generator<RawEntry> {
  let at = 0;
  while (at < data.length) {
    let mode = 0;
    const digits = at;
    while (data[at] >= 0x30 && data[at] <= 0x37 && at - digits < MODE_DIGITS) {
      mode = mode * 8 + data[at++] - 0x30;
    }
    const nul = data.indexOf(0, at);
    const end = nul + 1 + ID_BYTES[format];
    if (at === digits || data[at] !== SPACE || nul < 0 || end > data.length) {
      throw damaged("A folder listing is malformed.");
    }
    yield {
      mode,
      name: data.subarray(at + 1, nul),
      id: data.subarray(nul + 1, end),
      size: end - digits,
    };
    at = end;
  }
}

/**
 * Modes are compared as numbers, as git does: some old tools wrote folders as
 * `040000`. 100664 comes from early git versions, whose fsck still accepts it
 * and which check it out as an ordinary file.
 */
function entryKind(mode: number): EntryKind {
  switch (mode) {
    case 0o100644:
    case 0o100664:
      return "file";
    case 0o100755:
      return "executable";
    case 0o040000:
      return "folder";
    default:
      return "other";
  }
}

const treeEntry = (raw: RawEntry, name: string): TreeEntry => ({
  name,
  kind: entryKind(raw.mode),
  id: hex(raw.id),
});

const withoutIgnorable = (name: string) =>
  name.replace(/\p{Default_Ignorable_Code_Point}/gu, "");

/**
 * Equal keys mean that some file system could take two names for the same
 * file: they ignore case, canonical Unicode form and invisible characters
 * (ext4's casefold and HFS+ do the last). Going through lower and then upper
 * case also joins pairs such as "ß" and "SS". Marks are put in order first,
 * because upper case turns one of them into a letter.
 */
function collisionKey(name: string): string {
  return withoutIgnorable(name).normalize("NFD").toLowerCase().toUpperCase();
}

/**
 * What shows nothing, apart from spaces. Unicode does not call U+2800, a
 * Braille cell without dots, or the marks U+FFF9 to U+FFFB ignorable.
 */
const INVISIBLE = "\\p{Default_Ignorable_Code_Point}\\u2800\\ufff9-\\ufffb";
const EVERY_INVISIBLE = new RegExp(`[${INVISIBLE}]`, "gu");
const LOST_AT_END = new RegExp(`[${INVISIBLE}\\s.]`, "u");

/**
 * Whether a name's end is dropped by Windows, or seen by nobody. Not done with
 * `[...]$`: V8 then misses characters above U+FFFF, such as U+E0041.
 */
const hasLostEnd = (name: string): boolean =>
  LOST_AT_END.test([...name].at(-1) ?? "");

/** What a name could be read as, by a system or a person: wider than above. */
const looksLike = (name: string): string =>
  name.replace(EVERY_INVISIBLE, "").normalize("NFKC").toUpperCase();

/**
 * Characters that never belong in a name: control characters, separators,
 * line breaks, what reorders the text around it, and U+F000 to U+F0FF, which
 * some SMB clients and Windows layers use to stand for ":" or a final dot.
 */
const UNSAFE_CHARACTERS =
  /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}\uf000-\uf0ff/\\:]/u;

/**
 * Refuses a name that could mean another place or git's own folder on any
 * file system, or that hides what it is. `GIT~1` is the short name Windows
 * gives `.git`; Windows also drops trailing dots and spaces (git's
 * is_ntfs_dotgit and is_hfs_dotgit).
 */
function checkName(name: string): void {
  // Nothing is left of "", ".", ".." and of names with nothing to see.
  const rest = looksLike(name).replace(/[.\s]+$/, "");
  if (
    rest === "" || rest === ".GIT" || rest === "GIT~1" ||
    UNSAFE_CHARACTERS.test(name) || hasLostEnd(name)
  ) {
    throw unsafe(`The name ${quoted(name)} is not allowed.`);
  }
}

const isUtf8 = (bytes: Uint8Array): boolean => {
  try {
    utf8.decode(bytes);
    return true;
  } catch {
    return false;
  }
};

/** Decodes a stored name. The length comes first: a name can fill an object. */
function entryName(bytes: Uint8Array): string {
  if (bytes.length > NAME_BYTES) {
    const start = lossy.decode(bytes.subarray(0, 40));
    throw unsafe(`The name starting with ${quoted(start)} is too long.`);
  }
  const name = lossy.decode(bytes);
  if (!isUtf8(bytes)) throw unsafe(`The name ${quoted(name)} is not UTF-8.`);
  return name;
}

/** The entries of a requested folder. Each name is checked before it is given. */
export function* safeEntries(
  data: Uint8Array,
  format: ObjectFormat,
): Generator<TreeEntry> {
  const seen = new Map<string, string>();
  for (const raw of rawEntries(data, format)) {
    const name = entryName(raw.name);
    checkName(name);
    const key = collisionKey(name);
    const other = seen.get(key);
    if (other !== undefined) throw collision(name, other);
    seen.set(key, name);
    yield treeEntry(raw, name);
  }
}

const collision = (name: string, other: string) =>
  unsafe(`${quoted(name)} and ${quoted(other)} can be the same file.`);

const isAscii = (bytes: Uint8Array): boolean => {
  for (const byte of bytes) if (byte > 0x7f) return false;
  return true;
};

/** Bytes of a folder that are read in one step. */
const READ_STEP_BYTES = 64 * 1024;

/**
 * Finds one name on the way to the requested folder or file. The other
 * entries do not matter, unless one of them could be taken for this name.
 * Such a folder has no limit but its size, so `work` hears of every step.
 */
export async function findEntry(
  data: Uint8Array,
  format: ObjectFormat,
  name: string,
  work: (bytes: number) => Promise<void>,
): Promise<TreeEntry | undefined> {
  const key = collisionKey(name);
  let unreported = 0;
  let found: RawEntry | undefined;
  let other: string | undefined;
  for (const raw of rawEntries(data, format)) {
    unreported += raw.size;
    if (unreported >= READ_STEP_BYTES) {
      await work(unreported);
      unreported = 0;
    }
    if (raw.name.length > NAME_BYTES) continue;
    // Folding keeps the length of an ASCII name. This skips nearly every
    // entry of a huge folder without decoding it.
    if (raw.name.length !== key.length && isAscii(raw.name)) continue;
    const text = lossy.decode(raw.name);
    // Damaged bytes decode to U+FFFD, which a real name may contain as well.
    if (collisionKey(text) !== key || !isUtf8(raw.name)) continue;
    if (text === name && !found) found = raw;
    else other = text;
  }
  await work(unreported);
  if (!found) return undefined;
  if (other !== undefined) throw collision(name, other);
  return treeEntry(found, name);
}

/** The names in a caller's path; none for the root, which is written "". */
export function pathNames(path: string, limits: Limits): string[] {
  if (path === "") return [];
  // A string is never longer than its UTF-8 form, so this bounds the encoder.
  if (path.length > limits.pathBytes || utf8Length(path) > limits.pathBytes) {
    throw new GitReaderError("limit", "The path is too long.");
  }
  // UTF-8 cannot carry half of a surrogate pair; encoding would replace it.
  if (!path.isWellFormed()) throw unsafe("The path is not valid Unicode.");
  const names = path.split("/");
  for (const name of names) {
    if (name === "") {
      throw unsafe(
        `The path ${quoted(path)} has an empty name. ` +
          "A path has no slash at its start or end.",
      );
    }
    if (utf8Length(name) > NAME_BYTES) {
      throw unsafe(`The name ${quoted(name)} is too long.`);
    }
    checkName(name);
  }
  return names;
}

/** The version is the current address of the format, or one of two older ones. */
const LFS_POINTER = new RegExp(
  [
    "^version (https://(git-lfs|hawser)\\.github\\.com/spec/v1|http://git-media\\.io/v/2)",
    "(ext-\\d-\\w[\\w.-]* sha256:[0-9a-f]{64}\n)*oid sha256:[0-9a-f]{64}",
    "size \\d+$",
  ].join("\n"),
);

/**
 * Whether a file is a Git LFS pointer (docs/spec.md in git-lfs). As in git-lfs
 * itself, CRLF and blank lines do not matter and any other line means that it
 * is not a pointer, so a text that quotes one stays an ordinary file. Only
 * ASCII space is trimmed: `trim` would also drop bytes of a binary file.
 */
export function isLfsPointer(data: Uint8Array): boolean {
  return data.length < 1024 &&
    LFS_POINTER.test(
      latin1.decode(data).replace(/^[\t-\r ]+|[\t-\r ]+$/g, "")
        .replace(/[\r\n]+/g, "\n"),
    );
}
