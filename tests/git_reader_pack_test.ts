// SPDX-License-Identifier: LGPL-3.0-only
import {
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import type { Transform } from "node:stream";
import { constants, createInflate, deflateSync, inflateSync } from "node:zlib";
import {
  DEFAULT_LIMITS,
  type GitObject,
  GitReaderError,
  type Limits,
  type ObjectFormat,
  type ObjectType,
} from "../server/git_reader/contract.ts";
import { applyDelta, deltaResultSize } from "../server/git_reader/delta.ts";
import {
  hex,
  ID_BYTES,
  isObjectId,
  objectId,
} from "../server/git_reader/object_id.ts";
import { packObjectCount, readPack } from "../server/git_reader/pack.ts";
import {
  buildPack,
  bytes,
  commitData,
  deltaData,
  type DeltaInstruction,
  entry,
  gitId,
  idBytes,
  type PackEntry,
  type PackFaults,
  sealPack,
  sizeNumber,
  storedStream,
  treeData,
} from "./helpers/git_pack_builder.ts";
import { fixtureScope } from "./helpers/fixture_scope.ts";
import {
  emptyRepository,
  noise,
  packedObjects,
  repositoriesRoot,
  runProgram,
} from "./helpers/git_repositories.ts";

const FORMATS: readonly ObjectFormat[] = ["sha1", "sha256"];

const ENDS_EARLY = "The pack data ends too early.";
const CUT_OFF = "The pack is cut off.";
const WRONG_SUM = "The pack's checksum is wrong.";
const NOT_UNPACKED = "An object in the pack cannot be unpacked.";
const WRONG_SIZE = "An object in the pack does not have its declared size.";
const WRONG_BASE = "A delta's base is not an earlier object in the pack.";
const NO_BASE = "A delta's base is missing from the pack.";
const OUTSIDE = "A delta reaches outside its base or its result.";
const LONG_SIZE = "A size in the pack is too long.";
const tooLarge = (limit: number) =>
  `An object in the pack is larger than ${limit} bytes.`;

type Refusal = [code: string, message: string];

interface ReadOptions {
  limits?: Partial<Limits>;
  spend?: (size: number) => void;
  signal?: AbortSignal;
}

function read(
  format: ObjectFormat,
  pack: Uint8Array,
  { limits = {}, spend = () => {}, signal }: ReadOptions = {},
): Promise<ReadonlyMap<string, GitObject>> {
  return readPack(pack, {
    format,
    limits: { ...DEFAULT_LIMITS, ...limits },
    spend,
    signal,
  });
}

async function refusal(
  format: ObjectFormat,
  pack: Uint8Array,
  options?: ReadOptions,
): Promise<Refusal> {
  const error = await assertRejects(
    () => read(format, pack, options),
    GitReaderError,
  );
  return [error.code, error.message];
}

/** What a pack of these objects must give, in this order. */
function expected(
  format: ObjectFormat,
  objects: readonly (readonly [ObjectType, Uint8Array])[],
): [string, GitObject][] {
  return objects.map(([type, data]) => [
    gitId(format, type, data),
    { type, data },
  ]);
}

/** Whole contents by id, type, size and hash: a difference between large byte
 * arrays would take minutes to print. */
function summary(format: ObjectFormat, objects: Iterable<[string, GitObject]>) {
  return [...objects].map(([id, { type, data }]) => [
    id,
    type,
    data.length,
    gitId(format, type, data),
  ]);
}

const ofs = (data: Uint8Array, baseIndex = 0): PackEntry => ({
  type: "ofs-delta",
  data,
  baseIndex,
});
const ref = (data: Uint8Array, base: string): PackEntry => ({
  type: "ref-delta",
  data,
  base,
});

const BASE = bytes("0123456789".repeat(100));
const COPY_ALL: DeltaInstruction = { copy: [0, 1000] };
const IDENTITY = deltaData(1000, 1000, [COPY_ALL]);

/** A chain of `length` deltas on BASE, each changing the last ten bytes. */
function chain(format: ObjectFormat, length: number) {
  const objects = [BASE];
  const deltas: PackEntry[] = [];
  for (let n = 0; n < length; n++) {
    const tail = String(n).padStart(10, "0");
    const data = deltaData(1000, 1000, [{ copy: [0, 990] }, { insert: tail }]);
    deltas.push(ref(data, gitId(format, "blob", objects[n])));
    objects.push(bytes(BASE.subarray(0, 990), tail));
  }
  return { objects, deltas };
}

// --- Object ids ---

Deno.test("git object ids: git's own ids of the empty blob and tree", () => {
  const none = new Uint8Array();
  assertEquals([
    objectId("sha1", "blob", none),
    objectId("sha1", "tree", none),
    objectId("sha256", "blob", none),
  ], [
    "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391",
    "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
    "473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813",
  ]);
});

Deno.test("git object ids: only full lowercase ids of the right format", () => {
  const cases: [ObjectFormat, string, boolean][] = [
    ["sha1", "0123456789abcdef".padEnd(40, "0"), true],
    ["sha256", "0123456789abcdef".padEnd(64, "0"), true],
    ["sha1", "a".repeat(64), false],
    ["sha256", "a".repeat(40), false],
    ["sha1", "a".repeat(39), false],
    ["sha1", "a".repeat(41), false],
    ["sha1", "A".repeat(40), false],
    ["sha1", "g".repeat(40), false],
    ["sha1", "a".repeat(39) + "\n", false],
    ["sha1", "a".repeat(40) + "\n", false],
    ["sha1", "", false],
  ];
  assertEquals(
    cases.map(([format, text]) => isObjectId(format, text)),
    cases.map(([, , valid]) => valid),
  );
});

Deno.test("git object ids: bytes to hexadecimal", () => {
  assertEquals(hex(Uint8Array.of(0, 9, 10, 127, 128, 255)), "00090a7f80ff");
  assertEquals(hex(new Uint8Array()), "");
});

// --- Deltas ---

Deno.test("git deltas: copies, inserts and the default copy length", () => {
  const large = Uint8Array.from({ length: 0x20123 }, (_, i) => (i * 7) >> 3);
  const instructions: DeltaInstruction[] = [
    { copy: [0x10101, 0x10000] },
    { insert: "x".repeat(127) },
    { copy: [0, 1] },
    { copy: [0x100, 64] },
    { copy: [0x20122, 1] },
    { copy: [0, 0x20123] },
  ];
  const result = bytes(
    large.subarray(0x10101, 0x20101),
    "x".repeat(127),
    large.subarray(0, 1),
    large.subarray(0x100, 0x140),
    large.subarray(0x20122),
    large,
  );
  const delta = deltaData(large.length, result.length, instructions);
  assertEquals(deltaResultSize(delta, result.length), result.length);
  assertEquals(applyDelta(large, delta, result.length), result);
  // The shortest copy: no offset and no length means 0x10000 bytes from 0.
  assertEquals(
    applyDelta(
      large,
      bytes(sizeNumber(large.length), sizeNumber(0x10000), Uint8Array.of(0x80)),
      0x10000,
    ),
    bytes(large.subarray(0, 0x10000)),
  );
  assertEquals(
    applyDelta(new Uint8Array(), deltaData(0, 0, []), 0),
    new Uint8Array(),
  );
});

const badDeltas: { name: string; delta: Uint8Array; refused: Refusal }[] = [
  {
    name: "empty",
    delta: new Uint8Array(),
    refused: ["bad-object", ENDS_EARLY],
  },
  {
    name: "without a result size",
    delta: sizeNumber(1000),
    refused: ["bad-object", ENDS_EARLY],
  },
  {
    name: "for a smaller base",
    delta: deltaData(999, 1, [{ copy: [0, 1] }]),
    refused: ["bad-object", "A delta does not fit its base."],
  },
  {
    name: "for a base above 32 bits that wraps to the right size",
    delta: deltaData(2 ** 32 + 1000, 1, [{ copy: [0, 1] }]),
    refused: ["bad-object", "A delta does not fit its base."],
  },
  {
    name: "with a base size that never ends",
    delta: new Uint8Array(100).fill(0x80),
    refused: ["bad-object", LONG_SIZE],
  },
  {
    name: "with a result size that never ends",
    delta: bytes(sizeNumber(1000), new Uint8Array(100).fill(0x80)),
    refused: ["bad-object", LONG_SIZE],
  },
  {
    name: "with a result above 32 bits that wraps to a small size",
    delta: deltaData(1000, 2 ** 32 + 1, [{ copy: [0, 1] }]),
    refused: ["limit", tooLarge(5000)],
  },
  {
    name: "with a copy past the end of the base",
    delta: deltaData(1000, 1000, [{ copy: [1, 1000] }]),
    refused: ["bad-object", OUTSIDE],
  },
  {
    name: "with a short copy past the end of the base",
    delta: deltaData(1000, 2, [{ copy: [999, 2] }]),
    refused: ["bad-object", OUTSIDE],
  },
  {
    name: "with a copy from an offset with its highest bit set",
    delta: deltaData(1000, 10, [{ copy: [0xfffffff0, 10] }]),
    refused: ["bad-object", OUTSIDE],
  },
  {
    name: "with a copy past the end of the result",
    delta: deltaData(1000, 500, [COPY_ALL]),
    refused: ["bad-object", OUTSIDE],
  },
  {
    name: "with an insert past the end of the result",
    delta: deltaData(1000, 2, [{ insert: "abc" }]),
    refused: ["bad-object", OUTSIDE],
  },
  {
    name: "with an insert past its own end",
    delta: bytes(deltaData(1000, 5, []), Uint8Array.of(5), "abc"),
    refused: ["bad-object", OUTSIDE],
  },
  {
    name: "with a copy instruction cut short",
    delta: bytes(deltaData(1000, 5, []), Uint8Array.of(0xff, 1)),
    refused: ["bad-object", ENDS_EARLY],
  },
  {
    name: "with the reserved instruction",
    delta: bytes(deltaData(1000, 1, []), Uint8Array.of(0)),
    refused: ["bad-object", "A delta has an unknown instruction."],
  },
  {
    name: "making less than it declares",
    delta: deltaData(1000, 1001, [COPY_ALL]),
    refused: ["bad-object", "A delta makes less than the size it declares."],
  },
];

for (const { name, delta, refused } of badDeltas) {
  Deno.test(`git deltas: refuses one ${name}`, () => {
    const error = assertThrows(
      () => applyDelta(BASE, delta, 5000),
      GitReaderError,
    );
    assertEquals([error.code, error.message], refused);
  });
}

Deno.test("git deltas: the size limit comes before anything is made", () => {
  // No instruction follows, so making the result would give another error.
  const delta = deltaData(1000, 2000, []);
  assertEquals(deltaResultSize(delta, 2000), 2000);
  const error = assertThrows(
    () => deltaResultSize(delta, 1999),
    GitReaderError,
  );
  assertEquals([error.code, error.message], ["limit", tooLarge(1999)]);
});

Deno.test("git deltas: a result no memory can hold is a limit, not a crash", () => {
  const error = assertThrows(
    () => applyDelta(BASE, deltaData(1000, 2 ** 48, [COPY_ALL]), Infinity),
    GitReaderError,
  );
  assertEquals([error.code, error.message], [
    "limit",
    `An object of ${2 ** 48} bytes does not fit in memory.`,
  ]);
});

// --- Pack heads ---

Deno.test("git packs: the object count is read from the first 12 bytes", () => {
  const pack = buildPack("sha1", [], { count: 7 });
  assertEquals(packObjectCount(pack.subarray(0, 12), 7), 7);
  // The head may be a view into a larger buffer.
  assertEquals(packObjectCount(bytes("abc", pack).subarray(3), 7), 7);
  const cases: [Uint8Array, Refusal][] = [
    [pack.subarray(0, 11), ["bad-object", CUT_OFF]],
    [bytes("PACX", pack.subarray(4)), [
      "bad-object",
      "The data is not a git pack.",
    ]],
    [buildPack("sha1", [], { version: 3 }), [
      "unsupported",
      "Git pack version 3 is not supported.",
    ]],
    [buildPack("sha1", [], { count: 8 }), [
      "limit",
      "The pack has 8 objects; the limit is 7.",
    ]],
    [buildPack("sha1", [], { count: 0xffffffff }), [
      "limit",
      "The pack has 4294967295 objects; the limit is 7.",
    ]],
  ];
  for (const [head, refused] of cases) {
    const error = assertThrows(() => packObjectCount(head, 7), GitReaderError);
    assertEquals([error.code, error.message], refused);
  }
});

// --- Whole packs, in both formats ---

/** An allowance that refuses like the one a repository keeps. */
function allowance(total: number): (size: number) => void {
  return (size) => {
    total -= size;
    if (total < 0) throw new GitReaderError("limit", "allowance used up");
  };
}

for (const format of FORMATS) {
  const baseId = gitId(format, "blob", BASE);

  Deno.test(`git packs (${format}): every object type`, async () => {
    const tree = treeData([{ mode: "100644", name: "a.txt", id: baseId }]);
    const commit = commitData(gitId(format, "tree", tree));
    const tag = bytes(
      `object ${gitId(format, "commit", commit)}\ntype commit\ntag v1\n`,
    );
    const empty = new Uint8Array();
    const objects = [
      ["commit", commit],
      ["tree", tree],
      ["blob", BASE],
      ["tag", tag],
      ["blob", empty],
    ] as const;
    const pack = buildPack(
      format,
      objects.map(([type, data]) => entry(type, data)),
    );
    assertEquals([...await read(format, pack)], expected(format, objects));
  });

  Deno.test(`git packs (${format}): no objects`, async () => {
    assertEquals([...await read(format, buildPack(format, []))], []);
  });

  Deno.test(`git packs (${format}): deltas by offset and by id, on objects and on deltas`, async () => {
    const first = bytes(BASE, "hello");
    const second = bytes(BASE.subarray(990), "hello");
    const third = bytes("lo");
    const pack = buildPack(format, [
      entry("blob", BASE),
      ofs(deltaData(1000, 1005, [COPY_ALL, { insert: "hello" }])),
      ofs(deltaData(1005, 15, [{ copy: [990, 15] }]), 1),
      ref(
        deltaData(15, 2, [{ copy: [13, 2] }]),
        gitId(format, "blob", second),
      ),
    ]);
    assertEquals(
      [...await read(format, pack)],
      expected(format, [
        ["blob", BASE],
        ["blob", first],
        ["blob", second],
        ["blob", third],
      ]),
    );
  });

  Deno.test(`git packs (${format}): a delta keeps its base's type`, async () => {
    const tree = treeData([{ mode: "100644", name: "a", id: baseId }]);
    const second = bytes(
      tree,
      treeData([{ mode: "40000", name: "b", id: baseId }]),
    );
    const delta = deltaData(tree.length, second.length, [
      { copy: [0, tree.length] },
      { insert: second.subarray(tree.length) },
    ]);
    assertEquals(
      [
        ...await read(
          format,
          buildPack(format, [entry("tree", tree), ofs(delta)]),
        ),
      ],
      expected(format, [["tree", tree], ["tree", second]]),
    );
  });

  Deno.test(`git packs (${format}): bases that come after their deltas`, async () => {
    const five = BASE.subarray(0, 5);
    const pack = buildPack(format, [
      ref(deltaData(1000, 999, [{ copy: [0, 999] }]), baseId),
      ofs(deltaData(999, 5, [{ copy: [0, 5] }])),
      ref(deltaData(5, 1, [{ copy: [4, 1] }]), gitId(format, "blob", five)),
      entry("blob", BASE),
    ]);
    assertEquals(
      [...await read(format, pack)],
      expected(format, [
        ["blob", BASE],
        ["blob", BASE.subarray(0, 999)],
        ["blob", five],
        ["blob", BASE.subarray(4, 5)],
      ]),
    );
  });

  Deno.test(`git packs (${format}): a long chain in reverse order`, async () => {
    const { objects, deltas } = chain(format, 5000);
    const pack = buildPack(format, [...deltas.reverse(), entry("blob", BASE)]);
    const limits = { deltaDepth: 5000 };
    assertEquals(
      [...(await read(format, pack, { limits })).keys()],
      objects.map((data) => gitId(format, "blob", data)),
    );
  });

  Deno.test(`git packs (${format}): many deltas waiting for one base`, async () => {
    const deltas = Array.from(
      { length: 3000 },
      (_, n) => deltaData(1000, 1004, [COPY_ALL, { insert: String(1000 + n) }]),
    );
    const pack = buildPack(format, [
      ...deltas.map((delta) => ref(delta, baseId)),
      entry("blob", BASE),
    ]);
    const ids = [...(await read(format, pack)).keys()];
    assertEquals(
      ids.sort(),
      [
        baseId,
        ...deltas.map((_, n) =>
          gitId(format, "blob", bytes(BASE, String(1000 + n)))
        ),
      ].sort(),
    );
  });

  Deno.test(`git packs (${format}): repeated objects are given once`, async () => {
    const five = BASE.subarray(0, 5);
    const pack = buildPack(format, [
      entry("blob", BASE),
      ofs(IDENTITY),
      entry("blob", BASE),
      ofs(deltaData(1000, 5, [{ copy: [0, 5] }]), 1),
      ref(deltaData(1000, 5, [{ copy: [0, 5] }]), baseId),
    ]);
    assertEquals(
      [...await read(format, pack)],
      expected(format, [["blob", BASE], ["blob", five]]),
    );
  });

  Deno.test(`git packs (${format}): a repeated object counts with its fewest deltas`, async () => {
    const { objects, deltas } = chain(format, 2);
    const two = objects[2];
    const pack = buildPack(format, [
      entry("blob", BASE),
      ...deltas,
      entry("blob", two),
      ref(deltaData(1000, 1, [{ copy: [0, 1] }]), gitId(format, "blob", two)),
      ofs(deltaData(1, 2, [{ copy: [0, 1] }, { insert: "x" }]), 4),
    ]);
    assertEquals(
      [...await read(format, pack, { limits: { deltaDepth: 2 } })],
      expected(format, [
        ...objects.map((data) => ["blob", data] as const),
        ["blob", BASE.subarray(0, 1)],
        ["blob", bytes("0x")],
      ]),
    );
  });

  Deno.test(`git packs (${format}): a later copy with more deltas does not count`, async () => {
    const pack = buildPack(format, [
      entry("blob", BASE),
      ofs(IDENTITY),
      ref(deltaData(1000, 1, [{ copy: [0, 1] }]), baseId),
      ofs(deltaData(1000, 2, [{ copy: [0, 2] }]), 1),
    ]);
    assertEquals(
      [...await read(format, pack, { limits: { deltaDepth: 1 } })],
      expected(format, [
        ["blob", BASE],
        ["blob", BASE.subarray(0, 1)],
        ["blob", BASE.subarray(0, 2)],
      ]),
    );
  });

  Deno.test(`git packs (${format}): a waiting delta builds on the copy with fewer deltas`, async () => {
    const [a, b] = [bytes("a"), bytes("b")];
    const toA = deltaData(1, 1, [{ insert: "a" }]);
    const pack = buildPack(format, [
      entry("blob", a),
      ref(toA, gitId(format, "blob", b)),
      ofs(deltaData(1, 2, [{ copy: [0, 1] }, { insert: "!" }]), 1),
      entry("blob", b),
    ]);
    const objects = await read(format, pack, { limits: { deltaDepth: 1 } });
    assertEquals(
      new Map([...objects].sort()),
      new Map(
        expected(format, [
          ["blob", a],
          ["blob", b],
          ["blob", bytes("a!")],
        ]).sort(),
      ),
    );
  });

  Deno.test(`git packs (${format}): nothing keeps larger buffers alive`, async () => {
    const pack = buildPack(format, [
      entry("blob", "small"),
      ofs(deltaData(5, 1, [{ copy: [0, 1] }])),
    ]);
    assertEquals(
      [...(await read(format, pack)).values()].map(({ data }) => [
        data.constructor,
        data.length,
        data.buffer.byteLength,
      ]),
      [[Uint8Array, 5, 5], [Uint8Array, 1, 1]],
    );
  });

  const badPacks: {
    name: string;
    entries: PackEntry[];
    faults?: PackFaults;
    refused: Refusal;
  }[] = [
    {
      name: "with fewer objects than announced",
      entries: [entry("blob", BASE)],
      faults: { count: 2 },
      refused: ["bad-object", ENDS_EARLY],
    },
    {
      name: "with more objects than announced",
      entries: [entry("blob", BASE), entry("blob", "x")],
      faults: { count: 1 },
      refused: ["bad-object", "The pack has data after its last object."],
    },
    {
      name: "with data after the last object",
      entries: [entry("blob", BASE)],
      faults: { trailing: Uint8Array.of(0) },
      refused: ["bad-object", "The pack has data after its last object."],
    },
    {
      name: "with an object longer than declared",
      entries: [{ ...entry("blob", BASE), size: 999 }],
      refused: ["bad-object", WRONG_SIZE],
    },
    {
      name: "with an object much longer than declared",
      entries: [{ ...entry("blob", new Uint8Array(1 << 20)), size: 5 }],
      refused: ["bad-object", NOT_UNPACKED],
    },
    {
      name: "with an object shorter than declared",
      entries: [{ ...entry("blob", BASE), size: 1001 }],
      refused: ["bad-object", WRONG_SIZE],
    },
    {
      name: "with an object that is not compressed",
      entries: [{ ...entry("blob", BASE), compressed: BASE }],
      refused: ["bad-object", NOT_UNPACKED],
    },
    {
      name: "with an object whose compressed data stops",
      entries: [{
        ...entry("blob", BASE),
        compressed: deflateSync(BASE).subarray(0, -1),
      }],
      refused: ["bad-object", NOT_UNPACKED],
    },
    {
      name: "with an object that wants a preset dictionary",
      entries: [{
        ...entry("blob", BASE),
        compressed: Uint8Array.of(0x78, 0xbb, 1, 2, 3, 4, 5, 6),
      }],
      refused: ["bad-object", NOT_UNPACKED],
    },
    {
      name: "that ends inside an object's size",
      entries: [{
        ...entry("blob", ""),
        header: Uint8Array.of(0xb0),
        compressed: new Uint8Array(),
      }],
      refused: ["bad-object", ENDS_EARLY],
    },
    {
      name: "with an object size that never ends",
      entries: [{
        ...entry("blob", ""),
        header: bytes(Uint8Array.of(0xb0), new Uint8Array(50).fill(0x80)),
      }],
      refused: ["bad-object", LONG_SIZE],
    },
    ...[0, 5].map((type) => ({
      name: `with an object of type ${type}`,
      entries: [{ type, data: BASE }],
      refused: [
        "bad-object",
        `The pack has an object of unknown type ${type}.`,
      ] as Refusal,
    })),
    {
      name: "with an offset to before the pack",
      entries: [entry("blob", BASE), { ...ofs(IDENTITY), distance: 100_000 }],
      refused: ["bad-object", WRONG_BASE],
    },
    {
      name: "with an offset that wraps to an object at 32 bits",
      entries: [entry("blob", BASE), {
        ...ofs(IDENTITY),
        distance: 2 ** 32 + deflateSync(BASE).length + 2,
      }],
      refused: ["bad-object", WRONG_BASE],
    },
    {
      name: "with an offset to the delta itself",
      entries: [entry("blob", BASE), { ...ofs(IDENTITY), distance: 0 }],
      refused: ["bad-object", WRONG_BASE],
    },
    {
      name: "with an offset into the middle of an object",
      entries: [entry("blob", BASE), { ...ofs(IDENTITY), distance: 3 }],
      refused: ["bad-object", WRONG_BASE],
    },
    {
      name: "with an offset to the pack's head",
      entries: [{ ...ofs(IDENTITY), distance: 12 }],
      refused: ["bad-object", WRONG_BASE],
    },
    {
      name: "with an offset that never ends",
      entries: [entry("blob", BASE), {
        ...ofs(IDENTITY),
        header: bytes(Uint8Array.of(0x60), new Uint8Array(50).fill(0xff)),
      }],
      refused: ["bad-object", WRONG_BASE],
    },
    {
      name: "that ends inside an offset",
      entries: [entry("blob", BASE), {
        ...ofs(IDENTITY),
        header: Uint8Array.of(0x60, 0x80),
        compressed: new Uint8Array(),
      }],
      refused: ["bad-object", ENDS_EARLY],
    },
    {
      name: "that ends inside a base id",
      entries: [{
        ...ref(IDENTITY, baseId),
        header: bytes(Uint8Array.of(0x70), idBytes(baseId).subarray(1)),
        compressed: new Uint8Array(),
      }],
      refused: ["bad-object", ENDS_EARLY],
    },
    {
      name: "with a base id that is not in it",
      entries: [ref(IDENTITY, baseId)],
      refused: ["bad-object", NO_BASE],
    },
    {
      name: "with a delta that waits for a delta without a base",
      entries: [entry("blob", "x"), ref(IDENTITY, baseId), ofs(IDENTITY, 1)],
      refused: ["bad-object", NO_BASE],
    },
    {
      name: "with a damaged delta",
      entries: [
        entry("blob", BASE),
        ofs(deltaData(1000, 1000, [{ copy: [1, 1000] }])),
      ],
      refused: ["bad-object", OUTSIDE],
    },
    {
      name: "with a damaged delta before its base",
      entries: [
        ref(deltaData(1000, 1000, [{ copy: [1, 1000] }]), baseId),
        entry("blob", BASE),
      ],
      refused: ["bad-object", OUTSIDE],
    },
  ];
  for (const { name, entries, faults, refused } of badPacks) {
    Deno.test(`git packs (${format}): refuses one ${name}`, async () => {
      const pack = buildPack(format, entries, faults);
      assertEquals(await refusal(format, pack), refused);
    });
  }

  Deno.test(`git packs (${format}): refuses every cut and every changed byte`, async () => {
    const pack = buildPack(format, [
      entry("blob", "hello"),
      entry("blob", "x"),
    ]);
    const smallest = 12 + ID_BYTES[format];
    for (let length = 0; length < pack.length; length++) {
      assertEquals(await refusal(format, pack.subarray(0, length)), [
        "bad-object",
        length < smallest ? CUT_OFF : WRONG_SUM,
      ]);
    }
    for (let at = 12; at < pack.length; at++) {
      const changed = pack.slice();
      changed[at] ^= 1;
      assertEquals(await refusal(format, changed), ["bad-object", WRONG_SUM]);
    }
  });

  Deno.test(`git packs (${format}): refuses the other format's checksum`, async () => {
    const other = format === "sha1" ? "sha256" : "sha1";
    const pack = buildPack(other, [entry("blob", BASE)]);
    assertEquals(await refusal(format, pack), ["bad-object", WRONG_SUM]);
  });

  // --- Limits ---

  Deno.test(`git packs (${format}): the object limit`, async () => {
    const pack = buildPack(format, [entry("blob", "a"), entry("blob", "b")]);
    const { size } = await read(format, pack, { limits: { objects: 2 } });
    assertEquals(size, 2);
    assertEquals(await refusal(format, pack, { limits: { objects: 1 } }), [
      "limit",
      "The pack has 2 objects; the limit is 1.",
    ]);
  });

  Deno.test(`git packs (${format}): the size limit of whole objects, deltas and results`, async () => {
    const inserts = Array.from(
      { length: 12 },
      () => ({ insert: "x".repeat(100) }),
    );
    const packs: [Uint8Array, number][] = [
      [buildPack(format, [entry("blob", BASE)]), 1000],
      [buildPack(format, [entry("blob", "0123456789")]), 10],
      // The delta's own bytes, though its result is smaller.
      [
        buildPack(format, [
          entry("blob", "x"),
          ofs(deltaData(1, 1200, inserts)),
        ]),
        deltaData(1, 1200, inserts).length,
      ],
      [
        buildPack(format, [
          entry("blob", BASE),
          ofs(deltaData(1000, 5000, Array(5).fill(COPY_ALL))),
        ]),
        5000,
      ],
    ];
    for (const [pack, objectBytes] of packs) {
      await read(format, pack, { limits: { objectBytes } });
      assertEquals(
        await refusal(format, pack, {
          limits: { objectBytes: objectBytes - 1 },
        }),
        ["limit", tooLarge(objectBytes - 1)],
      );
    }
  });

  Deno.test(`git packs (${format}): the default size limit`, async () => {
    const { objectBytes } = DEFAULT_LIMITS;
    const largest = new Uint8Array(objectBytes);
    const pack = buildPack(format, [entry("blob", largest)]);
    assertEquals(
      [...(await read(format, pack)).keys()],
      [gitId(format, "blob", largest)],
    );
    const larger = buildPack(format, [
      entry("blob", new Uint8Array(objectBytes + 1)),
    ]);
    assertEquals(await refusal(format, larger), [
      "limit",
      tooLarge(objectBytes),
    ]);
  });

  Deno.test(`git packs (${format}): the limit on deltas on top of each other`, async () => {
    const { objects, deltas } = chain(format, 51);
    const fifty = buildPack(format, [
      entry("blob", BASE),
      ...deltas.slice(0, 50),
    ]);
    assertEquals(
      [...await read(format, fifty)],
      expected(
        format,
        objects.slice(0, 51).map((data) => ["blob", data] as const),
      ),
    );
    const refused: Refusal = [
      "limit",
      "An object in the pack needs more than 50 deltas.",
    ];
    const forward = buildPack(format, [entry("blob", BASE), ...deltas]);
    assertEquals(await refusal(format, forward), refused);
    const reversed = buildPack(format, [
      ...deltas.toReversed(),
      entry("blob", BASE),
    ]);
    assertEquals(await refusal(format, reversed), refused);
  });

  Deno.test(`git packs (${format}): spends every inflated byte and every delta result`, async () => {
    const delta = deltaData(1000, 5000, Array(5).fill(COPY_ALL));
    const pack = buildPack(format, [
      ref(delta, baseId),
      entry("blob", BASE),
      ofs(IDENTITY, 1),
    ]);
    const spent: number[] = [];
    await read(format, pack, { spend: (size) => spent.push(size) });
    assertEquals(spent, [
      delta.length,
      1000,
      5000,
      IDENTITY.length,
      1000,
    ]);
    const total = spent.reduce((sum, size) => sum + size);
    assertEquals(
      (await read(format, pack, { spend: allowance(total) })).size,
      2,
    );
    assertEquals(
      await refusal(format, pack, { spend: allowance(total - 1) }),
      ["limit", "allowance used up"],
    );
  });

  Deno.test(`git packs (${format}): a small delta cannot make many large results`, async () => {
    const megabyte = new Uint8Array(1 << 20);
    const delta = deltaData(megabyte.length, 10 * megabyte.length, [
      ...Array.from({ length: 10 }, () => ({
        copy: [0, megabyte.length] as const,
      })),
    ]);
    const pack = buildPack(format, [
      entry("blob", megabyte),
      ...Array.from({ length: 1000 }, () => ofs(delta)),
    ]);
    const spent: number[] = [];
    const spend = allowance(DEFAULT_LIMITS.unpackedBytes);
    assertEquals(
      await refusal(format, pack, {
        spend: (size) => {
          spent.push(size);
          spend(size);
        },
      }),
      ["limit", "allowance used up"],
    );
    // The object, six results that fit, and the seventh, refused unmade.
    assertEquals(spent, [
      megabyte.length,
      ...Array.from(
        { length: 7 },
        () => [delta.length, 10 * megabyte.length],
      ).flat(),
    ]);
  });

  Deno.test(`git packs (${format}): limits come before unpacking`, async () => {
    // The stream is garbage, so unpacking first would give another error.
    const garbage = (size: number) =>
      buildPack(format, [{ ...entry("blob", BASE), size, compressed: BASE }]);
    for (const size of [2 ** 31, 2 ** 32 + 5, 2 ** 40, 2 ** 52]) {
      assertEquals(await refusal(format, garbage(size)), [
        "limit",
        tooLarge(DEFAULT_LIMITS.objectBytes),
      ]);
    }
    assertEquals(
      await refusal(format, garbage(1000), { spend: allowance(999) }),
      ["limit", "allowance used up"],
    );
  });

  // --- Large objects, which are unpacked in pieces ---

  const LARGE = 256 * 1024;
  const PIECE = 64 * 1024;

  Deno.test(`git packs (${format}): large objects of every kind of zlib block`, async () => {
    const text = bytes("a line of text\n".repeat(80_000));
    const kinds: [string, (data: Uint8Array) => Uint8Array][] = [
      ["stored", (data) => storedStream(data)],
      ["fixed", (data) => deflateSync(data, { strategy: constants.Z_FIXED })],
      ["dynamic", (data) => deflateSync(data)],
      ["level 0", (data) => deflateSync(data, { level: 0 })],
      ["level 9", (data) => deflateSync(data, { level: 9 })],
    ];
    for (const [kind, compress] of kinds) {
      for (const source of [text, noise(1_100_000)]) {
        for (const size of [LARGE - 1, LARGE, LARGE + 1, 1_100_000]) {
          const data = source.subarray(0, size);
          const objects = [
            ["blob", bytes("before")],
            ["blob", data],
            ["blob", bytes("after")],
          ] as const;
          const pack = buildPack(
            format,
            objects.map(([type, data]) => ({
              type,
              data,
              compressed: compress(data),
            })),
          );
          assertEquals(
            summary(format, await read(format, pack)),
            summary(format, expected(format, objects)),
            `${kind}, ${size} bytes`,
          );
        }
      }
    }
  });

  Deno.test(`git packs (${format}): a large stream may end anywhere in a piece`, async () => {
    for (
      const [size, emptyBlocks, length] of [
        [300_004, 5529, 5 * PIECE],
        [300_003, 5529, 5 * PIECE - 1],
        [300_005, 5529, 5 * PIECE + 1],
      ]
    ) {
      const data = noise(size);
      const compressed = storedStream(data, emptyBlocks);
      assertEquals(compressed.length, length);
      const large = { ...entry("blob", data), compressed };
      const objects = [["blob", data], ["blob", bytes("after")]] as const;
      // With and without something after the stream.
      for (const count of [1, 2]) {
        assertEquals(
          summary(
            format,
            await read(
              format,
              buildPack(
                format,
                [large, entry("blob", "after")].slice(0, count),
              ),
            ),
          ),
          summary(format, expected(format, objects.slice(0, count))),
        );
      }
    }
  });

  Deno.test(`git packs (${format}): a large delta`, async () => {
    const inserted = noise(LARGE + 127);
    const instructions: DeltaInstruction[] = [COPY_ALL];
    for (let at = 0; at < inserted.length; at += 127) {
      instructions.push({ insert: inserted.subarray(at, at + 127) });
    }
    const result = bytes(BASE, inserted);
    const pack = buildPack(format, [
      ref(deltaData(1000, result.length, instructions), baseId),
      entry("blob", BASE),
    ]);
    assertEquals(
      summary(format, await read(format, pack)),
      summary(format, expected(format, [["blob", BASE], ["blob", result]])),
    );
  });

  Deno.test(`git packs (${format}): a stream uses at most twice its object's size and 1024 bytes`, async () => {
    // [size, empty blocks, bytes over the bound]
    const cases = [
      [2, 203, 0],
      [1, 203, 1],
      [LARGE + 3, 52_628, 0],
      [LARGE + 2, 52_628, 1],
    ];
    for (const [size, emptyBlocks, over] of cases) {
      const data = noise(size);
      const compressed = storedStream(data, emptyBlocks);
      assertEquals(compressed.length, 2 * size + 1024 + over);
      const pack = buildPack(format, [
        { ...entry("blob", data), compressed },
        entry("blob", "after"),
      ]);
      if (over > 0) {
        assertEquals(await refusal(format, pack), ["bad-object", NOT_UNPACKED]);
      } else {
        assertEquals(
          summary(format, await read(format, pack)),
          summary(
            format,
            expected(format, [["blob", data], ["blob", bytes("after")]]),
          ),
        );
      }
    }
  });

  const large = noise(300_000);
  const wrongSum = deflateSync(large);
  wrongSum[wrongSum.length - 1] ^= 1;
  const badLarge: [string, Partial<PackEntry>, string][] = [
    ["one byte longer than declared", { size: 299_999 }, WRONG_SIZE],
    ["one byte shorter than declared", { size: 300_001 }, WRONG_SIZE],
    ["far longer than declared", {
      size: 300_000,
      compressed: deflateSync(new Uint8Array(50_000_000)),
    }, WRONG_SIZE],
    ["empty instead", { compressed: deflateSync(bytes()) }, WRONG_SIZE],
    ["with a wrong checksum", { compressed: wrongSum }, NOT_UNPACKED],
    ["without its checksum", {
      compressed: deflateSync(large).subarray(0, -4),
    }, NOT_UNPACKED],
    ["cut after its first piece", {
      compressed: deflateSync(large).subarray(0, PIECE),
    }, NOT_UNPACKED],
    ["without a stream", { compressed: bytes() }, NOT_UNPACKED],
    ["that is not compressed", { compressed: large }, NOT_UNPACKED],
    ["damaged in a later piece", {
      compressed: bytes(
        deflateSync(large).subarray(0, 2 * PIECE),
        new Uint8Array(2 * PIECE).fill(0xff),
      ),
    }, NOT_UNPACKED],
    ["that wants a preset dictionary", {
      compressed: bytes(Uint8Array.of(0x78, 0xbb), large),
    }, NOT_UNPACKED],
  ];
  for (const [name, change, message] of badLarge) {
    Deno.test(`git packs (${format}): refuses a large object ${name}`, async () => {
      const pack = buildPack(format, [{ ...entry("blob", large), ...change }]);
      assertEquals(await refusal(format, pack), ["bad-object", message]);
    });
  }

  Deno.test(`git packs (${format}): a large object no memory can hold is a limit`, async () => {
    const pack = buildPack(format, [{
      ...entry("blob", large),
      size: 2 ** 48,
    }]);
    assertEquals(
      await refusal(format, pack, { limits: { objectBytes: Infinity } }),
      ["limit", `An object of ${2 ** 48} bytes does not fit in memory.`],
    );
  });

  Deno.test(`git packs (${format}): damaged large streams are judged as zlib does`, async () => {
    const random = seeded(format === "sha1" ? 7 : 8);
    const data = bytes(large.subarray(0, 150_000), "text ".repeat(30_000));
    const streams = [deflateSync(data), storedStream(data, 3000)];
    const judged = { accepted: 0, refused: 0 };
    for (let n = 0; n < 200; n++) {
      let stream = streams[n % 2].slice();
      const at = random(stream.length);
      const kind = random(4);
      if (kind === 0) stream = stream.slice(0, at);
      else if (kind === 1) stream[at] = random(256);
      else if (kind === 2) stream[random(20)] ^= 1 << random(8);
      let accepts = false;
      try {
        const { buffer, engine } = inflateSync(stream, {
          info: true,
        }) as unknown as {
          buffer: Uint8Array;
          engine: { bytesWritten: number };
        };
        accepts = buffer.length === data.length &&
          engine.bytesWritten === stream.length;
      } catch {
        // zlib refuses it.
      }
      const pack = buildPack(format, [
        { ...entry("blob", data), compressed: stream },
      ]);
      if (accepts) {
        judged.accepted++;
        await read(format, pack);
      } else {
        judged.refused++;
        assertEquals((await refusal(format, pack))[0], "bad-object", `${n}`);
      }
    }
    assertEquals(judged.accepted > 20 && judged.refused > 20, true);
  });

  /** One valid-looking object that takes long to unpack and is damaged at its
   * very end, so whoever unpacks it to the end refuses it. */
  const slowObject = (): Uint8Array => {
    const data = new Uint8Array(8 * 1024 * 1024);
    const zeros = deflateSync(data);
    const empty = storedStream(bytes(), 180_000);
    // The empty blocks come first: zlib's header, blocks, the zeros' blocks.
    const compressed = bytes(empty.subarray(0, -9), zeros.subarray(2));
    compressed[compressed.length - 1] ^= 1;
    return buildPack(format, [{ ...entry("blob", data), compressed }]);
  };

  Deno.test(`git packs (${format}): a timer runs while one object is unpacked`, async () => {
    const error = await assertRejects(
      () => read(format, slowObject(), { signal: AbortSignal.timeout(0) }),
      DOMException,
    );
    assertEquals(error.name, "TimeoutError");
  });

  Deno.test(`git packs (${format}): an abort while one object is unpacked closes zlib`, async () => {
    const inflate: Transform = Object.getPrototypeOf(createInflate());
    const original = inflate._transform;
    const engines = new Set<Transform & { bytesWritten?: number }>();
    inflate._transform = function (chunk, encoding, callback) {
      engines.add(this);
      original.call(this, chunk, encoding, callback);
    };
    try {
      const reason = new Error("in the middle");
      const controller = new AbortController();
      const error = await assertRejects(() =>
        read(format, slowObject(), {
          signal: controller.signal,
          spend: () => controller.abort(reason),
        })
      );
      assertStrictEquals(error, reason);
      // The abort came before the first of 14 pieces, and stopped the second.
      assertEquals(
        [...engines].map(({ destroyed, bytesWritten }) => [
          destroyed,
          bytesWritten,
        ]),
        [[true, PIECE]],
      );

      // The same after a refusal and after a success.
      engines.clear();
      await refusal(format, slowObject());
      await read(format, buildPack(format, [entry("blob", large)]));
      assertEquals([...engines].map(({ destroyed }) => destroyed), [
        true,
        true,
      ]);
    } finally {
      inflate._transform = original;
    }
  });

  Deno.test(`git packs (${format}): a too long large object is stopped at once`, async () => {
    // One piece of input holds all of these 50 MB.
    const compressed = deflateSync(new Uint8Array(50_000_000));
    assertEquals(compressed.length < PIECE, true);
    const pack = buildPack(format, [{ ...entry("blob", large), compressed }]);
    const inflate: Transform = Object.getPrototypeOf(createInflate());
    const original = inflate.push;
    let unpacked = 0;
    inflate.push = function (chunk, encoding) {
      unpacked += chunk?.length ?? 0;
      return original.call(this, chunk, encoding);
    };
    try {
      assertEquals(await refusal(format, pack), ["bad-object", WRONG_SIZE]);
    } finally {
      inflate.push = original;
    }
    assertEquals(unpacked > large.length, true, `${unpacked} bytes`);
    assertEquals(unpacked < 1024 * 1024, true, `${unpacked} bytes`);
  });

  Deno.test(`git packs (${format}): input that gives nothing counts as work`, async () => {
    // Each object is small and gives no bytes; together they are 200 KB.
    const compressed = storedStream(bytes(), 202);
    const pack = buildPack(
      format,
      Array.from({ length: 200 }, () => ({ ...entry("blob", ""), compressed })),
    );
    const reason = new Error("early");
    const controller = new AbortController();
    let after = -1;
    const error = await assertRejects(() =>
      read(format, pack, {
        signal: controller.signal,
        spend: () => {
          after++;
          controller.abort(reason);
        },
      })
    );
    assertStrictEquals(error, reason);
    assertEquals(after < 100, true, `${after} objects after the abort`);
  });

  // --- Turns and abort ---

  Deno.test(`git packs (${format}): a caller's abort gives the caller's reason`, async () => {
    const pack = buildPack(
      format,
      Array.from({ length: 4000 }, (_, n) => entry("blob", String(n))),
    );
    const before = new Error("before");
    let spent = 0;
    const early = await assertRejects(() =>
      read(format, pack, {
        signal: AbortSignal.abort(before),
        spend: () => spent++,
      })
    );
    assertStrictEquals(early, before);
    assertEquals(spent, 0);

    const during = new Error("during");
    const controller = new AbortController();
    let after = 0;
    const late = await assertRejects(() =>
      read(format, pack, {
        signal: controller.signal,
        spend: () => {
          if (controller.signal.aborted) after++;
          else controller.abort(during);
        },
      })
    );
    assertStrictEquals(late, during);
    // At most one turn's worth of the 4000 objects is read after the abort.
    assertEquals(after < 1024, true, `${after} objects after the abort`);
  });

  Deno.test(`git packs (${format}): timers run while a long pack is read`, async () => {
    const pack = buildPack(
      format,
      Array.from({ length: 20_000 }, (_, n) => entry("blob", String(n))),
    );
    const error = await assertRejects(
      () => read(format, pack, { signal: AbortSignal.timeout(0) }),
      DOMException,
    );
    assertEquals(error.name, "TimeoutError");
  });

  Deno.test(`git packs (${format}): the same turns while a waiting chain is made`, async () => {
    const { deltas } = chain(format, 5000);
    const pack = buildPack(format, [...deltas.reverse(), entry("blob", BASE)]);
    const reason = new Error("during the chain");
    const controller = new AbortController();
    let results = 0;
    const error = await assertRejects(() =>
      read(format, pack, {
        limits: { deltaDepth: 5000 },
        signal: controller.signal,
        // Only results are 1000 bytes here, apart from the base itself.
        spend: (size) => {
          if (size !== 1000) return;
          results++;
          controller.abort(reason);
        },
      })
    );
    assertStrictEquals(error, reason);
    assertEquals(results < 1024, true, `${results} results after the abort`);
  });

  Deno.test(`git packs (${format}): the same turns while deltas only wait`, async () => {
    const pack = buildPack(
      format,
      Array.from({ length: 4000 }, () => ref(IDENTITY, baseId)),
    );
    const reason = new Error("while waiting");
    const controller = new AbortController();
    // Without turns this would end as a pack with a missing base.
    const error = await assertRejects(() =>
      read(format, pack, {
        signal: controller.signal,
        spend: () => controller.abort(reason),
      })
    );
    assertStrictEquals(error, reason);
  });

  // --- Packs made by git ---

  Deno.test(`git packs (${format}): packs made by git give what git reads`, async () => {
    await fixtureScope(async (scope) => {
      const root = await repositoriesRoot(scope);
      const directory = await emptyRepository(root, "source.git", format);
      const git = (args: string[], input?: Uint8Array) =>
        runProgram("git", args, { cwd: directory, input });
      await git(["fast-import", "--quiet"], history());
      const known = parseBatch(
        await git(["cat-file", "--batch-all-objects", "--batch"]),
      );
      // 12 commits, 12 root folders, 12 folders, 12 texts, 2 larges, binary,
      // empty, tag.
      assertEquals(known.size, 53);

      const packAll = (...options: string[]) =>
        git([
          "-c",
          `pack.compression=${options.length === 0 ? 0 : 9}`,
          "pack-objects",
          "--quiet",
          "--stdout",
          "--all",
          "--no-reuse-delta",
          "--window=50",
          ...options,
        ]);
      const byOffset = await packAll("--delta-base-offset");
      const byId = await packAll();
      for (const pack of [byOffset, byId]) {
        const objects = await read(format, pack);
        assertEquals(
          summary(format, sorted(objects)),
          summary(format, sorted(known)),
        );
        const packed = await packedObjects(root, format, [pack]);
        const deltas = packed.filter(({ delta }) => delta).length;
        assertEquals(deltas > 10, true, `${deltas} deltas`);
      }
      // Offsets are shorter than ids: the packs differ in the kind of delta.
      assertEquals(byOffset.length < byId.length, true);

      // A thin pack leaves out bases its reader has. This one has none.
      const thin = await git(
        ["pack-objects", "--quiet", "--stdout", "--revs", "--thin"],
        bytes("main\n^main~1\n"),
      );
      assertEquals(await refusal(format, thin), ["bad-object", NO_BASE]);
    });
  });

  // --- Mutations ---

  Deno.test(`git packs (${format}): damaged packs are refused or give true ids`, async () => {
    const small = BASE.subarray(0, 100);
    const instructions = deltaData(100, 230, [
      { copy: [0, 100] },
      { insert: "inserted" },
      { copy: [10, 90] },
      { copy: [1, 32] },
    ]);
    const entries: PackEntry[] = [
      ref(instructions, gitId(format, "blob", small)),
      entry("blob", small),
      ofs(instructions, 1),
      entry("tree", treeData([{ mode: "100644", name: "a", id: baseId }])),
      ofs(deltaData(230, 200, [{ copy: [30, 200] }]), 2),
      entry("blob", ""),
    ];
    const whole = buildPack(format, entries);
    const body = whole.subarray(0, whole.length - ID_BYTES[format]);
    const random = seeded(format === "sha1" ? 20261224 : 20261225);
    /** Changes one to four bytes, or cuts, adds or repeats some. */
    const damage = (data: Uint8Array, from: number): Uint8Array => {
      let changed = bytes(data);
      for (let n = random(4); n >= 0; n--) {
        const at = from + random(Math.max(1, changed.length - from));
        const kind = random(8);
        if (kind === 0) changed = changed.slice(0, at);
        else if (kind === 1) {
          changed = bytes(
            changed.subarray(0, at),
            changed.subarray(at, at + random(20)),
            changed.subarray(at),
          );
        } else if (kind === 2) changed[at] ^= 1 << random(8);
        else changed[at] = random(256);
      }
      return changed;
    };
    const unexpected: string[] = [];
    let accepted = 0;
    for (let n = 0; n < 6000; n++) {
      let pack: Uint8Array;
      if (n % 2 === 0) {
        pack = sealPack(format, damage(body, n % 4 === 0 ? 12 : 0));
      } else {
        // Damage inside the zlib stream, which its checksum would hide.
        const index = random(entries.length);
        pack = buildPack(
          format,
          entries.map((item, i) =>
            i === index ? { ...item, data: damage(item.data, 0) } : item
          ),
        );
      }
      try {
        const objects = await read(format, pack, {
          spend: allowance(DEFAULT_LIMITS.unpackedBytes),
        });
        accepted++;
        for (const [id, { type, data }] of objects) {
          if (gitId(format, type, data) !== id) {
            unexpected.push(`${n}: wrong id ${id}`);
          }
        }
      } catch (error) {
        if (!(error instanceof GitReaderError)) {
          unexpected.push(`${n}: ${error}`);
        } else if (
          !["bad-object", "limit", "unsupported"].includes(error.code)
        ) {
          unexpected.push(`${n}: code ${error.code}`);
        }
      }
    }
    assertEquals(unexpected, []);
    // Both outcomes were tested.
    assertEquals(accepted > 100 && accepted < 5900, true, `${accepted}`);
  });
}

/** Twelve commits that each change one line of a text, and a tag, in the format
 * of `git fast-import`. */
function history(): Uint8Array {
  const person = "Test <test@example.invalid> 1700000000 +0000";
  const file = (path: string, data: Uint8Array | string) => [
    `M 100644 inline ${path}\ndata ${bytes(data).length}\n`,
    data,
    "\n",
  ];
  const lines = Array.from({ length: 400 }, (_, n) => `line ${n * n}\n`);
  const parts: (Uint8Array | string)[] = [];
  for (let n = 0; n < 12; n++) {
    lines[n * 30] = `changed ${n}\n`;
    parts.push(
      `commit refs/heads/main\ncommitter ${person}\ndata 1\nx\n`,
      ...file("folder/text", lines.join("")),
      // Too different for a small delta, similar enough for a large one.
      ...(n < 2
        ? file(
          "folder/large",
          bytes(
            noise(800_000).subarray(0, 400_000),
            n === 0 ? "" : noise(800_000).subarray(400_000).reverse(),
            "text\n".repeat(100_000),
          ),
        )
        : []),
      ...(n === 0
        ? [...file("folder/binary", noise(300_000)), ...file("empty", "")]
        : []),
      "\n",
    );
  }
  parts.push(`tag v1\nfrom refs/heads/main\ntagger ${person}\ndata 1\nx\n`);
  return bytes(...parts);
}

/** Repeatable whole numbers below `limit` (the mulberry32 generator). */
function seeded(seed: number): (limit: number) => number {
  return (limit) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % limit;
  };
}

const sorted = (objects: ReadonlyMap<string, GitObject>) =>
  [...objects].sort(([a], [b]) => a < b ? -1 : 1);

/** Reads `git cat-file --batch`: "<id> <type> <size>\n<content>\n" each. */
function parseBatch(output: Uint8Array): Map<string, GitObject> {
  const objects = new Map<string, GitObject>();
  for (let at = 0; at < output.length;) {
    const line = output.indexOf(10, at);
    const [id, type, size] = new TextDecoder().decode(output.subarray(at, line))
      .split(" ");
    const start = line + 1, end = start + Number(size);
    objects.set(id, {
      type: type as ObjectType,
      data: output.slice(start, end),
    });
    at = end + 1;
  }
  return objects;
}
