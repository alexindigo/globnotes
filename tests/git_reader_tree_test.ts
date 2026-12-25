// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  DEFAULT_LIMITS,
  GitReaderError,
  type GitReaderErrorCode,
  type Limits,
} from "../server/git_reader/contract.ts";
import {
  commitTree,
  findEntry,
  isLfsPointer,
  pathNames,
  quoted,
  safeEntries,
  utf8Length,
} from "../server/git_reader/tree.ts";
import {
  bytes,
  commitData,
  idBytes,
  treeData,
  type TreeEntry,
} from "./helpers/git_pack_builder.ts";

const ID = "1b".repeat(20);
const OTHER_ID = "2c".repeat(20);
const ID256 = "3d".repeat(32);

const file = (name: string | Uint8Array, id = ID): TreeEntry => ({
  mode: "100644",
  name,
  id,
});
/** Looks a name up without giving up turns. */
const find = (data: Uint8Array, name: string) =>
  findEntry(data, "sha1", name, () => Promise.resolve());
const entriesOf = (entries: TreeEntry[]) => [
  ...safeEntries(treeData(entries), "sha1"),
];

async function assertLookupRefused(
  work: Promise<unknown>,
  code: GitReaderErrorCode,
  message: string,
) {
  const error = await assertRejects(() => work, GitReaderError);
  assertEquals([error.code, error.message], [code, message]);
}

function assertRefused(
  run: () => unknown,
  code: GitReaderErrorCode,
  message: string,
) {
  const error = assertThrows(run, GitReaderError);
  assertEquals([error.code, error.message], [code, message]);
}

Deno.test("commitTree reads the root folder's id in both formats", () => {
  assertEquals(commitTree(commitData(ID), "sha1"), ID);
  assertEquals(commitTree(commitData(ID256), "sha256"), ID256);
  assertEquals(commitTree(bytes(`tree ${ID}\n`), "sha1"), ID);
});

Deno.test("commitTree refuses a commit whose first line is anything else", () => {
  for (
    const [text, format] of [
      ["", "sha1"],
      [`tree ${ID}`, "sha1"],
      [`tree ${ID} \n`, "sha1"],
      [`tree  ${ID.slice(1)}\n`, "sha1"],
      [`tree ${ID.slice(1)}\n\n`, "sha1"],
      [`tree ${ID.toUpperCase()}\n`, "sha1"],
      [`TREE ${ID}\n`, "sha1"],
      [`\ntree ${ID}\n`, "sha1"],
      [`parent ${ID}\ntree ${ID}\n`, "sha1"],
      [`tree ${ID256}\n`, "sha1"],
      [`tree ${ID}\n${"a".repeat(40)}`, "sha256"],
    ] as const
  ) {
    assertRefused(
      () => commitTree(bytes(text), format),
      "bad-object",
      "The commit does not name its root folder.",
    );
  }
});

Deno.test("safeEntries reads files, executables and folders in stored order", () => {
  assertEquals(
    entriesOf([
      { mode: "40000", name: "z", id: OTHER_ID },
      { mode: "100755", name: "run.sh", id: ID },
      file("é \u{1f600}.md"),
      file("\ufeffa"),
      { mode: "100664", name: "old", id: ID },
      { mode: "040000", name: "padded", id: OTHER_ID },
    ]),
    [
      { name: "z", kind: "folder", id: OTHER_ID },
      { name: "run.sh", kind: "executable", id: ID },
      { name: "é \u{1f600}.md", kind: "file", id: ID },
      { name: "\ufeffa", kind: "file", id: ID },
      { name: "old", kind: "file", id: ID },
      { name: "padded", kind: "folder", id: OTHER_ID },
    ],
  );
  assertEquals(entriesOf([]), []);
  assertEquals([...safeEntries(treeData([file("a", ID256)]), "sha256")], [
    { name: "a", kind: "file", id: ID256 },
  ]);
});

Deno.test("safeEntries marks every other mode", () => {
  const modes = [
    "120000",
    "160000",
    "100600",
    "100777",
    "0",
    "100000",
    "40755",
  ];
  assertEquals(
    entriesOf(modes.map((mode) => ({ mode, name: `m${mode}`, id: ID }))),
    modes.map((mode) => ({ name: `m${mode}`, kind: "other", id: ID })),
  );
});

