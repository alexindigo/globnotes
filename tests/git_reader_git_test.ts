// SPDX-License-Identifier: LGPL-3.0-only
/** The git reader against a real git server, compared with what git says.
 * Written from the public contract only (server/git_reader/contract.ts). */
import { createHash } from "node:crypto";
import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import { join, relative } from "@std/path";
import {
  GitReaderError,
  type OpenOptions,
  openRepository,
} from "../server/git_reader/mod.ts";
import { directoryTreeFiles } from "./helpers/directory_names.ts";
import { fixtureScope } from "./helpers/fixture_scope.ts";
import {
  gitHttpServer,
  type GitServer,
  type GitServerOptions,
} from "./helpers/git_http_server.ts";
import {
  emptyRepository,
  gitArchive,
  gitContent,
  type GitFile,
  gitId,
  gitListing,
  hostileRepository,
  moveHead,
  ordinaryRepository,
  packedObjects,
  prepareStaticHosting,
  repositoriesRoot,
  runProgram,
} from "./helpers/git_repositories.ts";
import { DENO } from "./helpers/process_values.ts";
import { done, pending, READINESS_MS, waitUntil } from "./helpers/wait.ts";
import { bounded } from "./helpers/worker_liveness.ts";

const FORMATS = ["sha1", "sha256"] as const;
const ALPHA = "plugins/alpha";
const REPOSITORY = "plugins.git";

/** Content as length and hash, so that a difference prints one line. */
const content = (data: Uint8Array) =>
  `${data.length} ${createHash("sha256").update(data).digest("hex")}`;
const withContent = <T extends { readonly data: Uint8Array }>(file: T) => ({
  ...file,
  data: content(file.data),
});

/** A folder's files with the bytes `git cat-file` gives for them. */
const gitFiles = (directory: string, files: readonly GitFile[]) =>
  Promise.all(files.map(async (file) => ({
    ...file,
    data: content(await gitContent(directory, file.id)),
  })));

/** "ok" or the documented code. Any other exception fails the test. */
async function outcome(operation: () => Promise<unknown>): Promise<string> {
  try {
    await operation();
    return "ok";
  } catch (error) {
    if (error instanceof GitReaderError) return error.code;
    throw error;
  }
}

/** Every object the server sent, as git reads its packs. */
async function transferred(
  root: string,
  format: "sha1" | "sha256",
  server: GitServer,
): Promise<string[]> {
  const objects = await packedObjects(root, format, server.packs());
  return [...new Set(objects.map(({ type, id }) => `${type} ${id}`))].sort();
}

const fetches = (server: GitServer) =>
  server.requests.map(({ body }) => new TextDecoder().decode(body))
    .filter((body) => body.includes("command=fetch"));

