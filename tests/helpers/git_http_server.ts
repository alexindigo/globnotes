// SPDX-License-Identifier: LGPL-3.0-only
/** Serves bare repositories over HTTP through git's own `git http-backend`. */
import { join } from "@std/path";
import type { FixtureScope } from "./fixture_scope.ts";
import { type OwnedChild, spawnOwnedChild } from "./owned_child.ts";
import {
  type Bytes,
  GIT_ENVIRONMENT,
  joinBytes,
  runProgram,
} from "./git_repositories.ts";

export interface GitServerOptions {
  /** Let clients leave out objects (`uploadpack.allowFilter`). Default true. */
  readonly partial?: boolean;
  /** Ignore `Git-Protocol`, as servers without protocol 2 do. */
  readonly ignoreProtocol?: boolean;
  /** Hand out the repository's files as they are, without running git. */
  readonly staticFiles?: boolean;
  /** Ask for a password on every request. */
  readonly password?: boolean;
  /** Local address that paths below `/moved/` redirect to. */
  readonly movedTo?: "127.0.0.1" | "127.0.0.2";
  /** Stop in the middle of an answer after this many bytes: of the first
   * answer, or of the first one that carries a pack. */
  readonly stall?: { readonly in: "first" | "pack"; readonly after: number };
}

export interface GitRequest {
  readonly method: string;
  readonly host: string;
  /** The client's port, which tells its connection from others. */
  readonly peer: number;
  readonly path: string;
  readonly protocol: string | null;
  readonly body: Bytes;
  readonly status: number;
  readonly sent: readonly Uint8Array[];
  readonly sentBytes: number;
  readonly state: "sending" | "stalled" | "complete" | "cancelled";
}
type Recorded = { -readonly [K in keyof GitRequest]: GitRequest[K] } & {
  sent: Uint8Array[];
};

export interface GitServer {
  readonly port: number;
  readonly requests: readonly GitRequest[];
  url(path: string): string;
  /** The packs sent so far, without their packet framing. */
  packs(): Uint8Array[];
  /** Whether the connection that carried a request is still open. Another one
   * may stay idle in the pool of `fetch` after a finished answer. */
  connected(request: GitRequest): Promise<boolean>;
  /** Names of the git programs still working in the served folder. */
  gitPrograms(): Promise<string[]>;
}

/** Read the CGI header (RFC 3875) that precedes the answer of http-backend. */
async function cgiAnswer(output: ReadableStreamDefaultReader<Uint8Array>) {
  let head: Bytes = new Uint8Array();
  let end = -1;
  while (end < 0) {
    const { value, done } = await output.read();
    if (done) throw new Error("git http-backend ended without an answer");
    head = joinBytes([head, value]);
    end = head.findIndex((_, i) =>
      head[i] === 13 && head[i + 1] === 10 && head[i + 2] === 13 &&
      head[i + 3] === 10
    );
  }
  const headers = new Headers();
  let status = 200;
  for (
    const line of new TextDecoder().decode(head.subarray(0, end)).split("\r\n")
  ) {
    const colon = line.indexOf(":");
    const name = line.slice(0, colon), value = line.slice(colon + 1).trim();
    if (name.toLowerCase() === "status") status = parseInt(value);
    else headers.append(name, value);
  }
  return { status, headers, rest: head.subarray(end + 4) };
}

/** The pack inside a protocol 2 fetch answer (gitprotocol-v2, "packfile"
 * section, and the side bands of gitprotocol-pack), or null. */
function packIn(answer: Uint8Array): Uint8Array | null {
  const text = new TextDecoder();
  const parts: Uint8Array[] = [];
  let inPack = false;
  for (let at = 0; at + 4 <= answer.length;) {
    const length = parseInt(text.decode(answer.subarray(at, at + 4)), 16);
    const data = answer.subarray(at + 4, at + length);
    at += Math.max(length, 4); // 0000 to 0002 are markers without data.
    if (inPack && data[0] === 1) parts.push(data.subarray(1));
    else if (text.decode(data) === "packfile\n") inPack = true;
  }
  return inPack ? joinBytes(parts) : null;
}

const isFetch = (request: GitRequest) =>
  new TextDecoder().decode(request.body).includes("command=fetch");