Deno.test("a malformed folder is refused, whoever reads it", async () => {
  const id = idBytes(ID);
  const good = treeData([file("a")]);
  for (
    const data of [
      good.subarray(0, good.length - 1),
      bytes(good, "1"),
      bytes("100644 a"),
      // In each of these only the start of the entry is wrong.
      bytes("100644a\0", id),
      bytes(" a\0", id),
      bytes("100684 a\0", id),
      bytes("-100644 a\0", id),
      bytes("00100644 a\0", id),
      bytes("100644\0", id),
    ]
  ) {
    const message = "A folder listing is malformed.";
    assertRefused(() => [...safeEntries(data, "sha1")], "bad-object", message);
    await assertLookupRefused(find(data, "zz"), "bad-object", message);
  }
});

const UNSAFE_NAMES = [
  "",
  ".",
  "..",
  ".git",
  ".GiT",
  ".git.",
  ".git ",
  ".git\u200c",
  ".g\u00adit",
  "\ufeff.git",
  ".g\u0131t",
  "\uff0egit",
  ".git\u00a0",
  "git~1",
  "GIT~1",
  "a/b",
  "/etc",
  "a\\b",
  "a:b",
  "C:",
  "a\nb",
  "a\x00b",
  "a\x7f",
  "a\x85",
  "a.",
  "a ",
  "...",
  // Nothing to see, or only dots.
  "\u200b",
  "\u3164",
  "\u2800",
  "\u00a0",
  "\u2003",
  "..\u200b",
  ".\u200b",
  "\u200b..",
  "\u2025",
  "\ufff9",
  "\ufffa\ufffb",
  "..\ufff9",
  "\u2800.\u3000.",
  ".git\ufff9",
  ".git\u2800",
  ".g\u2800it",
  ".\ufff9git",
  // An end that nobody sees.
  "a\u00a0",
  "a\u3000",
  "a\u2800",
  "a\ufff9",
  "a\ufffb",
  "a\u200b",
  "a\u{e0041}",
  // Shown in another order, or on two lines.
  "photo\u202egnp.js",
  "a\u2066b",
  "a\u200eb",
  "a\u2028b",
  "a\u2029b",
  // Stand-ins for ":", "." and " " in some SMB clients.
  "a\uf022b",
  ".git\uf029",
  "a\uf000",
  "a\uf0ff",
];

Deno.test("safeEntries refuses each unsafe name", () => {
  // A tree cannot hold a name with NUL.
  for (const name of UNSAFE_NAMES.filter((name) => !name.includes("\0"))) {
    assertRefused(
      () => entriesOf([file("fine"), file(name)]),
      "unsafe-path",
      `The name ${quoted(name)} is not allowed.`,
    );
  }
});

Deno.test("names that only resemble unsafe ones are allowed", () => {
  const names = [
    ".github",
    ".gitignore",
    ".gitmodules",
    "git",
    "git~2",
    "x.git",
    "..a",
    ".a",
    "a b",
    "~",
    "-rf",
    "CON",
    "%2e%2e",
    "\ufffd",
    "a\u200bb",
    "a\u00a0b",
    "a\u3000b",
    "\u2800a",
    ". git",
    "\u2764\ufe0f.png",
    "\u0645\u06cc\u200c\u062e",
    "\u{1f468}\u200d\u{1f469}",
    "a\uefff",
    "a\uf100",
  ];
  assertEquals(
    entriesOf(names.map((name) => file(name))),
    names.map((name) => ({ name, kind: "file", id: ID })),
  );
});

Deno.test("a name holds at most 255 bytes, in a folder and in a path", () => {
  const longest = "é".repeat(127) + "a";
  assertEquals(entriesOf([file(longest)]), [
    { name: longest, kind: "file", id: ID },
  ]);
  assertEquals(pathNames(longest, DEFAULT_LIMITS), [longest]);
  assertRefused(
    () => entriesOf([file(`${longest}a`)]),
    "unsafe-path",
    `The name starting with "${"é".repeat(20)}" is too long.`,
  );
  assertRefused(
    () => pathNames(`${longest}a`, DEFAULT_LIMITS),
    "unsafe-path",
    `The name "${"é".repeat(100)}..." is too long.`,
  );
});

Deno.test("safeEntries refuses a name that is not UTF-8", () => {
  for (
    const name of [
      Uint8Array.of(0x61, 0xff),
      Uint8Array.of(0xc0, 0xaf),
      Uint8Array.of(0xed, 0xa0, 0x80),
    ]
  ) {
    assertRefused(
      () => entriesOf([file(name)]),
      "unsafe-path",
      `The name ${quoted(new TextDecoder().decode(name))} is not UTF-8.`,
    );
  }
});

