// SPDX-License-Identifier: LGPL-3.0-only
/** A write that fails leaves the vault as it was (docs/hub.md "Write gate"). */
import { assertEquals } from "@std/assert";
import {
  onFullDisk,
  systemError,
  withWriteFaults,
} from "./helpers/failing_disk.ts";
import { fixtureScope } from "./helpers/fixture_scope.ts";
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
          "The server could not write 'note.md' and could not put its previous text back. The note may be damaged: check it before you save again.",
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
