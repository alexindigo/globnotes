// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { storageDriver, StorageError } from "../server/plugins/driver_sdk.ts";
import { readConfiguration } from "../plugins/globnotes-remotely-save/config.js";
import { createCodec } from "../plugins/globnotes-remotely-save/crypto.js";
import {
  createHttp,
  parseXml,
} from "../plugins/globnotes-remotely-save/http.js";
import { createMapping } from "../plugins/globnotes-remotely-save/mapping.js";
import {
  MAX_METADATA_BYTES,
  MAX_METADATA_ENTRIES,
  metadataPage,
  validateMetadataPage,
} from "../plugins/globnotes-remotely-save/metadata_page.js";
import { createS3, signS3 } from "../plugins/globnotes-remotely-save/s3.js";
import {
  createWebdav,
  digestAuthorization,
  digestChallenge,
} from "../plugins/globnotes-remotely-save/webdav.js";
import { fixtureGate, fixtureTest } from "./helpers/fixture_coordination.ts";
import { remotelySaveRemote } from "./helpers/remotely_save_remote.ts";
import { bounded } from "./helpers/worker_liveness.ts";
import { createHash, createHmac } from "node:crypto";

const encoder = new TextEncoder();
const md5 = (value: string) => createHash("md5").update(value).digest("hex");
const vectors = JSON.parse(
  await Deno.readTextFile(
    new URL("./fixtures/remotely-save/vectors.json", import.meta.url),
  ),
);
const ctx = (
  settings: Record<string, unknown>,
  keys: Record<string, string> = {},
) => ({
  instance: { settings },
  driver: { StorageError },
  secrets: { get: (key: string) => keys[key] ?? null },
  createUuid: () => crypto.randomUUID(),
  timers: { setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms) },
});
async function setup(
  backend: "s3" | "webdav",
  mode = "none",
  weak: boolean | "missing" = false,
  settings: Record<string, unknown> = {},
) {
  const remote = await remotelySaveRemote(backend, {
    s3Prefix: typeof settings.s3Prefix === "string"
      ? settings.s3Prefix
      : "prefix",
  });
  remote.weak(weak);
  const context = ctx(
    {
      ...(backend === "s3"
        ? {
          backend,
          encryption: mode,
          s3Endpoint: remote.url,
          s3Bucket: "bucket",
          s3Prefix: "prefix",
          s3PathStyle: true,
        }
        : {
          backend,
          encryption: mode,
          webdavUrl: remote.url + "/dav/",
          webdavBaseDir: "base",
        }),
      ...settings,
    },
    {
      s3_access_key: "test-access",
      s3_secret_key: "test-secret",
      encryption_password: vectors.password,
    },
  );
  const configuration = await readConfiguration(context);
  const http = createHttp(StorageError);
  const codec = await createCodec(
    mode,
    vectors.password,
    () => http.error("unauthorized", "key mismatch"),
  );
  const transport = backend === "s3"
    ? createS3(configuration, http)
    : createWebdav(configuration, http);
  const provider = createMapping(
    configuration,
    transport,
    codec,
    http,
    context,
  );
  const driver = storageDriver(provider);
  await driver.open();
  async function discover() {
    const entries = [];
    let cursor;
    do {
      const page = await driver.discover({
        mode: "snapshot",
        ...(cursor ? { cursor } : {}),
      });
      assert(page.completion !== "incomplete", JSON.stringify(page));
      entries.push(...page.entries);
      cursor = page.cursor;
    } while (cursor);
    return entries;
  }
  return {
    remote,
    codec,
    transport,
    provider,
    driver,
    discover,
    async close() {
      provider.close();
      await remote.close();
    },
  };
}

type ProviderFixture = Awaited<ReturnType<typeof setup>>;

function observeBackendPages(fixture: ProviderFixture) {
  const pages: string[][] = [];
  const list = fixture.transport.list;
  fixture.transport.list = async (cursor: string | undefined) => {
    const page = await list(cursor);
    assert(page.entries.length <= 1000);
    assert(encoder.encode(JSON.stringify(page.entries)).length <= 1024 * 1024);
    pages.push(page.entries.map((entry: { key: string }) => entry.key));
    return page;
  };
  return pages;
}

async function assertDriverInventory(
  fixture: ProviderFixture,
  expected: Map<string, Uint8Array>,
) {
  const entries = await fixture.discover();
  const inventory = [];
  for (const entry of entries) {
    assert(entry.state === "known");
    inventory.push([entry.path, entry.size]);
    const read = await fixture.driver.read({
      path: entry.path,
      revision: entry.revision,
    });
    assert(read.state === "known");
    assertEquals(read.bytes, expected.get(entry.path), entry.path);
  }
  assertEquals(
    inventory.sort(([a], [b]) => String(a).localeCompare(String(b))),
    [...expected].map(([path, bytes]) => [path, bytes.length]).sort((
      [a],
      [b],
    ) => String(a).localeCompare(String(b))),
  );
}

Deno.test("remotely-save: metadata pages share count and exact UTF-8 JSON array budgets", () => {
  const http = createHttp(StorageError);
  assertEquals([MAX_METADATA_ENTRIES, MAX_METADATA_BYTES], [1000, 1024 * 1024]);
  assertEquals(metadataPage([], 0, http.invalid), { entries: [], offset: 0 });
  validateMetadataPage([], http.invalid);
  const rows = Array.from({ length: 1001 }, (_, i) => ({ key: String(i) }));
  const first = metadataPage(rows, 0, http.invalid);
  assertEquals(first, { entries: rows.slice(0, 1000), offset: 1000 });
  assertEquals(metadataPage(rows, first.offset, http.invalid), {
    entries: rows.slice(1000),
    offset: 1001,
  });
  validateMetadataPage(first.entries, http.invalid);
  assertThrows(
    () => validateMetadataPage(rows, http.invalid),
    StorageError,
    "Oversized remote metadata page",
  );
  // One entry exactly fills the byte budget. A multibyte name distinguishes
  // encoded bytes from JavaScript string length; JSON supplies the brackets.
  const overhead = encoder.encode(JSON.stringify([{ key: "" }])).length;
  const exact = { key: "\u00e9".repeat((MAX_METADATA_BYTES - overhead) / 2) };
  assertEquals(
    encoder.encode(JSON.stringify([exact])).length,
    MAX_METADATA_BYTES,
  );
  validateMetadataPage([exact], http.invalid);
  assertEquals(metadataPage([exact, { key: "tail" }], 0, http.invalid), {
    entries: [exact],
    offset: 1,
  });
  assertEquals(metadataPage([exact, { key: "tail" }], 1, http.invalid), {
    entries: [{ key: "tail" }],
    offset: 2,
  });
  const oversized = { key: exact.key + "a" };
  for (
    const operation of [
      () => metadataPage([oversized], 0, http.invalid),
      () => validateMetadataPage([oversized], http.invalid),
    ]
  ) {
    const error = assertThrows(
      operation,
      StorageError,
      "Oversized remote metadata page",
    );
    assertEquals([error.code, error.effect], ["invalid", "none"]);
  }
  const tail = { key: 'quote"\\\u00e9' };
  const pairOverhead =
    encoder.encode(JSON.stringify([{ key: "" }, tail])).length;
  const pair = [{ key: "a".repeat(MAX_METADATA_BYTES - pairOverhead) }, tail];
  assertEquals(encoder.encode(JSON.stringify(pair)).length, MAX_METADATA_BYTES);
  assertEquals(metadataPage(pair, 0, http.invalid), {
    entries: pair,
    offset: 2,
  });
  validateMetadataPage(pair, http.invalid);
  pair[0].key += "a";
  assertEquals(metadataPage(pair, 0, http.invalid), {
    entries: [pair[0]],
    offset: 1,
  });
  assertThrows(
    () => validateMetadataPage(pair, http.invalid),
    StorageError,
    "Oversized remote metadata page",
  );
});