const COLLISIONS = [
  ["a", "a"],
  ["Main.js", "main.js"],
  ["\u00e9", "e\u0301"],
  ["\u00c9", "e\u0301"],
  ["stra\u00dfe", "STRASSE"],
  ["\u1e9e", "ss"],
  ["\u03a3", "\u03c2"],
  ["\u212a", "k"],
  ["\ufb01", "fi"],
  // Upper case turns the iota below into a letter, so marks are sorted first.
  ["\u1fb3\u0301", "\u03b1\u0301\u0345"],
  ["\u1fbc\u0301\u0307", "\u1fb3\u0301\u0307"],
  ["a\u200bb", "ab"],
];

Deno.test("two names that can be one file are refused, whatever their types", async () => {
  for (const [first, second] of COLLISIONS) {
    const entries = [
      file(first),
      file("between"),
      { mode: "40000", name: second, id: OTHER_ID },
    ];
    assertRefused(
      () => entriesOf(entries),
      "unsafe-path",
      `${quoted(second)} and ${quoted(first)} can be the same file.`,
    );
    await assertLookupRefused(
      find(treeData(entries), first),
      "unsafe-path",
      `${quoted(first)} and ${quoted(second)} can be the same file.`,
    );
  }
});

Deno.test("names that no file system joins can stand side by side", () => {
  const names = ["m2", "m\u00b2", "1", "\u2460", "\uff11", "a", "\u0430"];
  assertEquals(
    entriesOf(names.map((name) => file(name))),
    names.map((name) => ({ name, kind: "file", id: ID })),
  );
});

Deno.test("safeEntries gives entries before it reads the next one", () => {
  const data = bytes(treeData([file("a")]), "broken");
  const entries = safeEntries(data, "sha1");
  assertEquals(entries.next(), {
    done: false,
    value: { name: "a", kind: "file", id: ID },
  });
  assertRefused(
    () => entries.next(),
    "bad-object",
    "A folder listing is malformed.",
  );
});

Deno.test("findEntry ignores what other entries are called", async () => {
  const data = treeData([
    ...UNSAFE_NAMES.filter((name) => !name.includes("\0")).map((name) =>
      file(name)
    ),
    file("n".repeat(300)),
    file(Uint8Array.of(0x61, 0xff)),
    file("same"),
    file("SAME"),
    { mode: "120000", name: "link", id: ID },
    { mode: "40000", name: "wanted", id: OTHER_ID },
  ]);
  assertEquals(await find(data, "wanted"), {
    name: "wanted",
    kind: "folder",
    id: OTHER_ID,
  });
  assertEquals(await find(data, "link"), {
    name: "link",
    kind: "other",
    id: ID,
  });
  assertEquals(await find(data, "absent"), undefined);
});

Deno.test("findEntry reports every byte it reads as work", async () => {
  const data = treeData(
    Array.from({ length: 10_000 }, (_, at) => file(`name ${at}`)),
  );
  const steps: number[] = [];
  const found = await findEntry(data, "sha1", "name 9999", (bytes) => {
    steps.push(bytes);
    return Promise.resolve();
  });
  assertEquals(found, { name: "name 9999", kind: "file", id: ID });
  assertEquals(steps.reduce((sum, step) => sum + step, 0), data.length);
  // Each step is small against the work of a turn, 1 MiB.
  assertEquals(steps.filter((step) => step > 70_000), []);
});

Deno.test("findEntry wants the exact name", async () => {
  const data = treeData([file("Read.md"), file(Uint8Array.of(0x61, 0xff))]);
  assertEquals(await find(data, "read.md"), undefined);
  // The damaged name reads as this one when decoded loosely.
  assertEquals(await find(data, "a\ufffd"), undefined);
});

Deno.test("pathNames splits a path, and the root has no names", () => {
  assertEquals(pathNames("", DEFAULT_LIMITS), []);
  assertEquals(pathNames("a", DEFAULT_LIMITS), ["a"]);
  assertEquals(pathNames("a b/.c/\u00e9", DEFAULT_LIMITS), [
    "a b",
    ".c",
    "\u00e9",
  ]);
});

