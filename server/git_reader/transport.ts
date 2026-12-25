// SPDX-License-Identifier: LGPL-3.0-only
/** The two HTTP requests of gitprotocol-http, with every body accounted for. */

import { discoveryUrl, redirectTarget, uploadPackUrl } from "./address.ts";
import { GitReaderError, type Limits } from "./contract.ts";
import { type Packet, readPackets } from "./pkt_line.ts";

export interface RequestContext {
  readonly limits: Limits;
  /** Its reason is thrown as it is, so a time limit can carry its own error. */
  readonly signal?: AbortSignal;
  readonly userAgent: string;
  /** Told about every body chunk before it is used; throws to stop. */
  readonly receive: (wireBytes: number) => void;
}

/** How to read one answer. The body is cancelled when `read` settles. */
export interface AnswerReader<T> {
  readonly maxBytes: number;
  readonly read: (packets: AsyncGenerator<Packet>) => Promise<T>;
}

const REDIRECTS = [301, 302, 303, 307, 308];

/** Asks what the server can do. Only this request may be redirected. */
export async function discover<T>(
  address: URL,
  context: RequestContext,
  reader: AnswerReader<T>,
): Promise<{ readonly address: URL; readonly answer: T }> {
  const type = "application/x-git-upload-pack-advertisement";
  for (let redirects = 0;; redirects++) {
    const response = await send(discoveryUrl(address), context, {
      headers: { accept: type },
    });
    const location = redirectLocation(response);
    if (location === null) {
      return {
        address,
        answer: await receive(response, type, context, reader),
      };
    }
    await response.body?.cancel().catch(ignoreClosedBody);
    if (redirects >= context.limits.redirects) {
      throw new GitReaderError("redirect", "the server redirects too often");
    }
    address = redirectTarget(address, location);
  }
}

/** Runs one protocol 2 command. */
export async function runCommand<T>(
  address: URL,
  body: string,
  context: RequestContext,
  reader: AnswerReader<T>,
): Promise<T> {
  const type = "application/x-git-upload-pack-result";
  const response = await send(uploadPackUrl(address), context, {
    method: "POST",
    headers: {
      accept: type,
      "content-type": "application/x-git-upload-pack-request",
    },
    body,
  });
  if (redirectLocation(response) !== null) {
    await response.body?.cancel().catch(ignoreClosedBody);
    throw new GitReaderError(
      "redirect",
      "the server redirects after the first request",
    );
  }
  return await receive(response, type, context, reader);
}

/** Longest piece of a server's own words that we repeat. */
const MAX_SERVER_TEXT = 200;

/**
 * Text from the server, safe to show in one line of a terminal or a log: no
 * control, formatting or direction characters, and not longer than a sentence.
 */
export function serverText(text: string): string {
  const characters = [...text.replace(/[\p{C}\p{Z}]+/gu, " ").trim()];
  if (characters.length <= MAX_SERVER_TEXT) return characters.join("");
  return characters.slice(0, MAX_SERVER_TEXT).join("") + "...";
}

async function send(
  url: URL,
  context: RequestContext,
  init: { method?: string; headers: Record<string, string>; body?: string },
): Promise<Response> {
  // Built outside the guarded call: a bad user agent is the caller's mistake,
  // not a connection failure.
  const request = new Request(url, {
    ...init,
    headers: {
      ...init.headers,
      // Without this, `fetch` asks for gzip and brotli and unpacks them unseen:
      // a stream that never gives a byte could then fill the memory while no
      // limit is asked. Git compresses packs itself, so little is lost.
      "accept-encoding": "identity",
      "git-protocol": "version=2",
      "user-agent": context.userAgent,
    },
    credentials: "omit",
    redirect: "manual",
    signal: context.signal,
  });
  return await connected(fetch(request), context.signal);
}

/** The target of a redirect, or null for any other answer. */
function redirectLocation(response: Response): string | null {
  return REDIRECTS.includes(response.status)
    ? response.headers.get("location")
    : null;
}

async function receive<T>(
  response: Response,
  type: string,
  context: RequestContext,
  { maxBytes, read }: AnswerReader<T>,
): Promise<T> {
  // Held here and not in a generator: a generator that is dropped before its
  // first step never runs its `finally`, and the connection would stay open.
  const body = response.body?.getReader();
  try {
    if (response.status !== 200) {
      throw new GitReaderError(
        "http",
        `the server answers with HTTP status ${response.status}`,
      );
    }
    const actual = response.headers.get("content-type") ?? "";
    if (actual.split(";")[0].trim().toLowerCase() !== type) {
      throw new GitReaderError(
        "not-git",
        `the address does not answer as a git server (content type "${
          serverText(actual)
        }")`,
      );
    }
    refuseCompression(response);
    return await read(readPackets(bodyChunks(body, context, maxBytes)));
  } finally {
    await body?.cancel().catch(ignoreClosedBody);
  }
}

/** We only read what we asked for: the bytes as they are. */
function refuseCompression(response: Response): void {
  const encoding = response.headers.get("content-encoding") || "identity";
  if (encoding.toLowerCase() === "identity") return;
  throw new GitReaderError(
    "unsupported",
    "the server compresses its answer although it was asked not to " +
      `(content encoding "${serverText(encoding)}")`,
  );
}

/** The body as it was sent, so the limits count what was downloaded. */
async function* bodyChunks(
  body: ReadableStreamDefaultReader<Uint8Array> | undefined,
  context: RequestContext,
  maxBytes: number,
): AsyncGenerator<Uint8Array> {
  if (!body) return;
  let total = 0;
  while (true) {
    const { done, value } = await connected(body.read(), context.signal);
    if (done) return;
    context.receive(value.length);
    total += value.length;
    if (total > maxBytes) {
      throw new GitReaderError("limit", "the server's listing is too long");
    }
    yield value;
  }
}

/** Network failures become `http`; an abort keeps the caller's own reason. */
async function connected<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  try {
    return await work;
  } catch (cause) {
    signal?.throwIfAborted();
    throw new GitReaderError("http", "the connection to the server failed", {
      cause,
    });
  }
}

/** Cancelling a body that already failed reports that same failure again. */
function ignoreClosedBody(): void {}
