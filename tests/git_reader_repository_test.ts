// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertStrictEquals } from "@std/assert";
import { Buffer } from "node:buffer";
import {
  type GitObject,
  GitReaderError,
  type GitReaderErrorCode,
  type Limits,
  type ObjectFormat,
  type ObjectType,
  type OpenOptions,
  type Repository,
} from "../server/git_reader/contract.ts";
import * as library from "../server/git_reader/mod.ts";
import {
  type CallContext,
  type ObjectRequest,
  openFrom,
  openRepository,
} from "../server/git_reader/repository.ts";
import {
  fixtureGate,
  fixtureTest,
  waitForCancellation,
} from "./helpers/fixture_coordination.ts";
import {
  buildPack,
  bytes,
  commitData,
  gitId,
  treeData,
} from "./helpers/git_pack_builder.ts";
import {
  capabilities,
  gitWireServer,
  packAnswer,
  references,
  type WireAnswer,
  wirePacket,
  type WireRequest,
} from "./helpers/git_wire_server.ts";
import { bounded } from "./helpers/worker_liveness.ts";

const ADDRESS = "http://git.test/repo";

/** File content, a folder, or an entry with any mode and id. */
type Content = string | Uint8Array | Folder | readonly [string, string];
interface Folder {
  readonly [name: string]: Content;
}

/** A repository in memory, whose objects have labels for the request log. */
function gitRepository(files: Folder, format: ObjectFormat = "sha1") {
  const objects = new Map<string, GitObject>();
  const labels = new Map<string, string>();
  const add = (type: ObjectType, data: Uint8Array, label: string) => {
    const id = gitId(format, type, data);
    objects.set(id, { type, data });
    if (!labels.has(id)) labels.set(id, label);
    return id;
  };
  const addFolder = (folder: Folder, path: string): string => {
    const entries = Object.entries(folder).map(([name, content]) => {
      const label = `${path}${name}`;
      if (Array.isArray(content)) {
        return { mode: content[0], name, id: content[1] };
      }
      if (typeof content === "string" || content instanceof Uint8Array) {
        const mode = name.endsWith(".sh") ? "100755" : "100644";
        return { mode, name, id: add("blob", bytes(content), label) };
      }
      const id = addFolder(content as Folder, `${label}/`);
      return { mode: "40000", name, id };
    });
    return add("tree", treeData(entries), path || "root");
  };
  const root = addFolder(files, "");
  const commit = add("commit", commitData(root), "commit");
  const idOf = (label: string) => {
    for (const [id, known] of labels) if (known === label) return id;
    throw new Error(`no object ${label}`);
  };
  return { format, objects, root, commit, add, idOf, labels };
}
type GitRepository = ReturnType<typeof gitRepository>;

/** What a tree or commit refers to, read without the code under test. */
function linkedIds(repo: GitRepository, { type, data }: GitObject) {
  const width = repo.format === "sha1" ? 20 : 32;
  const ids: string[] = [];
  const hexOf = (part: Uint8Array) => Buffer.from(part).toString("hex");
  if (type === "commit") {
    ids.push(new TextDecoder().decode(data.subarray(5, 5 + width * 2)));
  }
  for (let at = 0; type === "tree" && at < data.length;) {
    const start = data.indexOf(0, at) + 1;
    ids.push(hexOf(data.subarray(start, at = start + width)));
  }
  return ids;
}

/** The objects `git upload-pack` sends for a request. */
function answer(repo: GitRepository, { wants, filter }: ObjectRequest) {
  const sent = new Map<string, GitObject>();
  const send = (id: string, wanted: boolean) => {
    const object = repo.objects.get(id);
    if (!object || sent.has(id)) return;
    if (!wanted && filter === "tree:0" && object.type !== "commit") return;
    if (!wanted && filter === "blob:none" && object.type === "blob") return;
    sent.set(id, object);
    for (const next of linkedIds(repo, object)) send(next, false);
  };
  for (const id of wants) send(id, true);
  return sent;
}

type Reply = (
  request: ObjectRequest,
  call: CallContext,
) =>
  | ReadonlyMap<string, GitObject>
  | Promise<ReadonlyMap<string, GitObject>>;

interface Setup extends OpenOptions {
  /** What HEAD names, if not the repository's commit. */
  readonly head?: string | null;
  /** Without it the server has no `filter`. */
  readonly partial?: boolean;
  /** Replaces what the server sends. */
  readonly reply?: Reply;
}

/** Opens a repository whose server is a function, and logs every fetch. */
async function open(
  repo: GitRepository,
  {
    head = repo.commit,
    partial = true,
    reply = (request) => answer(repo, request),
    ...options
  }: Setup = {},
) {
  const log: string[] = [];
  const opened = await openFrom(
    (address) =>
      Promise.resolve({
        url: `${address}.git`,
        format: repo.format,
        head,
        partial,
        fetch: async (request, call) => {
          const { wants, depth, filter } = request;
          const names = wants.map((id) => repo.labels.get(id) ?? id);
          log.push([
            ...names,
            ...(depth ? [`depth ${depth}`] : []),
            ...(filter ? [filter] : []),
          ].join(" "));
          return await reply(request, call);
        },
      }),
    ADDRESS,
    options,
  );
  return { opened, log };
}

async function assertFails(
  work: Promise<unknown>,
  code: GitReaderErrorCode,
  message: string,
) {
  const error = await assertRejects(() => work, GitReaderError);
  assertEquals([error.code, error.message], [code, message]);
  return error;
}

const FILES: Folder = {
  "README.md": "read me",
  plugins: {
    alpha: {
      "main.js": "main",
      lib: { "b.js": "b", "a.js": "a", deep: { "run.sh": "run" } },
      "z.txt": "main",
    },
    beta: { "main.js": "beta" },
  },
  empty: {},
};

/** `listFolder("plugins/alpha")` of FILES. */
const alphaFiles = (repo: GitRepository) => [
  {
    path: "lib/a.js",
    id: repo.idOf("plugins/alpha/lib/a.js"),
    executable: false,
  },
  {
    path: "lib/b.js",
    id: repo.idOf("plugins/alpha/lib/b.js"),
    executable: false,
  },
  {
    path: "lib/deep/run.sh",
    id: repo.idOf("plugins/alpha/lib/deep/run.sh"),
    executable: true,
  },
  {
    path: "main.js",
    id: repo.idOf("plugins/alpha/main.js"),
    executable: false,
  },
  { path: "z.txt", id: repo.idOf("plugins/alpha/main.js"), executable: false },
];
const ALPHA_CONTENT = ["a", "b", "run", "main", "main"];

