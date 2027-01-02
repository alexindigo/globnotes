// SPDX-License-Identifier: LGPL-3.0-only
/** A write that fails leaves the vault as it was (docs/hub.md "Write gate"). */
import { assertEquals, assertMatch, assertRejects } from "@std/assert";
import { encodeHex } from "@std/encoding";
import { NoteExistsError } from "../server/notes/models.ts";
import { fromFileUrl } from "@std/path";
import { isStagingName } from "../server/hub/paths.ts";
import { directoryNames } from "./helpers/directory_names.ts";
import { captureOwnedCommand, spawnOwnedChild } from "./helpers/owned_child.ts";
import { DENO } from "./helpers/process_values.ts";
import {
  onFullDisk,
  systemError,
  withLinks,
  withWriteFaults,
} from "./helpers/failing_disk.ts";
import { type FixtureScope, fixtureScope } from "./helpers/fixture_scope.ts";
import {
  NEW,
  NOTHING,
  observedVault,
  OLD,
  refusal,
} from "./helpers/observed_vault.ts";

const IO = systemError("EIO", 5);
const FULL = "The server's disk is full. Nothing was changed.";
const REFUSED = "The server could not write the file. Nothing was changed.";

Deno.test("failed writes: a save on a full disk puts the old text back and tells nobody", () =>
  fixtureScope(async (scope) => {
    const { before, failure, after, told, saved, toldOfSave } =
      await onFullDisk(scope, "save");
    assertEquals(failure, { status: 507, code: "write_failed", message: FULL });
    assertEquals(after, before);
    assertEquals(before.text, OLD);
    assertEquals(told, NOTHING);
    // With space again, one save is one change, one sync and one offer.
    assertEquals(saved, "long");
    assertEquals(toldOfSave, {
      changes: ["modified note.md"],
      facts: ["save"],
      syncs: 1,
      offers: [["note.md", OLD]],
    });
  }));

Deno.test("failed writes: the note's HTTP route answers a full disk with 507 and its message", () =>
  fixtureScope(async (scope) => {
    const { before, answer, after, told } = await onFullDisk(
      scope,
      "http-save",
    );
    assertEquals(answer, {
      status: 507,
      detail: FULL,
      code: "write_failed",
      keys: ["code", "detail", "operationId"],
    });
    assertEquals(after, before);
    assertEquals(told, NOTHING);
  }));

for (
  const [name, error, status, message] of [
    ["an I/O error", IO, 500, REFUSED],
    ["a full quota", new Error("Quota (os error 122)"), 507, FULL],
  ] as const
) {
  Deno.test(`failed writes: ${name} after a part of the text puts the old text back`, () =>
    fixtureScope(async (scope) => {
      const v = await observedVault(scope), before = v.seed();
      assertEquals(
        await withWriteFaults(
          v.file,
          [{ after: 7, error }],
          () => refusal(() => v.save(NEW)),
        ),
        { status, code: "write_failed", message, partial: undefined },
      );
      assertEquals(v.state(), before);
      v.hub.scanNow();
      assertEquals(v.consumed(), NOTHING);
    }));
}

Deno.test("failed writes: a note that can't be put back is a partial failure, recorded and offered as before", () =>
  fixtureScope(async (scope) => {
    const v = await observedVault(scope);
    v.seed();
    assertEquals(
      await withWriteFaults(
        v.file,
        [{ after: 9, error: IO }, { after: 4, error: IO }],
        () => refusal(() => v.save(NEW)),
      ),
      {
        status: 500,
        code: "operation_partial",
        message:
          "The server could not write 'note.md' and could not undo the failed write. The note may be damaged: check it before you save again.",
        partial: { completedPaths: ["note"], damaged: true },
      },
    );
    assertEquals(v.state().text, OLD.slice(0, 4));
    assertEquals(v.consumed(), {
      changes: ["modified note.md"],
      facts: ["save", "operation-error"],
      syncs: 1,
      offers: [["note.md", OLD]],
    });
  }));

