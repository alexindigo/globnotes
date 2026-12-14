// SPDX-License-Identifier: LGPL-3.0-only
import { currentBase } from "./helpers/storage.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { PathfinderRequest } from "@pathfinder/pathfinder";
import changes from "../server/api/endpoints/_/api/changes/get.ts";
import { state } from "../server/state.ts";
import { hubOperationsFixture } from "./helpers/hub_fixture.ts";
import type { DriverSupervisor } from "../server/hub/drivers/supervisor.ts";
import { createUuid } from "../shared/uuid.ts";
import { signIn } from "./helpers/session_delivery.ts";
import { done, pending, waitUntil } from "./helpers/wait.ts";
import { OperationError } from "../server/plugins/errors.ts";
import { browserChange } from "../server/hub/browser_changes.ts";

const fixture = () => hubOperationsFixture({}, { httpEverybody: "edit" });

function request(
  query = "",
  headers: Record<string, string> = {},
  signal?: AbortSignal,
) {
  const raw = new Request(`http://fixture/_/api/changes${query}`, {
    headers,
    signal,
  });
  return {
    _raw: raw,
    query: new URL(raw.url).searchParams,
  } as unknown as PathfinderRequest;
}
async function readFrame(reader: ReadableStreamDefaultReader<Uint8Array>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Missing change frame")),
          3000,
        );
      }),
    ]);
    return result.done ? "" : new TextDecoder().decode(result.value);
  } finally {
    clearTimeout(timer);
  }
}

async function disconnected(reader: ReadableStreamDefaultReader<Uint8Array>) {
  assertEquals(
    await readFrame(reader).catch((error) => {
      assert(error instanceof OperationError);
      assertEquals(error.code, "operation_conflict");
      return "";
    }),
    "",
  );
}

const subscriptionsGone = (count: () => number) =>
  waitUntil(() => {
    const observed = count();
    return observed === 0 ? done() : pending(observed);
  }, { label: "stream subscriptions released" });

Deno.test("hub changes: withhold an unreadable rename and deliver the next entry in the same poll", async () => {
  const f = await fixture();
  const lstat = Deno.lstatSync;
  try {
    Deno.writeTextFileSync(`${f.vault}/before.md`, "original");
    f.hub.scanNow();
    const seq = f.hub.sequence();
    Deno.renameSync(`${f.vault}/before.md`, `${f.vault}/after.md`);
    Deno.writeTextFileSync(`${f.vault}/later.md`, "readable");
    f.hub.scanNow();
    const entries = f.hub.changesSince(seq).entries;
    assertEquals(
      entries.map(({ kind, path, oldPath }) => [kind, path, oldPath]),
      [
        ["renamed", "after.md", "before.md"],
        ["created", "later.md", null],
      ],
    );
    const [rename, later] = entries;
    assertEquals(rename.batch, later.batch);
    const canonicalVault = Deno.realPathSync(f.vault);
    for (const name of ["after.md", "before.md"]) {
      const fault = new Deno.errors.PermissionDenied("rename route denied");
      Deno.lstatSync = (target) => {
        if (target === `${canonicalVault}/${name}`) throw fault;
        return lstat(target);
      };
      assertEquals(browserChange(rename, f.hub.fs), null);
      const response = await changes(request(`?since=${seq}&poll=1`));
      assertEquals(response.status, 200);
      assertEquals(await response.json(), {
        entries: [{
          seq: later.seq,
          path: "later.md",
          kind: "created",
          hash: later.afterHash,
        }],
        next: later.seq,
        conflictRevision: 0,
      });
    }
  } finally {
    Deno.lstatSync = lstat;
    await f.close();
  }
});

Deno.test("hub changes: polling filters hidden/state paths and returns a resumable cursor", async () => {
  const f = await fixture();
  try {
    Deno.mkdirSync(`${f.vault}/.hidden`);
    Deno.writeTextFileSync(`${f.vault}/.hidden/secret.md`, "secret");
    Deno.writeTextFileSync(`${f.vault}/public.md`, "visible");
    Deno.writeTextFileSync(`${f.vault}/image.png`, "image");
    Deno.writeTextFileSync(`${f.vault}/odd?.md`, "readable note");
    Deno.symlinkSync(f.config.statePath, `${f.vault}/state-alias`);
    f.hub.scanNow();
    const packet = await (await changes(request("?since=0&poll=1"))).json();
    assertEquals(
      new Set(packet.entries.map((e: { path: string }) => e.path)),
      new Set(["public.md", "image.png", "odd?.md"]),
    );
    assert(!JSON.stringify(packet).includes("secret"));
    assert(!JSON.stringify(packet).includes("pathKey"));
    assertEquals(
      await (await changes(request(`?since=${packet.next}&poll=1`))).json(),
      { entries: [], next: packet.next, conflictRevision: 0 },
    );
    await assertRejects(() => changes(request("?since=-1&poll=1")));
  } finally {
    await f.close();
  }
});

