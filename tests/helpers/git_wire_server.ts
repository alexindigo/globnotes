// SPDX-License-Identifier: LGPL-3.0-only
/** A scripted git HTTP server: it sends exactly the bytes a test gives it. */
import { fixtureGate, waitForCancellation } from "./fixture_coordination.ts";
import type { FixtureScope } from "./fixture_scope.ts";

export interface WireRequest {
  readonly method: string;
  /** Path and query. */
  readonly target: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: string;
}

export interface WireAnswer {
  readonly status?: number;
  /** Added to the content type git uses for this kind of request. */
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
  /** Send the body in pieces of this size instead of at once. */
  readonly chunkBytes?: number;
  /**
   * What follows the body. "hold" keeps the answer open, "break" cuts the
   * connection, "repeat" sends the body again and again, and "silence" sends
   * nothing at all, not even the status.
   */
  readonly then?: "end" | "hold" | "break" | "repeat" | "silence";
}

export interface WireServer {
  /** Address of the repository `/repo.git` on this server. */
  readonly url: string;
  readonly requests: readonly WireRequest[];
  /** Settles when the client drops an answer that has not ended. */
  readonly dropped: Promise<void>;
}

/** Give the answers in order, or a function that picks one per request. */
export async function gitWireServer(
  scope: FixtureScope,
  answers: readonly WireAnswer[] | ((request: WireRequest) => WireAnswer),
): Promise<WireServer> {
  const requests: WireRequest[] = [];
  const dropped = fixtureGate(scope);
  const server = (await scope.acquire(
    () =>
      Deno.serve(
        { hostname: "127.0.0.1", port: 0, onListen() {} },
        async (request) => {
          const { method, url, headers } = request;
          const seen: WireRequest = {
            method,
            target: url.slice(new URL(url).origin.length),
            headers: Object.fromEntries(headers),
            body: await request.text(),
          };
          const answer = typeof answers === "function"
            ? answers(seen)
            : answers[requests.length];
          requests.push(seen);
          if (!answer) {
            return new Response("not in the script", { status: 500 });
          }
          if (answer.then === "silence") {
            request.signal.addEventListener("abort", () => dropped.resolve());
            return await waitForCancellation(
              AbortSignal.any([request.signal, scope.signal]),
            ).catch(() => new Response(null, { status: 500 }));
          }
          return new Response(
            answerBody(answer, scope.signal, () => dropped.resolve()),
            {
              status: answer.status ?? 200,
              headers: {
                "content-type": `application/x-git-upload-pack-${
                  method === "GET" ? "advertisement" : "result"
                }`,
                // Promising a byte that never comes breaks the connection.
                ...(answer.then === "break"
                  ? {
                    "content-length": `${
                      bytesOf(answer.body ?? "").length + 1
                    }`,
                  }
                  : {}),
                ...answer.headers,
              },
            },
          );
        },
      ),
    (server) => server.shutdown(),
  )).value;
  return {
    url: `http://127.0.0.1:${server.addr.port}/repo.git`,
    requests,
    dropped: dropped.promise,
  };
}

function answerBody(
  answer: WireAnswer,
  retired: AbortSignal,
  onDrop: () => void,
): ReadableStream<Uint8Array> | null {
  // Statuses such as 204 may not have a body at all.
  if (answer.body === undefined && !answer.then) return null;
  const body = bytesOf(answer.body ?? "");
  const size = answer.chunkBytes ?? Math.max(body.length, 1);
  let at = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (at >= body.length && answer.then === "repeat") at = 0;
      if (at < body.length) {
        controller.enqueue(body.slice(at, at += size));
      } else {
        if (answer.then === "hold") {
          await waitForCancellation(retired).catch(() => {});
        }
        controller.close();
      }
    },
    cancel: onDrop,
  }, { highWaterMark: 0 });
}

const bytesOf = (content: string | Uint8Array): Uint8Array =>
  typeof content === "string" ? new TextEncoder().encode(content) : content;

export function joinBytes(
  ...parts: readonly (string | Uint8Array)[]
): Uint8Array {
  return Uint8Array.from(parts.flatMap((part) => [...bytesOf(part)]));
}

/** One packet, with no newline added. */
export function wirePacket(content: string | Uint8Array): Uint8Array {
  const bytes = bytesOf(content);
  const length = (bytes.length + 4).toString(16).padStart(4, "0");
  return joinBytes(length, bytes);
}

export function sideBand(band: number, content: string | Uint8Array) {
  return wirePacket(joinBytes(Uint8Array.of(band), content));
}

/** The answer to the first request. */
export function capabilities(...lines: readonly string[]): Uint8Array {
  return joinBytes(
    ...["version 2", ...lines].map((line) => wirePacket(`${line}\n`)),
    "0000",
  );
}

/** The answer to `ls-refs`, one "<id> <name>" per line. */
export function references(...lines: readonly string[]): Uint8Array {
  return joinBytes(...lines.map((line) => wirePacket(`${line}\n`)), "0000");
}

/** The answer to `fetch`, with the pack cut into pieces of `pieceBytes`. */
export function packAnswer(pack: Uint8Array, pieceBytes = 65515): Uint8Array {
  const pieces: Uint8Array[] = [];
  for (let at = 0; at < pack.length; at += pieceBytes) {
    pieces.push(sideBand(1, pack.subarray(at, at + pieceBytes)));
  }
  return joinBytes(wirePacket("packfile\n"), ...pieces, "0000");
}