Deno.test("failed writes: a renamed note whose text can't be saved keeps its old text and says what was done", () =>
  fixtureScope(async (scope) => {
    const v = await observedVault(scope);
    v.seed();
    const moved = `${v.vault}/Other.md`;
    const failure = await withWriteFaults(
      moved,
      [{ after: 7, error: IO }],
      () => refusal(() => v.save("# Other\n\nnew text\n")),
    );
    assertEquals([failure.code, failure.partial], [
      "operation_partial",
      { completedPaths: ["Other", "note"] },
    ]);
    assertEquals(Deno.readTextFileSync(moved), OLD);
    assertEquals(v.consumed().changes, ["renamed Other.md"]);
  }));

Deno.test("failed writes: a link update that can't write its first note changes nothing; a later one keeps the finished notes", () =>
  fixtureScope(async (scope) => {
    const v = await observedVault(scope);
    const text = (image: string) => `![x](${image})\n`;
    for (const name of ["a", "b"]) {
      Deno.writeTextFileSync(`${v.vault}/${name}.md`, text("old.png"));
    }
    v.seed();
    const rewrite = () =>
      refusal(() => v.operations.rewriteRefs("old.png", "new.png", v.api()));
    assertEquals(
      await withWriteFaults(
        `${v.vault}/a.md`,
        [{ after: 3, error: IO }],
        rewrite,
      ),
      {
        status: 500,
        code: "write_failed",
        message: REFUSED,
        partial: undefined,
      },
    );
    assertEquals(v.consumed(), NOTHING);
    const later = await withWriteFaults(
      `${v.vault}/b.md`,
      [{ after: 3, error: IO }],
      rewrite,
    );
    assertEquals([later.code, later.partial], [
      "operation_partial",
      { completedPaths: ["a"], failedPath: "b" },
    ]);
    assertEquals(v.consumed().changes, ["modified a.md"]);
    assertEquals(
      ["a", "b"].map((name) => Deno.readTextFileSync(`${v.vault}/${name}.md`)),
      [text("./new.png"), text("old.png")],
    );
  }));

Deno.test("failed writes: no new file is left on a full disk, and the same request works once there is space", () =>
  fixtureScope(async (scope) => {
    const seen = await onFullDisk(scope, "new-files");
    const nothing = { left: ["note.md"], told: NOTHING };
    const note = ["note.md", "other"];
    const copy = seen["conflict copy"].files.find(([name]: string[]) =>
      name !== "note.md"
    )[0];
    assertMatch(copy, /^note\.conflict-\d{8}-\d{6}-globnotes\.md$/);
    assertEquals(seen, {
      note: {
        ...nothing,
        failed: [507, FULL],
        again: [200, "saved"],
        files: [["a/b/New.md", "whole"], note],
      },
      upload: {
        ...nothing,
        failed: [507, FULL],
        again: [200, "photo.png"],
        files: [note, ["pictures/photo.png", "whole"]],
      },
      "conflict copy": {
        ...nothing,
        failed: [507, FULL],
        again: [200, "conflict"],
        files: [[copy, "whole"], note],
      },
      "sync import": {
        ...nothing,
        failed: [507, FULL],
        again: "write",
        files: [note, ["remote/Shared.md", "whole"]],
      },
    });
  }));