Deno.test("remotely-save: wide DAV pages preserve BFS inventory, exact bodies and fresh discovery", async () => {
  const fixture = await setup("webdav");
  try {
    const pages = observeBackendPages(fixture);
    const expected = new Map<string, Uint8Array>();
    for (const [prefix, count] of [["", 1001], ["nested/", 1103]] as const) {
      for (let i = 0; i < count; i++) {
        const path = `${prefix}file-${i}.md`;
        const bytes = encoder.encode(`body:${path}`);
        expected.set(path, bytes);
        fixture.remote.set(path, bytes);
      }
    }
    fixture.remote.set("nested/deeper/leaf.md", "leaf");
    expected.set("nested/deeper/leaf.md", encoder.encode("leaf"));
    fixture.remote.folders.add("empty/");
    await assertDriverInventory(fixture, expected);
    const rootKeys = [
      "nested/",
      "empty/",
      ...[...expected.keys()].filter((key) => !key.includes("/")),
    ];
    const nestedKeys = [
      "nested/deeper/",
      ...[...expected.keys()].filter((key) => key.startsWith("nested/file-")),
    ];
    assertEquals(pages, [
      rootKeys.slice(0, 1000),
      rootKeys.slice(1000),
      nestedKeys.slice(0, 1000),
      nestedKeys.slice(1000),
      [],
      ["nested/deeper/leaf.md"],
    ]);
    assertEquals(
      fixture.remote.requests.filter((row) => row.method === "PROPFIND").map(
        (row) => row.key,
      ),
      ["", "nested/", "empty/", "nested/deeper/"],
    );
    fixture.remote.objects.delete("file-1000.md");
    expected.delete("file-1000.md");
    fixture.remote.set("new.md", "new bytes");
    expected.set("new.md", encoder.encode("new bytes"));
    pages.length = 0;
    const before = fixture.remote.requests.length;
    await assertDriverInventory(fixture, expected);
    assertEquals(pages.flat(), [
      ...rootKeys.filter((key) => key !== "file-1000.md"),
      "new.md",
      ...nestedKeys,
      "nested/deeper/leaf.md",
    ]);
    assertEquals(
      fixture.remote.requests.slice(before).filter((row) =>
        row.method === "PROPFIND"
      ).map((row) => row.key),
      ["", "nested/", "empty/", "nested/deeper/"],
    );
  } finally {
    await fixture.close();
  }
});

Deno.test("remotely-save: DAV pending pages reset on fresh traversal, invalid cursor and close", async () => {
  const fixture = await setup("webdav");
  try {
    for (let i = 0; i < 1001; i++) {
      fixture.remote.set(`old-${i}.md`, `old:${i}`);
    }
    const first = await fixture.transport.list(undefined);
    assertEquals(first.entries.length, 1000);
    assertEquals(first.next, "continue");
    fixture.remote.objects.clear();
    fixture.remote.set("fresh.md", "fresh");
    assertEquals(
      (await fixture.transport.list(undefined)).entries.map(
        (entry: { key: string }) => entry.key,
      ),
      ["fresh.md"],
    );
    const before = fixture.remote.requests.length;
    await assertRejects(
      () => fixture.transport.list("continue"),
      StorageError,
      "Repeated WebDAV collection",
    );
    assertEquals(fixture.remote.requests.length, before);
    for (let i = 0; i < 1001; i++) {
      fixture.remote.set(`again-${i}.md`, `again:${i}`);
    }
    assertEquals((await fixture.transport.list(undefined)).next, "continue");
    await assertRejects(
      () => fixture.transport.list("invalid"),
      StorageError,
      "Invalid WebDAV traversal state",
    );
    await assertRejects(
      () => fixture.transport.list("continue"),
      StorageError,
      "Repeated WebDAV collection",
    );
    assertEquals((await fixture.transport.list(undefined)).next, "continue");
    fixture.transport.close();
    await assertRejects(
      () => fixture.transport.list("continue"),
      StorageError,
      "Repeated WebDAV collection",
    );
  } finally {
    await fixture.close();
  }
});

Deno.test("remotely-save: DAV close during PROPFIND cannot retain delivered children", async () => {
  const fixture = await setup("webdav");
  try {
    fixture.remote.set("old.md", "old");
    fixture.remote.fault((request) => {
      if (request.method === "PROPFIND") fixture.transport.close();
      return undefined;
    });
    await assertRejects(
      () => fixture.transport.list(undefined),
      StorageError,
      "Invalid WebDAV traversal state",
    );
    await assertRejects(
      () => fixture.transport.list("continue"),
      StorageError,
      "Repeated WebDAV collection",
    );
    assertEquals(fixture.remote.requests.map((row) => row.method), [
      "PROPFIND",
    ]);
  } finally {
    await fixture.close();
  }
});

for (const lateFailure of [false, true]) {
  fixtureTest(
    `remotely-save: late DAV ${
      lateFailure ? "failure" : "success"
    } cannot clear successor pending pages or queue`,
    async (scope) => {
      const admitted = fixtureGate(scope);
      const release = fixtureGate(scope);
      const fixture = await setup("webdav");
      let old: ReturnType<typeof fixture.transport.list> | undefined;
      let successor: ReturnType<typeof fixture.transport.list> | undefined;
      try {
        const pages = observeBackendPages(fixture);
        const files = Array.from({ length: 1001 }, (_, i) => `file-${i}.md`);
        for (const key of files) fixture.remote.set(key, `body:${key}`);
        fixture.remote.set("nested/leaf.md", "leaf");
        let held = false;
        fixture.remote.fault(async (request) => {
          if (request.method !== "PROPFIND" || held) return undefined;
          held = true;
          admitted.resolve();
          await release.promise;
          return lateFailure ? new Response(null, { status: 500 }) : undefined;
        });
        old = fixture.transport.list(undefined);
        // Observe rejection immediately; assertion waits until the successor owns
        // a retained tail. Cleanup joins this call even if an earlier assertion fails.
        const settledOld = Promise.allSettled([old]);
        await bounded(admitted.promise, "old DAV PROPFIND admission");
        successor = fixture.transport.list(undefined);
        const first = await bounded(successor, "successor DAV first page");
        assertEquals(first.entries.map((entry: { key: string }) => entry.key), [
          "nested/",
          ...files.slice(0, 999),
        ]);
        assertEquals(first.next, "continue");
        release.resolve();
        await bounded(settledOld, "old DAV PROPFIND settlement");
        const error = await assertRejects(
          () => old!,
          StorageError,
          lateFailure
            ? "Remote request failed"
            : "Invalid WebDAV traversal state",
        );
        assertEquals(error.code, lateFailure ? "unavailable" : "invalid");
        const tail = await fixture.transport.list(first.next);
        assertEquals(
          tail.entries.map((entry: { key: string }) => entry.key),
          files.slice(999),
        );
        assertEquals(tail.next, "continue");
        const nested = await fixture.transport.list(tail.next);
        assertEquals(
          nested.entries.map((entry: { key: string }) => entry.key),
          ["nested/leaf.md"],
        );
        assertEquals(nested.next, undefined);
        assertEquals(pages, [
          ["nested/", ...files.slice(0, 999)],
          files.slice(999),
          ["nested/leaf.md"],
        ]);
        await assertRejects(
          () => fixture.transport.list("continue"),
          StorageError,
          "Repeated WebDAV collection",
        );
        assertEquals(
          fixture.remote.requests.map((row) => [row.method, row.key]),
          [["PROPFIND", ""], ["PROPFIND", ""], ["PROPFIND", "nested/"]],
        );
      } finally {
        release.resolve();
        try {
          await Promise.allSettled([old, successor]);
        } finally {
          await fixture.close();
        }
      }
    },
  );
}

Deno.test("remotely-save: empty DAV discovery completes and oversized XML still refuses", async () => {
  const fixture = await setup("webdav");
  try {
    assertEquals(await fixture.transport.list(undefined), { entries: [] });
    assertEquals(await fixture.discover(), []);
    fixture.remote.fault((request) =>
      request.method === "PROPFIND"
        ? new Response("x".repeat(1024 * 1024 + 1), { status: 207 })
        : undefined
    );
    const error = await assertRejects(
      () => fixture.transport.list(undefined),
      StorageError,
      "Remote response is too large",
    );
    assertEquals([error.code, error.effect], ["invalid", "none"]);
    fixture.remote.fault(undefined);
    assertEquals(await fixture.discover(), []);
  } finally {
    await fixture.close();
  }
});

Deno.test("remotely-save: failed wide DAV traversal exposes no staged inventory and restarts fresh", async () => {
  const fixture = await setup("webdav");
  try {
    const pages = observeBackendPages(fixture);
    for (let i = 0; i < 1001; i++) {
      fixture.remote.set(`old-${i}.md`, `old:${i}`);
    }
    fixture.remote.set("nested/failed.md", "old nested");
    fixture.remote.fault((request, key) =>
      request.method === "PROPFIND" && key === "nested/"
        ? new Response(null, { status: 500 })
        : undefined
    );
    const exposed = [];
    let cursor, completion;
    do {
      const page = await fixture.driver.discover({
        mode: "snapshot",
        ...(cursor ? { cursor } : {}),
      });
      exposed.push(...page.entries);
      completion = page.completion;
      cursor = page.cursor;
    } while (cursor && completion !== "incomplete");
    assertEquals(completion, "incomplete");
    assertEquals(exposed.map((entry) => entry.state), ["unknown"]);
    assertEquals(pages.map((page) => page.length), [1000, 2]);
    await assertRejects(
      () => fixture.transport.list("continue"),
      StorageError,
      "Repeated WebDAV collection",
    );
    fixture.remote.fault(undefined);
    fixture.remote.objects.clear();
    fixture.remote.set("nested/recovered.md", "recovered");
    pages.length = 0;
    await assertDriverInventory(
      fixture,
      new Map([["nested/recovered.md", encoder.encode("recovered")]]),
    );
    assertEquals(pages, [["nested/"], ["nested/recovered.md"]]);
    const stale = await fixture.provider.list(undefined);
    // Retiring mapping staging must still reject a previously issued opaque handle.
    if (stale.next) {
      await fixture.provider.list(undefined);
      await assertRejects(
        () => fixture.provider.list(stale.next),
        StorageError,
        "Expired inventory page handle",
      );
    } else {
      throw new Error("Nested discovery must produce an intermediate handle");
    }
    await assertDriverInventory(
      fixture,
      new Map([["nested/recovered.md", encoder.encode("recovered")]]),
    );
  } finally {
    await fixture.close();
  }
});