Deno.test("hub changes: SSE emits live deletion, resumes by Last-Event-ID and releases one subscription", async () => {
  const f = await fixture();
  let subscriptions = 0;
  const subscribe = f.hub.subscribe.bind(f.hub);
  f.hub.subscribe = (fn) => {
    subscriptions++;
    const dispose = subscribe(fn);
    return () => {
      subscriptions--;
      dispose();
    };
  };
  try {
    const response = await changes(
      request("", { accept: "text/event-stream" }),
    );
    const reader = response.body!.getReader();
    assertEquals(subscriptions, 1);
    assertEquals(
      await readFrame(reader),
      'event: conflicts\ndata: {"revision":0}\n\n',
    );
    await f.operations.createNote({ path: "note", content: "first" }, f.api());
    const first = await readFrame(reader);
    assert(first.includes("event: change\n"));
    assert(first.includes('"path":"note.md"'));
    const seq = JSON.parse(/data: (.+)/.exec(first)![1]).seq;
    await f.operations.deleteNote(
      "note",
      f.api(),
      undefined,
      undefined,
      undefined,
      currentBase("note"),
    );
    const deletion = await readFrame(reader);
    assert(deletion.includes('"kind":"deleted"'));
    assert(deletion.includes('"path":"note.md"'));
    await reader.cancel();
    await subscriptionsGone(() => subscriptions);
    const resumed = await changes(
      request("", {
        accept: "text/event-stream",
        "Last-Event-ID": String(seq),
      }),
    );
    const replay = resumed.body!.getReader();
    assert((await readFrame(replay)).includes("event: reset"));
    await replay.cancel();
    await subscriptionsGone(() => subscriptions);
    const poll = await (await changes(request(`?since=${seq}&poll=1`))).json();
    assertEquals(poll, {
      gap: true,
      next: f.hub.sequence(),
      conflictRevision: 0,
    });
  } finally {
    await f.close();
  }
});

Deno.test("hub changes: retained-log gaps reset SSE and polling; normal resume replays only later entries", async () => {
  const f = await fixture();
  try {
    for (const path of ["one", "two", "three"]) {
      await f.operations.createNote({ path, content: path }, f.api());
    }
    const response = await changes(
      request("", { accept: "text/event-stream", "Last-Event-ID": "2" }),
    );
    const reader = response.body!.getReader();
    const frame = await readFrame(reader);
    assert(frame.startsWith("id: 3\n"));
    assert(frame.includes('"path":"three.md"'));
    await reader.cancel();
    f.hub.store.db.exec("DELETE FROM changes WHERE seq<3");
    assertEquals(await (await changes(request("?since=0&poll=1"))).json(), {
      gap: true,
      next: 3,
      conflictRevision: 0,
    });
    const reset = await changes(
      request("?since=0", { accept: "text/event-stream" }),
    );
    const resetReader = reset.body!.getReader();
    assertEquals(
      await readFrame(resetReader),
      'id: 3\nevent: reset\ndata: {"next":3}\n\n',
    );
    await resetReader.cancel();
  } finally {
    await f.close();
  }
});

Deno.test("hub changes: read authorization is required and revoked streams disclose no later entries", async () => {
  const f = await fixture();
  const abort = new AbortController();
  try {
    const denied = await changes(request("?poll=1", {
      authorization: "Bearer invalid-token",
    }));
    assertEquals([
      denied.status,
      denied.headers.get("WWW-Authenticate"),
      await denied.json(),
    ], [401, "Bearer", {
      code: "credentials_refused",
      detail: "Invalid authentication credentials.",
    }]);
    const response = await changes(
      request("", { accept: "text/event-stream" }, abort.signal),
    );
    const reader = response.body!.getReader();
    assertEquals(
      await readFrame(reader),
      'event: conflicts\ndata: {"revision":0}\n\n',
    );
    const acl = f.identity!.acl;
    const before = acl.capture();
    acl.save({ everybody: "none", grants: before.value.grants }, before, {
      updateId: createUuid(),
      actorId: null,
    });
    Deno.writeTextFileSync(`${f.vault}/later.md`, "never disclosed");
    f.hub.scanNow();
    await disconnected(reader);
    const noAccess = await changes(request("?poll=1"));
    assertEquals([noAccess.status, await noAccess.json()], [403, {
      code: "operation_not_permitted",
      detail: "This account cannot perform that operation.",
    }]);
  } finally {
    abort.abort();
    await f.close();
  }
});

