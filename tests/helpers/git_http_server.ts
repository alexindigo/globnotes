// SPDX-License-Identifier: LGPL-3.0-only
/** Serves bare repositories over HTTP through git's own `git http-backend`. */
import { fixtureGate } from "./fixture_coordination.ts";
import type { FixtureScope } from "./fixture_scope.ts";
import { type Bytes, git } from "./git_repositories.ts";

/** One request that gets no answer until it is released. */
export interface HeldRequest {
  /** Settles when the request has arrived. */
  readonly reached: Promise<void>;
  release(): void;
}

export interface GitServer {
  url(repository: string): string;
  /** Method and path of each request, in order of arrival. */
  readonly requests: readonly string[];
  /** Stay silent on the request with this number, counted from 0. */
  hold(request: number): HeldRequest;
}

/** Split the CGI header (RFC 3875) from the answer of http-backend. */
function cgiResponse(output: Bytes): Response {
  const end = output.findIndex((_, i) =>
    output[i] === 13 && output[i + 1] === 10 && output[i + 2] === 13 &&
    output[i + 3] === 10
  );
  if (end < 0) throw new Error("git http-backend gave no header");
  const headers = new Headers();
  let status = 200;
  for (
    const line of new TextDecoder().decode(output.subarray(0, end))
      .split("\r\n")
  ) {
    const colon = line.indexOf(":");
    const name = line.slice(0, colon), value = line.slice(colon + 1).trim();
    if (name.toLowerCase() === "status") status = parseInt(value);
    else headers.append(name, value);
  }
  return new Response(output.subarray(end + 4), { status, headers });
}

/** Serve every repository below `root` until the scope closes. `partial` lets
 * clients leave out objects, as most hosts do. */
export async function gitHttpServer(
  scope: FixtureScope,
  root: string,
  { partial = true }: { readonly partial?: boolean } = {},
): Promise<GitServer> {
  const requests: string[] = [];
  const held = new Map<
    number,
    { reached: () => void; released: Promise<void> }
  >();

  const respond = async (request: Request): Promise<Response> => {
    const { pathname, search } = new URL(request.url);
    const body = await request.bytes();
    const hold = held.get(requests.push(`${request.method} ${pathname}`) - 1);
    if (hold) {
      hold.reached();
      try {
        await hold.released;
      } catch {
        // The scope closed first.
        return new Response(null, { status: 503 });
      }
    }
    return cgiResponse(
      await git(root, ["http-backend"], {
        input: body,
        env: {
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: "1",
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "uploadpack.allowFilter",
          GIT_CONFIG_VALUE_0: String(partial),
          GIT_PROTOCOL: request.headers.get("git-protocol") ?? "",
          PATH_INFO: decodeURIComponent(pathname),
          QUERY_STRING: search.slice(1),
          REQUEST_METHOD: request.method,
          CONTENT_TYPE: request.headers.get("content-type") ?? "",
          HTTP_CONTENT_ENCODING: request.headers.get("content-encoding") ?? "",
        },
      }),
    );
  };

  const server = (await scope.acquire(
    () =>
      Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, respond),
    (server) => server.shutdown(),
  )).value;
  const { port } = server.addr as Deno.NetAddr;
  return {
    url: (repository) => `http://127.0.0.1:${port}/${repository}`,
    requests,
    hold(request) {
      const reached = fixtureGate(scope), released = fixtureGate(scope);
      held.set(request, {
        reached: reached.resolve,
        released: released.promise,
      });
      return { reached: reached.promise, release: released.resolve };
    },
  };
}
