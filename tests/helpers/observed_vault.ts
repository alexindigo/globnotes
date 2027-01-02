// SPDX-License-Identifier: LGPL-3.0-only
import { assertRejects } from "@std/assert";
import type { DisplacementOffer } from "../../server/hub/versioning.ts";
import { OperationError } from "../../server/plugins/errors.ts";
import type { OperationFact } from "../../server/plugins/contracts.ts";
import { directoryNames } from "./directory_names.ts";
import type { FixtureScope } from "./fixture_scope.ts";
import { hubOperationsFixture } from "./hub_fixture.ts";
import { currentBase } from "./storage.ts";

export const OLD = "# Note\n\nold text\n", NEW = "# Note\n\nnew text\n";

/** Operations on one vault, and everything its consumers receive. */
export async function observedVault(
  scope: FixtureScope,
  options: { vaultPath?: string; httpEverybody?: "edit" } = {},
) {
  const offers: DisplacementOffer[] = [];
  const facts: OperationFact[] = [], syncs: OperationFact[] = [];
  const f = (await scope.acquire(
    () => hubOperationsFixture({}, { ...options, offers }),
    (f) => f.close(),
  )).value;
  f.lifecycle.onFact((fact) => facts.push(fact));
  f.lifecycle.onSync((fact) => syncs.push(fact));
  const file = `${f.vault}/note.md`;
  const state = () => {
    const { mode, uid, gid, mtime } = Deno.statSync(file);
    return {
      text: Deno.readTextFileSync(file),
      attributes: { mode, uid, gid, mtime: mtime!.getTime() },
      files: directoryNames(f.vault),
      recorded: f.hub.fileState("note.md"),
    };
  };
  return {
    ...f,
    file,
    state,
    /** An existing note, older than the test and with its own mode. */
    seed() {
      Deno.writeTextFileSync(file, OLD);
      Deno.chmodSync(file, 0o640);
      Deno.utimeSync(file, 1_700_000_000, 1_700_000_000);
      f.hub.scanNow();
      f.batches.length =
        facts.length =
        syncs.length =
        offers.length =
          0;
      return state();
    },
    save: (newContent: string) =>
      f.operations.updateNote(
        "note",
        { base: currentBase("note"), newContent },
        "none",
        f.api(),
      ),
    /** Changes, facts, sync boundaries and backup offers since `seed`. */
    consumed: () => ({
      changes: f.batches.flat().map(({ path, kind }) => `${kind} ${path}`),
      facts: facts.map(({ action }) => action),
      syncs: syncs.length,
      offers: offers.map(({ path, bytes }) => [
        path,
        bytes && new TextDecoder().decode(bytes),
      ]),
    }),
  };
}
export const NOTHING = { changes: [], facts: [], syncs: 0, offers: [] };

/** A refused operation as its caller sees it. */
export const refusal = async (operation: () => Promise<unknown>) => {
  const { status, code, message, partial } = await assertRejects(
    operation,
    OperationError,
  );
  return { status, code, message, partial };
};