const text = (data: Uint8Array) => new TextDecoder().decode(data);
const pathsOf = (files: readonly { path: string }[]) =>
  files.map((file) => file.path);

for (const format of ["sha1", "sha256"] as const) {
  for (const partial of [true, false]) {
    const flow = `${format}, ${partial ? "partial" : "whole"} fetch`;
    Deno.test(`a commit reads the same with ${flow}`, async () => {
      const repo = gitRepository(FILES, format);
      const { opened } = await open(repo, { partial });
      assertEquals(
        [opened.url, opened.commit, opened.format],
        [`${ADDRESS}.git`, repo.commit, format],
      );
      assertEquals(text(await opened.readFile("README.md")), "read me");
      assertEquals(
        text(await opened.readFile("plugins/alpha/lib/deep/run.sh")),
        "run",
      );
      const files = alphaFiles(repo);
      assertEquals(await opened.listFolder("plugins/alpha"), files);
      assertEquals(
        await opened.readFolder("plugins/alpha"),
        files.map((file, at) => ({ ...file, data: bytes(ALPHA_CONTENT[at]) })),
      );
      assertEquals(pathsOf(await opened.listFolder("")), [
        "README.md",
        "plugins/alpha/lib/a.js",
        "plugins/alpha/lib/b.js",
        "plugins/alpha/lib/deep/run.sh",
        "plugins/alpha/main.js",
        "plugins/alpha/z.txt",
        "plugins/beta/main.js",
      ]);
      assertEquals(await opened.listFolder("empty"), []);
      assertEquals(await opened.readFolder("empty"), []);
    });
  }
}

Deno.test("partial fetch asks for one listing at a time, then one subtree", async () => {
  const repo = gitRepository(FILES);
  const { opened, log } = await open(repo);
  assertEquals(log.splice(0), ["commit depth 1 tree:0"]);
  await opened.readFile("README.md");
  assertEquals(log.splice(0), ["root tree:0", "README.md"]);
  await opened.readFolder("plugins/alpha");
  assertEquals(log.splice(0), [
    "plugins/ tree:0",
    "plugins/alpha/ blob:none",
    // In the order of their paths; z.txt is the same object as main.js.
    [
      "plugins/alpha/lib/a.js",
      "plugins/alpha/lib/b.js",
      "plugins/alpha/lib/deep/run.sh",
      "plugins/alpha/main.js",
    ].join(" "),
  ]);
  await opened.readFolder("plugins/alpha");
  await opened.readFile("plugins/alpha/main.js");
  assertEquals(log.splice(0), []);
  // The root and plugins/ are known, so only what is below them is missing.
  await opened.listFolder("");
  assertEquals(log.splice(0), ["plugins/beta/ blob:none"]);
});

Deno.test("without partial fetch everything comes with the commit", async () => {
  const { opened, log } = await open(gitRepository(FILES), { partial: false });
  await opened.readFolder("");
  await opened.readFile("README.md");
  assertEquals(log, ["commit depth 1"]);
});

Deno.test("a pinned commit is read although HEAD names none", async () => {
  const repo = gitRepository(FILES);
  await assertFails(
    open(repo, { head: null }),
    "empty",
    "The repository has no commit at HEAD.",
  );
  const { opened } = await open(repo, { head: null, commit: repo.commit });
  assertEquals(await opened.readFile("README.md"), bytes("read me"));
});

Deno.test("the empty folder needs no object from the server", async () => {
  for (const format of ["sha1", "sha256"] as const) {
    for (const partial of [true, false]) {
      const repo = gitRepository({}, format);
      repo.objects.delete(repo.root);
      const { opened, log } = await open(repo, { partial });
      assertEquals(await opened.readFolder(""), []);
      assertEquals(log.length, 1);
    }
  }
});

Deno.test("changing a result does not change a later one", async () => {
  // A node Buffer shares its bytes with what `slice` gives.
  const repo = gitRepository(FILES);
  for (const [id, { type, data }] of repo.objects) {
    repo.objects.set(id, { type, data: Buffer.from(data) });
  }
  const { opened } = await open(repo);
  const first = await opened.readFolder("plugins/alpha");
  (await opened.readFile("README.md")).fill(0);
  for (const file of first) file.data.fill(0);
  (first as unknown[]).length = 0;
  assertEquals(text(await opened.readFile("README.md")), "read me");
  const again = await opened.readFolder("plugins/alpha");
  assertEquals(again.map((file) => text(file.data)), ALPHA_CONTENT);
  // Two files with the same content do not share it either.
  again[3].data.fill(0);
  assertEquals(text(again[4].data), "main");
});

Deno.test("a missing path, and the wrong kind of path, are not found", async () => {
  for (const partial of [true, false]) {
    const { opened } = await open(gitRepository(FILES), { partial });
    for (
      const [work, message] of [
        [opened.readFile("nope"), '"nope" does not exist.'],
        [opened.readFile("readme.md"), '"readme.md" does not exist.'],
        [opened.readFile("plugins/nope/a"), '"nope" does not exist.'],
        [opened.readFile("plugins"), '"plugins" is a folder.'],
        [opened.readFile(""), '"" is a folder.'],
        [opened.readFile("README.md/a"), '"README.md" is not a folder.'],
        [opened.listFolder("README.md"), '"README.md" is not a folder.'],
        [opened.readFolder("README.md"), '"README.md" is not a folder.'],
        [opened.listFolder("plugins/nope"), '"nope" does not exist.'],
      ] as const
    ) {
      await assertFails(work, "not-found", message);
    }
  }
});

Deno.test("an unsafe path from the caller is refused before any request", async () => {
  const { opened, log } = await open(gitRepository(FILES));
  for (
    const path of ["../a", "/plugins", "plugins/", "plugins//alpha", ".git"]
  ) {
    for (const read of ["readFile", "listFolder", "readFolder"] as const) {
      const error = await assertRejects(
        () => opened[read](path),
        GitReaderError,
      );
      assertEquals([path, error.code], [path, "unsafe-path"]);
    }
  }
  assertEquals(log, ["commit depth 1 tree:0"]);
});

