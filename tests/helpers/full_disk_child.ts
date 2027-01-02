// SPDX-License-Identifier: LGPL-3.0-only
/** Writes to a vault on a disk that is really full, and prints what was seen
 * (onFullDisk in failing_disk.ts). The disk is the dev container's own small
 * memory disk. The tests that fill it are in one file, so never at once. */
import type { PathfinderRequest } from "@pathfinder/pathfinder";
import updateRoute from "../../server/api/endpoints/_/api/notes/%23...path/patch.ts";
import type { FixtureScope } from "./fixture_scope.ts";
import { fixtureScope } from "./fixture_scope.ts";
import { NEW, observedVault, OLD, refusal } from "./observed_vault.ts";

const SMALL_DISK = "/dev/shm", LARGEST = 128 * 1024 * 1024;
const LONG = NEW + "long text ".repeat(20_000);

async function smallDisk(scope: FixtureScope) {
  const directory = (await scope.acquire(
    () => Deno.makeTempDirSync({ dir: SMALL_DISK }),
    (directory) => Deno.removeSync(directory, { recursive: true }),
  )).value;
  const vaultPath = `${directory}/vault`, filler = `${directory}/filler`;
  Deno.mkdirSync(vaultPath);
  return {
    vaultPath,
    /** Use up every free block. */
    fill() {
      const file = Deno.openSync(filler, { write: true, createNew: true });
      try {
        const block = new Uint8Array(4096);
        for (let size = 0; size < LARGEST; size += block.length) {
          file.writeSync(block);
        }
        throw new Error(`${SMALL_DISK} is too large: use the dev container`);
      } catch (error) {
        if ((error as { code?: string }).code !== "ENOSPC") throw error;
      } finally {
        file.close();
      }
    },
    free: () => Deno.removeSync(filler),
  };
}

/** Call a route's own handler, as the server's router does. */
async function send(
  handler: (request: PathfinderRequest<{ path: string }>) => unknown,
  path: string,
  body: unknown,
) {
  const response = await handler({
    _raw: new Request("http://fixture/", { method: "POST" }),
    params: { path },
    query: new URLSearchParams(),
    body: {
      text: () => Promise.resolve(JSON.stringify(body)),
      form: () => Promise.resolve(body),
    },
  } as unknown as PathfinderRequest<{ path: string }>) as Response;
  return { status: response.status, body: await response.json() };
}

const SCENARIOS: Record<
  string,
  (scope: FixtureScope) => Promise<Record<string, unknown>>
> = {
  async save(scope) {
    const disk = await smallDisk(scope);
    const v = await observedVault(scope, { vaultPath: disk.vaultPath });
    const before = v.seed();
    disk.fill();
    const failure = await refusal(() => v.save(LONG));
    const after = v.state();
    v.hub.scanNow();
    const told = v.consumed();
    disk.free();
    await v.save(LONG);
    return {
      before,
      failure,
      after,
      told,
      saved: v.state().text === LONG ? "long" : v.state().text,
      toldOfSave: v.consumed(),
    };
  },
  async "http-save"(scope) {
    const disk = await smallDisk(scope);
    const v = await observedVault(scope, {
      vaultPath: disk.vaultPath,
      httpEverybody: "edit",
    });
    const before = v.seed();
    disk.fill();
    const { status, body } = await send(updateRoute, "note", {
      newContent: LONG,
      baseContent: OLD,
    });
    return {
      before,
      answer: {
        status,
        detail: body.detail,
        code: body.code,
        keys: Object.keys(body).sort(),
      },
      after: v.state(),
      told: v.consumed(),
    };
  },
};

await fixtureScope(async (scope) => {
  console.log(
    `RESULT ${JSON.stringify(await SCENARIOS[Deno.args[0]](scope))}`,
  );
});