Deno.test("hub changes: metadata-only closure is emitted without a file id and both subscriptions retire", async () => {
  const f = await fixture();
  let subscriptions = 0;
  const subscribe = f.hub.subscribeConflicts.bind(f.hub);
  f.hub.subscribeConflicts = (callback) => {
    subscriptions++;
    const dispose = subscribe(callback);
    return () => {
      subscriptions--;
      dispose();
    };
  };
  try {
    const response = await changes(
      request("", { accept: "text/event-stream" }),
    );
    const reader = response.body!.getReader();
    assertEquals(subscriptions, 1);
    assertEquals(
      await readFrame(reader),
      'event: conflicts\ndata: {"revision":0}\n\n',
    );
    for (const name of ["original.md", "copy.md"]) {
      Deno.writeTextFileSync(`${f.vault}/${name}`, name);
    }
    f.hub.scanNow();
    await readFrame(reader);
    await readFrame(reader);
    f.hub.recordConflict({
      id: "pair",
      path: "original.md",
      copyPath: "copy.md",
      peer: "globnotes",
      reason: "overlapping-edits",
      state: "open",
      createdAt: "now",
      resolvedAt: null,
    });
    assertEquals(
      await readFrame(reader),
      'event: conflicts\ndata: {"revision":1}\n\n',
    );
    const seq = f.hub.sequence();
    assert(f.hub.closeConflict("pair", 1));
    assertEquals(
      await readFrame(reader),
      'event: conflicts\ndata: {"revision":2}\n\n',
    );
    assertEquals(f.hub.sequence(), seq);
    assertEquals(
      await (await changes(request(`?poll=1&since=${seq}`))).json(),
      { entries: [], next: seq, conflictRevision: 2 },
    );
    await reader.cancel();
    await subscriptionsGone(() => subscriptions);
    const resumed = await changes(
      request(`?since=${seq}`, { accept: "text/event-stream" }),
    );
    const replay = resumed.body!.getReader();
    assertEquals(
      await readFrame(replay),
      'event: conflicts\ndata: {"revision":2}\n\n',
    );
    // A policy epoch closes both the file and metadata subscriptions.
    f.lifecycle.bumpEpoch();
    f.lifecycle.notifyInvalidation("catalog");
    await disconnected(replay);
    await subscriptionsGone(() => subscriptions);
  } finally {
    await f.close();
  }
});

Deno.test("hub changes: driver metadata uses authenticated SSE/poll with independent revisions and owned cleanup", async () => {
  const f = await fixture();
  let revision = 17;
  const listeners = new Set<(revision: number) => void>();
  state.drivers = {
    revision: () => revision,
    subscribe(callback: (revision: number) => void) {
      listeners.add(callback);
      return () => {
        listeners.delete(callback);
      };
    },
  } as DriverSupervisor;
  try {
    const admin = await signIn(f.identity!.sessions, {
      username: "alice",
      password: "password",
    });
    const authorization = `Bearer ${admin.access_token}`;
    const accept = "text/event-stream";
    const stream = await changes(request("", { accept, authorization }));
    const reader = stream.body!.getReader();
    assertEquals(
      await readFrame(reader),
      'event: conflicts\ndata: {"revision":0}\n\n',
    );
    assertEquals(
      await readFrame(reader),
      'event: drivers\ndata: {"revision":17}\n\n',
    );
    assertEquals(listeners.size, 1);
    revision++;
    for (const listener of listeners) listener(revision);
    assertEquals(
      await readFrame(reader),
      'event: drivers\ndata: {"revision":18}\n\n',
    );
    assertEquals(f.hub.sequence(), 0);
    assertEquals(
      await (await changes(request("?poll=1", { authorization }))).json(),
      {
        entries: [],
        next: 0,
        conflictRevision: 0,
        driverRevision: 18,
      },
    );
    assertEquals(
      await (await changes(request("?poll=1&since=1", { authorization })))
        .json(),
      {
        gap: true,
        next: 0,
        conflictRevision: 0,
        driverRevision: 18,
      },
    );
    assertEquals(await (await changes(request("?poll=1"))).json(), {
      entries: [],
      next: 0,
      conflictRevision: 0,
    });
    f.lifecycle.bumpEpoch();
    f.lifecycle.notifyInvalidation("catalog");
    await disconnected(reader);
    await subscriptionsGone(() => listeners.size);
    const resumed = await changes(request("", { accept, authorization }));
    const replay = resumed.body!.getReader();
    await readFrame(replay);
    assertEquals(
      await readFrame(replay),
      'event: drivers\ndata: {"revision":18}\n\n',
    );
    await replay.cancel();
    await subscriptionsGone(() => listeners.size);
  } finally {
    state.drivers = null;
    await f.close();
  }
});
