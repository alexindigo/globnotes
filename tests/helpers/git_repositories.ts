// SPDX-License-Identifier: LGPL-3.0-only
/** Small repositories made and read by the real git program. */
import { join } from "@std/path";
import { type FixtureScope, fixtureScope } from "./fixture_scope.ts";
import { spawnOwnedChild } from "./owned_child.ts";

export type Bytes = Uint8Array<ArrayBuffer>;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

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
const GIT_ENVIRONMENT = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};

/** Run git once and return its output; a failure names its reason. */
export function git(
  cwd: string,
  args: string[],
  options: { input?: Uint8Array; env?: Record<string, string> } = {},
): Promise<Bytes> {
  return fixtureScope(async (scope) => {
    const child = (await spawnOwnedChild(scope, "git", {
      args,
      cwd,
      env: { ...GIT_ENVIRONMENT, ...options.env },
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
      throw new Error(`git ${args.join(" ")}: ${reason.trim()}`);
    }
    if (fed.status === "rejected") throw fed.reason;
    if (stdout.status === "rejected") throw stdout.reason;
    return stdout.value as Bytes;
  });
}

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
): Promise<string> {
  await git(root, [
    "init",
    "--quiet",
    "--bare",
    "--template=",
    "--initial-branch=main",
    name,
  ]);
  return join(root, name);
}

export type Files = Readonly<
  Record<
    string,
    string | Uint8Array | { executable: string } | { link: string }
  >
>;

/** Point a branch at a new commit without a parent, as after a forced push,
 * and return its id. HEAD names the branch `main`. */
export async function commitFiles(
  directory: string,
  files: Files,
  branch = "main",
): Promise<string> {
  const parts: Uint8Array[] = [encoder.encode(
    `commit refs/heads/${branch}\nmark :1\n` +
      "committer Fixture <fixture@example.invalid> 1767225600 +0000\n" +
      `data ${branch.length}\n${branch}\n`,
  )];
  for (const [path, content] of Object.entries(files)) {
    const [mode, plain] =
      typeof content === "string" || content instanceof Uint8Array
        ? ["100644", content]
        : "link" in content
        ? ["120000", content.link]
        : ["100755", content.executable];
    const data = typeof plain === "string" ? encoder.encode(plain) : plain;
    parts.push(
      encoder.encode(`M ${mode} inline ${path}\ndata ${data.length}\n`),
      data,
      encoder.encode("\n"),
    );
  }
  parts.push(encoder.encode("\nget-mark :1\n"));
  const output = await git(directory, ["fast-import", "--quiet", "--force"], {
    input: joinBytes(parts),
  });
  return decoder.decode(output).trim();
}

export interface GitFile {
  readonly path: string;
  readonly id: string;
  readonly executable: boolean;
}

/** What `git ls-tree` says is below a folder. */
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

/** The same files with the exact bytes git stores. */
export async function gitFiles(
  directory: string,
  commit: string,
  folder: string,
): Promise<(GitFile & { readonly data: Bytes })[]> {
  const files = await gitListing(directory, commit, folder);
  return await Promise.all(files.map(async (file) => ({
    ...file,
    data: await git(directory, ["cat-file", "blob", file.id]),
  })));
}