Deno.test("remotely-save: long DAV paths remain complete within the independent XML response limit", async () => {
  const fixture = await setup("webdav");
  try {
    const pages = observeBackendPages(fixture);
    const prefix = Array.from(
      { length: 4 },
      (_, i) => `${i}-${"d".repeat(168)}`,
    ).join("/") + "/";
    const expected = new Map<string, Uint8Array>();
    for (let i = 0; i < 600; i++) {
      const path = `${prefix}${"n".repeat(150)}-${i}.md`;
      const bytes = encoder.encode(`long:${i}`);
      expected.set(path, bytes);
      fixture.remote.set(path, bytes);
    }
    await assertDriverInventory(fixture, expected);
    const folders = prefix.split("/").filter(Boolean).map((_, i, parts) =>
      parts.slice(0, i + 1).join("/") + "/"
    );
    assertEquals(pages, [...folders.map((key) => [key]), [...expected.keys()]]);
    assertEquals(
      fixture.remote.requests.filter((row) => row.method === "PROPFIND").map(
        (row) => row.key,
      ),
      ["", ...folders],
    );
  } finally {
    await fixture.close();
  }
});

for (const backend of ["s3", "webdav"] as const) {
  for (const mode of ["none", "openssl-base64", "rclone-base64"] as const) {
    Deno.test(`remotely-save: incremental ${backend}/${mode} warm discovery reads only changed objects and prunes removed validation`, async () => {
      const f = await setup(backend, mode);
      const native = new Map<string, string>();
      let decodedNames = 0;
      const decryptName = f.codec.decryptName;
      f.codec.decryptName = (key: string) => {
        decodedNames++;
        return decryptName(key);
      };
      const gets = () =>
        f.remote.requests.filter((row) =>
          row.method === "GET" && row.key !== ""
        );
      try {
        for (const path of ["A.md", "B.md", "folder/C.md"]) {
          native.set(path, await f.codec.encryptName(path));
          f.remote.set(
            native.get(path)!,
            await f.codec.encrypt(encoder.encode(`initial:${path}`)),
          );
        }
        await f.discover();
        assertEquals(
          gets().length,
          3,
          "Cold inventory must actually validate every eligible body",
        );
        let before = gets().length;
        const beforeNames = decodedNames;
        await f.discover();
        assertEquals(
          gets().length - before,
          0,
          "Warm strong-validator inventory must not download unchanged bodies",
        );
        assertEquals(decodedNames, beforeNames);
        f.remote.set(
          native.get("B.md")!,
          await f.codec.encrypt(encoder.encode("changed body")),
        );
        before = gets().length;
        const changed = (await f.discover()).find((row) =>
          "path" in row && row.path === "B.md"
        );
        assertEquals(gets().slice(before).map((row) => row.key), [
          native.get("B.md"),
        ]);
        assert(changed?.state === "known");
        const read = await f.driver.read({
          path: changed.path,
          revision: changed.revision,
        });
        assert(read.state === "known");
        assertEquals(new TextDecoder().decode(read.bytes), "changed body");
        assertEquals(
          gets().length - before,
          2,
          "An explicit read must still acquire current endpoint bytes",
        );
        const removed = native.get("A.md")!,
          previous = f.remote.objects.get(removed)!;
        f.remote.objects.delete(removed);
        assertEquals((await f.discover()).length, 2);
        f.remote.objects.set(removed, previous);
        before = gets().length;
        assertEquals((await f.discover()).length, 3);
        assertEquals(
          gets().slice(before).map((row) => row.key),
          [removed],
          "A completed omission must retire its validation receipt",
        );
        f.remote.set(
          native.get("B.md")!,
          encoder.encode("Salted__corrupt required content"),
        );
        let cursor, incomplete = false;
        const exposed = [];
        do {
          const corrupt = await f.driver.discover({
            mode: "snapshot",
            ...(cursor ? { cursor } : {}),
          });
          exposed.push(...corrupt.entries);
          incomplete = corrupt.completion === "incomplete";
          cursor = corrupt.cursor;
        } while (cursor && !incomplete);
        assert(incomplete);
        assert(
          exposed.every((row) => row.state !== "known"),
          "Changed corrupt content must block the complete staged inventory",
        );
        f.remote.set(
          native.get("B.md")!,
          await f.codec.encrypt(encoder.encode("recovered")),
        );
        assertEquals((await f.discover()).length, 3);
      } finally {
        await f.close();
      }
    });
    Deno.test(`remotely-save: incremental ${backend}/${mode} sixteen creates retain fresh listings without re-reading unchanged bodies`, async () => {
      const f = await setup(backend, mode);
      const gets = () =>
        f.remote.requests.filter((row) =>
          row.method === "GET" && row.key !== ""
        );
      const listings = () =>
        f.remote.requests.filter((row) =>
          row.method === "PROPFIND" || row.method === "GET" && row.key === ""
        );
      try {
        for (const path of ["A.md", "B.md", "folder/C.md"]) {
          f.remote.set(
            await f.codec.encryptName(path),
            await f.codec.encrypt(encoder.encode(path)),
          );
        }
        await f.discover();
        const before = gets().length, beforeLists = listings().length;
        const oldNames = new Set(f.remote.objects.keys());
        const beforeRequests = f.remote.requests.length;
        for (let i = 0; i < 16; i++) {
          const [receipt] = await f.driver.apply([{
            id: `create-${i}`,
            op: "put",
            path: `New-${i}.md`,
            bytes: encoder.encode(`new ${i}`),
            base: { absent: true },
            batch: i + 1,
          }]);
          assertEquals(receipt.state, "settled");
        }
        const fetched = gets().slice(before);
        const puts = f.remote.requests.slice(beforeRequests).filter((row) =>
          row.method === "PUT"
        );
        assertEquals(puts.length, 16);
        assertEquals(
          fetched.filter((row) => oldNames.has(row.key)).length,
          0,
          "Create burst must not download any unchanged pre-existing bodies",
        );
        for (const put of puts) {
          assertEquals(
            fetched.filter((row) => row.key === put.key).length,
            backend === "webdav" ? 1 : 0,
            "Keep DAV's required post-upload byte verification, but do not reread that object in subsequent listings",
          );
        }
        assertEquals(fetched.length, backend === "webdav" ? 16 : 0);
        assert(
          listings().length >= beforeLists + 16,
          "Every create must retain its fresh complete canonical lookup",
        );
        assertEquals((await f.discover()).length, 19);
        assertEquals(
          gets().length - before,
          fetched.length,
          "Accepted own strong-validator writes also provide validation receipts",
        );
      } finally {
        await f.close();
      }
    });
    Deno.test(`remotely-save: incremental ${backend}/${mode} failed reads and uncertain writes retire positive validation, as does deletion`, async () => {
      const f = await setup(backend, mode);
      const gets = () =>
        f.remote.requests.filter((row) =>
          row.method === "GET" && row.key !== ""
        ).length;
      try {
        const native = await f.codec.encryptName("A.md");
        f.remote.set(native, await f.codec.encrypt(encoder.encode("initial")));
        const [entry] = await f.discover();
        assert(entry.state === "known");
        f.remote.fault((request) =>
          request.method === "GET" &&
            new URL(request.url).pathname.endsWith(native)
            ? new Response(null, { status: 500 })
            : undefined
        );
        assertEquals(
          (await f.driver.read({ path: entry.path, revision: entry.revision }))
            .state,
          "unknown",
        );
        f.remote.fault(undefined);
        let before = gets();
        await f.discover();
        assertEquals(
          gets() - before,
          1,
          "Failed explicit reads retire receipts",
        );
        f.remote.fault((request) =>
          request.method === "PUT"
            ? new Response(null, { status: 500 })
            : undefined
        );
        assertEquals(
          (await f.driver.apply([{
            id: "uncertain",
            op: "put",
            path: entry.path,
            bytes: encoder.encode("different length replacement"),
            base: { revision: entry.revision },
            batch: 1,
          }]))[0].state,
          "uncertain",
        );
        f.remote.fault(undefined);
        before = gets();
        await f.discover();
        assertEquals(gets() - before, 1, "Uncertain mutations retire receipts");
        const previous = f.remote.objects.get(native)!;
        assertEquals(
          (await f.driver.apply([{
            id: "delete",
            op: "delete",
            path: entry.path,
            base: { revision: entry.revision },
            batch: 2,
          }]))[0].state,
          "settled",
        );
        f.remote.objects.set(native, previous);
        before = gets();
        await f.discover();
        assertEquals(
          gets() - before,
          1,
          "Successful deletion retires receipts",
        );
      } finally {
        await f.close();
      }
    });
  }
}
for (const weak of [true, "missing"] as const) {
  for (const mode of ["none", "openssl-base64", "rclone-base64"] as const) {
    Deno.test(`remotely-save: incremental DAV ${weak}/${mode} still reads every body without a strong validator`, async () => {
      const f = await setup("webdav", mode, weak);
      try {
        for (const path of ["A.md", "B.md"]) {
          f.remote.set(
            await f.codec.encryptName(path),
            await f.codec.encrypt(encoder.encode(path)),
          );
        }
        await f.discover();
        const before = f.remote.requests.filter((row) =>
          row.method === "GET"
        ).length;
        await f.discover();
        assertEquals(
          f.remote.requests.filter((row) => row.method === "GET").length -
            before,
          2,
        );
      } finally {
        await f.close();
      }
    });
  }
}

