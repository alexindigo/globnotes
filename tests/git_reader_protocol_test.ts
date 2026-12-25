// SPDX-License-Identifier: LGPL-3.0-only
import {
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import { createHash } from "node:crypto";
import {
  redirectTarget,
  repositoryAddress,
} from "../server/git_reader/address.ts";
import {
  DEFAULT_LIMITS,
  GitReaderError,
  type Limits,
} from "../server/git_reader/contract.ts";
import { packetLine, readPackets } from "../server/git_reader/pkt_line.ts";
import {
  connect,
  fetchPack,
  type PackRequest,
  type Remote,
} from "../server/git_reader/protocol.ts";
import {
  type RequestContext,
  serverText,
} from "../server/git_reader/transport.ts";
import { fixtureTest } from "./helpers/fixture_coordination.ts";
import {
  capabilities,
  gitWireServer,
  joinBytes,
  packAnswer,
  references,
  sideBand,
  type WireAnswer,
  wirePacket,
} from "./helpers/git_wire_server.ts";
import { bounded } from "./helpers/worker_liveness.ts";

const SHA1 = "1234567890abcdef1234567890abcdef12345678";
const SHA256 = SHA1 + "90abcdef1234567890abcdef";
const FORMATS = [["sha1", SHA1], ["sha256", SHA256]] as const;
const ABLE = ["ls-refs=unborn", "fetch=shallow wait-for-done filter"];
const PACK = joinBytes(
  "PACK",
  Uint8Array.of(0, 0, 0, 2, 0, 0, 0, 1),
  "objects",
);

function contextWith(
  { limits, ...rest }: {
    limits?: Partial<Limits>;
    signal?: AbortSignal;
    receive?: (bytes: number) => void;
  } = {},
): RequestContext {
  return {
    limits: { ...DEFAULT_LIMITS, ...limits },
    userAgent: "git/reader-test",
    receive() {},
    ...rest,
  };
}

const remoteAt = (url: string, changes: Partial<Remote> = {}): Remote => ({
  url,
  format: "sha1",
  head: SHA1,
  partial: true,
  ...changes,
});

const packRequest = (changes: Partial<PackRequest> = {}): PackRequest => ({
  wants: [SHA1],
  onStart() {},
  ...changes,
});

const outcome = (error: GitReaderError) => [error.code, error.message];

/** Bounded, so that an answer that is never given up fails the test. */
const refusal = (work: () => Promise<unknown>) =>
  assertRejects(() => bounded(work(), "refusal"), GitReaderError);

/** Length and hash: a failed comparison of large arrays takes minutes. */
const summary = (bytes: Uint8Array) =>
  `${bytes.length} ${createHash("sha256").update(bytes).digest("hex")}`;

async function* chunksOf(bytes: Uint8Array, size: number) {
  for (let at = 0; at < bytes.length; at += size) {
    yield bytes.subarray(at, at + size);
  }
}

/** Packets as text, so that a whole list can be compared. */
async function packetTexts(
  chunks: AsyncIterable<Uint8Array>,
): Promise<string[]> {
  const texts: string[] = [];
  for await (const packet of readPackets(chunks)) {
    texts.push(
      typeof packet === "string"
        ? packet
        : `"${new TextDecoder().decode(packet)}"`,
    );
  }
  return texts;
}

// Addresses

for (
  const [text, expected] of [
    ["https://example.org/a/b.git", "https://example.org/a/b.git"],
    ["http://globnotes.home:8080/r", "http://globnotes.home:8080/r"],
    ["https://example.org/a//", "https://example.org/a"],
    ["https://example.org", "https://example.org/"],
    ["https://EXAMPLE.org:443/a%20b/", "https://example.org/a%20b"],
    [`https://example.org/${"/".repeat(100_000)}a/`, null],
  ] as const
) {
  Deno.test(`git address: accepts ${text.slice(0, 40)}`, () => {
    assertEquals(
      repositoryAddress(text).href,
      expected ?? text.slice(0, -1),
    );
  });
}

for (
  const [text, message] of [
    ["", "this is not a web address"],
    ["/etc/passwd", "this is not a web address"],
    ["--upload-pack=x", "this is not a web address"],
    ["https://", "this is not a web address"],
    ["file:///etc", "only http and https can be read"],
    ["ssh://h/x", "only http and https can be read"],
    ["ext::sh -c x", "only http and https can be read"],
    ["https://secret@h/x", "the address holds a user or password"],
    ["https://u:secret@h/x", "the address holds a user or password"],
    ["https://:secret@h/x", "the address holds a user or password"],
    ["https://h/x?y", "the address has a query or fragment"],
    ["https://h/x?", "the address has a query or fragment"],
    ["https://h/x#y", "the address has a query or fragment"],
    ["https://h/x#", "the address has a query or fragment"],
  ]
) {
  Deno.test(`git address: refuses "${text}"`, () => {
    const error = assertThrows(() => repositoryAddress(text), GitReaderError);
    assertEquals(outcome(error), ["address", message]);
  });
}

const TAIL = "/info/refs?service=git-upload-pack";

for (
  const [from, location, expected] of [
    ["http://h/a", `http://h/b.git${TAIL}`, "http://h/b.git"],
    ["http://h/a", `/b.git${TAIL}`, "http://h/b.git"],
    ["http://h/a/b", `../../c${TAIL}`, "http://h/a/c"],
    ["http://h/a", `http://h:80/b${TAIL}`, "http://h/b"],
    ["http://h:81/a", `http://h:81/b${TAIL}`, "http://h:81/b"],
    ["http://h/a", `https://h/a${TAIL}`, "https://h/a"],
    ["http://h/a", `https://H:443/a${TAIL}`, "https://h/a"],
    ["http://h:443/a", `https://h/a${TAIL}`, "https://h/a"],
    ["http://h/a", `http://h${TAIL}`, "http://h/"],
    ["http://h/a", `http://h/b/${TAIL}`, "http://h/b"],
    ["http://h/a", "", "http://h/a"],
  ]
) {
  Deno.test(`git redirect: ${from} may lead to ${location}`, () => {
    const target = redirectTarget(repositoryAddress(from), location);
    assertEquals(target.href, expected);
  });
}

for (
  const [from, location, where] of [
    ["http://h/a", `http://[${TAIL}`, "to something that is not a web address"],
    ["http://h/a", "file:///etc/passwd", "away from http and https"],
    ["http://h/a", `ftp://h/a${TAIL}`, "away from http and https"],
    [
      "http://h/a",
      `http://u@h/a${TAIL}`,
      "to an address with a user or password",
    ],
    [
      "http://h/a",
      `http://:p@h/a${TAIL}`,
      "to an address with a user or password",
    ],
    ["https://h/a", `http://h/a${TAIL}`, "from https to http"],
    ["https://h/a", `http://h:443/a${TAIL}`, "from https to http"],
    ["http://h/a", `http://other/a${TAIL}`, "to another server"],
    ["http://h/a", `//other/a${TAIL}`, "to another server"],
    ["http://h/a", `http://h.other/a${TAIL}`, "to another server"],
    ["http://h/a", `http://h:81/a${TAIL}`, "to another server"],
    ["http://h/a", `https://h:8443/a${TAIL}`, "to another server"],
    ["http://h:81/a", `https://h/a${TAIL}`, "to another server"],
    ["http://h/a", `https://other/a${TAIL}`, "to another server"],
    ["http://h/a", "/login", null],
    ["http://h/a", "/b/info/refs", null],
    ["http://h/a", `/b${TAIL}&x=1`, null],
    ["http://h/a", `/b${TAIL}#x`, null],
    ["http://h/a", `/login?next=/b${TAIL}`, null],
    ["http://h/a", `/login#/b${TAIL}`, null],
  ] as const
) {
  Deno.test(`git redirect: ${from} may not lead to "${location}"`, () => {
    const address = repositoryAddress(from);
    const error = assertThrows(
      () => redirectTarget(address, location),
      GitReaderError,
    );
    const place = where ?? "to something that is not a repository address";
    assertEquals(outcome(error), ["redirect", `the server redirects ${place}`]);
  });
}

// Packets

Deno.test("git packets: the length counts UTF-8 bytes and itself", () => {
  assertEquals(
    [packetLine("a\n"), packetLine(""), packetLine("é")],
    ["0006a\n", "0004", "0006é"],
  );
  assertEquals(packetLine("x".repeat(65516)).slice(0, 5), "fff0x");
  assertThrows(
    () => packetLine("x".repeat(65517)),
    RangeError,
    "text too long for packet",
  );
});

Deno.test("git packets: every chunk size gives the same packets", async () => {
  const bytes = joinBytes("0006a\n", "0001", "0004", "000Bfoobar\n", "0002");
  const all = bytes.length;
  const seen: string[][] = [];
  for (let size = 1; size <= all; size++) {
    seen.push(await packetTexts(chunksOf(bytes, size)));
  }
  const expected = ['"a\n"', "delimiter", '""', '"foobar\n"', "response-end"];
  assertEquals(seen, Array.from({ length: all }, () => expected));
});

Deno.test("git packets: the longest packet survives single-byte chunks", async () => {
  const content = Uint8Array.from({ length: 65516 }, (_, at) => at % 251);
  const packets: string[] = [];
  const bytes = joinBytes(wirePacket(content), "0000");
  for await (const packet of readPackets(chunksOf(bytes, 1))) {
    packets.push(typeof packet === "string" ? packet : summary(packet));
  }
  assertEquals(packets, [summary(content), "flush"]);
});

Deno.test("git packets: a packet inside one chunk is not copied", async () => {
  const chunk = joinBytes("0006ab");
  const { value } = await readPackets(chunksOf(chunk, 6)).next();
  assertStrictEquals((value as Uint8Array).buffer, chunk.buffer);
});

for (
  const [wire, message] of [
    ["0003", "the answer has a bad packet length"],
    ["fff1", "the answer has a bad packet length"],
    ["ffff", "the answer has a bad packet length"],
    ["00g0", "the answer has a bad packet length"],
    ["-001", "the answer has a bad packet length"],
    ["0x10", "the answer has a bad packet length"],
    [" 006ab", "the answer has a bad packet length"],
    ["<html>", "the answer has a bad packet length"],
    ["0", "the answer ends inside a packet"],
    ["000", "the answer ends inside a packet"],
    ["0006", "the answer ends inside a packet"],
    ["0006a", "the answer ends inside a packet"],
    ["000000", "the answer ends inside a packet"],
  ]
) {
  Deno.test(`git packets: refuses "${wire}" in chunks of any size`, async () => {
    const seen: unknown[] = [];
    const bytes = joinBytes(wire);
    for (let size = 1; size <= bytes.length; size++) {
      const error = await refusal(() => packetTexts(chunksOf(bytes, size)));
      seen.push(outcome(error));
    }
    assertEquals(seen, Array(bytes.length).fill(["protocol", message]));
  });
}

Deno.test("git packets: leaving early closes the source", async () => {
  const events: string[] = [];
  async function* source() {
    try {
      yield joinBytes("0000", "0000");
    } finally {
      events.push("closed");
    }
  }
  for await (const packet of readPackets(source())) {
    events.push(String(packet));
    break;
  }
  assertEquals(events, ["flush", "closed"]);
});

// Finding HEAD

for (const [format, id] of FORMATS) {
  fixtureTest(
    `git connect: finds HEAD of a ${format} repository`,
    async (scope) => {
      const answers = [
        capabilities("agent=git/2", ...ABLE, `object-format=${format}`),
        references(`${id} HEAD symref-target:refs/heads/main`),
      ];
      const server = await gitWireServer(
        scope,
        answers.map((body) => ({ body, headers: { "set-cookie": "a=b" } })),
      );
      let received = 0;
      const remote = await connect(
        `${server.url}/`,
        contextWith({ receive: (bytes) => received += bytes }),
      );
      assertEquals(remote, {
        url: server.url,
        format,
        head: id,
        partial: true,
      });
      assertEquals(received, answers[0].length + answers[1].length);
      const line = format === "sha1" ? "" : "0019object-format=sha256\n";
      assertEquals(
        server.requests.map(({ method, target, body, headers }) => ({
          request: `${method} ${target}`,
          body,
          version: headers["git-protocol"],
          agent: headers["user-agent"],
          accept: headers.accept,
          type: headers["content-type"],
          secrets: [headers.cookie, headers.authorization],
        })),
        [{
          request: `GET /repo.git${TAIL}`,
          body: "",
          version: "version=2",
          agent: "git/reader-test",
          accept: "application/x-git-upload-pack-advertisement",
          type: undefined,
          secrets: [undefined, undefined],
        }, {
          request: "POST /repo.git/git-upload-pack",
          body: `0014command=ls-refs\n${line}00010014ref-prefix HEAD\n0000`,
          version: "version=2",
          agent: "git/reader-test",
          accept: "application/x-git-upload-pack-result",
          type: "application/x-git-upload-pack-request",
          secrets: [undefined, undefined],
        }],
      );
    },
  );
}

for (
  const [name, body, expected] of [
    ["no object-format means SHA-1", capabilities(...ABLE), {}],
    [
      "no filter means whole snapshots",
      capabilities("ls-refs", "fetch=shallow"),
      {
        partial: false,
      },
    ],
    [
      "a service line may come first",
      joinBytes(
        wirePacket("# service=git-upload-pack\n"),
        "0000",
        capabilities(...ABLE),
      ),
      {},
    ],
    [
      "newlines are optional",
      joinBytes(
        ...["version 2", ...ABLE].map((line) => wirePacket(line)),
        "0000",
      ),
      {},
    ],
    [
      "unknown abilities are ignored, even twice",
      capabilities("x=1", "x=2", "=", "", "\x00\xff", ...ABLE),
      {},
    ],
  ] as const
) {
  fixtureTest(`git connect: ${name}`, async (scope) => {
    const server = await gitWireServer(scope, [
      { body },
      { body: references(`${SHA1} HEAD`) },
    ]);
    const remote = await connect(server.url, contextWith());
    assertEquals(remote, remoteAt(server.url, expected));
  });
}

fixtureTest(
  "git connect: content types may differ in case, spaces and parameters",
  async (scope) => {
    const server = await gitWireServer(scope, [
      {
        body: capabilities(...ABLE),
        headers: {
          "content-type":
            "Application/X-Git-Upload-Pack-Advertisement ; charset=x",
        },
      },
      {
        body: references(`${SHA1} HEAD`),
        headers: {
          "content-type": "application/x-git-upload-pack-RESULT;charset=x",
        },
      },
    ]);
    const remote = await connect(server.url, contextWith());
    assertEquals(remote, remoteAt(server.url));
  },
);

const OLD = "the server does not offer git protocol version 2";

for (
  const [name, answer, code, message] of [
    [
      "protocol 0",
      {
        body: joinBytes(
          wirePacket("# service=git-upload-pack\n"),
          "0000",
          wirePacket(`${SHA1} HEAD\0side-band-64k\n`),
          "0000",
        ),
      },
      "unsupported",
      OLD,
    ],
    [
      "protocol 1",
      {
        body: joinBytes(wirePacket("version 1\n"), "0000"),
      },
      "unsupported",
      OLD,
    ],
    [
      "protocol 20",
      {
        body: joinBytes(wirePacket("version 20\n"), "0000"),
      },
      "unsupported",
      OLD,
    ],
    ["an empty list", { body: "0000" }, "unsupported", OLD],
    [
      "a byte order mark",
      {
        body: joinBytes(wirePacket("\ufeffversion 2"), "0000"),
      },
      "unsupported",
      OLD,
    ],
    [
      "another object format",
      { body: capabilities(...ABLE, "object-format=\x1b[31msha9") },
      "unsupported",
      'the repository uses the unknown object format "[31msha9"',
    ],
    [
      "no fetch",
      { body: capabilities("ls-refs") },
      "unsupported",
      "the server cannot list references and send objects",
    ],
    [
      "no ls-refs",
      { body: capabilities("fetch=shallow") },
      "unsupported",
      "the server cannot list references and send objects",
    ],
    [
      "no shallow",
      { body: capabilities("ls-refs", "fetch=filter not-shallow") },
      "unsupported",
      "the server cannot send a commit without its history",
    ],
    ...["object-format=sha1", "ls-refs", "fetch=shallow"].map((line) =>
      [
        `${line} twice`,
        { body: capabilities("ls-refs", "fetch", "object-format", line) },
        "protocol",
        `the server says ${line.split("=")[0]} twice`,
      ] as const
    ),
    [
      "another service",
      { body: joinBytes(wirePacket("# service=git-receive-pack\n"), "0000") },
      "protocol",
      "the server announces another service",
    ],
    [
      "an open service line",
      {
        body: joinBytes(
          wirePacket("# service=git-upload-pack\n"),
          capabilities(...ABLE),
        ),
      },
      "protocol",
      "the service line is not closed",
    ],
    ["nothing", {}, "protocol", "the answer ends too early"],
    [
      "no closing flush",
      { body: capabilities(...ABLE).slice(0, -4) },
      "protocol",
      "the answer ends too early",
    ],
    [
      "a delimiter in the list",
      { body: joinBytes(wirePacket("version 2"), "0001") },
      "protocol",
      "a delimiter packet stands in the wrong place",
    ],
    [
      "more after the end",
      { body: joinBytes(capabilities(...ABLE), "0000") },
      "protocol",
      "the answer goes on too long",
    ],
    [
      "text that is not packets",
      { body: "<html>" },
      "protocol",
      "the answer has a bad packet length",
    ],
    [
      "an error packet",
      { body: wirePacket("ERR no \x1b]0;such\x07\r\n repository\u202e\n") },
      "refused",
      "the server refuses: no ]0;such repository",
    ],
    [
      "an error packet between abilities",
      { body: joinBytes(wirePacket("version 2"), wirePacket("ERR ")) },
      "refused",
      "the server refuses: no reason given",
    ],
    [
      "a web page",
      { body: "<html>", headers: { "content-type": "text/html; charset=x" } },
      "not-git",
      'the address does not answer as a git server (content type "text/html; charset=x")',
    ],
    ...[401, 404, 500, 204, 302].map((status) =>
      [
        `status ${status}`,
        { status },
        "http",
        `the server answers with HTTP status ${status}`,
      ] as const
    ),
  ] as readonly (readonly [string, WireAnswer, string, string])[]
) {
  fixtureTest(`git connect: refuses ${name}`, async (scope) => {
    const server = await gitWireServer(scope, [answer]);
    const error = await refusal(() => connect(server.url, contextWith()));
    assertEquals(outcome(error), [code, message]);
    assertEquals(server.requests.length, 1);
  });
}

for (
  const [name, body] of [
    ["no references", references()],
    ["no HEAD", references(`${SHA1} refs/heads/HEAD`)],
    [
      "an unborn HEAD",
      references("unborn HEAD symref-target:refs/heads/main"),
    ],
  ] as const
) {
  fixtureTest(
    `git HEAD: ${name} means that it names no commit`,
    async (scope) => {
      const server = await gitWireServer(scope, [
        { body: capabilities(...ABLE) },
        { body },
      ]);
      assertEquals((await connect(server.url, contextWith())).head, null);
    },
  );
}

for (
  const [name, body, code, message] of [
    [
      "more after the end",
      joinBytes(references(`${SHA1} HEAD`), "0000"),
      "protocol",
      "the answer goes on too long",
    ],
    [
      "HEAD twice",
      references(`${SHA1} HEAD`, `${SHA1} HEAD`),
      "protocol",
      "the server lists HEAD twice",
    ],
    ...[SHA256, SHA1.slice(1), SHA1.toUpperCase(), "", `-${SHA1.slice(1)}`].map(
      (id) =>
        [
          `HEAD "${id}"`,
          references(`${id} HEAD`),
          "protocol",
          "HEAD is not an object id",
        ] as const,
    ),
    [
      "no closing flush",
      wirePacket(`${SHA1} HEAD`),
      "protocol",
      "the answer ends too early",
    ],
    [
      "an error packet",
      wirePacket("ERR access denied"),
      "refused",
      "the server refuses: access denied",
    ],
  ] as readonly (readonly [string, Uint8Array, string, string])[]
) {
  fixtureTest(`git HEAD: refuses ${name}`, async (scope) => {
    const server = await gitWireServer(scope, [
      { body: capabilities(...ABLE) },
      { body },
    ]);
    const error = await refusal(() => connect(server.url, contextWith()));
    assertEquals(outcome(error), [code, message]);
  });
}

fixtureTest(
  "git HEAD: a SHA-1 id is refused in a SHA-256 repository",
  async (scope) => {
    const server = await gitWireServer(scope, [
      { body: capabilities(...ABLE, "object-format=sha256") },
      { body: references(`${SHA1} HEAD`) },
    ]);
    const error = await refusal(() => connect(server.url, contextWith()));
    assertEquals(outcome(error), ["protocol", "HEAD is not an object id"]);
  },
);

fixtureTest("git HEAD: other references are ignored", async (scope) => {
  const server = await gitWireServer(scope, [
    { body: capabilities(...ABLE) },
    { body: references("bad refs/heads/x", `${SHA1} HEAD`, "bad", "") },
  ]);
  assertEquals(await connect(server.url, contextWith()), remoteAt(server.url));
});

// Redirects

const redirectTo = (location: string, status = 301): WireAnswer => ({
  status,
  headers: { location },
});

for (const status of [301, 302, 303, 307, 308]) {
  fixtureTest(
    `git redirect: ${status} is followed and its target used afterwards`,
    async (scope) => {
      const server = await gitWireServer(scope, [
        redirectTo(`/moved.git${TAIL}`, status),
        { body: capabilities(...ABLE) },
        { body: references(`${SHA1} HEAD`) },
        { body: packAnswer(PACK) },
      ]);
      const remote = await connect(server.url, contextWith());
      const moved = server.url.replace("repo.git", "moved.git");
      assertEquals(remote, remoteAt(moved));
      assertEquals(await fetchPack(remote, packRequest(), contextWith()), PACK);
      assertEquals(
        server.requests.map(({ method, target }) => `${method} ${target}`),
        [
          `GET /repo.git${TAIL}`,
          `GET /moved.git${TAIL}`,
          "POST /moved.git/git-upload-pack",
          "POST /moved.git/git-upload-pack",
        ],
      );
    },
  );
}

for (const redirects of [0, 2]) {
  fixtureTest(
    `git redirect: a loop ends after ${redirects} redirects`,
    async (scope) => {
      const server = await gitWireServer(
        scope,
        (request) => redirectTo(request.target),
      );
      const context = contextWith({ limits: { redirects } });
      const error = await refusal(() => connect(server.url, context));
      assertEquals(outcome(error), [
        "redirect",
        "the server redirects too often",
      ]);
      assertEquals(server.requests.length, redirects + 1);
    },
  );
}

fixtureTest("git redirect: another server is never asked", async (scope) => {
  const other = await gitWireServer(scope, []);
  const server = await gitWireServer(scope, [redirectTo(other.url + TAIL)]);
  const error = await refusal(() => connect(server.url, contextWith()));
  assertEquals(outcome(error), [
    "redirect",
    "the server redirects to another server",
  ]);
  assertEquals([server.requests.length, other.requests.length], [1, 0]);
});

fixtureTest("git redirect: refused after the first request", async (scope) => {
  const server = await gitWireServer(scope, [
    { body: capabilities(...ABLE) },
    redirectTo("/moved.git/git-upload-pack", 307),
  ]);
  const error = await refusal(() => connect(server.url, contextWith()));
  assertEquals(outcome(error), [
    "redirect",
    "the server redirects after the first request",
  ]);
  assertEquals(server.requests.length, 2);
});

// Fetching a pack

for (const [format, id] of FORMATS) {
  fixtureTest(
    `git fetch: asks a ${format} server for exactly the wanted objects`,
    async (scope) => {
      const server = await gitWireServer(scope, () => ({
        body: packAnswer(PACK),
      }));
      const other = id.replaceAll("1", "2");
      const remote = remoteAt(server.url, { format, head: id });
      await fetchPack(
        remote,
        packRequest({ wants: [id, other], depth: 1, filter: "tree:0" }),
        contextWith(),
      );
      await fetchPack(remote, packRequest({ wants: [id] }), contextWith());
      const start = "0012command=fetch\n" +
        (format === "sha1" ? "" : "0019object-format=sha256\n") +
        "0001" + "0010no-progress\n" + "000eofs-delta\n";
      const want = (id: string) =>
        `${format === "sha1" ? "0032" : "004a"}want ${id}\n`;
      assertEquals(
        server.requests.map(({ method, target, body }) => [
          `${method} ${target}`,
          body,
        ]),
        [
          [
            "POST /repo.git/git-upload-pack",
            start + want(id) + want(other) + "000ddeepen 1\n" +
            "0012filter tree:0\n" + "0009done\n" + "0000",
          ],
          [
            "POST /repo.git/git-upload-pack",
            start + want(id) + "0009done\n" + "0000",
          ],
        ],
      );
    },
  );
}

fixtureTest(
  "git fetch: every cut of the answer gives the same pack and one start",
  async (scope) => {
    const answers: WireAnswer[] = [];
    for (let pieces = 1; pieces <= PACK.length; pieces++) {
      const body = packAnswer(PACK, pieces);
      answers.push({ body }, { body, chunkBytes: pieces });
    }
    const server = await gitWireServer(scope, answers);
    const seen: unknown[] = [];
    for (let at = 0; at < answers.length; at++) {
      const starts: Uint8Array[] = [];
      const pack = await fetchPack(
        remoteAt(server.url),
        packRequest({ onStart: (bytes) => starts.push(bytes) }),
        contextWith(),
      );
      seen.push([pack, starts]);
    }
    const expected = [PACK, [PACK.slice(0, 12)]];
    assertEquals(seen, answers.map(() => expected));
  },
);

for (const [format, id] of FORMATS) {
  fixtureTest(
    `git fetch: reads a large ${format} pack between progress and cut-off commits`,
    async (scope) => {
      const pack = joinBytes(
        PACK,
        Uint8Array.from({ length: 200_000 }, (_, at) => at % 253),
      );
      const server = await gitWireServer(scope, [{
        body: joinBytes(
          wirePacket("shallow-info\n"),
          wirePacket(`shallow ${id}\n`),
          "0001",
          wirePacket("packfile\n"),
          sideBand(2, "Counting\r"),
          sideBand(1, pack.subarray(0, 65_515)),
          sideBand(2, ""),
          sideBand(1, ""),
          sideBand(1, pack.subarray(65_515, 131_030)),
          sideBand(1, pack.subarray(131_030, 196_545)),
          sideBand(1, pack.subarray(196_545)),
          "0000",
        ),
      }]);
      const got = await fetchPack(
        remoteAt(server.url, { format, head: id }),
        packRequest({ wants: [id], depth: 1 }),
        contextWith(),
      );
      assertEquals(summary(got), summary(pack));
    },
  );
}

const inPack = (...parts: readonly (string | Uint8Array)[]) =>
  joinBytes(wirePacket("packfile\n"), ...parts);

for (
  const [name, body, code, message] of [
    [
      "an unknown object",
      wirePacket(`ERR upload-pack: not our ref ${SHA256}\n`),
      "refused",
      `the server refuses: upload-pack: not our ref ${SHA256}`,
    ],
    [
      "a side-band error",
      inPack(sideBand(1, PACK), sideBand(3, "out of\n\x1b[2Jmemory\n")),
      "refused",
      "the server refuses: out of [2Jmemory",
    ],
    [
      "an error packet in the pack",
      inPack(sideBand(1, PACK), wirePacket("ERR gone")),
      "refused",
      "the server refuses: gone",
    ],
    [
      "a very long error",
      wirePacket("ERR " + "é".repeat(30_000)),
      "refused",
      `the server refuses: ${"é".repeat(200)}...`,
    ],
    [
      "no pack",
      "0000",
      "protocol",
      "a flush packet stands in the wrong place",
    ],
    ["nothing", "", "protocol", "the answer ends too early"],
    ...["acknowledgments", "wanted-refs", "packfile-uris", "x\x1b"].map(
      (section) =>
        [
          `section ${JSON.stringify(section)}`,
          joinBytes(wirePacket(`${section}\n`), "0001", packAnswer(PACK)),
          "protocol",
          `"${section.replace("\x1b", "")}" stands where the pack should be`,
        ] as const,
    ),
    [
      "shallow-info twice",
      joinBytes(
        ...[1, 2].flatMap(() => [wirePacket("shallow-info"), "0001"]),
        packAnswer(PACK),
      ),
      "protocol",
      '"shallow-info" stands where the pack should be',
    ],
    ...[`unshallow ${SHA1}`, "shallow", `shallow ${SHA256}`, "packfile"].map(
      (line) =>
        [
          `"${line}" as a cut-off commit`,
          joinBytes(wirePacket("shallow-info"), wirePacket(line), "0001"),
          "protocol",
          "the server's list of cut-off commits is malformed",
        ] as const,
    ),
    [
      "shallow-info closed by a flush",
      joinBytes(wirePacket("shallow-info"), "0000"),
      "protocol",
      "a flush packet stands in the wrong place",
    ],
    [
      "an unknown side band",
      inPack(sideBand(7, "x")),
      "protocol",
      "the pack is not in a known side band",
    ],
    [
      "an empty packet in the pack",
      inPack("0004"),
      "protocol",
      "the pack is not in a known side band",
    ],
    [
      "a delimiter in the pack",
      inPack(sideBand(1, PACK), "0001"),
      "protocol",
      "a delimiter packet stands in the wrong place",
    ],
    [
      "no closing flush",
      inPack(sideBand(1, PACK)),
      "protocol",
      "the answer ends too early",
    ],
    [
      "more after the end",
      joinBytes(packAnswer(PACK), sideBand(1, PACK)),
      "protocol",
      "the answer goes on too long",
    ],
    [
      "a pack without a whole header",
      packAnswer(PACK.subarray(0, 11)),
      "bad-object",
      "the pack is cut short",
    ],
    ["an empty pack", inPack("0000"), "bad-object", "the pack is cut short"],
  ] as readonly (readonly [string, string | Uint8Array, string, string])[]
) {
  fixtureTest(`git fetch: refuses ${name}`, async (scope) => {
    const server = await gitWireServer(scope, [{ body }]);
    const error = await refusal(() =>
      fetchPack(remoteAt(server.url), packRequest(), contextWith())
    );
    assertEquals(outcome(error), [code, message]);
  });
}

fixtureTest("git fetch: bad requests never reach the server", async (scope) => {
  const server = await gitWireServer(scope, []);
  const remote = remoteAt(server.url, { partial: false });
  const error = await refusal(() =>
    fetchPack(remote, packRequest({ filter: "tree:0" }), contextWith())
  );
  assertEquals(outcome(error), [
    "unsupported",
    "the server cannot leave out objects",
  ]);
  for (const wants of [[], [SHA256], [SHA1, "HEAD"], [`${SHA1}\n`]]) {
    await assertRejects(
      () => fetchPack(remote, packRequest({ wants }), contextWith()),
      TypeError,
      "a fetch needs full object ids",
    );
  }
  assertEquals(server.requests, []);
});

// Connections, limits and aborts

/** Answers that never end by themselves, so only the client can end them. */
const UNFINISHED: readonly (readonly [string, WireAnswer, string])[] = [
  ["a bad status", { status: 503, body: "busy" }, "http"],
  [
    "a web page",
    { body: "<html>", headers: { "content-type": "text/html" } },
    "not-git",
  ],
  ["bad packets", { body: "<html>" }, "protocol"],
  ["another protocol", { body: wirePacket("version 1") }, "unsupported"],
  ["an error packet", { body: wirePacket("ERR no") }, "refused"],
  ["a refused redirect", {
    ...redirectTo("http://other.invalid/"),
    body: "moved",
  }, "redirect"],
];

for (const [name, answer, code] of UNFINISHED) {
  fixtureTest(`git connection: closed after ${name}`, async (scope) => {
    const server = await gitWireServer(scope, [{ ...answer, then: "hold" }]);
    const error = await refusal(() => connect(server.url, contextWith()));
    assertEquals(error.code, code);
    await bounded(server.dropped, "client drops the answer");
  });
}

fixtureTest(
  "git connection: closed after a refused redirect of a command",
  async (scope) => {
    const server = await gitWireServer(scope, [
      { ...redirectTo("/x"), body: "moved", then: "hold" },
    ]);
    const error = await refusal(() =>
      fetchPack(remoteAt(server.url), packRequest(), contextWith())
    );
    assertEquals(error.code, "redirect");
    await bounded(server.dropped, "client drops the answer");
  },
);

fixtureTest(
  "git connection: closed when the caller refuses the start of a pack",
  async (scope) => {
    const server = await gitWireServer(scope, [
      { body: inPack(sideBand(1, PACK)), then: "hold" },
    ]);
    const reason = new GitReaderError("limit", "too many objects");
    const onStart = () => {
      throw reason;
    };
    const error = await refusal(() =>
      fetchPack(remoteAt(server.url), packRequest({ onStart }), contextWith())
    );
    assertStrictEquals(error, reason);
    await bounded(server.dropped, "client drops the answer");
  },
);

fixtureTest(
  "git connection: closed when the caller's download budget is spent",
  async (scope) => {
    const server = await gitWireServer(scope, [
      { body: inPack(sideBand(1, new Uint8Array(1000))), then: "hold" },
    ]);
    const reason = new GitReaderError("limit", "downloaded too much");
    let left = 1000;
    const receive = (bytes: number) => {
      if ((left -= bytes) < 0) throw reason;
    };
    const error = await refusal(() =>
      fetchPack(remoteAt(server.url), packRequest(), contextWith({ receive }))
    );
    assertStrictEquals(error, reason);
    await bounded(server.dropped, "client drops the answer");
  },
);

const LISTING = capabilities(...ABLE);

fixtureTest(
  "git limits: a listing may be exactly as long as the limit",
  async (scope) => {
    const server = await gitWireServer(scope, [
      { body: LISTING },
      { body: references(`${SHA1} HEAD`) },
    ]);
    const context = contextWith({ limits: { listingBytes: LISTING.length } });
    assertEquals(await connect(server.url, context), remoteAt(server.url));
  },
);

const TOO_LONG = ["limit", "the server's listing is too long"];

fixtureTest(
  "git limits: a listing one byte over the limit is refused",
  async (scope) => {
    const server = await gitWireServer(scope, [{ body: LISTING }]);
    const context = contextWith({
      limits: { listingBytes: LISTING.length - 1 },
    });
    const error = await refusal(() => connect(server.url, context));
    assertEquals(outcome(error), TOO_LONG);
  },
);

const ENDLESS: WireAnswer = {
  body: wirePacket(`${SHA1} refs/heads/x`),
  then: "repeat",
};

fixtureTest(
  "git limits: an endless reference listing is refused and closed",
  async (scope) => {
    const server = await gitWireServer(scope, [{ body: LISTING }, ENDLESS]);
    const context = contextWith({ limits: { listingBytes: 10_000 } });
    const error = await refusal(() => connect(server.url, context));
    assertEquals(outcome(error), TOO_LONG);
    await bounded(server.dropped, "client drops the answer");
  },
);

// Compressed answers

fixtureTest("git compression: every request asks for none", async (scope) => {
  const server = await gitWireServer(scope, [
    redirectTo(`/moved.git${TAIL}`),
    {
      body: capabilities(...ABLE),
      headers: { "content-encoding": "Identity" },
    },
    { body: references(`${SHA1} HEAD`), headers: { "content-encoding": "" } },
    { body: packAnswer(PACK) },
  ]);
  const remote = await connect(server.url, contextWith());
  await fetchPack(remote, packRequest(), contextWith());
  assertEquals(
    server.requests.map(({ headers }) => headers["accept-encoding"]),
    ["identity", "identity", "identity", "identity"],
  );
});

/**
 * The start of a gzip stream whose file name never ends. Unpacking it takes
 * memory without giving a byte that a limit could count.
 */
const ENDLESS_NAME = joinBytes(
  Uint8Array.of(0x1f, 0x8b, 8, 8, 0, 0, 0, 0, 0, 3),
  "name",
);

for (const encoding of ["gzip", "GZip", "br", "deflate", "identity, gzip"]) {
  for (
    const [name, ask] of [
      ["listing", (url, context) => connect(url, context)],
      [
        "pack",
        (url, context) => fetchPack(remoteAt(url), packRequest(), context),
      ],
    ] as readonly (readonly [
      string,
      (url: string, context: RequestContext) => Promise<unknown>,
    ])[]
  ) {
    fixtureTest(
      `git compression: a ${name} marked "${encoding}" is refused unread`,
      async (scope) => {
        const server = await gitWireServer(scope, [{
          body: ENDLESS_NAME,
          headers: { "content-encoding": encoding },
          then: "hold",
        }]);
        const received: number[] = [];
        const context = contextWith({
          receive: (bytes) => received.push(bytes),
        });
        const error = await refusal(() => ask(server.url, context));
        assertEquals(outcome(error), [
          "unsupported",
          "the server compresses its answer although it was asked not to " +
          `(content encoding "${encoding}")`,
        ]);
        assertEquals(received, []);
        await bounded(server.dropped, "client drops the answer");
      },
    );
  }
}

fixtureTest(
  "git compression: control characters in the encoding are not repeated",
  async (scope) => {
    // 0x9b alone starts a terminal command, and a header may carry it.
    const server = await gitWireServer(scope, [
      { body: "x", headers: { "content-encoding": "gzip\x9b2Jgone" } },
    ]);
    const error = await refusal(() => connect(server.url, contextWith()));
    assertEquals(outcome(error), [
      "unsupported",
      "the server compresses its answer although it was asked not to " +
      '(content encoding "gzip 2Jgone")',
    ]);
  },
);

const FAILED = ["http", "the connection to the server failed"];

fixtureTest(
  "git failures: a broken connection keeps its cause",
  async (scope) => {
    const server = await gitWireServer(scope, [
      { body: inPack(sideBand(1, PACK)), then: "break" },
    ]);
    const error = await refusal(() =>
      fetchPack(remoteAt(server.url), packRequest(), contextWith())
    );
    assertEquals(outcome(error), FAILED);
    assertEquals(error.cause instanceof Error, true);
  },
);

Deno.test("git failures: a server that is not there keeps its cause", async () => {
  // Port 1 is reserved, so nothing in the test container listens on it.
  const error = await refusal(() =>
    connect("http://127.0.0.1:1/repo.git", contextWith())
  );
  assertEquals(outcome(error), FAILED);
  assertEquals(error.cause instanceof Error, true);
});

/** The time limit of a whole call arrives as an abort with its own error. */
const REASONS = [
  ["any value", { why: "changed my mind" }],
  ["a time limit", new DOMException("took too long", "TimeoutError")],
] as const;

for (const [name, reason] of REASONS) {
  fixtureTest(
    `git abort: ${name} is thrown before any request`,
    async (scope) => {
      const server = await gitWireServer(scope, []);
      const signal = AbortSignal.abort(reason);
      const thrown = await connect(server.url, contextWith({ signal })).then(
        () => "connected",
        (error) => error,
      );
      assertStrictEquals(thrown, reason);
      assertEquals(server.requests, []);
    },
  );

  fixtureTest(
    `git abort: ${name} ends the wait for an answer`,
    async (scope) => {
      const controller = new AbortController();
      const server = await gitWireServer(scope, () => {
        controller.abort(reason);
        return { then: "silence" };
      });
      const { signal } = controller;
      const thrown = await bounded(
        connect(server.url, contextWith({ signal })).then(
          () => "connected",
          (error) => error,
        ),
        "aborted connect",
      );
      assertStrictEquals(thrown, reason);
      await bounded(server.dropped, "client drops the request");
    },
  );

  fixtureTest(
    `git abort: ${name} ends a pack and its connection`,
    async (scope) => {
      const controller = new AbortController();
      const server = await gitWireServer(scope, [
        { body: inPack(sideBand(1, PACK)), then: "hold" },
      ]);
      const thrown = await bounded(
        fetchPack(
          remoteAt(server.url),
          packRequest({ onStart: () => controller.abort(reason) }),
          contextWith({ signal: controller.signal }),
        ).then(() => "fetched", (error) => error),
        "aborted fetch",
      );
      assertStrictEquals(thrown, reason);
      await bounded(server.dropped, "client drops the answer");
    },
  );
}

Deno.test("git server text: one short line without control characters", () => {
  assertEquals(
    [
      " a\r\n\tb ",
      "\x1b[31mred\x1b[0m \x9b2J\x07",
      "\u202eevil\u2066 \u200b\ufeffname",
      "é".repeat(200),
      "😀".repeat(201),
      "\0",
    ].map(serverText),
    [
      "a b",
      "[31mred [0m 2J",
      "evil name",
      "é".repeat(200),
      "😀".repeat(200) + "...",
      "",
    ],
  );
});