for (const format of FORMATS) {
  Deno.test(`git_reader with real git: contents and transfers, ${format}`, (t) =>
    fixtureScope(async (scope) => {
      const root = await repositoriesRoot(scope);
      const { directory, first, second } = await ordinaryRepository(
        root,
        REPOSITORY,
        format,
      );
      const listings = new Map<string, GitFile[]>();
      for (const folder of ["", ALPHA, "filtered"]) {
        listings.set(folder, await gitListing(directory, first, folder));
      }
      const alpha = await gitFiles(directory, listings.get(ALPHA)!);

      for (const partial of [true, false]) {
        const how = partial ? "partial fetch" : "whole snapshot";
        const serve = () => gitHttpServer(scope, root, { partial });

        await t.step(`${how}: files and folders equal git's`, async () => {
          const server = await serve();
          const url = server.url(REPOSITORY);
          const repository = await openRepository(url);
          assertEquals(
            [repository.url, repository.commit, repository.format],
            [url, first, format],
          );
          for (const [folder, files] of listings) {
            assertEquals(await repository.listFolder(folder), files);
            assertEquals(
              (await repository.readFolder(folder)).map(withContent),
              await gitFiles(directory, files),
            );
          }
          for (const { path, data } of alpha) {
            assertEquals(
              content(await repository.readFile(`${ALPHA}/${path}`)),
              data,
            );
          }
          const target = join(root, `archive-${partial}`);
          await gitArchive(directory, first, ALPHA, target);
          assertEquals(
            (await repository.readFolder(ALPHA)).map((file) => ({
              path: file.path,
              executable: file.executable,
              data: content(file.data),
            })),
            directoryTreeFiles(target).map(({ path }) => ({
              path: relative(target, path),
              executable: (Deno.statSync(path).mode! & 0o100) !== 0,
              data: content(Deno.readFileSync(path)),
            })),
          );
          assertEquals(
            [
              await outcome(() => repository.readFile("plugins/none.js")),
              await outcome(() => repository.readFile(ALPHA)),
              await outcome(() => repository.listFolder("none")),
              await outcome(() => repository.readFolder("registry.json")),
            ],
            ["not-found", "not-found", "not-found", "not-found"],
          );
          assertEquals(
            [...new Set(server.requests.map(({ protocol }) => protocol))],
            ["version=2"],
          );
        });

        await t.step(`${how}: a pin outlives a forced push`, async () => {
          const server = await serve();
          const url = server.url(REPOSITORY);
          const version = `${ALPHA}/main.js`;
          const read = async (options?: OpenOptions) => {
            const repository = await openRepository(url, options);
            return [
              repository.commit,
              new TextDecoder().decode(await repository.readFile(version)),
            ];
          };
          const open = await openRepository(url);
          await moveHead(directory, second);
          try {
            assertEquals(
              [
                new TextDecoder().decode(await open.readFile(version)),
                await read({ commit: first }),
                await read(),
              ],
              [
                "export const version = 1;\n",
                [first, "export const version = 1;\n"],
                [second, "export const version = 2;\n"],
              ],
            );
          } finally {
            await moveHead(directory, first);
          }
        });
      }

      await t.step(
        "partial fetch: only what was asked for is sent",
        async () => {
          const id = async (type: string, name: string) =>
            `${type} ${await gitId(directory, name)}`;
          const path = [
            `commit ${first}`,
            await id("tree", `${first}^{tree}`),
            await id("tree", `${first}:plugins`),
            await id("tree", `${first}:${ALPHA}`),
          ];
          const below = [
            await id("tree", `${first}:${ALPHA}/bin`),
            await id("tree", `${first}:${ALPHA}/lib`),
          ];
          const forFile = await gitHttpServer(scope, root);
          await (await openRepository(forFile.url(REPOSITORY)))
            .readFile(`${ALPHA}/main.js`);
          assertEquals(
            await transferred(root, format, forFile),
            [...path, await id("blob", `${first}:${ALPHA}/main.js`)].sort(),
          );

          const forFolder = await gitHttpServer(scope, root);
          const repository = await openRepository(forFolder.url(REPOSITORY));
          await repository.listFolder(ALPHA);
          assertEquals(
            await transferred(root, format, forFolder),
            [...path, ...below].sort(),
          );
          await repository.readFolder(ALPHA);
          assertEquals(
            await transferred(root, format, forFolder),
            [...path, ...below, ...alpha.map(({ id }) => `blob ${id}`)].sort(),
          );
        },
      );

      await t.step("whole snapshot: one fetch, with deltas", async () => {
        const server = await gitHttpServer(scope, root, { partial: false });
        const repository = await openRepository(server.url(REPOSITORY));
        await repository.readFile("registry.json");
        await repository.readFolder("docs");
        const [only, ...more] = fetches(server);
        assertEquals([more, only.includes("filter")], [[], false]);
        const objects = await packedObjects(root, format, server.packs());
        assert(
          objects.some(({ delta }) => delta),
          "git must have sent a delta",
        );
      });

      await t.step("the network is the only permission needed", async () => {
        const server = await gitHttpServer(scope, root);
        const library = new URL("../server/git_reader/mod.ts", import.meta.url);
        const script = join(root, "only_network.ts");
        await Deno.writeTextFile(
          script,
          `import { openRepository } from ${JSON.stringify(library.href)};
const granted = [];
for (const name of ["net", "read", "write", "env", "run", "sys", "ffi"]) {
  const { state } = await Deno.permissions.query({ name });
  if (state === "granted") granted.push(name);
}
const repository = await openRepository(Deno.args[0]);
const files = await repository.readFolder("${ALPHA}");
console.log(JSON.stringify({ granted, commit: repository.commit,
  files: files.map((file) => ({ ...file, data: [...file.data] })) }));
`,
        );
        const output = await runProgram(DENO, [
          "run",
          "--no-prompt",
          "--cached-only",
          "--allow-net",
          script,
          server.url(REPOSITORY),
        ], { cwd: root });
        const { granted, commit, files } = JSON.parse(
          new TextDecoder().decode(output),
        );
        assertEquals([granted, commit], [["net"], first]);
        assertEquals(
          files.map((file: { data: number[] }) =>
            withContent({ ...file, data: Uint8Array.from(file.data) })
          ),
          alpha,
        );
      });
    }));
}