Deno.test("remotely-save: weak-to-strong DAV validator transition refuses an old revision without dispatch and a fresh base recovers", async () => {
  const f = await setup("webdav", "none", true);
  const decoder = new TextDecoder();
  try {
    f.remote.set("A.md", "same");
    const [entry] = await f.discover();
    assert(entry.state === "known");
    let reads = 0;
    f.remote.fault((request, key) => {
      if (request.method === "GET" && key === "A.md" && ++reads === 3) {
        f.remote.weak(false);
      }
      return undefined;
    });
    const item = {
      id: "replace",
      op: "put" as const,
      path: "A.md",
      batch: 1,
      base: { revision: entry.revision },
      bytes: encoder.encode("next"),
    };
    assertEquals((await f.driver.apply([item]))[0].state, "conflict");
    assertEquals(
      f.remote.requests.filter((request) => request.method === "PUT"),
      [],
    );
    assertEquals(decoder.decode(f.remote.objects.get("A.md")!.bytes), "same");
    f.remote.fault(undefined);
    const [fresh] = await f.discover();
    assert(fresh.state === "known");
    assert(fresh.revision !== entry.revision);
    assertEquals(
      (await f.driver.apply([{ ...item, base: { revision: fresh.revision } }]))[
        0
      ].state,
      "settled",
    );
    assertEquals(decoder.decode(f.remote.objects.get("A.md")!.bytes), "next");
  } finally {
    await f.close();
  }
});

Deno.test("remotely-save: selected configuration locks before IO and credential replacement preserves path-free identity", async () => {
  const settings = {
    backend: "s3",
    s3Endpoint: "http://storage.home",
    s3Bucket: "bucket",
    s3Prefix: "/Case/",
  };
  await assertRejects(
    () => readConfiguration(ctx(settings)),
    StorageError,
    "needs S3 access key",
  );
  const one = await readConfiguration(
    ctx(settings, { s3_access_key: "one", s3_secret_key: "secret" }),
  );
  const two = await readConfiguration(
    ctx(settings, { s3_access_key: "two", s3_secret_key: "replacement" }),
  );
  assertEquals(one.endpoint, two.endpoint);
  assertEquals(one.connection.prefix, "Case");
  assert(!JSON.stringify(one.endpoint).includes("Case"));
  const dav = await readConfiguration(
    ctx({ backend: "webdav", webdavUrl: "http://dav.home", webdavBaseDir: "" }),
  );
  assertEquals(dav.connection.baseDir, "");
  for (
    const webdavUrl of [
      "http://user:password@dav.home",
      "http://dav.home/?token=key",
      "http://dav.home/a/../b",
      "http://dav.home/#fragment",
    ]
  ) {
    await assertRejects(
      () => readConfiguration(ctx({ backend: "webdav", webdavUrl })),
      StorageError,
    );
  }
});

Deno.test("remotely-save: XML is bounded, namespace/text preserving and rejects DTD/custom entities", () => {
  const invalid = (message: string) => new Error(message);
  assertEquals(
    parseXml('<d:a xmlns:d="DAV:">0001 &amp; A</d:a>', invalid)["d:a"]["#text"],
    "0001 & A",
  );
  for (
    const xml of [
      '<!DOCTYPE a [<!ENTITY x "bad">]><a>&x;</a>',
      "<a>&custom;</a>",
      "<a>",
      "<a>" + "x".repeat(1024 * 1024) + "</a>",
    ]
  ) assertThrows(() => parseXml(xml, invalid));
});

Deno.test("remotely-save: numeric XML references reject invalid scalar values with typed invalid errors", () => {
  const http = createHttp(StorageError);
  for (
    const reference of [
      "&#9999999;",
      "&#x110000;",
      "&#0;",
      "&#xD800;",
      "&#xFFFF;",
    ]
  ) {
    for (const xml of [`<a>${reference}</a>`, `<a value="${reference}"/>`]) {
      const error = assertThrows(
        () => parseXml(xml, http.invalid),
        StorageError,
      );
      assertEquals(error.code, "invalid");
      assertEquals(error.effect, "none");
    }
  }
  assertEquals(
    parseXml(
      '<a value="&#x1F30D;">&#9;&#10;&#13;&#32;&#x10FFFF;</a>',
      http.invalid,
    ),
    {
      a: {
        "#text": "\t\n\r " + String.fromCodePoint(0x10FFFF),
        "@_value": String.fromCodePoint(0x1F30D),
      },
    },
  );
  assertEquals(parseXml("<a>&amp;#9999999;</a>", http.invalid).a, "&#9999999;");
});

for (const encoding of ["url", "raw"] as const) {
  Deno.test(`remotely-save: S3 ${encoding} listings preserve spaces, literal plus and percent names in keys and prefix`, async () => {
    const f = await setup("s3", "none", false, { s3Prefix: "pre fix+root" });
    f.remote.encoding(encoding);
    try {
      for (const path of ["a b.md", "a+b.md", "literal%20.md"]) {
        f.remote.set(path, path);
      }
      const entries = await f.discover();
      assertEquals(
        entries.map((entry) => "path" in entry ? entry.path : "").sort(),
        ["a b.md", "a+b.md", "literal%20.md"],
      );
      for (const entry of entries) {
        assert(entry.state === "known");
        const read = await f.driver.read({
          path: entry.path,
          revision: entry.revision,
        });
        assert(read.state === "known");
        assertEquals(new TextDecoder().decode(read.bytes), entry.path);
      }
      const spaced = entries.find((entry) =>
        "path" in entry && entry.path === "a b.md"
      );
      assert(spaced?.state === "known");
      assertEquals(
        (await f.driver.apply([{
          id: "replace",
          op: "put",
          path: spaced.path,
          bytes: encoder.encode("edited separately"),
          base: { revision: spaced.revision },
          batch: 1,
        }]))[0].state,
        "settled",
      );
      assertEquals(
        new TextDecoder().decode(f.remote.objects.get("a+b.md")!.bytes),
        "a+b.md",
      );
      assertEquals(
        new TextDecoder().decode(f.remote.objects.get("a b.md")!.bytes),
        "edited separately",
      );
    } finally {
      await f.close();
    }
  });
}

Deno.test("remotely-save: normalized filters bind scope independently of credentials and endpoint identity", async () => {
  const settings = {
    backend: "webdav",
    webdavUrl: "http://dav.home/",
    webdavBaseDir: "Case",
    excludedPrefixes: "private/\n.DS_Store\nprivate/\n",
  };
  const first = await readConfiguration(ctx(settings));
  const reordered = await readConfiguration(ctx({
    ...settings,
    excludedPrefixes: ".DS_Store\r\nprivate/",
    webdavAuth: "basic",
    webdavUsername: "replacement",
  }, { webdav_password: "new-key" }));
  assertEquals(first.endpoint, reordered.endpoint);
  assertEquals(first.scope, reordered.scope);
  const changed = await readConfiguration(
    ctx({ ...settings, excludedPrefixes: "other/" }),
  );
  assertEquals(first.endpoint, changed.endpoint);
  assert(first.scope !== changed.scope);
});

