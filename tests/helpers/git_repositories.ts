// SPDX-License-Identifier: LGPL-3.0-only
/** Small, deterministic repositories made and read by the real git program. */
import { createHash } from "node:crypto";
import { join } from "@std/path";
import { type FixtureScope, fixtureScope } from "./fixture_scope.ts";
import { spawnOwnedChild } from "./owned_child.ts";

export type Format = "sha1" | "sha256";
export type Bytes = Uint8Array<ArrayBuffer>;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
export const utf8 = (text: string): Bytes => encoder.encode(text);

export function joinBytes(parts: readonly Uint8Array[]): Bytes {
  const all = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
}

/** Nothing outside the fixture decides what git does: no user or system
 * configuration, no system attributes, no prompt. */
export const GIT_ENVIRONMENT = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};

/** Run one finite program and return its output; a failure names its reason. */
export function runProgram(
  program: string,
  args: string[],
  options: { cwd?: string; input?: Uint8Array } = {},
): Promise<Bytes> {
  return fixtureScope(async (scope) => {
    const child = (await spawnOwnedChild(scope, program, {
      args,
      cwd: options.cwd,
      env: GIT_ENVIRONMENT,
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    })).value;
    const feed = async () => {
      const writer = child.stdin.getWriter();
      if (options.input) await writer.write(options.input);
      await writer.close();
    };
    const [fed, stdout, stderr, status] = await Promise.allSettled([
      feed(),
      new Response(child.stdout).bytes(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (status.status === "rejected") throw status.reason;
    if (!status.value.success) {
      const reason = stderr.status === "fulfilled" ? stderr.value : "";
      throw new Error(`${program} ${args.join(" ")}: ${reason.trim()}`);
    }
    if (fed.status === "rejected") throw fed.reason;
    if (stdout.status === "rejected") throw stdout.reason;
    return stdout.value as Bytes;
  });
}

const git = (directory: string, args: string[], input?: Uint8Array) =>
  runProgram("git", args, { cwd: directory, input });

const lines = (output: Uint8Array) =>
  decoder.decode(output).split("\n").filter((line) => line !== "");

/** The folder that holds every repository of one test. */
export async function repositoriesRoot(scope: FixtureScope): Promise<string> {
  return (await scope.acquire(
    () => Deno.makeTempDir({ prefix: "globnotes-git-" }),
    (root) => Deno.remove(root, { recursive: true }),
  )).value;
}

/** A bare repository without any commit. Returns its directory. */
export async function emptyRepository(
  root: string,
  name: string,
  format: Format,
): Promise<string> {
  await runProgram("git", [
    "init",
    "--quiet",
    "--bare",
    "--template=",
    "--initial-branch=main",
    `--object-format=${format}`,
    name,
  ], { cwd: root });
  return join(root, name);
}

/** Repeatable bytes that neither zlib nor a delta can shrink. */
export function noise(length: number): Bytes {
  const words = new Uint32Array(Math.ceil(length / 4));
  let state = 0x9e3779b9;
  for (let i = 0; i < words.length; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    words[i] = state;
  }
  return new Uint8Array(words.buffer, 0, length);
}

export const LFS_POINTER = "version https://git-lfs.github.com/spec/v1\n" +
  `oid sha256:${"4d7a".repeat(16)}\nsize 12345\n`;

type Content = string | Uint8Array | { executable: string };
const similar = (change: string) =>
  Array.from(
    { length: 300 },
    (_, i) => `Line ${i} says ${i === 150 ? change : (i * 7919) % 1000}\n`,
  ).join("");

const FIRST: Record<string, Content> = {
  "README.md": "# Plugins\n",
  "docs/one.txt": similar("one"),
  "docs/two.txt": similar("two"),
  "filtered/.gitattributes":
    "*.txt text eol=crlf ident\n*.bin filter=lfs\nhidden.md export-ignore\nstamp.md export-subst\n",
  "filtered/asset.bin": "not a pointer\n",
  "filtered/hidden.md": "left out of archives\n",
  "filtered/id.txt": "$Id$\nsecond line\n",
  "filtered/pointers.md": `# How a pointer looks\n\n${LFS_POINTER}`,
  "filtered/stamp.md": "$Format:%H$\n",
  "media/large.bin": noise(1_500_000),
  "plugins/alpha/Zebra.js": "export const zebra = true;\n",
  "plugins/alpha/bin/run": { executable: "#!/bin/sh\necho run\n" },
  "plugins/alpha/bytes.bin": Uint8Array.from({ length: 256 }, (_, i) => i),
  "plugins/alpha/empty": "",
  "plugins/alpha/lib-extra.js": "export const extra = 1;\n",
  "plugins/alpha/lib.js": "export * from './lib/util.js';\n",
  "plugins/alpha/lib/util.js": "export const util = 1;\n",
  "plugins/alpha/main.js": "export const version = 1;\n",
  "plugins/alpha/manifest.json": '{"id":"alpha"}\n',
  "plugins/alpha/two words \u00e9\u4e2d.md": "A name beyond ASCII\n",
  "plugins/beta/main.js": "export const beta = 1;\n",
  "registry.json": '{"plugins":["alpha","beta"]}\n',
};
const SECOND: Record<string, Content> = {
  "plugins/alpha/main.js": "export const version = 2;\n",
  "plugins/alpha/new.js": "export const added = 1;\n",
};

/** One parentless commit in the format of `git fast-import`. */
function importCommit(branch: string, files: Record<string, Content>): Bytes {
  const parts: Uint8Array[] = [utf8(
    `commit refs/heads/${branch}\nmark :1\n` +
      "committer Fixture <fixture@example.invalid> 1767225600 +0000\n" +
      `data ${branch.length}\n${branch}\n`,
  )];
  for (const [path, content] of Object.entries(files)) {
    const executable = typeof content === "object" && "executable" in content;
    const plain = executable ? content.executable : content;
    const data = typeof plain === "string" ? utf8(plain) : plain;
    parts.push(
      utf8(`M ${executable ? "100755" : "100644"} inline ${path}\n`),
      utf8(`data ${data.length}\n`),
      data,
      utf8("\n"),
    );
  }
  parts.push(utf8("\nget-mark :1\n"));
  return joinBytes(parts);
}

export interface OrdinaryRepository {
  readonly directory: string;
  /** Where HEAD points until moveHead(). */
  readonly first: string;
  /** Shares no history with `first`, like the result of a forced push. */
  readonly second: string;
}

/** A repository like a real plugin source, with awkward but harmless files. */
export async function ordinaryRepository(
  root: string,
  name: string,
  format: Format,
): Promise<OrdinaryRepository> {
  const directory = await emptyRepository(root, name, format);
  const commits: string[] = [];
  for (const [branch, files] of [["main", FIRST], ["next", SECOND]] as const) {
    const input = importCommit(branch, files);
    commits.push(...lines(
      await git(directory, [
        "fast-import",
        "--quiet",
      ], input),
    ));
  }
  await git(directory, ["update-ref", "-d", "refs/heads/next"]);
  const [first, second] = commits;
  return { directory, first, second };
}

/** Force HEAD's branch to another commit; the old one is then on no branch. */
export const moveHead = (directory: string, commit: string) =>
  git(directory, ["update-ref", "refs/heads/main", commit]);

/** The files static hosting needs (gitprotocol-http, "dumb" clients). */
export const prepareStaticHosting = (directory: string) =>
  git(directory, ["update-server-info"]);

export interface GitFile {
  readonly path: string;
  readonly id: string;
  readonly executable: boolean;
}

/** What `git ls-tree` says is below a folder; "" is the root. */
export async function gitListing(
  directory: string,
  commit: string,
  folder: string,
): Promise<GitFile[]> {
  const listed = decoder.decode(
    await git(directory, ["ls-tree", "-r", "-z", `${commit}:${folder}`]),
  );
  return listed.split("\0").filter((row) => row !== "").map((row) => {
    const tab = row.indexOf("\t");
    const [mode, , id] = row.slice(0, tab).split(" ");
    return { path: row.slice(tab + 1), id, executable: mode === "100755" };
  });
}

/** The exact stored bytes, without any attribute or filter applied. */
export const gitContent = (directory: string, id: string) =>
  git(directory, ["cat-file", "blob", id]);

/** The id of the tree, blob or commit an expression such as `HEAD:a/b` names. */
export async function gitId(directory: string, name: string): Promise<string> {
  return lines(await git(directory, ["rev-parse", "--verify", name]))[0];
}

/** Unpack `git archive` of one folder into `target`. */
export async function gitArchive(
  directory: string,
  commit: string,
  folder: string,
  target: string,
): Promise<void> {
  const tar = await git(directory, [
    "archive",
    "--format=tar",
    `${commit}:${folder}`,
  ]);
  await Deno.mkdir(target);
  await runProgram("tar", ["-xf", "-", "-C", target], { input: tar });
}

export interface PackedObject {
  readonly id: string;
  readonly type: string;
  readonly delta: boolean;
}

/** Let git itself say which objects some packs hold, sorted by id. */
export async function packedObjects(
  root: string,
  format: Format,
  packs: readonly Uint8Array[],
): Promise<PackedObject[]> {
  const scratch = await Deno.makeTempDir({ dir: root, prefix: "packs-" });
  const directory = await emptyRepository(scratch, "packs.git", format);
  const objects: PackedObject[] = [];
  for (const pack of packs) {
    const [kind, id] = lines(
      await git(directory, ["index-pack", "--stdin"], pack),
    )[0]
      .split("\t");
    if (kind !== "pack") throw new Error(`git index-pack said ${kind}`);
    const index = join("objects", "pack", `pack-${id}.idx`);
    for (
      const line of lines(await git(directory, ["verify-pack", "-v", index]))
    ) {
      // Objects are "id type size packed offset [depth base]"; the rest is a
      // summary of the chain lengths.
      const row = /^([0-9a-f]{40,64}) (\w+) +\d+ \d+ \d+( \d+ [0-9a-f]+)?$/
        .exec(line);
      if (row) objects.push({ id: row[1], type: row[2], delta: !!row[3] });
    }
  }
  return objects.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

type Entry = readonly [mode: string, name: string | Uint8Array, id: string];

/** Objects no ordinary git command would make. The ids are computed here and
 * must match what `git hash-object --literally` stored. */
function objectWriter(format: Format) {
  const written = new Map<string, { type: string; data: Bytes }>();
  const add = (type: string, data: Bytes): string => {
    const id = createHash(format).update(`${type} ${data.length}\0`)
      .update(data).digest("hex");
    written.set(id, { type, data });
    return id;
  };
  return {
    blob: (data: string | Bytes) =>
      add("blob", typeof data === "string" ? utf8(data) : data),
    /** Entries are stored in the order given. */
    tree: (entries: readonly Entry[]) =>
      add(
        "tree",
        joinBytes(entries.flatMap(([mode, name, id]) => [
          utf8(`${mode} `),
          typeof name === "string" ? utf8(name) : name,
          new Uint8Array(1),
          Uint8Array.from(id.match(/../g)!, (pair) => parseInt(pair, 16)),
        ])),
      ),
    commit(tree: string) {
      const who = "Fixture <fixture@example.invalid> 1767225600 +0000";
      return add(
        "commit",
        utf8(`tree ${tree}\nauthor ${who}\ncommitter ${who}\n\nhostile\n`),
      );
    },
    async store(root: string, directory: string) {
      const scratch = await Deno.makeTempDir({ dir: root, prefix: "objects-" });
      for (const type of ["blob", "tree", "commit"]) {
        const ids = [...written].filter(([, object]) => object.type === type)
          .map(([id]) => id);
        for (const id of ids) {
          await Deno.writeFile(join(scratch, id), written.get(id)!.data);
        }
        const stored = lines(
          await git(directory, [
            "hash-object",
            "-t",
            type,
            "-w",
            "--literally",
            "--no-filters",
            "--stdin-paths",
          ], utf8(ids.map((id) => `${join(scratch, id)}\n`).join(""))),
        );
        if (stored.join() !== ids.join()) {
          throw new Error(`git stored other ${type} ids than computed`);
        }
      }
      await Deno.remove(scratch, { recursive: true });
    },
  };
}

const FILE = "100644", FOLDER = "40000", LINK = "120000", SUBMODULE = "160000";

/** File names a reader must not hand to a file system. */
const UNSAFE_NAMES: Record<string, string | Uint8Array> = {
  "name ..": "..",
  "name .": ".",
  "name .git": ".git",
  "name .GiT": ".GiT",
  "name .git with a dot": ".git.",
  "name .git with a space": ".git ",
  "name git~1": "git~1",
  "name .git with an invisible character": ".g\u200cit",
  "name with a slash": "../../evil",
  "name with an absolute path": "/evil",
  "name with a backslash": "a\\b",
  "name with a colon": "a:b",
  "name with a newline": "a\nb",
  "name ending in a dot": "a.",
  "name ending in a space": "a ",
  "name of 256 bytes": "a".repeat(256),
  "name that is not UTF-8": Uint8Array.of(0x61, 0xff, 0x62),
};

/** Pairs that are one file on some file systems. */
const COLLIDING_NAMES: Record<string, readonly [string, string]> = {
  "same name twice": ["a.js", "a.js"],
  "names differing in case": ["Main.js", "main.js"],
  "names differing in Unicode form": ["e\u0301.js", "\u00e9.js"],
  "names differing in case and Unicode form": ["E\u0301.js", "\u00e9.js"],
};

export interface HostileRepository {
  readonly directory: string;
  /** Commits by case name. Each has the hostile content in `p` and one
   * harmless file, `safe/ok.txt`. */
  readonly commits: Readonly<Record<string, string>>;
}

/** One repository with a commit per hostile case; HEAD is the harmless one. */
export async function hostileRepository(
  root: string,
  name: string,
  format: Format,
): Promise<HostileRepository> {
  const directory = await emptyRepository(root, name, format);
  const write = objectWriter(format);
  const file = write.blob("content\n"), passwd = write.blob("/etc/passwd");
  const folder = write.tree([[FILE, "a.js", file]]);
  const elsewhere = "1".repeat(file.length);
  const nested = (names: readonly string[]) =>
    names.reduceRight(
      (inner, name) => write.tree([[FOLDER, name, inner]]),
      folder,
    );
  const levels = (count: number) =>
    nested(Array.from({ length: count }, (_, i) => `d${i}`));
  const files = (count: number) =>
    write.tree(Array.from(
      { length: count },
      (_, i) => [FILE, `f${String(i).padStart(5, "0")}`, file],
    ));
  let bomb = folder;
  for (let level = 0; level < 8; level++) {
    bomb = write.tree(
      Array.from({ length: 10 }, (_, i) => [FOLDER, `d${i}`, bomb]),
    );
  }
  const folders: Record<string, string> = {
    harmless: folder,
    link: write.tree([[LINK, "passwd", passwd]]),
    "link one folder down": write.tree([
      [FOLDER, "sub", write.tree([[LINK, "passwd", passwd]])],
    ]),
    submodule: write.tree([[SUBMODULE, "module", elsewhere]]),
    "unknown file type": write.tree([["60000", "device", file]]),
    "folder .git one folder down": nested(["sub", ".git"]),
    "folder ..": nested([".."]),
    "file and folder with one name": write.tree([
      [FILE, "a", file],
      [FOLDER, "a", folder],
    ]),
    "folders differing in case": write.tree([
      [FOLDER, "Lib", folder],
      [FOLDER, "lib", folder],
    ]),
    // `p` is the first of the ten folders the default limit allows.
    "ten folders deep": levels(9),
    "eleven folders deep": levels(10),
    "2000 files": files(2000),
    "2001 files": files(2001),
    "path over 512 bytes": nested(["a", "b", "c"].map((c) => c.repeat(200))),
    "tree bomb": bomb,
    "large file of zeros": write.tree([
      [FILE, "zeros", write.blob(new Uint8Array(10 * 1024 * 1024 + 1))],
    ]),
    "Git LFS pointer": write.tree([
      [FILE, "asset.bin", write.blob(LFS_POINTER)],
    ]),
  };
  for (const [name, bad] of Object.entries(UNSAFE_NAMES)) {
    folders[name] = write.tree([[FILE, bad, file]]);
  }
  for (const [name, [one, other]] of Object.entries(COLLIDING_NAMES)) {
    folders[name] = write.tree([[FILE, one, file], [FILE, other, file]]);
  }
  const safe = write.tree([[FILE, "ok.txt", file]]);
  const commits: Record<string, string> = {};
  for (const [name, id] of Object.entries(folders)) {
    commits[name] = write.commit(
      write.tree([[FOLDER, "p", id], [FOLDER, "safe", safe]]),
    );
  }
  await write.store(root, directory);
  await moveHead(directory, commits.harmless);
  return { directory, commits };
}