Deno.test("new files: a process that ends before any step leaves no file or the whole file", () =>
  fixtureScope(async (scope) => {
    const text = "first half, second half\n";
    const states: unknown[] = [];
    for (let stop = 0, ended = true; ended; stop++) {
      const vault = (await scope.acquire(
        () => Deno.makeTempDirSync(),
        (vault) => Deno.removeSync(vault, { recursive: true }),
      )).value;
      const child = (await spawnOwnedChild(scope, DENO, {
        args: [
          "run",
          "--cached-only",
          "--allow-read",
          "--allow-write",
          "--allow-env",
          fromFileUrl(
            new URL("./helpers/write_crash_child.ts", import.meta.url),
          ),
          vault,
          text,
          String(stop),
        ],
        stdin: "piped",
        stdout: "piped",
        stderr: "inherit",
      })).value;
      let output = "";
      const decoded = child.stdout.pipeThrough(new TextDecoderStream());
      for await (const chunk of decoded) {
        output += chunk;
        if (output.includes("KILL")) child.signal("SIGKILL");
      }
      const { success, signal } = await child.exited;
      ended = signal === "SIGKILL";
      assertEquals(ended || success, true);
      const calls = output.match(/(?<=CALL )\w+/g) ?? ["nothing"];
      const names = directoryNames(vault);
      states.push([
        `after ${calls.at(-1)}`,
        names.includes("new.md")
          ? Deno.readTextFileSync(`${vault}/new.md`)
          : null,
        names.filter(isStagingName).length,
      ]);
    }
    assertEquals(states, [
      ["after nothing", null, 0],
      ["after open", null, 1],
      ["after write", null, 1],
      ["after write", null, 1],
      ["after sync", null, 1],
      ["after link", text, 1],
      ["after remove", text, 0],
    ]);
  }));

const create = (v: Awaited<ReturnType<typeof observedVault>>, path: string) =>
  v.operations.createNote({ path, content: NEW }, v.api());

for (
  const [name, error] of [
    ["with hard links", undefined],
    ["without hard links", systemError("EPERM", 1)],
  ] as const
) {
  Deno.test(`new files ${name}: a name that appears meanwhile keeps its own file`, () =>
    fixtureScope(async (scope) => {
      const v = await observedVault(scope);
      v.seed();
      const file = `${v.vault}/New.md`;
      await withLinks(
        { first: () => Deno.writeTextFileSync(file, "theirs"), error },
        () => assertRejects(() => create(v, "New"), NoteExistsError),
      );
      assertEquals(directoryNames(v.vault), ["New.md", "note.md"]);
      assertEquals(Deno.readTextFileSync(file), "theirs");
      assertEquals(v.consumed(), NOTHING);
    }));
}

for (const number of [1, 18, 31, 38, 95]) {
  Deno.test(`new files: a folder that refuses hard links (os error ${number}) gets the whole file, or none`, () =>
    fixtureScope(async (scope) => {
      const v = await observedVault(scope);
      v.seed();
      const error = systemError("link refused", number);
      const file = `${v.vault}/folder/New.md`;
      await withLinks({ error }, async () => {
        assertEquals(
          await withWriteFaults(
            file,
            [{ after: 5, error: IO }],
            () => refusal(() => create(v, "folder/New")),
          ),
          {
            status: 500,
            code: "write_failed",
            message: REFUSED,
            partial: undefined,
          },
        );
        assertEquals(directoryNames(v.vault), ["note.md"]);
        assertEquals(v.consumed(), NOTHING);
        await create(v, "folder/New");
      });
      assertEquals(Deno.readTextFileSync(file), NEW);
      assertEquals(directoryNames(`${v.vault}/folder`), ["New.md"]);
      assertEquals(v.consumed(), {
        changes: ["created folder/New.md"],
        facts: ["create"],
        syncs: 1,
        offers: [],
      });
    }));
}

Deno.test("new files without hard links: a failed write removes only its own file", () =>
  fixtureScope(async (scope) => {
    const v = await observedVault(scope);
    v.seed();
    const file = `${v.vault}/New.md`;
    const replace = () => {
      Deno.writeTextFileSync(`${v.vault}/theirs`, "theirs");
      Deno.renameSync(`${v.vault}/theirs`, file);
    };
    const failure = await withLinks(
      { error: systemError("EPERM", 1) },
      () =>
        withWriteFaults(
          file,
          [{ after: 5, error: IO, first: replace }],
          () => refusal(() => create(v, "New")),
        ),
    );
    assertEquals(failure.code, "write_failed");
    assertEquals(Deno.readTextFileSync(file), "theirs");
  }));