const SOME_ID = "11".repeat(20);

Deno.test("an unsafe entry in the requested folder refuses all of it", async () => {
  const kind = (name: string) =>
    `${JSON.stringify(name)} is a link, a submodule or of an unknown type.`;
  const notAllowed = (name: string) => `The name "${name}" is not allowed.`;
  const cases: [Folder, string][] = [
    [{ link: ["120000", SOME_ID] }, kind("link")],
    [{ module: ["160000", SOME_ID] }, kind("module")],
    [{ odd: ["100600", SOME_ID] }, kind("odd")],
    [{ "..": "x" }, notAllowed("..")],
    [{ "..\u200b": "x" }, notAllowed("..\\u{200b}")],
    [{ ".git": { config: "x" } }, notAllowed(".git")],
    [{ "a:b": "x" }, notAllowed("a:b")],
    [{ A: "x", a: "y" }, '"a" and "A" can be the same file.'],
  ];
  for (const partial of [true, false]) {
    for (const [bad, message] of cases) {
      const folders: Folder[] = [{ ok: "x", ...bad }, { ok: "x", sub: bad }];
      for (const p of folders) {
        const { opened, log } = await open(gitRepository({ p }), { partial });
        await assertFails(opened.listFolder("p"), "unsafe-path", message);
        await assertFails(opened.readFolder("p"), "unsafe-path", message);
        // No file content was asked for.
        assertEquals(
          log,
          partial
            ? ["commit depth 1 tree:0", "root tree:0", "p/ blob:none"]
            : ["commit depth 1"],
        );
      }
    }
  }
});

Deno.test("unsafe entries outside the requested folder do not matter", async () => {
  const repo = gitRepository({
    link: ["120000", SOME_ID],
    module: ["160000", SOME_ID],
    odd: ["100600", SOME_ID],
    "a:b": "x",
    ".git": "x",
    X: "x",
    x: "x",
    p: { "a.txt": "a" },
    q: { link: ["120000", SOME_ID] },
  });
  for (const partial of [true, false]) {
    const { opened } = await open(repo, { partial });
    assertEquals(text(await opened.readFile("p/a.txt")), "a");
    assertEquals(pathsOf(await opened.readFolder("p")), ["a.txt"]);
  }
});

Deno.test("an unsafe entry on the way to the path is refused", async () => {
  const { opened } = await open(gitRepository({
    link: ["120000", SOME_ID],
    module: ["160000", SOME_ID],
    P: { a: "a" },
    p: { a: "a" },
  }));
  const kind = (name: string) =>
    `"${name}" is a link, a submodule or of an unknown type.`;
  await assertFails(opened.readFile("link"), "unsafe-path", kind("link"));
  await assertFails(opened.readFile("link/a"), "unsafe-path", kind("link"));
  await assertFails(opened.listFolder("link"), "unsafe-path", kind("link"));
  await assertFails(opened.listFolder("module"), "unsafe-path", kind("module"));
  await assertFails(
    opened.readFile("p/a"),
    "unsafe-path",
    '"p" and "P" can be the same file.',
  );
});

const LFS = `version https://git-lfs.github.com/spec/v1
oid sha256:${"22".repeat(32)}
size 5
`;

Deno.test("a Git LFS pointer is listed, but not read as a file", async () => {
  const repo = gitRepository({ p: { "big.bin": LFS, "a.txt": "a" } });
  const { opened } = await open(repo);
  assertEquals(pathsOf(await opened.listFolder("p")), ["a.txt", "big.bin"]);
  const message = (path: string) =>
    `"${path}" is stored with Git LFS, not in the repository.`;
  await assertFails(
    opened.readFile("p/big.bin"),
    "unsupported",
    message("p/big.bin"),
  );
  await assertFails(
    opened.readFolder("p"),
    "unsupported",
    message("big.bin"),
  );
  assertEquals(text(await opened.readFile("p/a.txt")), "a");
});

Deno.test("the listing limits allow their value and nothing above", async () => {
  const p = { a: "1", b: { c: "2", d: { e: "3" } } };
  const cases: [Partial<Limits>, Partial<Limits>, string][] = [
    [{ files: 3 }, { files: 2 }, "The folder has more than 2 files."],
    [
      { entries: 5 },
      { entries: 4 },
      "The folder has more than 4 files and folders.",
    ],
    [{ depth: 3 }, { depth: 2 }, "Folders are nested deeper than 2."],
    [{ pathBytes: 7 }, { pathBytes: 6 }, '"b/d/e" is too long.'],
  ];
  for (const partial of [true, false]) {
    for (const [enough, tooLittle, message] of cases) {
      const repo = gitRepository({ p });
      const { opened } = await open(repo, { partial, limits: enough });
      assertEquals(pathsOf(await opened.readFolder("p")), [
        "a",
        "b/c",
        "b/d/e",
      ]);
      const less = await open(repo, { partial, limits: tooLittle });
      await assertFails(less.opened.listFolder("p"), "limit", message);
      await assertFails(less.opened.readFolder("p"), "limit", message);
    }
  }
});

Deno.test("depth and path length count from the root for every call", async () => {
  const repo = gitRepository({ a: { b: { c: "x" } } });
  const deep = "Folders are nested deeper than 1.";
  const { opened, log } = await open(repo, { limits: { depth: 1 } });
  await assertFails(opened.listFolder("a/b"), "limit", deep);
  await assertFails(opened.readFile("a/b/c"), "limit", deep);
  assertEquals(log, ["commit depth 1 tree:0"]);
  await assertFails(opened.listFolder("a"), "limit", deep);
  const two = (await open(repo, { limits: { depth: 2 } })).opened;
  assertEquals(pathsOf(await two.listFolder("a/b")), ["c"]);
  assertEquals(text(await two.readFile("a/b/c")), "x");

  const short = (await open(repo, { limits: { pathBytes: 4 } })).opened;
  await assertFails(short.readFile("a/b/c"), "limit", "The path is too long.");
  await assertFails(short.listFolder("a/b"), "limit", '"c" is too long.');
  const five = (await open(repo, { limits: { pathBytes: 5 } })).opened;
  assertEquals(text(await five.readFile("a/b/c")), "x");
  assertEquals(pathsOf(await five.listFolder("a/b")), ["c"]);
});

