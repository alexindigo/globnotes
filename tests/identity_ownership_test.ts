// SPDX-License-Identifier: LGPL-3.0-only
import { directoryNames } from "./helpers/directory_names.ts";
import { assertEquals, assertThrows } from "@std/assert";
import {
  acquireIdentityOwnership,
  IdentityOwnershipError,
} from "../server/auth/ownership.ts";
import {
  BoundFileStore,
  StoredConfigConflict,
} from "../server/config/file_store.ts";
import { identityFixture } from "./helpers/identity.ts";
import { command, DENO } from "./helpers/process.ts";
import { holdOwnedDescriptor } from "./helpers/owned_child.ts";
import { done, pending, waitUntil, watchChild } from "./helpers/wait.ts";

Deno.test("identity ownership: stable inode, nonblocking contention and release", () =>
  identityFixture((root) => {
    const owner = acquireIdentityOwnership(`${root}/new/state`);
    const file = `${root}/new/state/identity.lock`,
      ino = Deno.statSync(file).ino;
    try {
      owner.assertCurrent();
      assertThrows(
        () => acquireIdentityOwnership(`${root}/new/state`),
        IdentityOwnershipError,
      );
      assertEquals(Deno.statSync(file).mode! & 0o777, 0o600);
    } finally {
      owner.close();
    }
    owner.close();
    assertThrows(() => owner.assertCurrent(), IdentityOwnershipError);
    const next = acquireIdentityOwnership(`${root}/new/state`);
    next.close();
    assertEquals(Deno.statSync(file).ino, ino);
  }));

Deno.test("identity ownership: a real child cannot queue recovery behind the server", () =>
  identityFixture(async (root) => {
    const module = new URL("../server/auth/ownership.ts", import.meta.url).href;
    const run = () =>
      command(DENO, {
        args: [
          "eval",
          `import { acquireIdentityOwnership } from ${JSON.stringify(module)};
        try { const owner = acquireIdentityOwnership(${
            JSON.stringify(root)
          }); owner.close(); }
        catch (e) { if (e.name === 'Error' && e.message.includes('another live owner')) Deno.exit(23); throw e; }`,
        ],
        env: { TMPDIR: Deno.env.get("TMPDIR")! },
        stdout: "piped",
        stderr: "piped",
      }).output();
    const owner = acquireIdentityOwnership(root);
    try {
      assertEquals((await run()).code, 23);
    } finally {
      owner.close();
    }
    assertEquals((await run()).code, 0);
  }));

function inspectLockDescriptors(
  path: string,
  pid: number | "self",
): { fd: number; locks: string[] }[] {
  // Deno requires full permissions for /proc. Keep that observation in a
  // short-lived fixture subprocess, not in the test or server permissions.
  const listing = new URL("./helpers/directory_names.ts", import.meta.url);
  const result = command(DENO, {
    args: [
      "eval",
      String.raw`import { directoryNames } from ${JSON.stringify(listing.href)};
      const [path, pid] = Deno.args;
      const proc = '/proc/' + pid;
      const descriptors = directoryNames(proc + '/fd').flatMap(fd => {
        try {
          if (Deno.readLinkSync(proc + '/fd/' + fd) !== path) return [];
        } catch (error) {
          if (error instanceof Deno.errors.NotFound) return [];
          throw error;
        }
        const locks = Deno.readTextFileSync(proc + '/fdinfo/' + fd)
          .split('\n').filter(line => line.startsWith('lock:'));
        return [{fd: Number(fd), locks}];
      });
      console.log(JSON.stringify(descriptors));`,
      path,
      String(pid),
    ],
  }).outputSync();
  assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
  return JSON.parse(new TextDecoder().decode(result.stdout));
}

Deno.test({
  name:
    "identity ownership: ordinary exec does not inherit the lock descriptor",
  ignore: Deno.build.os !== "linux",
  fn: () =>
    identityFixture((root, scope) => {
      const owner = acquireIdentityOwnership(root);
      scope.defer(owner.close);
      assertEquals(
        inspectLockDescriptors(
          `${Deno.realPathSync(root)}/identity.lock`,
          "self",
        ),
        [],
      );
      owner.assertCurrent();
    }),
});