for (const backend of ["s3", "webdav"] as const) {
  Deno.test(`remotely-save: ${backend} literal exclusions detach without hiding dotfiles or mutating either side`, async () => {
    const fixture = await setup(backend, "rclone-base64", false, {
      excludedPrefixes: "private/",
    });
    try {
      for (const path of ["private/a.md", "Private/a.md", ".hidden.md"]) {
        fixture.remote.set(
          await fixture.codec.encryptName(path),
          await fixture.codec.encrypt(encoder.encode(path)),
        );
      }
      const entries = await fixture.discover();
      assertEquals(
        entries.find((entry) =>
          "path" in entry && entry.path === "private/a.md"
        )?.state,
        "excluded",
      );
      assertEquals(
        entries.filter((entry) => entry.state === "known").map((entry) =>
          "path" in entry ? entry.path : ""
        ).sort(),
        [".hidden.md", "Private/a.md"],
      );
      const [receipt] = await fixture.driver.apply([{
        id: "excluded",
        op: "put",
        path: "private/new.md",
        bytes: encoder.encode("local"),
        base: { absent: true },
        batch: 1,
      }]);
      assertEquals(receipt.state, "excluded");
      assertEquals(
        fixture.remote.requests.filter((request) =>
          ["PUT", "DELETE", "MKCOL"].includes(request.method)
        ),
        [],
      );
      assertEquals(fixture.remote.objects.size, 3);
    } finally {
      await fixture.close();
    }
  });
}

Deno.test("remotely-save: DAV creates only required file parents and validates existing collections before PUT", async () => {
  const fixture = await setup("webdav");
  try {
    const create = (path: string) =>
      fixture.driver.apply([{
        id: path,
        op: "put" as const,
        path,
        bytes: encoder.encode("body"),
        base: { absent: true as const },
        batch: 1,
      }]);
    assertEquals((await create("one/two/percent %25.md"))[0].state, "settled");
    assertEquals(
      fixture.remote.requests.filter((request) => request.method === "MKCOL")
        .map((request) => request.key),
      ["one/", "one/two/"],
    );
    fixture.remote.fault((request, key) => {
      if (request.method === "MKCOL" && key === "one/two/") {
        return new Response(null, { status: 403 });
      }
    });
    const before = fixture.remote.requests.filter((request) =>
      request.method === "PUT"
    ).length;
    assertEquals((await create("one/two/denied.md"))[0].state, "failed");
    assertEquals(
      fixture.remote.requests.filter((request) => request.method === "PUT")
        .length,
      before,
    );
    fixture.remote.fault((request, key) => {
      if (request.method === "MKCOL" && key === "file-parent/") {
        return new Response(null, { status: 405 });
      }
      if (request.method === "PROPFIND" && key === "file-parent/") {
        return new Response(null, { status: 404 });
      }
    });
    // The claimed existing collection disappeared before validation: the SDK
    // classifies this observed not-found before PUT as a no-effect conflict.
    assertEquals((await create("file-parent/blocked.md"))[0].state, "conflict");
    assertEquals(
      fixture.remote.requests.filter((request) => request.method === "PUT")
        .length,
      before,
    );
    fixture.remote.fault(undefined);
    fixture.remote.folders.delete("");
    assertEquals(
      (await fixture.driver.discover({ mode: "snapshot" })).completion,
      "incomplete",
    );
    assertEquals(
      fixture.remote.requests.filter((request) => request.method === "DELETE"),
      [],
    );
  } finally {
    await fixture.close();
  }
});

Deno.test("remotely-save: RFC Digest reference response and signed S3 encoded path/session credentials", async () => {
  const challenge = digestChallenge(
    'Digest realm="testrealm@host.com", qop="auth,auth-int", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque="5ccc069c403ebaf9f0171e9517f40e41"',
    (m: string) => new Error(m),
  );
  const auth = digestAuthorization(
    challenge,
    "GET",
    new URL("http://example.test/dir/index.html"),
    undefined,
    "Mufasa",
    "Circle Of Life",
    1,
    "0a4f113b",
  );
  assert(auth.includes('response="6629fae49393a05397450978507c4ef1"'));
  const url = new URL("http://storage.home/bucket/a%20b/%25file");
  const headers = await signS3(
    url,
    "GET",
    undefined,
    {},
    { accessKey: "test", secretKey: "secret", sessionToken: "session" },
    "us-east-1",
    new Date("2026-11-07T00:00:00Z"),
  );
  assertEquals(headers.get("x-amz-security-token"), "session");
  assertEquals(headers.get("host"), "storage.home");
  assert(
    headers.get("authorization")!.includes(
      "host;x-amz-content-sha256;x-amz-date;x-amz-security-token",
    ),
  );
  assertEquals(url.pathname, "/bucket/a%20b/%25file");
});

Deno.test("remotely-save: virtual-host S3 requests reach an independent HTTP SigV4 consumer with exact key escaping", async () => {
  const received: { method: string; path: string; host: string }[] = [];
  const sha = (value: string | Uint8Array) =>
    createHash("sha256").update(value).digest("hex");
  const mac = (key: string | Uint8Array, value: string) =>
    createHmac("sha256", key).update(value).digest();
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      const url = new URL(request.url),
        body = new Uint8Array(await request.arrayBuffer());
      const auth = request.headers.get("authorization")!;
      const fields =
        /^AWS4-HMAC-SHA256 Credential=([^/]+)\/([^,]+), SignedHeaders=([^,]+), Signature=([a-f0-9]{64})$/
          .exec(auth);
      assert(fields);
      assertEquals(fields[1], "consumer-access");
      assertEquals(request.headers.get("host"), "bucket.storage.test:9000");
      assertEquals(request.headers.get("x-amz-security-token"), "session-only");
      assertEquals(request.headers.get("x-amz-content-sha256"), sha(body));
      const query = [...url.searchParams].map(([key, value]) =>
        [key, value].map((part) =>
          encodeURIComponent(part).replace(
            /[!'()*]/g,
            (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
          )
        )
      ).sort(([a, av], [b, bv]) =>
        a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0
      ).map((pair) => pair.join("=")).join("&");
      const canonical = [
        request.method,
        url.pathname,
        query,
        fields[3].split(";").map((key) =>
          `${key}:${request.headers.get(key)!.trim().replace(/\s+/g, " ")}\n`
        ).join(""),
        fields[3],
        sha(body),
      ].join("\n");
      const [day, region, service, end] = fields[2].split("/");
      assertEquals([region, service, end], ["us-east-1", "s3", "aws4_request"]);
      const key = mac(
        mac(mac(mac("AWS4consumer-secret", day), region), service),
        end,
      );
      const expected = mac(
        key,
        [
          "AWS4-HMAC-SHA256",
          request.headers.get("x-amz-date"),
          fields[2],
          sha(canonical),
        ].join("\n"),
      ).toString("hex");
      assertEquals(fields[4], expected);
      received.push({
        method: request.method,
        path: url.pathname,
        host: url.host,
      });
      const headers = {
        date: "Sun, 08 Nov 2026 09:00:00 GMT",
        etag: '"multipart-opaque-2"',
        "last-modified": "Sun, 08 Nov 2026 09:00:00 GMT",
        "content-length": "4",
      };
      if (request.method === "GET") return new Response("body", { headers });
      return new Response(null, {
        headers: request.method === "HEAD"
          ? headers
          : { date: headers.date, etag: headers.etag },
      });
    },
  );
  const configuration = await readConfiguration(
    ctx({
      backend: "s3",
      s3Endpoint: "http://storage.test:9000",
      s3Bucket: "bucket",
      s3Prefix: "prefix",
      s3PathStyle: false,
    }, {
      s3_access_key: "consumer-access",
      s3_secret_key: "consumer-secret",
      s3_session_token: "session-only",
    }),
  );
  // Deno's documented TCP proxy directs this test's connection to its port-0
  // receiver without rewriting the signed URL. Real alias/DNS proof uses MinIO.
  const client = Deno.createHttpClient({
    proxy: { transport: "tcp", hostname: "127.0.0.1", port: server.addr.port },
    allowHost: true,
  });
  const http = createHttp(
    StorageError,
    (url, options) => fetch(url, { ...options, client }),
  );
  const transport = createS3(configuration, http);
  try {
    const path = "space %25/Case-\u00e9.md";
    assertEquals(
      new TextDecoder().decode((await transport.get(path)).bytes),
      "body",
    );
    await transport.put(path, encoder.encode("body"), {
      ifMatch: '"multipart-opaque-2"',
    }, undefined);
    await transport.delete(path, { ifMatch: '"multipart-opaque-2"' });
    assertEquals(received.map((row) => row.method), [
      "GET",
      "PUT",
      "HEAD",
      "DELETE",
    ]);
    assert(
      received.every((row) =>
        row.path === "/prefix/space%20%2525/Case-%C3%A9.md"
      ),
    );
  } finally {
    transport.close();
    client.close();
    await server.shutdown();
  }
});