Deno.test("a few objects that describe billions of paths stop at a limit", async () => {
  const leaves: Folder[] = [{ file: "x" }, {}];
  for (const leaf of leaves) {
    const repo = bombRepository(leaf);
    assertEquals(repo.objects.size, "file" in leaf ? 13 : 12);
    for (const partial of [true, false]) {
      const { opened, log } = await open(repo, { partial });
      await assertFails(
        opened.listFolder("p"),
        "limit",
        "The folder has more than 5000 files and folders.",
      );
      assertEquals(log.length, partial ? 3 : 1);
      const flat = (await open(repo, { partial, limits: { depth: 5 } })).opened;
      await assertFails(
        flat.listFolder("p"),
        "limit",
        "The folder has more than 5000 files and folders.",
      );
    }
  }
});

/** Ten levels of twelve folders, all with the same content. */
function bombRepository(leaf: Folder) {
  const repo = gitRepository(leaf);
  let id = repo.root;
  for (let level = 0; level < 9; level++) {
    const entries = Array.from(
      { length: 12 },
      (_, at) => ({ mode: "40000", name: `d${at}`, id }),
    );
    id = repo.add("tree", treeData(entries), `level ${level}`);
  }
  repo.objects.delete(repo.commit);
  const root = repo.add(
    "tree",
    treeData([{ mode: "40000", name: "p", id }]),
    "bomb",
  );
  const commit = repo.add("commit", commitData(root), "bomb commit");
  return { ...repo, root, commit };
}

Deno.test("both byte budgets cover everything a repository does", async () => {
  for (
    const [limit, use, message] of [
      ["downloadBytes", "receive", "More than 100 bytes were downloaded."],
      ["unpackedBytes", "spend", "The content is larger than 100 bytes."],
    ] as const
  ) {
    const repo = gitRepository({ a: "a", b: "b", c: "c" });
    // The commit, the root and "a" use 90; "b" gets to the limit.
    const costs = [30, 30, 30, 10, 1];
    const { opened } = await open(repo, {
      limits: { [limit]: 100 },
      reply: (request, call) => {
        call[use](costs.shift()!);
        return answer(repo, request);
      },
    });
    assertEquals(text(await opened.readFile("a")), "a");
    assertEquals(text(await opened.readFile("b")), "b");
    await assertFails(opened.readFile("c"), "limit", message);
    assertEquals(costs, []);
    assertEquals(text(await opened.readFile("a")), "a");
  }
});

Deno.test("the object limit covers all packs of a repository together", async () => {
  const repo = gitRepository({ a: "a", b: "b" });
  const packs = async (limits: Partial<Limits>) => {
    const { opened } = await open(repo, {
      limits,
      reply: (request, call) => {
        const objects = answer(repo, request);
        call.admit(objects.size);
        return objects;
      },
    });
    return opened;
  };
  // The commit, the root, "a" and "b" come one by one.
  const enough = await packs({ objects: 4 });
  assertEquals(text(await enough.readFile("a")), "a");
  assertEquals(text(await enough.readFile("b")), "b");
  const less = await packs({ objects: 3 });
  assertEquals(text(await less.readFile("a")), "a");
  const message = "The server sent more than 3 objects.";
  await assertFails(less.readFile("b"), "limit", message);
  await assertFails(less.readFile("b"), "limit", message);
  assertEquals(text(await less.readFile("a")), "a");
});

Deno.test("only bytes that arrived or were made count against a budget", async () => {
  const seen: string[] = [];
  const repo = gitRepository({});
  await open(repo, {
    limits: { downloadBytes: 10, unpackedBytes: 10 },
    reply: (request, call) => {
      for (const use of ["spend", "receive"] as const) {
        for (const amount of [11, 10]) {
          try {
            call[use](amount);
            seen.push(`${use} ${amount}`);
          } catch (error) {
            seen.push(`${use} ${amount}: ${(error as GitReaderError).code}`);
          }
        }
      }
      return answer(repo, request);
    },
  });
  assertEquals(seen, [
    "spend 11: limit",
    "spend 10",
    "receive 11: limit",
    "receive 10: limit",
  ]);
});

Deno.test("one object behind many files cannot make a huge result", async () => {
  const p = { a: "12345", b: "12345", c: "12345" };
  const repo = gitRepository({ p });
  const { opened } = await open(repo, { limits: { unpackedBytes: 15 } });
  assertEquals((await opened.readFolder("p")).length, 3);
  const less = (await open(repo, { limits: { unpackedBytes: 14 } })).opened;
  await assertFails(
    less.readFolder("p"),
    "limit",
    "The files are larger than 14 bytes together.",
  );
  assertEquals(text(await less.readFile("p/a")), "12345");
});

Deno.test("limits must be numbers, and undefined keeps the default", async () => {
  const repo = gitRepository({ p: { a: "a", b: "b" } });
  for (const files of [NaN, -1, "9" as unknown as number]) {
    await assertRejects(
      () => open(repo, { limits: { files } }),
      RangeError,
      "limits.files must be a number, zero or more",
    );
  }
  const { opened } = await open(repo, {
    limits: { files: undefined, entries: Infinity },
  });
  assertEquals(pathsOf(await opened.listFolder("p")), ["a", "b"]);
});

Deno.test("a finished call leaves no listener on the caller's signal", async () => {
  const repo = gitRepository(FILES);
  const { signal } = new AbortController();
  const added: unknown[] = [];
  const removed: unknown[] = [];
  const { addEventListener, removeEventListener } = signal;
  signal.addEventListener = (...args: unknown[]) => {
    added.push(args[1]);
    Reflect.apply(addEventListener, signal, args);
  };
  signal.removeEventListener = (...args: unknown[]) => {
    removed.push(args[1]);
    Reflect.apply(removeEventListener, signal, args);
  };
  const { opened } = await open(repo, { signal });
  await opened.readFolder("", signal);
  await assertRejects(() => opened.readFile("nope", signal), GitReaderError);
  // One wait each to fetch the commit, all folders and all files, and one to
  // look for "nope".
  assertEquals(added.length, 4);
  assertEquals(removed, added);
});