Deno.test("git_reader with real git: servers it cannot read from", () =>
  fixtureScope(async (scope) => {
    const root = await repositoriesRoot(scope);
    const { directory, first } = await ordinaryRepository(
      root,
      REPOSITORY,
      "sha1",
    );
    await prepareStaticHosting(directory);
    await emptyRepository(root, "empty.git", "sha1");
    const attempt = async (
      path: string,
      server: GitServerOptions = {},
      options: OpenOptions = {},
    ) => {
      const { url } = await gitHttpServer(scope, root, server);
      return await outcome(async () => {
        const repository = await openRepository(url(path), options);
        await repository.listFolder("");
      });
    };
    const unknown = { commit: "1".repeat(40) };
    const file = { commit: await gitId(directory, `${first}:registry.json`) };
    assertEquals({
      "unknown commit": await attempt(REPOSITORY, {}, unknown),
      "unknown commit, whole snapshot": await attempt(
        REPOSITORY,
        { partial: false },
        unknown,
      ),
      "a file's id as commit": await attempt(REPOSITORY, {}, file),
      "no commit yet": await attempt("empty.git"),
      "no such repository": await attempt("none.git"),
      "password wanted": await attempt(REPOSITORY, { password: true }),
      "protocol 0": await attempt(REPOSITORY, { ignoreProtocol: true }),
      "static hosting": await attempt(REPOSITORY, { staticFiles: true }),
    }, {
      "unknown commit": "commit-unavailable",
      "unknown commit, whole snapshot": "commit-unavailable",
      "a file's id as commit": "commit-unavailable",
      "no commit yet": "empty",
      "no such repository": "http",
      "password wanted": "http",
      "protocol 0": "unsupported",
      "static hosting": "not-git",
    });

    // The static server is a test helper, but it listens on every address.
    const files = await gitHttpServer(scope, join(root, REPOSITORY), {
      staticFiles: true,
    });
    const statuses: number[] = [];
    for (const path of ["HEAD", "..%2fempty.git%2fHEAD"]) {
      const response = await fetch(files.url(path));
      await response.body?.cancel();
      statuses.push(response.status);
    }
    assertEquals(statuses, [200, 404]);

    const same = await gitHttpServer(scope, root, { movedTo: "127.0.0.1" });
    const moved = await openRepository(same.url(`moved/${REPOSITORY}`));
    assertEquals([moved.url, moved.commit], [same.url(REPOSITORY), first]);

    const other = await gitHttpServer(scope, root, { movedTo: "127.0.0.2" });
    assertEquals(
      await outcome(() => openRepository(other.url(`moved/${REPOSITORY}`))),
      "redirect",
    );
    assertEquals(
      other.requests.map(({ host, status }) => [host, status]),
      [[`127.0.0.1:${other.port}`, 302]],
    );
  }));

/** Outcomes of listing and of reading the hostile folder. Every case that is
 * not named here must be "unsafe-path" for both. */
const HOSTILE_OUTCOMES: Record<string, [list: string, read: string]> = {
  harmless: ["ok", "ok"],
  "ten folders deep": ["ok", "ok"],
  "eleven folders deep": ["limit", "limit"],
  "2000 files": ["ok", "ok"],
  "2001 files": ["limit", "limit"],
  "path over 512 bytes": ["limit", "limit"],
  "tree bomb": ["limit", "limit"],
  "large file of zeros": ["ok", "limit"],
  "Git LFS pointer": ["ok", "unsupported"],
};