for (const backend of ["s3", "webdav"] as const) {
  Deno.test(`remotely-save: ${backend} failed post-upload observation cannot report a known no-effect result`, async () => {
    const fixture = await setup(backend);
    try {
      fixture.remote.set("A.md", "first");
      const first = (await fixture.discover())[0];
      assert(first.state === "known");
      let uploaded = false;
      fixture.remote.fault((request) => {
        if (request.method === "PUT") uploaded = true;
        if (uploaded && ["GET", "HEAD"].includes(request.method)) {
          return new Response(null, { status: 404 });
        }
        return undefined;
      });
      const [receipt] = await fixture.driver.apply([{
        id: "put",
        op: "put",
        path: first.path,
        batch: 1,
        bytes: encoder.encode("different size"),
        base: { revision: first.revision },
      }]);
      assertEquals(receipt.state, "uncertain");
      assertEquals(
        new TextDecoder().decode(fixture.remote.objects.get("A.md")!.bytes),
        "different size",
      );
      assertEquals(
        fixture.remote.requests.filter((r) => r.method === "PUT").length,
        1,
      );
    } finally {
      await fixture.close();
    }
  });

  Deno.test(`remotely-save: ${backend} a concurrent NFC alias prevents canonical create`, async () => {
    const fixture = await setup(backend);
    try {
      await fixture.discover();
      fixture.remote.set("cafe\u0301.md", "other client");
      const [receipt] = await fixture.driver.apply([{
        id: "put",
        op: "put",
        path: "caf\u00e9.md",
        batch: 1,
        bytes: encoder.encode("local bytes"),
        base: { absent: true },
      }]);
      assert(receipt.state !== "settled");
      assertEquals(fixture.remote.objects.size, 1);
      assertEquals(
        fixture.remote.requests.filter((r) => r.method === "PUT"),
        [],
      );
    } finally {
      await fixture.close();
    }
  });

  for (const mode of ["none", "openssl-base64", "rclone-base64"]) {
    Deno.test(`remotely-save: ${backend}/${mode} canonical inventory, exact IO, marker preservation, rapid edits and no replay`, async () => {
      const fixture = await setup(backend, mode);
      try {
        const native = await fixture.codec.encryptName("folder/Case %25.md");
        const metadata = await fixture.codec.encryptName(
          "_remotely-save-metadata-on-remote.json",
        );
        fixture.remote.set(
          native,
          await fixture.codec.encrypt(encoder.encode("first")),
        );
        fixture.remote.set(metadata, encoder.encode(vectors.legacyMetadata));
        const entries = await fixture.discover();
        assertEquals(entries.length, 1);
        const first = entries[0];
        assert(first.state === "known");
        assertEquals(first.path, "folder/Case %25.md");
        assertEquals(first.size, 5);
        assert(!first.revision.includes("folder"));
        const read = await fixture.driver.read({
          path: first.path,
          revision: first.revision,
        });
        assert(read.state === "known");
        assertEquals(new TextDecoder().decode(read.bytes), "first");
        const [receipt] = await fixture.driver.apply([{
          id: "put",
          op: "put",
          path: first.path,
          batch: 1,
          bytes: encoder.encode("other"),
          base: { revision: first.revision },
        }]);
        assertEquals(receipt.state, "settled");
        assertEquals(
          [...fixture.remote.objects.keys()].filter((k) => k !== metadata),
          [native],
        );
        assertEquals(
          new TextDecoder().decode(
            await fixture.codec.decrypt(
              fixture.remote.objects.get(native)!.bytes,
            ),
          ),
          "other",
        );
        const current = (await fixture.discover())[0];
        assert(current.state === "known");
        const [created] = await fixture.driver.apply([{
          id: "new",
          op: "put",
          path: "new/path.md",
          batch: 2,
          bytes: encoder.encode("new"),
          base: { absent: true },
        }]);
        assertEquals(created.state, "settled");
        const [deleted] = await fixture.driver.apply([{
          id: "delete",
          op: "delete",
          path: first.path,
          batch: 3,
          base: { revision: current.revision },
        }]);
        assertEquals(deleted.state, "settled");
        assert(!fixture.remote.objects.has(native));
        assertEquals(
          new TextDecoder().decode(fixture.remote.objects.get(metadata)!.bytes),
          vectors.legacyMetadata,
        );
        const mutations = fixture.remote.requests.filter((r) =>
          ["PUT", "DELETE"].includes(r.method)
        ).length;
        await fixture.discover();
        await fixture.discover();
        assertEquals(
          fixture.remote.requests.filter((r) =>
            ["PUT", "DELETE"].includes(r.method)
          ).length,
          mutations,
        );
        if (backend === "s3") {
          assert(fixture.remote.requests.every((r) =>
            r.headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256")
          ));
        }
      } finally {
        await fixture.close();
      }
    });
  }
}

for (const auth of ["basic", "digest"]) {
  Deno.test(`remotely-save: actual DAV ${auth} requests authenticate, stale nonces refresh after explicit rejection only`, async () => {
    const remote = remotelySaveRemote("webdav");
    const username = "test-user", password = "auth-only-password";
    let nonce = "initial-nonce", stale = false;
    const counts = new Map<string, number>();
    remote.set("percent %25.md", "first");
    remote.fault((request) => {
      const header = request.headers.get("authorization");
      if (auth === "basic") {
        if (header === "Basic " + btoa(`${username}:${password}`)) return;
      } else if (header?.startsWith("Digest ")) {
        const fields = Object.fromEntries(
          [...header.slice(7).matchAll(/(\w+)=(?:"([^"]*)"|([^, ]+))/g)].map((
            match,
          ) => [match[1], match[2] ?? match[3]]),
        );
        if (fields.nonce !== nonce) {
          stale = true;
        } else {
          const uri = new URL(request.url).pathname;
          const expected = md5(
            `${
              md5(`${username}:test-realm:${password}`)
            }:${nonce}:${fields.nc}:${fields.cnonce}:auth:${
              md5(`${request.method}:${uri}`)
            }`,
          );
          assertEquals(fields.uri, uri);
          assertEquals(fields.response, expected);
          assertEquals(fields.username, username);
          const nc = Number.parseInt(fields.nc, 16);
          assert(nc > (counts.get(nonce) ?? 0));
          counts.set(nonce, nc);
          return;
        }
      }
      return new Response(null, {
        status: 401,
        headers: {
          "www-authenticate": auth === "basic"
            ? 'Basic realm="test-realm"'
            : `Digest realm="test-realm", nonce="${nonce}", qop="auth", algorithm=MD5${
              stale ? ", stale=true" : ""
            }`,
        },
      });
    });
    const context = ctx({
      backend: "webdav",
      webdavUrl: remote.url + "/dav/",
      webdavBaseDir: "base",
      webdavAuth: auth,
      webdavUsername: username,
    }, { webdav_password: password });
    const configuration = await readConfiguration(context);
    const http = createHttp(StorageError),
      codec = await createCodec("none", "");
    const provider = createMapping(
      configuration,
      createWebdav(configuration, http),
      codec,
      http,
      context,
    );
    const driver = storageDriver(provider);
    try {
      assertEquals((await driver.open()).state, "ready");
      const first = await driver.discover({ mode: "snapshot" });
      assertEquals(first.completion, "complete");
      const entry = first.entries[0];
      assert(entry.state === "known");
      if (auth === "digest") nonce = "replacement-nonce";
      const read = await driver.read({
        path: entry.path,
        revision: entry.revision,
      });
      assertEquals(read.state, "known");
      const [receipt] = await driver.apply([{
        id: "auth-put",
        op: "put",
        path: entry.path,
        bytes: encoder.encode("authenticated upload"),
        base: { revision: entry.revision },
        batch: 1,
      }]);
      assertEquals(receipt.state, "settled");
      assertEquals(remote.requests.filter((r) => r.method === "PUT").length, 1);
      assertEquals(remote.requests.at(-1)!.key, "percent %25.md");
      if (auth === "digest") {
        assertEquals(counts.get("replacement-nonce")! > 0, true);
      }
    } finally {
      provider.close();
      await remote.close();
    }
  });
}