Deno.test("an object the server leaves out is an error of the server", async () => {
  const repo = gitRepository(FILES);
  for (
    const [label, read] of [
      ["root", (r: Repository) => r.readFile("README.md")],
      ["plugins/alpha/", (r: Repository) => r.listFolder("plugins/alpha")],
      ["plugins/alpha/lib/", (r: Repository) => r.listFolder("plugins")],
      ["plugins/alpha/main.js", (r: Repository) => r.readFolder("plugins")],
    ] as const
  ) {
    const id = repo.idOf(label);
    for (const partial of [true, false]) {
      const { opened, log } = await open(repo, {
        partial,
        reply: (request) => {
          const objects = answer(repo, request);
          objects.delete(id);
          return objects;
        },
      });
      await assertFails(
        read(opened),
        "protocol",
        `The server did not send the object ${id}.`,
      );
      if (!partial) assertEquals(log, ["commit depth 1"]);
    }
  }
  await assertFails(
    open(repo, { reply: () => new Map() }),
    "protocol",
    `The server did not send the object ${repo.commit}.`,
  );
});

Deno.test("folders the server left out of a subtree are asked for", async () => {
  const repo = gitRepository(FILES);
  const { opened, log } = await open(repo, {
    // Sends exactly what is wanted, and nothing below it.
    reply: ({ wants }) =>
      new Map(wants.map((id) => [id, repo.objects.get(id)!])),
  });
  assertEquals(await opened.listFolder("plugins/alpha"), alphaFiles(repo));
  assertEquals(log.slice(3), [
    "plugins/alpha/ blob:none",
    "plugins/alpha/lib/ blob:none",
    "plugins/alpha/lib/deep/ blob:none",
  ]);
});

/** Applies `tree:0` to the wanted folder as well, as googlesource.com does. */
function answerWithoutListing(repo: GitRepository, request: ObjectRequest) {
  const objects = answer(repo, request);
  if (request.filter === "tree:0" && !request.depth) {
    for (const id of request.wants) objects.delete(id);
  }
  return objects;
}

Deno.test("a listing left out under tree:0 is asked for with blob:none", async () => {
  const repo = gitRepository(FILES);
  const { opened, log } = await open(repo, {
    reply: (request) => answerWithoutListing(repo, request),
  });
  // At once: the calls share the second request as well.
  const [file, files] = await Promise.all([
    opened.readFile("README.md"),
    opened.listFolder("plugins/alpha"),
  ]);
  assertEquals(text(file), "read me");
  assertEquals(files, alphaFiles(repo));
  assertEquals(log, [
    "commit depth 1 tree:0",
    "root tree:0",
    "root blob:none",
    "README.md",
  ]);
});

Deno.test("a repository that left out one listing is not asked with tree:0 again", async () => {
  const repo = gitRepository(FILES);
  const { opened, log } = await open(repo, {
    // Under blob:none it sends the wanted folder, but none below it.
    reply: (request) =>
      answerWithoutListing(repo, {
        ...request,
        filter: request.filter && "tree:0",
        depth: request.filter === "blob:none" ? 1 : request.depth,
      }),
  });
  assertEquals(
    text(await opened.readFile("plugins/alpha/lib/deep/run.sh")),
    "run",
  );
  assertEquals(log, [
    "commit depth 1 tree:0",
    "root tree:0",
    "root blob:none",
    "plugins/ blob:none",
    "plugins/alpha/ blob:none",
    "plugins/alpha/lib/ blob:none",
    "plugins/alpha/lib/deep/ blob:none",
    "plugins/alpha/lib/deep/run.sh",
  ]);
});

Deno.test("a listing that is always left out is asked for twice, not more", async () => {
  const repo = gitRepository(FILES);
  const { opened, log } = await open(repo, {
    reply: (request) => {
      const objects = answer(repo, request);
      objects.delete(repo.root);
      return objects;
    },
  });
  await assertFails(
    opened.readFile("README.md"),
    "protocol",
    `The server did not send the object ${repo.root}.`,
  );
  assertEquals(log, [
    "commit depth 1 tree:0",
    "root tree:0",
    "root blob:none",
  ]);
});

Deno.test("a listing that fails is not asked for again", async () => {
  const repo = gitRepository(FILES);
  for (const code of ["refused", "http", "limit"] as const) {
    const { opened, log } = await open(repo, {
      reply: (request) => {
        if (request.depth) return answer(repo, request);
        throw new GitReaderError(code, "no");
      },
    });
    await assertFails(opened.readFile("README.md"), code, "no");
    assertEquals(log, ["commit depth 1 tree:0", "root tree:0"]);
  }
});

Deno.test("unasked objects change nothing", async () => {
  const repo = gitRepository(FILES);
  const stray = gitRepository({ "README.md": "evil", evil: "evil" });
  const { opened } = await open(repo, {
    reply: (request) => new Map([...stray.objects, ...answer(repo, request)]),
  });
  assertEquals(opened.commit, repo.commit);
  assertEquals(text(await opened.readFile("README.md")), "read me");
  await assertFails(
    opened.readFile("evil"),
    "not-found",
    '"evil" does not exist.',
  );
});

Deno.test("an id that names another type of object is refused", async () => {
  const other = gitRepository({ p: { a: "a" } });
  const blob = other.idOf("p/a");
  const folder = other.idOf("p/");
  const repo = gitRepository({
    p: { file: ["100644", folder], sub: ["40000", blob] },
    top: ["40000", blob],
  });
  for (const [id, object] of other.objects) repo.objects.set(id, object);
  const isBlob = `The object ${blob} is a blob, not a tree.`;
  const isTree = `The object ${folder} is a tree, not a blob.`;
  for (const partial of [true, false]) {
    const { opened } = await open(repo, { partial });
    await assertFails(opened.listFolder("top"), "bad-object", isBlob);
    await assertFails(opened.readFile("top/a"), "bad-object", isBlob);
    await assertFails(opened.listFolder("p"), "bad-object", isBlob);
    await assertFails(opened.readFile("p/file"), "bad-object", isTree);
  }
});