for (const format of FORMATS) {
  Deno.test(`git_reader with real git: hostile repositories, ${format}`, (t) =>
    fixtureScope(async (scope) => {
      const root = await repositoriesRoot(scope);
      const { commits } = await hostileRepository(root, REPOSITORY, format);
      for (const partial of [true, false]) {
        await t.step(partial ? "partial fetch" : "whole snapshot", async () => {
          const server = await gitHttpServer(scope, root, { partial });
          const attempt = (
            name: string,
            operation: "listFolder" | "readFolder",
            folder: string,
          ) =>
            outcome(async () => {
              const repository = await openRepository(server.url(REPOSITORY), {
                commit: commits[name],
              });
              await repository[operation](folder);
            });
          const actual: Record<string, string[]> = {};
          const expected: Record<string, string[]> = {};
          for (const name of Object.keys(commits)) {
            actual[name] = [
              await attempt(name, "listFolder", "p"),
              await attempt(name, "readFolder", "p"),
            ];
            expected[name] = HOSTILE_OUTCOMES[name] ??
              ["unsafe-path", "unsafe-path"];
          }
          // A snapshot brings the oversized file along with the listing.
          if (!partial) expected["large file of zeros"] = ["limit", "limit"];
          assertEquals(actual, expected);

          const elsewhere = ["link", "submodule", "unknown file type"];
          assertEquals(
            await Promise.all(
              elsewhere.map((name) => attempt(name, "readFolder", "safe")),
            ),
            ["ok", "ok", "ok"],
          );
        });
      }
    }));
}

Deno.test("git_reader with real git: an abort leaves nothing open", (t) =>
  fixtureScope(async (scope) => {
    const root = await repositoriesRoot(scope);
    await ordinaryRepository(root, REPOSITORY, "sha1");
    const last = (server: GitServer) => server.requests.at(-1)!;

    /** Abort an operation once its answer has stalled. Its error must be the
     * caller's own reason, its connection must close and git must end. */
    const abortStalled = async (
      server: GitServer,
      operation: (signal: AbortSignal) => Promise<unknown>,
    ) => {
      const controller = new AbortController();
      const reason = new Error("The caller changed its mind");
      const result = operation(controller.signal)
        .then(() => "finished", (error: unknown) => error);
      await waitUntil(() => {
        const states = server.requests.map(({ state }) => state);
        return states.at(-1) === "stalled" ? done() : pending(states);
      }, { label: "server silent" });
      assertEquals(await server.connected(last(server)), true);
      if (last(server).method === "POST") {
        assert((await server.gitPrograms()).length > 0, "git must be running");
      }
      controller.abort(reason);
      assertStrictEquals(
        await bounded(result, "aborted operation", READINESS_MS),
        reason,
      );
      await waitUntil(async () => {
        const left = {
          connected: await server.connected(last(server)),
          programs: await server.gitPrograms(),
          states: server.requests.map(({ state }) => state),
        };
        return !left.connected && left.programs.length === 0 &&
            left.states.at(-1) === "cancelled" &&
            left.states.slice(0, -1).every((state) => state === "complete")
          ? done()
          : pending(left);
      }, { label: "connection closed and git ended" });
    };

    await t.step("while opening, in the first answer", async () => {
      const server = await gitHttpServer(scope, root, {
        stall: { in: "first", after: 20 },
      });
      await abortStalled(
        server,
        (signal) => openRepository(server.url(REPOSITORY), { signal }),
      );
    });

    // Only the pack with the large file is long enough to stall.
    const stall = { in: "pack", after: 100_000 } as const;
    await t.step("while opening, in a whole snapshot", async () => {
      const server = await gitHttpServer(scope, root, {
        partial: false,
        stall,
      });
      await abortStalled(
        server,
        (signal) => openRepository(server.url(REPOSITORY), { signal }),
      );
    });

    await t.step("while reading, and only that read", async () => {
      const server = await gitHttpServer(scope, root, { stall });
      const repository = await openRepository(server.url(REPOSITORY));
      await abortStalled(
        server,
        (signal) => repository.readFolder("media", signal),
      );
      assertEquals(
        new TextDecoder().decode(await repository.readFile("registry.json")),
        '{"plugins":["alpha","beta"]}\n',
      );
    });
  }));
