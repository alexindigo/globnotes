import { testMetadata, testServices } from "./helpers/environment.ts";
// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { VaultHub } from "../server/hub/hub.ts";
import { testEnvironment } from "./helpers/environment.ts";
import { done, pending, waitUntil } from "./helpers/wait.ts";
import { observeDirectoryReads } from "./helpers/directory_names.ts";
import { fixtureGate } from "./helpers/fixture_coordination.ts";
import { withPluginFixture } from "./helpers/plugin_fixture.ts";
import { bounded } from "./helpers/worker_liveness.ts";

function fixture(stateDirectory = ".globnotes", interval = "3600") {
  const root = Deno.makeTempDirSync();
  const vault = `${root}/vault`;
  Deno.mkdirSync(vault);
  const hub = new VaultHub(
    vault,
    testMetadata(`${vault}/${stateDirectory}`),
    testServices(testEnvironment({
      GLOBNOTES__HUB_SCANINTERVAL: interval,
    })).hub,
  );
  const original = Deno.watchFs;
  const watches: {
    path: string;
    recursive: boolean;
    closed: boolean;
    events: Deno.FsEvent[];
    fail(): void;
  }[] = [];
  Deno.watchFs = (target, options) => {
    const watcher = original(target, options);
    let failed = false;
    const record = {
      path: String(target),
      recursive: options?.recursive ?? true,
      closed: false,
      events: [] as Deno.FsEvent[],
      fail() {
        failed = true;
        watcher.close();
      },
    };
    watches.push(record);
    return new Proxy(watcher, {
      get(target, key) {
        if (key === "close") {
          return () => {
            record.closed = true;
            if (!failed) target.close();
          };
        }
        if (key === Symbol.asyncIterator) {
          return async function* () {
            for await (const event of target) {
              record.events.push(event);
              yield event;
            }
          };
        }
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  return {
    vault,
    hub,
    watches,
    close() {
      hub.stop();
      Deno.watchFs = original;
      Deno.removeSync(root, { recursive: true });
    },
  };
}

Deno.test("hub watcher: state writes have no covering watch or delivered events", async () => {
  const f = fixture();
  try {
    Deno.mkdirSync(`${f.vault}/notes`);
    Deno.mkdirSync(`${f.vault}/.obsidian`);
    Deno.symlinkSync(`${f.vault}/.globnotes`, `${f.vault}/state-alias`);
    f.hub.start();
    assertEquals(
      f.watches.map((watch) => [watch.path, watch.recursive]),
      [[f.vault, false], [`${f.vault}/notes`, true]],
    );
    Deno.writeTextFileSync(`${f.vault}/.globnotes/private.md`, "state");
    Deno.writeTextFileSync(`${f.vault}/top.md`, "root event");
    await waitUntil(
      () => f.hub.fileState("top.md") ? done() : pending(f.hub.sequence()),
      { label: "nonrecursive root watch publishes top-level writes" },
    );
    assertEquals(f.hub.fileState(".globnotes/private.md"), null);
    assertEquals(
      f.watches.flatMap((watch) => watch.events.flatMap((event) => event.paths))
        .filter((name) => name.startsWith(`${f.vault}/.globnotes/`)),
      [],
    );
  } finally {
    f.close();
  }
  assert(f.watches.every((watch) => watch.closed), "stop closes every watch");
});

Deno.test("hub watcher: a backslash-delimited spelling is an ordinary filename", async () => {
  const f = fixture();
  try {
    Deno.mkdirSync(`${f.vault}/notes/.globnotes`, { recursive: true });
    f.hub.start();
    const name = "notes\\.globnotes\\draft.md";
    Deno.writeTextFileSync(`${f.vault}/${name}`, "tracked");
    Deno.writeTextFileSync(`${f.vault}/notes/.globnotes/draft.md`, "private");
    await waitUntil(
      () => f.hub.fileState(name) ? done() : pending(f.hub.sequence()),
      { label: "watcher publishes the literal filename" },
    );
    assertEquals(f.hub.store.files().map(({ diskPath }) => diskPath), [name]);
  } finally {
    f.close();
  }
});

Deno.test("reserved roots: live watchers do not cover a nested metadata directory", async () => {
  const f = fixture();
  try {
    Deno.mkdirSync(`${f.vault}/child/.globnotes`, { recursive: true });
    Deno.mkdirSync(`${f.vault}/child/sub`);
    f.hub.start();
    Deno.writeTextFileSync(`${f.vault}/child/.globnotes/hub.sqlite`, "private");
    Deno.writeTextFileSync(`${f.vault}/child/sub/note.md`, "ordinary note");
    await waitUntil(
      () =>
        f.hub.fileState("child/sub/note.md")
          ? done()
          : pending(f.hub.sequence()),
      { label: "ordinary note delivered by the nested watch" },
    );
    assertEquals({
      watches: f.watches.filter((watch) => !watch.closed)
        .map((watch) => [watch.path, watch.recursive]),
      metadataEvents: f.watches.flatMap((watch) =>
        watch.events.flatMap((event) => event.paths)
      ).filter((name) => name.startsWith(`${f.vault}/child/.globnotes/`)),
      inventory: f.hub.store.files().map((file) => file.diskPath),
    }, {
      watches: [
        [f.vault, false],
        [`${f.vault}/child`, false],
        [`${f.vault}/child/sub`, true],
      ],
      metadataEvents: [],
      inventory: ["child/sub/note.md"],
    });
  } finally {
    f.close();
  }
});

Deno.test("review round 3: a split watch still delivers edits from nested ordinary dot directories", async () => {
  const f = fixture();
  try {
    Deno.mkdirSync(`${f.vault}/.obsidian`);
    Deno.mkdirSync(`${f.vault}/work/.obsidian`, { recursive: true });
    Deno.mkdirSync(`${f.vault}/work/.globnotes`);
    f.hub.start();
    assertEquals(f.watches.map(({ path, recursive }) => [path, recursive]), [
      [f.vault, false],
      [`${f.vault}/work`, false],
      [`${f.vault}/work/.obsidian`, true],
    ]);
    const file = "work/.obsidian/app.json";
    Deno.writeTextFileSync(`${f.vault}/${file}`, "{}");
    await waitUntil(
      () => f.hub.fileState(file) ? done() : pending(f.hub.sequence()),
      { label: "nested dot-directory write reaches the hub" },
    );
    assertEquals(f.hub.store.files().map((note) => note.diskPath), [file]);
  } finally {
    f.close();
  }
});

Deno.test("review round 3: periodic scans retry a failed replan and stop after it succeeds", async () => {
  const f = fixture(".globnotes", "0.05");
  let scanning = false;
  let scans = 0;
  const scanNow = f.hub.scanNow.bind(f.hub);
  f.hub.scanNow = (targets) => {
    scanning = true;
    try {
      return scanNow(targets);
    } finally {
      scanning = false;
      scans++;
    }
  };
  let replans = 0;
  let failedAt = 0;
  let armed = false;
  const restore = observeDirectoryReads({
    beforeRead(directory) {
      if (!armed || scanning || directory !== f.vault) return;
      if (++replans === 1) {
        failedAt = scans;
        throw new Deno.errors.PermissionDenied("watch plan fixture");
      }
    },
  });
  try {
    Deno.mkdirSync(`${f.vault}/work/ordinary`, { recursive: true });
    f.hub.start();
    assertEquals(f.watches.map(({ path, recursive }) => [path, recursive]), [
      [f.vault, false],
      [`${f.vault}/work`, true],
    ]);
    armed = true;
    Deno.mkdirSync(`${f.vault}/work/.globnotes`);
    await waitUntil(
      () =>
        failedAt && scans >= failedAt + 2
          ? done()
          : pending({ scans, replans }),
      { label: "two periodic scans after the watch plan failure" },
    );
    assertEquals({
      replans,
      watches: f.watches.filter(({ closed }) => !closed)
        .map(({ path, recursive }) => [path, recursive]),
    }, {
      replans: 2,
      watches: [
        [f.vault, false],
        [`${f.vault}/work`, false],
        [`${f.vault}/work/ordinary`, true],
      ],
    });
  } finally {
    restore();
    f.close();
  }
});

Deno.test("review round 4: an exited child watcher is replaced while the root watcher stays healthy", async () => {
  const f = fixture(".globnotes", "0.05");
  try {
    const work = `${f.vault}/work`;
    Deno.mkdirSync(work);
    f.hub.start();
    assertEquals(f.watches.map(({ path, recursive }) => [path, recursive]), [
      [f.vault, false],
      [work, true],
    ]);
    const [root, original] = f.watches;
    original.fail();
    await waitUntil(
      () => original.closed ? done() : pending(original.events),
      { label: "failed child watcher retired" },
    );
    const replacement = await waitUntil(
      () => f.watches[2] ? done(f.watches[2]) : pending(f.watches),
      { label: "healthy scan reinstalls the child watcher" },
    );
    assertEquals(f.watches.map(({ path, closed }) => [path, closed]), [
      [root.path, false],
      [work, true],
      [work, false],
    ]);
    const changed = `${work}/note.md`;
    Deno.writeTextFileSync(changed, "replacement watcher event");
    await waitUntil(
      () =>
        replacement.events.find((event) => event.paths.includes(changed))
          ? done()
          : pending(replacement.events),
      { label: "replacement child watcher delivers a later file event" },
    );
  } finally {
    f.close();
  }
});

Deno.test("reserved roots: a dead root watcher is reattached after recovery", async () => {
  const f = fixture(".globnotes", "0.05");
  const moved = `${f.vault}-moved`;
  try {
    f.hub.start();
    const [original] = f.watches;
    assertEquals([original.path, original.recursive], [f.vault, false]);
    Deno.renameSync(f.vault, moved);
    try {
      original.fail();
      await waitUntil(
        () => original.closed ? done() : pending(original.events),
        {
          label: "root watch retired while its path is missing",
        },
      );
      assertEquals(f.watches.map((watch) => watch.closed), [true]);
    } finally {
      Deno.renameSync(moved, f.vault);
    }
    await waitUntil(
      () => f.watches.length === 2 ? done() : pending(f.watches),
      { label: "periodic scan reattaches the root watch after recovery" },
    );
    assertEquals(
      f.watches.map((watch) => [
        watch.path,
        watch.recursive,
        watch.closed,
      ]),
      [[f.vault, false, true], [f.vault, false, false]],
    );
    const recovered = f.watches[1];
    const filename = `${f.vault}/recovered.md`;
    Deno.writeTextFileSync(filename, "after recovery");
    await waitUntil(
      () =>
        recovered.events.find((event) => event.paths.includes(filename))
          ? done()
          : pending(recovered.events),
      { label: "replacement watch delivers the post-recovery event" },
    );
  } finally {
    f.close();
  }
});

Deno.test("hub watcher: new top-level directories gain a recursive watch before later edits", async () => {
  const f = fixture();
  try {
    f.hub.start();
    Deno.mkdirSync(`${f.vault}/new/deep`, { recursive: true });
    Deno.writeTextFileSync(`${f.vault}/new/deep/live.md`, "initial");
    await waitUntil(
      () => f.hub.fileState("new/deep/live.md") ? done() : pending(f.watches),
      { label: "root event discovers new directory content" },
    );
    const before = f.hub.sequence();
    Deno.writeTextFileSync(`${f.vault}/new/deep/live.md`, "edited later");
    await waitUntil(
      () => f.hub.sequence() > before ? done() : pending(f.hub.sequence()),
      { label: "new recursive watch publishes a later nested edit" },
    );
    assert(
      f.watches.some((watch) =>
        watch.path === `${f.vault}/new` && watch.recursive && !watch.closed
      ),
    );
    assertEquals(f.hub.fileState("new/deep/live.md")?.vector, { local: 2 });
  } finally {
    f.close();
  }
});

Deno.test("hub watcher: dot-folder edits wait for the periodic scan seam", async () => {
  const f = fixture();
  try {
    Deno.mkdirSync(`${f.vault}/.obsidian`);
    Deno.writeTextFileSync(`${f.vault}/.obsidian/config.json`, "initial");
    f.hub.start();
    const before = f.hub.sequence();
    Deno.writeTextFileSync(`${f.vault}/.obsidian/config.json`, "edited later");
    // Observe beyond the 300 ms debounce; no periodic scan runs for an hour.
    await new Promise((resolve) => setTimeout(resolve, 700));
    assertEquals(f.hub.sequence(), before);
    assertEquals(
      f.watches.flatMap((watch) => watch.events.flatMap((event) => event.paths))
        .filter((name) => name.startsWith(`${f.vault}/.obsidian/`)),
      [],
    );
    f.hub.scanNow();
    assertEquals(f.hub.fileState(".obsidian/config.json")?.vector, {
      local: 2,
    });
  } finally {
    f.close();
  }
});

Deno.test("hub watcher: a directory containing configured nested state is watched non-recursively", async () => {
  const f = fixture("data/state");
  try {
    Deno.writeTextFileSync(`${f.vault}/data/note.md`, "initial");
    f.hub.start();
    assertEquals(
      f.watches.map((watch) => [watch.path, watch.recursive]),
      [[f.vault, false], [`${f.vault}/data`, false]],
      "no recursive watch may cover the directory containing state",
    );
    const before = f.hub.sequence();
    Deno.writeTextFileSync(`${f.vault}/data/state/private.md`, "state");
    // Preserve the existing observation window for excluded filesystem events.
    await new Promise((resolve) => setTimeout(resolve, 700));
    assertEquals(f.hub.sequence(), before);
    Deno.writeTextFileSync(`${f.vault}/data/note.md`, "edited later");
    await waitUntil(
      () =>
        f.hub.fileState("data/note.md")?.vector.local === 2
          ? done()
          : pending(f.hub.sequence()),
      { label: "non-recursive parent watch delivers the ordinary file edit" },
    );
    assertEquals(
      f.watches.flatMap((watch) => watch.events.flatMap((event) => event.paths))
        .filter((name) => name.startsWith(`${f.vault}/data/state/`)),
      [],
    );
    assertEquals(f.hub.fileState("data/note.md")?.vector, { local: 2 });
    assertEquals(f.hub.fileState("data/state/private.md"), null);
  } finally {
    f.close();
  }
});

Deno.test("hub watcher: removal and rename to a dot folder close directory watches", async () => {
  const f = fixture();
  try {
    Deno.mkdirSync(`${f.vault}/removed`);
    Deno.mkdirSync(`${f.vault}/renamed`);
    f.hub.start();
    for (const name of ["removed", "renamed"]) {
      assert(f.watches.some((watch) => watch.path === `${f.vault}/${name}`));
    }
    Deno.removeSync(`${f.vault}/removed`);
    Deno.renameSync(`${f.vault}/renamed`, `${f.vault}/.renamed`);
    await waitUntil(
      () =>
        f.watches.filter((watch) => watch.path !== f.vault).every((watch) =>
            watch.closed
          )
          ? done()
          : pending(f.watches),
      { label: "root events retire removed and renamed directory watches" },
    );
    assertEquals(f.watches.length, 3, "dot destination is never watched");
  } finally {
    f.close();
  }
});

Deno.test("hub watcher: replacing a directory at the same path retires the old inode watch", async () => {
  const f = fixture();
  try {
    Deno.mkdirSync(`${f.vault}/replaced`);
    f.hub.start();
    const old = f.watches.find((watch) =>
      watch.path === `${f.vault}/replaced`
    )!;
    Deno.renameSync(`${f.vault}/replaced`, `${f.vault}/.old`);
    Deno.mkdirSync(`${f.vault}/replaced/deep`, { recursive: true });
    await waitUntil(
      () =>
        old.closed &&
          f.watches.some((watch) =>
            watch !== old && watch.path === old.path && !watch.closed
          )
          ? done()
          : pending(f.watches),
      { label: "replacement directory owns a fresh recursive watch" },
    );
    Deno.writeTextFileSync(`${f.vault}/replaced/deep/new.md`, "replacement");
    await waitUntil(
      () =>
        f.hub.fileState("replaced/deep/new.md")
          ? done()
          : pending(f.hub.sequence()),
      { label: "replacement directory's nested write reaches the hub" },
    );
  } finally {
    f.close();
  }
});

Deno.test("review fixes: saving a nested note does not inspect unrelated watch trees", async () => {
  const f = fixture();
  const visited: string[] = [];
  let restore = () => {};
  try {
    Deno.mkdirSync(`${f.vault}/notes`);
    Deno.mkdirSync(`${f.vault}/unrelated/deep`, { recursive: true });
    f.hub.start();
    restore = observeDirectoryReads({
      beforeRead: (name) => visited.push(String(name)),
    });
    Deno.writeTextFileSync(`${f.vault}/notes/staged.md`, "new bytes");
    Deno.renameSync(`${f.vault}/notes/staged.md`, `${f.vault}/notes/note.md`);
    await waitUntil(
      () =>
        f.hub.fileState("notes/note.md") ? done() : pending(f.hub.sequence()),
      { label: "atomic save reached the inventory" },
    );
    assertEquals(
      visited.filter((name) => name.startsWith(`${f.vault}/unrelated`)),
      [],
    );
  } finally {
    restore();
    f.close();
  }
});

Deno.test("review fixes: an open root watcher is retired on outage and replaced after recovery", async () => {
  const f = fixture(".globnotes", "0.05");
  const moved = `${f.vault}-offline`;
  try {
    Deno.mkdirSync(`${f.vault}/notes`);
    f.hub.start();
    const original = f.watches.slice();
    assertEquals(original.map((watch) => watch.path), [
      f.vault,
      `${f.vault}/notes`,
    ]);
    Deno.renameSync(f.vault, moved);
    try {
      await waitUntil(
        () =>
          original.filter((watch) => !watch.closed).length === 0
            ? done()
            : pending(original),
        {
          label:
            "periodic scan retires still-open watches while the vault is offline",
        },
      );
      assertEquals(f.watches.length, original.length);
    } finally {
      Deno.renameSync(moved, f.vault);
    }
    await waitUntil(
      () => f.watches.length === 4 ? done() : pending(f.watches),
      { label: "healthy scan recreates root and nested watches" },
    );
    const restored = f.watches.filter((watch) => !watch.closed);
    assertEquals(restored.map((watch) => [watch.path, watch.recursive]), [
      [f.vault, false],
      [`${f.vault}/notes`, true],
    ]);
    const note = `${f.vault}/recovered.md`;
    Deno.writeTextFileSync(note, "after reattachment");
    await waitUntil(
      () =>
        restored[0].events.find((event) => event.paths.includes(note))
          ? done()
          : pending(restored[0].events),
      { label: "the new root watch observes a file created after recovery" },
    );
  } finally {
    f.close();
  }
});

Deno.test("review round 2: reserved-only events do not replace a pending watch deadline", () =>
  withPluginFixture(async ({ vault, statePath }, scope) => {
    const pendingScans = new Set<() => void>();
    const ordinaryDelivered = fixtureGate(scope);
    const sendReserved = fixtureGate(scope);
    const reservedDelivered = fixtureGate(scope);
    const finish = fixtureGate(scope);
    const original = Deno.watchFs;
    const note = `${vault}/note.md`, metadata = `${vault}/.globnotes`;
    scope.defer(() => {
      Deno.watchFs = original;
    });
    let watchStarted = false;
    Deno.watchFs = (target, options) => {
      const native = original(target, options);
      if (target === vault) watchStarted = true;
      return new Proxy(native, {
        get(watcher, key) {
          if (key === Symbol.asyncIterator) {
            return async function* () {
              yield { kind: "create", paths: [note], flag: null };
              ordinaryDelivered.resolve();
              await sendReserved.promise;
              yield { kind: "create", paths: [metadata], flag: null };
              yield {
                kind: "modify",
                paths: [`${metadata}/access.json`],
                flag: null,
              };
              reservedDelivered.resolve();
              await finish.promise;
            };
          }
          const member = Reflect.get(watcher, key);
          return typeof member === "function" ? member.bind(watcher) : member;
        },
      });
    };
    const hub = new VaultHub(
      vault,
      statePath,
      testServices(testEnvironment()).hub,
      {
        watchDelay(callback) {
          pendingScans.add(callback);
          return () => pendingScans.delete(callback);
        },
      },
    );
    scope.defer(() => hub.stop());
    try {
      hub.start();
      assert(watchStarted, "the root watcher must start before event delivery");
      Deno.writeTextFileSync(note, "visible");
      await bounded(ordinaryDelivered.promise, "ordinary watcher event");
      const [first] = pendingScans;
      assertEquals([...pendingScans], [first]);
      assertEquals(hub.fileState("note.md"), null);
      Deno.mkdirSync(metadata);
      sendReserved.resolve();
      await bounded(reservedDelivered.promise, "reserved watcher events");
      assertEquals([...pendingScans], [first]);
      pendingScans.delete(first);
      first();
      assertEquals(hub.store.files().map((file) => file.diskPath), ["note.md"]);
    } finally {
      sendReserved.resolve();
      finish.resolve();
      await finish.promise;
    }
  }));