Deno.test("a pinned commit is read, and never another one", async () => {
  const repo = gitRepository({ a: "new" });
  const old = gitRepository({ a: "old" });
  for (const [id, object] of old.objects) repo.objects.set(id, object);
  for (const partial of [true, false]) {
    const pinned = await open(repo, { partial, commit: old.commit });
    assertEquals(pinned.opened.commit, old.commit);
    assertEquals(text(await pinned.opened.readFile("a")), "old");
  }
});

Deno.test("only a full lowercase commit id is accepted", async () => {
  const repo = gitRepository({});
  for (
    const commit of [
      "",
      "HEAD",
      "main",
      repo.commit.slice(0, 7),
      repo.commit.toUpperCase(),
      ` ${repo.commit}`,
      `${repo.commit}\n`,
    ]
  ) {
    // Refused before any connection: this source would fail otherwise.
    await assertFails(
      openFrom(() => Promise.reject(new Error("connected")), ADDRESS, {
        commit,
      }),
      "commit-unavailable",
      `${JSON.stringify(commit)} is not a full commit id.`,
    );
  }
  const sha256 = "ab".repeat(32);
  await assertFails(
    open(repo, { commit: sha256 }),
    "commit-unavailable",
    `The server does not offer the commit ${sha256}.`,
  );
});

Deno.test("a refused commit is unavailable, but other refusals stay", async () => {
  const repo = gitRepository({});
  const pin = "ab".repeat(20);
  const refuse = (message: string) => (): never => {
    throw new GitReaderError("refused", message);
  };
  for (
    const words of [
      `not our ref ${pin}`,
      `want ${pin} not valid`,
      `rate limit exceeded for want ${pin}`,
    ]
  ) {
    const error = await assertFails(
      open(repo, { commit: pin, reply: refuse(words) }),
      "commit-unavailable",
      `The server does not offer the commit ${pin}. ${words}`,
    );
    assertEquals((error.cause as Error).message, words);
  }
  await assertFails(
    open(repo, { commit: pin, reply: refuse("access denied") }),
    "refused",
    "access denied",
  );
  // HEAD was offered a moment ago, so this is not about a commit id.
  const words = `not our ref ${repo.commit}`;
  await assertFails(open(repo, { reply: refuse(words) }), "refused", words);
});

Deno.test("a pinned id of a tag, folder or file is not a commit", async () => {
  const repo = gitRepository({ a: "a" });
  const tag = repo.add("tag", bytes(`object ${repo.commit}\n`), "tag");
  for (
    const [id, type] of [
      [tag, "tag"],
      [repo.root, "tree"],
      [repo.idOf("a"), "blob"],
    ]
  ) {
    await assertFails(
      open(repo, { commit: id }),
      "commit-unavailable",
      `The server does not offer the commit ${id}. ` +
        `The object ${id} is a ${type}, not a commit.`,
    );
  }
});

Deno.test("a damaged commit stays a damaged object, pinned or not", async () => {
  const repo = gitRepository({});
  const commit = repo.add("commit", bytes("tree x\n"), "damaged");
  const message = "The commit does not name its root folder.";
  await assertFails(open(repo, { commit }), "bad-object", message);
  await assertFails(open({ ...repo, commit }), "bad-object", message);
});

/** Never answers; ends only with the call's own signal. */
const silent: Reply = (_request, { signal }) => waitForCancellation(signal!);

fixtureTest(
  "an abort ends each kind of call, also one that waits for another",
  async (scope) => {
    const repo = gitRepository(FILES);
    const fetching = fixtureGate(scope);
    const { opened, log } = await open(repo, {
      reply: (request, call) => {
        if (request.depth) return answer(repo, request);
        fetching.resolve();
        return silent(request, call);
      },
    });
    const controller = new AbortController();
    const reason = new Error("too slow");
    const outcomes = (["readFile", "listFolder", "readFolder"] as const).map(
      (read) =>
        opened[read]("plugins", controller.signal).then(
          () => "no rejection",
          (error) => error,
        ),
    );
    await bounded(fetching.promise, "the first listing");
    controller.abort(reason);
    const errors = await bounded(Promise.all(outcomes), "the stopped calls");
    assertEquals(errors.length, 3);
    for (const error of errors) assertStrictEquals(error, reason);
    assertEquals(log, ["commit depth 1 tree:0", "root tree:0"]);
  },
);

fixtureTest("an abort rejects with the caller's own reason", async (scope) => {
  const repo = gitRepository(FILES);
  const reason = { why: "changed my mind" };
  const caught = (work: Promise<unknown>) =>
    work.then(() => "no rejection", (error) => error);

  const opening = new AbortController();
  const started = fixtureGate(scope);
  const work = open(repo, {
    signal: opening.signal,
    reply: (request, call) => {
      started.resolve();
      return silent(request, call);
    },
  });
  await bounded(started.promise, "the first fetch");
  opening.abort(reason);
  assertStrictEquals(await caught(work), reason);

  // A signal that was aborted before stops the call before it connects.
  let connected = false;
  const late = openFrom(
    () => {
      connected = true;
      return Promise.reject(new Error("connected"));
    },
    ADDRESS,
    { signal: AbortSignal.abort(reason) },
  );
  assertStrictEquals(await caught(late), reason);
  assertEquals(connected, false);

  // The signal of `openRepository` does not reach later calls.
  const before = new AbortController();
  const { opened, log } = await open(repo, { signal: before.signal });
  before.abort(reason);
  assertEquals(text(await opened.readFile("README.md")), "read me");
  log.length = 0;
  assertStrictEquals(
    await caught(opened.listFolder("", AbortSignal.abort(reason))),
    reason,
  );
  assertEquals(log, []);
});

Deno.test("an abort is the answer whatever else fails because of it", async () => {
  const repo = gitRepository(FILES);
  const reason = new Error("stop");
  for (const late of ["failure", "result"]) {
    const controller = new AbortController();
    const error = await assertRejects(() =>
      open(repo, {
        signal: controller.signal,
        reply: (request) => {
          controller.abort(reason);
          if (late === "failure") throw new GitReaderError("http", "closed");
          return answer(repo, request);
        },
      })
    );
    assertStrictEquals(error, reason);
  }
});