for (const backend of ["s3", "webdav"] as const) {
  Deno.test(`remotely-save: ${backend} bases changed during tick waits conflict before effect; nonadvancing accepted timestamps are uncertain`, async () => {
    const fixture = await setup(backend);
    try {
      fixture.remote.set("clock.md", "first");
      const oldTime = fixture.remote.objects.get("clock.md")!.modified;
      fixture.remote.clock(oldTime, 0);
      const entry = (await fixture.discover())[0];
      assert(entry.state === "known");
      let gets = 0;
      fixture.remote.fault((request, key) => {
        if (request.method === "GET" && ++gets === 2) {
          fixture.remote.set(key, "other");
        }
        return undefined;
      });
      await assertRejects(
        () =>
          fixture.provider.put(entry.path, encoder.encode("third"), {
            ifMatch: entry.revision,
          }),
        StorageError,
        "Remote base changed",
      );
      assertEquals(
        fixture.remote.requests.filter((r) => r.method === "PUT"),
        [],
      );
      fixture.remote.fault(undefined);
      const current = (await fixture.discover())[0];
      assert(current.state === "known");
      const baseTime = fixture.remote.objects.get("clock.md")!.modified;
      fixture.remote.clock(oldTime + 10000, 0);
      fixture.remote.fault((request, key) => {
        if (request.method !== "PUT") return;
        fixture.remote.set(key, fixture.remote.requests.at(-1)!.bytes);
        fixture.remote.objects.get(key)!.modified = baseTime;
        return new Response(null, {
          status: 201,
          headers: {
            etag: fixture.remote.objects.get(key)!.etag,
            date: new Date(oldTime + 10000).toUTCString(),
          },
        });
      });
      const [receipt] = await fixture.driver.apply([{
        id: "frozen-after-effect",
        op: "put",
        path: current.path,
        bytes: encoder.encode("third"),
        base: { revision: current.revision },
        batch: 1,
      }]);
      assertEquals(receipt.state, "uncertain");
      assertEquals(
        fixture.remote.requests.filter((r) => r.method === "PUT").length,
        1,
      );
      assertEquals(
        new TextDecoder().decode(fixture.remote.objects.get("clock.md")!.bytes),
        "third",
      );
    } finally {
      await fixture.close();
    }
  });

  Deno.test(`remotely-save: ${backend} frozen/skewed server clocks refuse equal-size replacement before effect and recover`, async () => {
    const fixture = await setup(backend);
    try {
      fixture.remote.set("clock.md", "first");
      const object = fixture.remote.objects.get("clock.md")!;
      fixture.remote.clock(object.modified, 0);
      const entry = (await fixture.discover())[0];
      assert(entry.state === "known");
      const item = {
        id: "clock",
        op: "put" as const,
        path: entry.path,
        bytes: encoder.encode("other"),
        base: { revision: entry.revision },
        batch: 1,
      };
      assertEquals((await fixture.driver.apply([item]))[0].state, "failed");
      assertEquals(
        fixture.remote.requests.filter((r) => r.method === "PUT"),
        [],
      );
      assertEquals(new TextDecoder().decode(object.bytes), "first");
      fixture.remote.clock(object.modified + 1000, 0);
      assertEquals((await fixture.driver.apply([item]))[0].state, "settled");
      assert(
        fixture.remote.objects.get("clock.md")!.modified > object.modified,
      );
    } finally {
      await fixture.close();
    }
  });
}

Deno.test("remotely-save: S3 future legacy client MTime also fences equal-size writes for accurate-mtime RS consumers", async () => {
  const fixture = await setup("s3");
  try {
    fixture.remote.set("clock.md", "first");
    const object = fixture.remote.objects.get("clock.md")!;
    object.mtime = String(object.modified + 24 * 60 * 60 * 1000); // legacy milliseconds
    fixture.remote.clock(object.modified + 1000, 0);
    const entry = (await fixture.discover())[0];
    assert(entry.state === "known");
    const receipt = (await fixture.driver.apply([{
      id: "skew",
      op: "put",
      path: entry.path,
      bytes: encoder.encode("other"),
      base: { revision: entry.revision },
      batch: 1,
    }]))[0];
    assertEquals(receipt.state, "failed");
    assertEquals(fixture.remote.requests.filter((r) => r.method === "PUT"), []);
  } finally {
    await fixture.close();
  }
});

for (const mode of ["none", "openssl-base64", "rclone-base64"]) {
  Deno.test(`remotely-save: DAV ${mode} native segment expansion is admitted before any parent or file mutation`, async () => {
    const fixture = await setup("webdav", mode);
    try {
      const path = "folder/" + "\u00e9".repeat(150) + ".md";
      const [receipt] = await fixture.driver.apply([{
        id: "dav-name",
        op: "put",
        path,
        bytes: encoder.encode("body"),
        base: { absent: true },
        batch: 1,
      }]);
      assertEquals(receipt.state, "unsupported");
      assertEquals(fixture.remote.requests, []);
      assertEquals(fixture.remote.objects.size, 0);
    } finally {
      await fixture.close();
    }
  });

  Deno.test(`remotely-save: S3 ${mode} key-byte bounds include prefix and encryption expansion, typed unsupported before dispatch`, async () => {
    const fixture = await setup("s3", mode);
    try {
      const path = "folder/" + "\u00e9".repeat(510) + ".md";
      const [receipt] = await fixture.driver.apply([{
        id: "name",
        op: "put",
        path,
        bytes: encoder.encode("body"),
        base: { absent: true },
        batch: 1,
      }]);
      assertEquals(receipt.state, "unsupported");
      assertEquals(fixture.remote.requests, []);
      assertEquals(fixture.remote.objects.size, 0);
    } finally {
      await fixture.close();
    }
  });
}

Deno.test("remotely-save: duplicate decoded/NFC names and later-page failure expose no known inventory", async () => {
  for (const backend of ["s3", "webdav"] as const) {
    const fixture = await setup(backend, "openssl-base64");
    try {
      for (const name of ["same.md", "same.md"]) {
        fixture.remote.set(
          await fixture.codec.encryptName(name),
          await fixture.codec.encrypt(encoder.encode("body")),
        );
      }
      const page = await fixture.driver.discover({ mode: "snapshot" });
      assertEquals(page.completion, "incomplete");
      assertEquals(page.entries[0].state, "locked");
      fixture.remote.objects.clear();
      for (const path of ["one.md", "two.md", "three.md"]) {
        fixture.remote.set(
          await fixture.codec.encryptName(path),
          await fixture.codec.encrypt(encoder.encode(path)),
        );
      }
      fixture.remote.fault((request) =>
        request.method === "PROPFIND" ||
          new URL(request.url).searchParams.has("continuation-token")
          ? new Response(null, { status: 500 })
          : undefined
      );
      const first = await fixture.driver.discover({ mode: "snapshot" });
      if (first.completion === "more") {
        assertEquals(first.entries, []);
        const failed = await fixture.driver.discover({
          mode: "snapshot",
          cursor: first.cursor,
        });
        assertEquals(failed.completion, "incomplete");
      } else assertEquals(first.completion, "incomplete");
    } finally {
      await fixture.close();
    }
  }
});

Deno.test("remotely-save: weak WebDAV observations use body digests but never send those as If-Match", async () => {
  const fixture = await setup("webdav", "none", true);
  try {
    fixture.remote.set("A.md", "before");
    const first = (await fixture.discover())[0];
    assert(first.state === "known");
    const [result] = await fixture.driver.apply([{
      id: "put",
      op: "put",
      path: first.path,
      batch: 1,
      bytes: encoder.encode("after!"),
      base: { revision: first.revision },
    }]);
    assertEquals(result.state, "settled");
    assertEquals(
      fixture.remote.requests.filter((r) => r.method === "PUT").at(-1)!.headers
        .get("if-match"),
      null,
    );
  } finally {
    await fixture.close();
  }
});

Deno.test("remotely-save: missing DAV ETag uses body revisions, detects same-metadata edits and sends no invented If-Match", async () => {
  const fixture = await setup("webdav", "none", "missing");
  try {
    fixture.remote.set("no-etag.md", "first");
    const first = (await fixture.discover())[0];
    assert(first.state === "known");
    fixture.remote.objects.get("no-etag.md")!.bytes = encoder.encode("other");
    assertEquals(
      (await fixture.driver.read({
        path: first.path,
        revision: first.revision,
      })).state,
      "unknown",
    );
    const second = (await fixture.discover())[0];
    assert(second.state === "known");
    assert(first.revision !== second.revision);
    const [receipt] = await fixture.driver.apply([{
      id: "missing-etag",
      op: "put",
      path: first.path,
      bytes: encoder.encode("new body"),
      base: { revision: second.revision },
      batch: 1,
    }]);
    assertEquals(receipt.state, "settled");
    assertEquals(
      fixture.remote.requests.find((r) => r.method === "PUT")!.headers.get(
        "if-match",
      ),
      null,
    );
  } finally {
    await fixture.close();
  }
});

Deno.test("remotely-save: S3 missing/repeated/truncated tokens and XML error envelopes never complete inventory", async () => {
  const fixture = await setup("s3");
  try {
    for (
      const xml of [
        "<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>",
        "<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken></NextContinuationToken></ListBucketResult>",
        "<ListBucketResult><IsTruncated>false</IsTruncated>",
        "<Error><Code>AccessDenied</Code></Error>",
        "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult><Error><Code>Denied</Code></Error>",
        "<ListBucketResult><IsTruncated>false</IsTruncated><IsTruncated>true</IsTruncated></ListBucketResult>",
      ]
    ) {
      fixture.remote.fault(() => new Response(xml));
      const page = await fixture.driver.discover({ mode: "snapshot" });
      assertEquals(page.completion, "incomplete", xml);
      assertEquals(page.entries.map((entry) => entry.state), ["unknown"]);
    }
    const loop =
      "<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>opaque-path-bearing-token</NextContinuationToken></ListBucketResult>";
    fixture.remote.fault(() => new Response(loop));
    const first = await fixture.driver.discover({ mode: "snapshot" });
    assertEquals(first.completion, "more");
    assert(!JSON.stringify(first).includes("path-bearing"));
    const next = await fixture.driver.discover({
      mode: "snapshot",
      cursor: first.cursor,
    });
    assertEquals(next.completion, "incomplete");
    assertEquals(next.entries.map((entry) => entry.state), ["unknown"]);
  } finally {
    await fixture.close();
  }
});

