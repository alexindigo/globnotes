// SPDX-License-Identifier: LGPL-3.0-only
/** Git protocol version 2 (gitprotocol-v2): find HEAD, and fetch one pack. */

import { repositoryAddress } from "./address.ts";
import { GitReaderError, type ObjectFormat } from "./contract.ts";
import { isObjectId } from "./object_id.ts";
import { DELIMITER, FLUSH, type Packet, packetLine } from "./pkt_line.ts";
import {
  discover,
  type RequestContext,
  runCommand,
  serverText,
} from "./transport.ts";

export interface Remote {
  /** The repository address after any redirect. */
  readonly url: string;
  readonly format: ObjectFormat;
  /** The commit HEAD named when we connected, or null if it named none. */
  readonly head: string | null;
  /** Whether the server can leave out objects (`filter`). */
  readonly partial: boolean;
}

export interface PackRequest {
  readonly wants: readonly string[];
  readonly depth?: 1;
  readonly filter?: "blob:none" | "tree:0";
  /** Called once with the first 12 bytes, before the rest is read. */
  readonly onStart: (firstBytes: Uint8Array) => void;
}

type Packets = AsyncGenerator<Packet>;
type Abilities = Pick<Remote, "format" | "partial">;

/** "PACK", version and object count: gitformat-pack. */
const PACK_HEADER_BYTES = 12;

export async function connect(
  address: string,
  context: RequestContext,
): Promise<Remote> {
  const maxBytes = context.limits.listingBytes;
  const found = await discover(repositoryAddress(address), context, {
    maxBytes,
    read: readAbilities,
  });
  const { format, partial } = found.answer;
  const head = await runCommand(
    found.address,
    command("ls-refs", format, ["ref-prefix HEAD"]),
    context,
    { maxBytes, read: (packets) => readHead(packets, format) },
  );
  return { url: found.address.href, format, head, partial };
}

/**
 * Downloads one pack and returns its bytes unchecked. A server that does not
 * have a wanted object answers `refused`; git's own words are then
 * "upload-pack: not our ref <id>".
 */
export async function fetchPack(
  remote: Remote,
  request: PackRequest,
  context: RequestContext,
): Promise<Uint8Array> {
  const body = command("fetch", remote.format, fetchArguments(remote, request));
  return await runCommand(new URL(remote.url), body, context, {
    // Only the whole download budget (`context.receive`) limits a pack.
    maxBytes: Infinity,
    read: (packets) => readPackAnswer(packets, remote.format, request.onStart),
  });
}

/** gitprotocol-v2, "Command Request". */
function command(
  name: "ls-refs" | "fetch",
  format: ObjectFormat,
  lines: readonly string[],
): string {
  return [
    packetLine(`command=${name}\n`),
    // Without this line a server assumes SHA-1, and one that never advertised
    // object-format does not know the line.
    format === "sha1" ? "" : packetLine(`object-format=${format}\n`),
    DELIMITER,
    ...lines.map((line) => packetLine(`${line}\n`)),
    FLUSH,
  ].join("");
}

function fetchArguments(remote: Remote, request: PackRequest): string[] {
  const { wants, depth, filter } = request;
  // Ids come from verified objects or a checked option, never from a server
  // as they are, so a bad one is a mistake in this library.
  if (!wants.length || !wants.every((id) => isObjectId(remote.format, id))) {
    throw new TypeError("a fetch needs full object ids");
  }
  if (filter && !remote.partial) {
    throw new GitReaderError(
      "unsupported",
      "the server cannot leave out objects",
    );
  }
  return [
    "no-progress",
    "ofs-delta",
    ...wants.map((id) => `want ${id}`),
    ...(depth ? [`deepen ${depth}`] : []),
    ...(filter ? [`filter ${filter}`] : []),
    "done",
  ];
}

/** gitprotocol-v2, "Capability Advertisement". */
async function readAbilities(packets: Packets): Promise<Abilities> {
  let first = await nextPacket(packets);
  if (first !== "flush" && textOf(first).startsWith("# service=")) {
    // gitprotocol-http puts this in front; many servers skip it in version 2.
    if (textOf(first) !== "# service=git-upload-pack") {
      throw broken("the server announces another service");
    }
    if (await nextPacket(packets) !== "flush") {
      throw broken("the service line is not closed");
    }
    first = await nextPacket(packets);
  }
  if (first === "flush" || textOf(first) !== "version 2") {
    throw new GitReaderError(
      "unsupported",
      "the server does not offer git protocol version 2",
    );
  }
  const abilities = new Map<string, string>();
  for await (const line of linesUntil("flush", packets)) {
    const [key] = line.split("=", 1);
    // Clients must ignore keys they do not know, so only ours can be wrong.
    if (!["object-format", "ls-refs", "fetch"].includes(key)) continue;
    if (abilities.has(key)) throw broken(`the server says ${key} twice`);
    abilities.set(key, line.slice(key.length + 1));
  }
  await expectEnd(packets);
  return checkAbilities(abilities);
}