Deno.test("pathNames refuses unsafe and malformed paths", () => {
  for (
    const [path, name] of [
      ["./a", "."],
      ["a/../b", ".."],
      ...UNSAFE_NAMES.filter((name) => name !== "" && !name.includes("/"))
        .map((name) => [`a/${name}/b`, name]),
    ]
  ) {
    assertRefused(
      () => pathNames(path, DEFAULT_LIMITS),
      "unsafe-path",
      `The name ${quoted(name)} is not allowed.`,
    );
  }
  for (const path of ["/", "/a", "a/", "a//b"]) {
    assertRefused(
      () => pathNames(path, DEFAULT_LIMITS),
      "unsafe-path",
      `The path "${path}" has an empty name. A path has no slash at its start or end.`,
    );
  }
  assertRefused(
    () => pathNames("a/\ud800", DEFAULT_LIMITS),
    "unsafe-path",
    "The path is not valid Unicode.",
  );
});

Deno.test("pathNames limits the path in UTF-8 bytes", () => {
  const limits: Limits = { ...DEFAULT_LIMITS, pathBytes: 5 };
  assertEquals(pathNames("\u00e9/\u00e9", limits), ["\u00e9", "\u00e9"]);
  for (const path of ["\u00e9/\u00e9a", "aaaaaa"]) {
    assertRefused(
      () => pathNames(path, limits),
      "limit",
      "The path is too long.",
    );
  }
});

const LFS = `version https://git-lfs.github.com/spec/v1
oid sha256:${ID256}
size 12345
`;

Deno.test("isLfsPointer recognizes pointer files", () => {
  const known = "https://git-lfs.github.com/spec/v1";
  for (
    const text of [
      LFS,
      LFS.trimEnd(),
      LFS.replaceAll("\n", "\r\n"),
      LFS.replace(known, "https://hawser.github.com/spec/v1"),
      LFS.replace(known, "http://git-media.io/v/2"),
      LFS.replace("oid", `ext-0-foo sha256:${ID256}\noid`),
      LFS.replace("oid", `ext-0-foo-bar.v2 sha256:${ID256}\noid`),
      LFS.replace("size 12345", "size 0"),
      LFS.replaceAll("\n", "\n\n"),
      LFS + "\n".repeat(1023 - LFS.length),
    ]
  ) {
    assertEquals([text, isLfsPointer(bytes(text))], [text, true]);
  }
});

Deno.test("isLfsPointer leaves ordinary files alone", () => {
  for (
    const text of [
      "",
      "\n",
      "version 1\n",
      "version https://git-lfs.github.com/spec/v1\n",
      `A pointer looks like this:\n\n${LFS}`,
      `${LFS}\nThat was a pointer.\n`,
      `${LFS}end\n`,
      LFS.replaceAll(/^/gm, "    ") + "x",
      LFS.replace("spec/v1", "spec/v9"),
      LFS.replace("sha256", "sha1"),
      LFS.replace(ID256, ID),
      LFS.replace(ID256, ID256.toUpperCase()),
      LFS.replace("12345", "-1"),
      LFS.replace("size 12345\n", ""),
      LFS + LFS,
      `${LFS}x y\n`,
      LFS.replace("oid", `ext-0-foo ${ID256}\noid`),
      LFS + "\n".repeat(1024 - LFS.length),
    ]
  ) {
    assertEquals([text, isLfsPointer(bytes(text))], [text, false]);
  }
});

Deno.test("isLfsPointer leaves binary files alone", () => {
  for (const end of [[0xa0], [0xc2, 0xa0], [0xef, 0xbb, 0xbf]]) {
    const data = new Uint8Array([...bytes(LFS), ...end]);
    assertEquals([end, isLfsPointer(data)], [end, false]);
  }
});

Deno.test("quoted escapes and shortens a name for a message", () => {
  assertEquals(quoted('a"\n'), '"a\\"\\n"');
  // Control, line, direction and private characters, all but plain letters.
  assertEquals(
    quoted("a\x9b31m\x1b\u2028\u202e\u200b\ue000\u{e0067}\u00e9\u{1f600}"),
    '"a\\u{9b}31m\\u001b\\u{2028}\\u{202e}\\u{200b}\\u{e000}\\u{e0067}\u00e9\u{1f600}"',
  );
  assertEquals(quoted("x".repeat(100)), `"${"x".repeat(100)}"`);
  assertEquals(quoted("x".repeat(101)), `"${"x".repeat(100)}..."`);
});

Deno.test("utf8Length counts bytes", () => {
  assertEquals(utf8Length("a\u00e9\u{1f600}"), 7);
});