/** Serve every repository below `root` until the scope closes. */
export async function gitHttpServer(
  scope: FixtureScope,
  root: string,
  options: GitServerOptions = {},
): Promise<GitServer> {
  const requests: Recorded[] = [];
  const unfinished = new Set<() => void>();
  // A stalled answer never ends by itself and would hold the shutdown.
  scope.onCancel(() => unfinished.forEach((end) => end()));

  /** Pass git's output on and record it, stalling where the options say. */
  const answer = (
    record: Recorded,
    first: Uint8Array,
    output: ReadableStreamDefaultReader<Uint8Array>,
    child: OwnedChild,
  ) => {
    const { stall } = options;
    const stalls = stall !== undefined &&
      (stall.in === "first" ? requests[0] === record : isFetch(record));
    let next: Uint8Array | null = first;
    let end = () => {};
    const stop = async () => {
      unfinished.delete(end);
      child.signal("SIGKILL");
      await output.cancel();
    };
    return new ReadableStream<Uint8Array>({
      start(controller) {
        end = () => {
          controller.error(new Error("Git fixture server closed"));
          void stop();
        };
        unfinished.add(end);
      },
      async pull(controller) {
        const room = stalls ? stall!.after - record.sentBytes : Infinity;
        if (room <= 0) {
          // Without an enqueue the stream never asks again: a silent server.
          record.state = "stalled";
          return;
        }
        const { value, done } = next?.length
          ? { value: next, done: false }
          : await output.read();
        next = null;
        if (done) {
          await child.exited;
          record.state = "complete";
          unfinished.delete(end);
          controller.close();
          return;
        }
        const part = value!.slice(0, Math.min(room, value!.length));
        record.sent.push(part);
        record.sentBytes += part.length;
        controller.enqueue(part);
      },
      async cancel() {
        record.state = "cancelled";
        await stop();
      },
    }, { highWaterMark: 0 });
  };

  const runBackend = async (request: Request, record: Recorded) => {
    const child = (await spawnOwnedChild(scope, "git", {
      args: ["http-backend"],
      cwd: root,
      env: {
        ...GIT_ENVIRONMENT,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "uploadpack.allowFilter",
        GIT_CONFIG_VALUE_0: String(options.partial ?? true),
        PATH_INFO: record.path,
        QUERY_STRING: new URL(request.url).search.slice(1),
        REQUEST_METHOD: record.method,
        CONTENT_TYPE: request.headers.get("content-type") ?? "",
        HTTP_CONTENT_ENCODING: request.headers.get("content-encoding") ?? "",
        ...(record.protocol && !options.ignoreProtocol
          ? { GIT_PROTOCOL: record.protocol }
          : {}),
      },
      stdin: "piped",
      stdout: "piped",
      stderr: "null",
    })).value;
    const input = child.stdin.getWriter();
    await input.write(record.body);
    await input.close();
    const output = child.stdout.getReader();
    const { status, headers, rest } = await cgiAnswer(output);
    record.status = status;
    return new Response(answer(record, rest, output, child), {
      status,
      headers,
    });
  };

  const respond = async (request: Request, record: Recorded) => {
    const finish = (status: number, body: Bytes, headers: HeadersInit = {}) => {
      record.status = status;
      record.sent.push(body);
      record.sentBytes = body.length;
      record.state = "complete";
      return new Response(body, { status, headers });
    };
    const none = new Uint8Array();
    if (options.password) {
      return finish(401, none, { "www-authenticate": 'Basic realm="git"' });
    }
    if (options.movedTo && record.path.startsWith("/moved/")) {
      const path = record.path.slice("/moved".length);
      const { search } = new URL(request.url);
      const location = `http://${options.movedTo}:${port}${path}${search}`;
      return finish(302, none, { location });
    }
    if (options.staticFiles) {
      const target = join(root, record.path);
      if (!target.startsWith(`${root}/`)) return finish(404, none);
      try {
        const file = await Deno.readFile(target);
        return finish(200, file, { "content-type": "text/plain" });
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
        return finish(404, none);
      }
    }
    return await runBackend(request, record);
  };

  const server = (await scope.acquire(
    () =>
      // All local addresses, so that 127.0.0.2 answers as another host would.
      Deno.serve({ hostname: "0.0.0.0", port: 0, onListen() {} }, async (
        request,
        info,
      ) => {
        const record: Recorded = {
          method: request.method,
          host: request.headers.get("host") ?? "",
          peer: (info.remoteAddr as Deno.NetAddr).port,
          path: decodeURIComponent(new URL(request.url).pathname),
          protocol: request.headers.get("git-protocol"),
          body: await request.bytes(),
          status: 0,
          sent: [],
          sentBytes: 0,
          state: "sending",
        };
        requests.push(record);
        return await respond(request, record);
      }),
    (server) => server.shutdown(),
  )).value;
  const { port } = server.addr as Deno.NetAddr;

  return {
    port,
    requests,
    url: (path) => `http://127.0.0.1:${port}/${path}`,
    packs: () =>
      requests.filter(isFetch).map((request) => packIn(joinBytes(request.sent)))
        .filter((pack) => pack !== null),
    async connected(request) {
      const table = await runProgram("cat", ["/proc/net/tcp"]);
      const suffix = (port: number) =>
        `:${port.toString(16).toUpperCase().padStart(4, "0")}`;
      const local = suffix(port), remote = suffix(request.peer);
      const TIME_WAIT = "06"; // Closed by both sides.
      return new TextDecoder().decode(table).split("\n").slice(1)
        .map((line) => line.trim().split(/\s+/))
        .some(([, from, to, state]) =>
          from?.endsWith(local) && to.endsWith(remote) && state !== TIME_WAIT
        );
    },
    async gitPrograms() {
      // git works inside the repository it serves, so its folder tells whose
      // it is even while other tests run git too.
      const script = 'for p in /proc/[0-9]*; do case "$(readlink "$p/cwd")"' +
        ' in "$1"*) cat "$p/comm";; esac; done 2>/dev/null; true';
      const names = await runProgram("sh", ["-c", script, "sh", root]);
      return new TextDecoder().decode(names).split("\n")
        .filter((name) => name !== "").sort();
    },
  };
}
