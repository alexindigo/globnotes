// SPDX-License-Identifier: LGPL-3.0-only
/** Temporary files that an interrupted write left behind (docs/hub.md "Write
 * gate") are removed when the vault starts, and are never vault content. */
import { assertEquals, assertThrows } from "@std/assert";
import { FileNotFoundError } from "../server/files/file_serving.ts";
import { driverTarget } from "../server/hub/drivers/paths.ts";
import { STAGING_PREFIX, VaultEffects } from "../server/hub/effects.ts";
import { ReservedRoots } from "../server/hub/reserved_roots.ts";
import { VaultFs, VaultRoot } from "../server/hub/vault_fs.ts";
import { createUuid } from "../shared/uuid.ts";
import { directoryTreeFiles } from "./helpers/directory_names.ts";
import { type FixtureScope, fixtureScope } from "./helpers/fixture_scope.ts";
import { vaultServicesFixture } from "./helpers/vault_services.ts";

const alpha = {
  id: createUuid(),
  name: "alpha",
  origin: "adopted",
} as const;
const withRoot = (run: (root: string, scope: FixtureScope) => Promise<void>) =>
  fixtureScope(async (scope) => {
    const root = await scope.acquire(
      () => Deno.realPathSync(Deno.makeTempDirSync()),
      (root) => Deno.removeSync(root, { recursive: true }),
    );
    await run(root.value, scope);
  });
const staging = () => `${STAGING_PREFIX}${createUuid()}`;

Deno.test("leftovers: removed at the vault's start before its scan and sync; similar names, links and other folders stay", () =>
  withRoot(async (root, scope) => {
    const vault = `${root}/alpha`, outside = `${root}/outside`;
    for (
      const folder of [
        vault,
        `${vault}/sub/deep`,
        `${vault}/.obsidian`,
        outside,
      ]
    ) Deno.mkdirSync(folder, { recursive: true });
    const write = (file: string) => {
      Deno.writeTextFileSync(file, "needle");
      return file;
    };
    const note = write(`${vault}/note.md`);
    for (const folder of ["", "/sub/deep", "/.obsidian"]) {
      write(`${vault}${folder}/${staging()}`);
    }
    // A crash after the note got its name leaves a second name for it.
    Deno.linkSync(note, `${vault}/${staging()}`);
    const kept = [
      note,
      write(`${outside}/${staging()}`),
      write(`${vault}/${STAGING_PREFIX}`),
      write(`${vault}/${STAGING_PREFIX}notes.md`),
      write(`${vault}/${staging()}.md`),
      write(`${vault}/copy of ${staging()}`),
    ];
    const link = `${vault}/${staging()}`;
    Deno.symlinkSync(note, link);
    Deno.symlinkSync(outside, `${vault}/linked`);
    const folder = `${vault}/${staging()}`;
    Deno.mkdirSync(folder);
    kept.push(link, `${vault}/linked`, write(`${folder}/inside.md`));

    const files = () =>
      directoryTreeFiles(root).map(({ path }) => path).filter((path) =>
        path.startsWith(`${vault}/`) && !path.includes("/.globnotes/") ||
        path.startsWith(outside)
      );
    const { registry, services } = vaultServicesFixture(root, scope);
    registry.register(alpha, createUuid(), 0);
    const bundle = (await services.open(alpha.id))!;
    const atStart: Record<string, string[]> = {};
    for (const owner of ["metadata", "hub", "drivers"] as const) {
      const start = bundle[owner].start.bind(bundle[owner]);
      bundle[owner].start = () => {
        atStart[owner] = files();
        start();
      };
    }
    await services.activate(alpha.id);
    const expected = kept.sort();
    assertEquals(atStart, {
      metadata: expected,
      hub: expected,
      drivers: expected,
    });
    assertEquals(files(), expected);
    assertEquals(Deno.readTextFileSync(note), "needle");
  }));

Deno.test("leftovers: a temporary file is never listed, served, indexed or synced", () =>
  withRoot(async (root, scope) => {
    Deno.mkdirSync(`${root}/alpha`);
    Deno.writeTextFileSync(`${root}/alpha/note.md`, "needle");
    const { registry, services } = vaultServicesFixture(root, scope);
    registry.register(alpha, createUuid(), 0);
    await services.open(alpha.id);
    const { hub, notes, files, indexer } = (await services.activate(alpha.id))!;
    const names = [staging(), `${staging()}.md`];
    for (const name of names) {
      Deno.writeTextFileSync(`${root}/alpha/${name}`, "needle");
    }
    hub.scanNow();
    await indexer.settle();
    assertEquals(hub.store.files().map(({ diskPath }) => diskPath), [
      "note.md",
    ]);
    assertEquals([notes.getPaths(), notes.listLevel()], [
      ["note"],
      { folders: [], notes: ["note"] },
    ]);
    assertEquals(indexer.search("needle").map(({ path }) => path), ["note"]);
    for (const name of names) {
      assertThrows(
        () => files.get(name),
        FileNotFoundError,
        `'${name}' not found.`,
      );
      assertThrows(() => driverTarget(hub, name), TypeError, "invalid_path");
    }
  }));

Deno.test("leftovers: a file that a running write is using stays until that write is done", async () => {
  const root = Deno.makeTempDirSync();
  try {
    const effects = new VaultEffects(root);
    const fs = new VaultFs(
      new VaultRoot(root, new ReservedRoots({ stateRoots: [] })),
    );
    const { path, file } = await effects.stage(root);
    file.close();
    assertEquals(fs.stagingFiles(), [Deno.realPathSync(path)]);
    // Another vault that holds this folder starts meanwhile.
    assertEquals(new VaultEffects(root).discardLeftovers([path]), []);
    assertEquals(fs.stagingFiles().length, 1);
    effects.discard(path);
    assertEquals(fs.stagingFiles(), []);
  } finally {
    Deno.removeSync(root, { recursive: true });
  }
});