function checkAbilities(abilities: ReadonlyMap<string, string>): Abilities {
  const format = abilities.get("object-format") ?? "sha1";
  if (format !== "sha1" && format !== "sha256") {
    throw new GitReaderError(
      "unsupported",
      `the repository uses the unknown object format "${serverText(format)}"`,
    );
  }
  const fetch = abilities.get("fetch")?.split(" ");
  if (!fetch || !abilities.has("ls-refs")) {
    throw new GitReaderError(
      "unsupported",
      "the server cannot list references and send objects",
    );
  }
  // Without it, reading one commit would download the whole history.
  if (!fetch.includes("shallow")) {
    throw new GitReaderError(
      "unsupported",
      "the server cannot send a commit without its history",
    );
  }
  return { format, partial: fetch.includes("filter") };
}

/**
 * gitprotocol-v2, "ls-refs". The server may list more than we asked for. Null
 * when HEAD names no commit; others may still be there.
 */
async function readHead(
  packets: Packets,
  format: ObjectFormat,
): Promise<string | null> {
  let head: string | null = null;
  for await (const line of linesUntil("flush", packets)) {
    const [id, name] = line.split(" ", 2);
    if (name !== "HEAD") continue;
    if (head !== null) throw broken("the server lists HEAD twice");
    head = id;
  }
  await expectEnd(packets);
  // HEAD is missing, or "unborn", while its branch has no commit.
  if (head === null || head === "unborn") return null;
  if (!isObjectId(format, head)) throw broken("HEAD is not an object id");
  return head;
}

/** gitprotocol-v2, "fetch": the sections of an answer to a request with `done`. */
async function readPackAnswer(
  packets: Packets,
  format: ObjectFormat,
  onStart: PackRequest["onStart"],
): Promise<Uint8Array> {
  let section = textOf(await nextPacket(packets));
  if (section === "shallow-info") {
    for await (const line of linesUntil("delimiter", packets)) {
      // `unshallow` would answer a `shallow` line, which we never send.
      const [word, id] = line.split(" ", 2);
      if (word !== "shallow" || !isObjectId(format, id ?? "")) {
        throw broken("the server's list of cut-off commits is malformed");
      }
    }
    section = textOf(await nextPacket(packets));
  }
  // All other sections answer something we never ask for. One of them,
  // packfile-uris, would even mean that the pack is not complete.
  if (section !== "packfile") {
    throw broken(`"${serverText(section)}" stands where the pack should be`);
  }
  const pack = await readPackBytes(packets, onStart);
  await expectEnd(packets);
  return pack;
}

/** Joins the data of side band 1 until the closing flush. */
async function readPackBytes(
  packets: Packets,
  onStart: PackRequest["onStart"],
): Promise<Uint8Array> {
  // One growing buffer, not a list of parts: a server may send a byte per
  // packet, and an array object for each would take far more memory.
  let pack = new Uint8Array(64 * 1024);
  let size = 0;
  while (true) {
    const packet = await nextPacket(packets);
    if (packet === "flush") break;
    const data = packData(packet);
    if (size + data.length > pack.length) {
      const larger = new Uint8Array((size + data.length) * 2);
      larger.set(pack.subarray(0, size));
      pack = larger;
    }
    pack.set(data, size);
    const before = size;
    size += data.length;
    if (before < PACK_HEADER_BYTES && size >= PACK_HEADER_BYTES) {
      onStart(pack.slice(0, PACK_HEADER_BYTES));
    }
  }
  if (size < PACK_HEADER_BYTES) {
    throw new GitReaderError("bad-object", "the pack is cut short");
  }
  return pack.subarray(0, size);
}

const NO_DATA = new Uint8Array();

/** The pack bytes in one side-band packet; progress messages have none. */
function packData(packet: Packet): Uint8Array {
  if (typeof packet === "string") throw unexpected(packet);
  switch (packet[0]) {
    case 1:
      return packet.subarray(1);
    case 2:
      return NO_DATA;
    case 3:
      throw refusal(new TextDecoder().decode(packet.subarray(1)));
    default:
      textOf(packet); // An error packet may stand anywhere.
      throw broken("the pack is not in a known side band");
  }
}

/** Text packets up to the closing special packet, which is taken as well. */
async function* linesUntil(
  end: "flush" | "delimiter",
  packets: Packets,
): AsyncGenerator<string> {
  while (true) {
    const packet = await nextPacket(packets);
    if (packet === end) return;
    yield textOf(packet);
  }
}

/** `next()` and not `for await`, which would close the stream when left. */
async function nextPacket(packets: Packets): Promise<Packet> {
  const { done, value } = await packets.next();
  if (done) throw broken("the answer ends too early");
  return value;
}

async function expectEnd(packets: Packets): Promise<void> {
  if (!(await packets.next()).done) throw broken("the answer goes on too long");
}

/**
 * The line in a text packet; its newline is optional (gitprotocol-common).
 * An `ERR` packet may stand in place of any other (gitprotocol-pack).
 */
function textOf(packet: Packet): string {
  if (typeof packet === "string") throw unexpected(packet);
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(packet);
  if (text.startsWith("ERR ")) throw refusal(text.slice(4));
  return text.endsWith("\n") ? text.slice(0, -1) : text;
}

function refusal(reason: string): GitReaderError {
  const words = serverText(reason) || "no reason given";
  return new GitReaderError("refused", `the server refuses: ${words}`);
}

function unexpected(packet: string): GitReaderError {
  return broken(`a ${packet} packet stands in the wrong place`);
}

function broken(message: string): GitReaderError {
  return new GitReaderError("protocol", message);
}