Deno.test("remotely-save: DAV child response/propstat errors and hostile hrefs fail the whole snapshot", async () => {
  const fixture = await setup("webdav");
  try {
    const root =
      "<d:response><d:href>/dav/base/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>";
    const file = (href: string, status = "HTTP/1.1 200 OK", extra = "") =>
      `<d:response><d:href>${href}</d:href>${extra}<d:propstat><d:prop><d:resourcetype/><d:getcontentlength>1</d:getcontentlength><d:getlastmodified>Sat, 07 Nov 2026 00:00:00 GMT</d:getlastmodified></d:prop><d:status>${status}</d:status></d:propstat></d:response>`;
    const wide = Array.from(
      { length: 1000 },
      (_, i) => file(`/dav/base/file-${i}.md`),
    ).join("");
    for (
      const child of [
        file("/dav/base/child.md", "HTTP/1.1 403 Forbidden"),
        file("/dav/base/child.md") + file("/dav/base/child.md"),
        root,
        wide + file("/dav/base/file-999.md"),
        wide + file("/dav/base/sub/escaped.md"),
        file(
          "/dav/base/child.md",
          undefined,
          "<d:status>HTTP/1.1 500 Error</d:status>",
        ),
        ...[
          "http://elsewhere.test/dav/base/child.md",
          "/dav/base-sibling/child.md",
          "/dav/base/%2fescape.md",
          "/dav/base/%5cescape.md",
          "/dav/base/../child.md",
          "/dav/base/%2e%2e/child.md",
          "/dav/base/sub/child.md",
          "/dav/base/child.md?secret=x",
          "/dav/base/%ZZ.md",
        ].map((href) => file(href)),
      ]
    ) {
      fixture.remote.fault((request) =>
        request.method === "PROPFIND"
          ? new Response(
            `<d:multistatus xmlns:d="DAV:">${root}${child}</d:multistatus>`,
            { status: 207 },
          )
          : undefined
      );
      const page = await fixture.driver.discover({ mode: "snapshot" });
      assertEquals(page.completion, "incomplete", child);
      assertEquals(page.entries.map((entry) => entry.state), ["unknown"]);
    }
    fixture.remote.fault((request) =>
      request.method === "PROPFIND"
        ? new Response(null, { status: 404 })
        : undefined
    );
    assertEquals(
      (await fixture.driver.discover({ mode: "snapshot" })).completion,
      "incomplete",
    );
    assertEquals(
      fixture.remote.requests.filter((r) =>
        ["MKCOL", "PUT", "DELETE"].includes(r.method)
      ).length,
      0,
    );
  } finally {
    await fixture.close();
  }
});

for (const backend of ["s3", "webdav"] as const) {
  Deno.test(`remotely-save: ${backend} NFC duplicate inventories and empty legacy encrypted folder markers`, async () => {
    const fixture = await setup(backend, "openssl-base64");
    try {
      // Reference-generated old base32 folder marker, plaintext empty body.
      const folder = vectors.names.find((entry: { path: string }) =>
        entry.path.endsWith("/")
      );
      assert(folder);
      fixture.remote.set(folder.openssl32, new Uint8Array());
      const note = await fixture.codec.encryptName("good.md");
      fixture.remote.set(
        note,
        await fixture.codec.encrypt(encoder.encode("body")),
      );
      assertEquals((await fixture.discover()).length, 1);
      for (const name of ["caf\u00e9.md", "cafe\u0301.md"]) {
        fixture.remote.set(
          await fixture.codec.encryptName(name),
          await fixture.codec.encrypt(encoder.encode("body")),
        );
      }
      let cursor;
      do {
        const page = await fixture.driver.discover({
          mode: "snapshot",
          ...(cursor ? { cursor } : {}),
        });
        assertEquals(
          page.entries.filter((entry) => entry.state === "known"),
          [],
        );
        if (page.completion === "incomplete") {
          assertEquals(page.entries[0].state, "locked");
          break;
        }
        assertEquals(page.completion, "more");
        cursor = page.cursor;
      } while (cursor);
      assert(fixture.remote.objects.has(folder.openssl32));
    } finally {
      await fixture.close();
    }
  });
}

for (const backend of ["s3", "webdav"] as const) {
  Deno.test(`remotely-save: ${backend} changed bases and occupied create destinations conflict before dispatch`, async () => {
    const fixture = await setup(backend);
    try {
      fixture.remote.set("A.md", "first");
      const first = (await fixture.discover())[0];
      assert(first.state === "known");
      fixture.remote.set("A.md", "other");
      const [conflict] = await fixture.driver.apply([{
        id: "changed",
        op: "put",
        path: "A.md",
        bytes: encoder.encode("third"),
        batch: 1,
        base: { revision: first.revision },
      }]);
      assertEquals(conflict.state, "conflict");
      const [occupied] = await fixture.driver.apply([{
        id: "occupied",
        op: "put",
        path: "A.md",
        bytes: encoder.encode("third"),
        batch: 2,
        base: { absent: true },
      }]);
      assertEquals(occupied.state, "conflict");
      assertEquals(
        fixture.remote.requests.filter((r) => r.method === "PUT"),
        [],
      );
      assertEquals(
        new TextDecoder().decode(fixture.remote.objects.get("A.md")!.bytes),
        "other",
      );
    } finally {
      await fixture.close();
    }
  });

  Deno.test(`remotely-save: ${backend} lost replies stay uncertain and denied deletes stay present`, async () => {
    const fixture = await setup(backend);
    try {
      fixture.remote.set("A.md", "first");
      const first = (await fixture.discover())[0];
      assert(first.state === "known");
      fixture.remote.fault((request, key) => {
        if (request.method === "PUT") {
          fixture.remote.set(key, "other");
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.error(Error("lost reply"));
              },
            }),
          );
        }
        return undefined;
      });
      const [uncertain] = await fixture.driver.apply([{
        id: "lost",
        op: "put",
        path: first.path,
        batch: 1,
        bytes: encoder.encode("other"),
        base: { revision: first.revision },
      }]);
      assertEquals(uncertain.state, "uncertain");
      assertEquals(
        fixture.remote.requests.filter((r) => r.method === "PUT").length,
        1,
      );
      fixture.remote.fault(undefined);
      const current = (await fixture.discover())[0];
      assert(current.state === "known");
      fixture.remote.fault((request) =>
        request.method === "DELETE"
          ? new Response(null, { status: 403 })
          : undefined
      );
      const [denied] = await fixture.driver.apply([{
        id: "denied",
        op: "delete",
        path: first.path,
        batch: 2,
        base: { revision: current.revision },
      }]);
      assertEquals(denied.state, "failed");
      assert(denied.state === "failed");
      assertEquals(denied.error.code, "denied");
      assert(fixture.remote.objects.has("A.md"));
      fixture.remote.fault((request, key) => {
        if (request.method === "DELETE") {
          fixture.remote.objects.delete(key);
          return new Response(null, { status: 500 });
        }
        return undefined;
      });
      const [deleted] = await fixture.driver.apply([{
        id: "lost-delete",
        op: "delete",
        path: first.path,
        batch: 3,
        base: { revision: current.revision },
      }]);
      assertEquals(deleted.state, "uncertain");
      fixture.remote.fault(undefined);
      assertEquals(await fixture.discover(), []);
    } finally {
      await fixture.close();
    }
  });

  Deno.test(`remotely-save: ${backend} mixed/corrupt data locks before known entries and recovery restarts inventory`, async () => {
    const fixture = await setup(backend, "rclone-base64");
    try {
      const native = await fixture.codec.encryptName("good.md");
      fixture.remote.set(
        native,
        await fixture.codec.encrypt(encoder.encode("valid")),
      );
      fixture.remote.set("plaintext.md", "mixed");
      const failed = await fixture.driver.discover({ mode: "snapshot" });
      assertEquals(failed.completion, "incomplete");
      assertEquals(failed.entries[0].state, "locked");
      assertEquals(
        failed.entries.filter((entry) => entry.state === "known"),
        [],
      );
      fixture.remote.objects.delete("plaintext.md");
      assertEquals((await fixture.discover()).length, 1);
      fixture.remote.set(native, encoder.encode("corrupt"));
      const corrupt = await fixture.driver.discover({ mode: "snapshot" });
      assertEquals(corrupt.completion, "incomplete");
      fixture.remote.fault(() =>
        new Response(null, { status: 429, headers: { "retry-after": "2" } })
      );
      const throttled = await fixture.driver.discover({ mode: "snapshot" });
      assertEquals(throttled.error?.code, "rate_limited");
      assertEquals(throttled.error?.retryAfterMs, 2000);
    } finally {
      await fixture.close();
    }
  });
}