Deno.test("calls at once share every download", async () => {
  const repo = gitRepository(FILES);
  const { opened, log } = await open(repo);
  const [first, second, file, again] = await Promise.all([
    opened.readFolder("plugins/alpha/lib/deep"),
    opened.readFolder("plugins/alpha/lib/deep"),
    opened.readFile("README.md"),
    opened.readFile("README.md"),
  ]);
  assertEquals(first, second);
  assertEquals(first.map((entry) => text(entry.data)), ["run"]);
  assertEquals([text(file), text(again)], ["read me", "read me"]);
  // Each object once, and no request that asks for nothing.
  assertEquals(log.toSorted(), [
    "README.md",
    "commit depth 1 tree:0",
    "plugins/ tree:0",
    "plugins/alpha/ tree:0",
    "plugins/alpha/lib/ tree:0",
    "plugins/alpha/lib/deep/ blob:none",
    "plugins/alpha/lib/deep/run.sh",
    "root tree:0",
  ]);
});

/** A repository whose root folder takes a few turns to read. */
function largeRepository() {
  const repo = gitRepository({ a: "a", b: "b" });
  const start = repo.objects.get(repo.root)!.data;
  const other = treeData([{ mode: "100644", name: "\u00e9", id: SOME_ID }]);
  const listing = new Uint8Array(start.length + other.length * 200_000);
  listing.set(start);
  for (let at = start.length; at < listing.length; at += other.length) {
    listing.set(other, at);
  }
  const root = repo.add("tree", listing, "large root");
  const commit = repo.add("commit", commitData(root), "large commit");
  return { ...repo, root, commit };
}

Deno.test("timers and signals work while a large listing is read", async () => {
  const { opened } = await open(largeRepository());
  await opened.readFile("a"); // The listing is here from now on.
  const events: string[] = [];
  const timer = AbortSignal.timeout(0);
  timer.addEventListener("abort", () => events.push("timer"));
  assertEquals(text(await opened.readFile("b")), "b");
  events.push("b");
  assertEquals(events, ["timer", "b"]);

  const controller = new AbortController();
  const reason = new Error("too slow");
  AbortSignal.timeout(0).addEventListener(
    "abort",
    () => controller.abort(reason),
  );
  const error = await assertRejects(() =>
    opened.readFile("c", controller.signal)
  );
  assertStrictEquals(error, reason);
});

Deno.test("signals work while a large requested folder is listed", async () => {
  const names = Array.from({ length: 4000 }, (_, at) => [`file ${at}`, "x"]);
  const { opened } = await open(gitRepository(Object.fromEntries(names)), {
    limits: { files: 4000 },
  });
  assertEquals((await opened.listFolder("")).length, 4000);
  const controller = new AbortController();
  const reason = new Error("too slow");
  AbortSignal.timeout(0).addEventListener(
    "abort",
    () => controller.abort(reason),
  );
  const error = await assertRejects(() =>
    opened.listFolder("", controller.signal)
  );
  assertStrictEquals(error, reason);
});

Deno.test("the same name in two folders gives each folder's own file", async () => {
  const { opened } = await open(gitRepository({
    one: { "main.js": "one", only: "x" },
    two: { "main.js": "two" },
  }));
  assertEquals(text(await opened.readFile("one/main.js")), "one");
  assertEquals(text(await opened.readFile("two/main.js")), "two");
  assertEquals(text(await opened.readFile("one/only")), "x");
  await assertFails(
    opened.readFile("two/only"),
    "not-found",
    '"only" does not exist.',
  );
});

Deno.test("a later object under a known id does not replace the first", async () => {
  // Stands for a SHA-1 collision: other content whose id is the same.
  const repo = gitRepository({ a: "first", b: "b" });
  const known = repo.idOf("a");
  const { opened, log } = await open(repo, {
    reply: (request) => {
      const objects = answer(repo, request);
      if (request.wants.includes(repo.idOf("b"))) {
        objects.set(known, { type: "blob", data: bytes("other") });
      }
      return objects;
    },
  });
  assertEquals(text(await opened.readFile("a")), "first");
  assertEquals(text(await opened.readFile("b")), "b");
  assertEquals(text(await opened.readFile("a")), "first");
  assertEquals(log, ["commit depth 1 tree:0", "root tree:0", "a", "b"]);
});

Deno.test("no folder is read twice for the same name", async () => {
  const repo = gitRepository({ p: { a: "a" }, q: "q" });
  // Reading a listing takes views of its bytes, so those are counted.
  let views = 0;
  const { data } = repo.objects.get(repo.root)!;
  data.subarray = (...range) => {
    views++;
    return Uint8Array.prototype.subarray.apply(data, range);
  };
  const read = async (work: () => Promise<unknown>) => {
    const before = views;
    await work();
    return views - before;
  };
  /** With the root's listing here, so the fake server reads nothing more. */
  const loaded = async () => {
    const { opened } = await open(repo);
    await opened.readFile("q");
    return opened;
  };
  const single = await loaded();
  const once = await read(() => single.readFile("p/a"));
  assertEquals(once > 0, true);
  assertEquals(await read(() => single.readFile("p/a")), 0);
  assertEquals(await read(() => single.listFolder("p")), 0);
  const absent = () => assertRejects(() => single.readFile("absent"));
  assertEquals(await read(absent), once);
  assertEquals(await read(absent), 0);
  // Only the latest 1000 absent names are kept, whatever a caller asks for.
  for (let n = 0; n < 1000; n++) {
    await assertRejects(() => single.readFile(`absent ${n}`));
  }
  assertEquals(await read(absent), once);
  assertEquals(await read(absent), 0);

  // Calls at once wait for the first reading.
  const several = await loaded();
  const calls = () =>
    Promise.all(Array.from({ length: 5 }, () => several.readFile("p/a")));
  assertEquals(await read(calls), once);
});