Deno.test("new files: a link that was made although it was reported as failed is a success", () =>
  fixtureScope(async (scope) => {
    const v = await observedVault(scope);
    v.seed();
    const link = Deno.linkSync;
    await withLinks({
      first: (target) =>
        link(
          `${v.vault}/${directoryNames(v.vault).find(isStagingName)}`,
          target,
        ),
      error: new Deno.errors.AlreadyExists("File exists (os error 17)"),
    }, () => create(v, "New"));
    assertEquals(directoryNames(v.vault), ["New.md", "note.md"]);
    assertEquals(v.consumed().changes, ["created New.md"]);
  }));

Deno.test("new files: folders made for a file that failed go again; a folder with other files stays", () =>
  fixtureScope(async (scope) => {
    const v = await observedVault(scope);
    v.seed();
    const error = systemError("EPERM", 1), file = `${v.vault}/a/b/New.md`;
    const fail = (first?: () => void) =>
      withLinks({ error }, () =>
        withWriteFaults(
          file,
          [{ after: 5, error: IO, first }],
          () => refusal(() => create(v, "a/b/New")),
        ));
    Deno.mkdirSync(`${v.vault}/a`);
    assertEquals((await fail()).code, "write_failed");
    assertEquals(directoryNames(v.vault), ["a", "note.md"]);
    assertEquals(directoryNames(`${v.vault}/a`), []);
    // Another program uses the new folder before the write fails.
    const kept = await fail(() =>
      Deno.writeTextFileSync(`${v.vault}/a/b/theirs.md`, "theirs")
    );
    assertEquals(kept.code, "operation_partial");
    assertEquals(directoryNames(`${v.vault}/a/b`), ["theirs.md"]);
  }));

/** The access list as the system stores it; Deno has no call for it. */
async function accessList(scope: FixtureScope, file: string, set?: string) {
  const [write, read] = Deno.build.arch === "aarch64" ? [5, 8] : [188, 191];
  const script = set === undefined
    ? `my ($f, $a, $v) = (@ARGV, "system.posix_acl_access", "\\0" x 256);
      my $n = syscall(${read}, $f, $a, $v, 256);
      die $! if $n < 0;
      print unpack("H*", substr($v, 0, $n));`
    : `my ($f, $h, $a) = (@ARGV, "system.posix_acl_default");
      my $v = pack("H*", $h);
      syscall(${write}, $f, $a, $v, length($v), 0) == 0 or die $!;`;
  const { status, stdout, stderr } = await captureOwnedCommand(scope, "perl", {
    args: ["-e", script, file, ...(set === undefined ? [] : [set])],
  });
  assertEquals(status.success, true, stderr);
  return stdout;
}

Deno.test("new files have the mode, group and inherited access list of a file created directly", () =>
  fixtureScope(async (scope) => {
    const v = await observedVault(scope);
    v.seed();
    const plain = `${v.vault}/plain`, shared = `${v.vault}/shared`;
    for (const folder of [plain, shared]) Deno.mkdirSync(folder);
    Deno.chmodSync(shared, 0o2770);
    // Default access list: owner rwx, user 0 rwx, group r-x, mask rwx, others none.
    const entry = (tag: number, mode: number, id = 0xffffffff) => {
      const bytes = new DataView(new ArrayBuffer(8));
      bytes.setUint16(0, tag, true);
      bytes.setUint16(2, mode, true);
      bytes.setUint32(4, id, true);
      return encodeHex(new Uint8Array(bytes.buffer));
    };
    await accessList(
      scope,
      shared,
      "02000000" + entry(1, 7) + entry(2, 7, 0) + entry(4, 5) + entry(16, 7) +
        entry(32, 0),
    );
    for (const folder of ["plain", "shared"]) {
      const control = `${v.vault}/${folder}/control`;
      Deno.writeTextFileSync(control, NEW);
      await create(v, `${folder}/New`);
      const facts = async (file: string) => {
        const { mode, uid, gid, nlink } = Deno.statSync(file);
        const list = folder === "shared" ? await accessList(scope, file) : "";
        return { mode, uid, gid, nlink, list };
      };
      assertEquals(
        await facts(`${v.vault}/${folder}/New.md`),
        await facts(control),
      );
    }
  }));