for (const handoff of ["close", "failed final validation"] as const) {
  Deno.test({
    name:
      `identity ownership: ${handoff} releases the lock while a child retains its descriptor`,
    ignore: Deno.build.os !== "linux",
    fn: () =>
      identityFixture((root, scope) => {
        const file = `${Deno.realPathSync(root)}/identity.lock`;
        let witnessPid: number | undefined;
        function duplicateHeldLock(fd: number, locks: string[]) {
          assertEquals(locks.length, 1);
          witnessPid = holdOwnedDescriptor(scope, fd);
          assertEquals(inspectLockDescriptors(file, witnessPid), [{
            fd: 3,
            locks,
          }]);
        }
        if (handoff === "close") {
          const owner = acquireIdentityOwnership(root);
          scope.defer(owner.close);
          const descriptors = inspectLockDescriptors(file, Deno.pid);
          assertEquals(descriptors.length, 1);
          const [{ fd, locks }] = descriptors;
          duplicateHeldLock(fd, locks);
          owner.close();
        } else {
          const unchanged = BoundFileStore.prototype.assertUnchanged;
          // Change the bytes on the same inode at the first validation after
          // lock acquisition. The real store check must reject that snapshot.
          BoundFileStore.prototype.assertUnchanged = function (snapshot) {
            if (snapshot.binding.target === file) {
              const [descriptor] = inspectLockDescriptors(file, Deno.pid);
              if (descriptor?.locks.length) {
                duplicateHeldLock(descriptor.fd, descriptor.locks);
                Deno.writeTextFileSync(file, "external edit");
              }
            }
            unchanged.call(this, snapshot);
          };
          try {
            assertThrows(
              () => acquireIdentityOwnership(root),
              StoredConfigConflict,
            );
          } finally {
            BoundFileStore.prototype.assertUnchanged = unchanged;
          }
        }
        // The fresh owner must acquire before cleanup releases the duplicate.
        // Checking fd 3 afterward proves the witness was still live and held
        // the same file, but no longer shared the previous owner's lock.
        const next = acquireIdentityOwnership(root);
        scope.defer(next.close);
        next.assertCurrent();
        if (witnessPid === undefined) {
          throw new Error("Missing descriptor witness");
        }
        assertEquals(inspectLockDescriptors(file, witnessPid), [{
          fd: 3,
          locks: [],
        }]);
      }),
  });
}

Deno.test("identity ownership: replacement and retarget retire the owner without deleting evidence", () =>
  identityFixture((root) => {
    const owner = acquireIdentityOwnership(root);
    try {
      Deno.writeTextFileSync(`${root}/replacement`, "");
      Deno.renameSync(`${root}/replacement`, `${root}/identity.lock`);
      assertThrows(() => owner.assertCurrent(), StoredConfigConflict);
    } finally {
      owner.close();
    }
    assertEquals(Deno.readTextFileSync(`${root}/identity.lock`), "");
  }));

Deno.test("identity ownership: initial contenders cannot replace the winner's locked inode", () =>
  identityFixture((root) => {
    const unchanged = BoundFileStore.prototype.assertUnchanged;
    let winner: ReturnType<typeof acquireIdentityOwnership> | undefined;
    let entered = false;
    // Hold A at its final absent-file boundary, run B through acquisition, then
    // resume A. Both contenders retain live handles until the assertion below.
    BoundFileStore.prototype.assertUnchanged = function (snapshot) {
      unchanged.call(this, snapshot);
      if (
        !entered && snapshot.raw === null &&
        directoryNames(root).some((name) => name.startsWith(".config-"))
      ) {
        entered = true;
        winner = acquireIdentityOwnership(root);
      }
    };
    let loser: ReturnType<typeof acquireIdentityOwnership> | undefined;
    try {
      assertThrows(() => {
        loser = acquireIdentityOwnership(root);
      }, IdentityOwnershipError);
      assertEquals(entered, true);
      winner!.assertCurrent();
    } finally {
      BoundFileStore.prototype.assertUnchanged = unchanged;
      loser?.close();
      winner?.close();
    }
  }));

Deno.test("identity ownership: initial publication contends with a held real child", () =>
  identityFixture(async (root) => {
    const module = new URL("../server/auth/ownership.ts", import.meta.url).href;
    const storage =
      new URL("../server/config/file_store.ts", import.meta.url).href;
    const listing =
      new URL("./helpers/directory_names.ts", import.meta.url).href;
    const child = command(DENO, {
      args: [
        "eval",
        `import { acquireIdentityOwnership } from ${JSON.stringify(module)};
        import { BoundFileStore } from ${JSON.stringify(storage)};
        import { directoryNames } from ${JSON.stringify(listing)};
        const root = ${
          JSON.stringify(root)
        }, unchanged = BoundFileStore.prototype.assertUnchanged;
        let entered = false;
        BoundFileStore.prototype.assertUnchanged = function(snapshot) {
          unchanged.call(this, snapshot);
          if (entered || snapshot.raw !== null || !directoryNames(root).some(name => name.startsWith('.config-'))) return;
          entered = true;
          Deno.writeTextFileSync(root + '/ready', '');
          if (Deno.stdin.readSync(new Uint8Array(1)) !== 1) throw new Error('missing release');
        };
        try { const owner = acquireIdentityOwnership(root); owner.close(); }
        catch (e) { if (e.message.includes('another live owner')) Deno.exit(23); throw e; }`,
      ],
      env: { TMPDIR: Deno.env.get("TMPDIR")! },
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    const writer = child.stdin.getWriter();
    let winner: ReturnType<typeof acquireIdentityOwnership> | undefined;
    try {
      await waitUntil(() => {
        try {
          Deno.statSync(`${root}/ready`);
          return done();
        } catch (e) {
          if (!(e instanceof Deno.errors.NotFound)) throw e;
          return pending("initial absence boundary");
        }
      }, {
        label: "child reaches initial lock publication",
        children: [watchChild(child)],
      });
      winner = acquireIdentityOwnership(root);
      const inode = Deno.statSync(`${root}/identity.lock`).ino;
      await writer.write(new Uint8Array([1]));
      await writer.close();
      const result = await child.output();
      assertEquals(result.code, 23, new TextDecoder().decode(result.stderr));
      assertEquals(Deno.statSync(`${root}/identity.lock`).ino, inode);
      winner.assertCurrent();
    } finally {
      winner?.close();
      try {
        await writer.close();
      } catch { /* already released */ }
      await child.status;
    }
  }));