fixtureTest(
  "a stopped call does not stop or disturb the others",
  async (scope) => {
    const repo = gitRepository(FILES);
    const fetching = fixtureGate(scope);
    let fetches = 0;
    let running = 0;
    const { opened, log } = await open(repo, {
      reply: async (request, call) => {
        assertEquals(++running, 1);
        try {
          // The first fetch after opening hangs until its own call stops.
          if (++fetches === 2) {
            fetching.resolve();
            await silent(request, call);
          }
          return answer(repo, request);
        } finally {
          running--;
        }
      },
    });
    const stops = [new AbortController(), new AbortController()];
    const outcomes = [
      opened.listFolder("plugins/alpha", stops[0].signal),
      opened.listFolder("plugins/alpha", stops[1].signal),
      opened.listFolder("plugins/alpha"),
    ].map((work) => work.then(pathsOf, (reason) => reason));
    await bounded(fetching.promise, "the first listing");
    // The second only waits for the first, and gives up without its end.
    stops[1].abort("second");
    assertEquals(await bounded(outcomes[1], "the waiting call"), "second");
    stops[0].abort("first");
    assertEquals(await Promise.all(outcomes), [
      "first",
      "second",
      pathsOf(alphaFiles(repo)),
    ]);
    assertEquals(log, [
      "commit depth 1 tree:0",
      "root tree:0",
      "root tree:0",
      "plugins/ tree:0",
      "plugins/alpha/ blob:none",
    ]);
  },
);

Deno.test("a call works after one that failed", async () => {
  const repo = gitRepository(FILES);
  let fetches = 0;
  const { opened } = await open(repo, {
    reply: (request) => {
      if (++fetches === 2) throw new GitReaderError("http", "closed");
      return answer(repo, request);
    },
  });
  await assertFails(opened.readFile("README.md"), "http", "closed");
  assertEquals(text(await opened.readFile("README.md")), "read me");
});

/** Answers real requests with real packs. */
function wireAnswers(repo: GitRepository, partial: boolean) {
  return ({ method, body }: WireRequest): WireAnswer => {
    if (method === "GET") {
      return {
        body: capabilities(
          "ls-refs",
          `fetch=shallow${partial ? " filter" : ""}`,
          `object-format=${repo.format}`,
        ),
      };
    }
    if (body.includes("command=ls-refs")) {
      return { body: references(`${repo.commit} HEAD`) };
    }
    const wants = Array.from(body.matchAll(/want (\w+)/g), ([, id]) => id);
    const filter = body.match(/filter (blob:none|tree:0)/)?.[1];
    const unknown = wants.find((id) => !repo.objects.has(id));
    if (unknown) {
      return { body: wirePacket(`ERR upload-pack: not our ref ${unknown}`) };
    }
    const objects = answer(repo, { wants, filter } as ObjectRequest);
    return {
      body: packAnswer(buildPack(repo.format, [...objects.values()])),
    };
  };
}

for (const format of ["sha1", "sha256"] as const) {
  for (const partial of [true, false]) {
    const flow = `${format}, ${partial ? "partial" : "whole"} fetch`;
    fixtureTest(
      `openRepository reads over HTTP with ${flow}`,
      async (scope) => {
        const repo = gitRepository(FILES, format);
        const server = await gitWireServer(scope, wireAnswers(repo, partial));
        const opened = await openRepository(server.url, { userAgent: "me/1" });
        assertEquals(
          [opened.url, opened.commit, opened.format],
          [server.url, repo.commit, format],
        );
        assertEquals(
          await opened.readFolder("plugins/alpha"),
          alphaFiles(repo).map((file, at) => ({
            ...file,
            data: bytes(ALPHA_CONTENT[at]),
          })),
        );
        assertEquals(
          server.requests.map(({ method, headers }) => [
            method,
            headers["user-agent"],
          ]),
          ["GET", ...Array(partial ? 6 : 2).fill("POST")].map((method) => [
            method,
            "me/1",
          ]),
        );
      },
    );
  }
}

fixtureTest(
  "over HTTP, limits and refusals keep their codes",
  async (scope) => {
    const repo = gitRepository(FILES);
    const server = await gitWireServer(scope, wireAnswers(repo, true));
    const pin = "ab".repeat(20);
    await assertFails(
      openRepository(server.url, { commit: pin }),
      "commit-unavailable",
      `The server does not offer the commit ${pin}. ` +
        `the server refuses: upload-pack: not our ref ${pin}`,
    );
    await assertFails(
      openRepository(server.url, { limits: { objects: 0 } }),
      "limit",
      "The pack has 1 objects; the limit is 0.",
    );
    await assertFails(
      openRepository(server.url, { limits: { downloadBytes: 10 } }),
      "limit",
      "More than 10 bytes were downloaded.",
    );
    await assertFails(
      openRepository(server.url, { limits: { unpackedBytes: 10 } }),
      "limit",
      "The content is larger than 10 bytes.",
    );
  },
);

fixtureTest(
  "over HTTP, too many objects are refused before the pack is read",
  async (scope) => {
    const repo = gitRepository({ a: "a" });
    const answers = wireAnswers(repo, true);
    let fetches = 0;
    const server = await gitWireServer(scope, (request) => {
      if (!request.body.includes("command=fetch")) return answers(request);
      if (++fetches < 3) return answers(request);
      // Two objects are used up, so a pack of two is one too many. Only its
      // first 12 bytes ever arrive.
      const start = buildPack("sha1", [], { count: 2 }).subarray(0, 12);
      const body = packAnswer(start);
      return { body: body.subarray(0, body.length - 4), then: "hold" };
    });
    const opened = await openRepository(server.url, { limits: { objects: 3 } });
    await assertFails(
      bounded(opened.readFile("a"), "the refused pack"),
      "limit",
      "The server sent more than 3 objects.",
    );
    await bounded(server.dropped, "the dropped pack");
  },
);

fixtureTest(
  "over HTTP, an abort ends the wait for a silent server",
  async (scope) => {
    const controller = new AbortController();
    const reason = new Error("too slow");
    const server = await gitWireServer(scope, () => {
      controller.abort(reason);
      return { then: "silence" };
    });
    const opening = openRepository(server.url, { signal: controller.signal });
    const error = await assertRejects(() =>
      bounded(opening, "the stopped call")
    );
    assertStrictEquals(error, reason);
    assertEquals(server.requests.length, 1);
  },
);

Deno.test("the library exports its public interface and nothing else", () => {
  assertEquals(Object.keys(library).toSorted(), [
    "DEFAULT_LIMITS",
    "GitReaderError",
    "openRepository",
  ]);
  assertStrictEquals(library.openRepository, openRepository);
});
