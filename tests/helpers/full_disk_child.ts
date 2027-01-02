// SPDX-License-Identifier: LGPL-3.0-only
/** Writes to a vault on a disk that is really full, and prints what was seen
 * (onFullDisk in failing_disk.ts). The disk is the dev container's own small
 * memory disk. The tests that fill it are in one file, so never at once. */
import type { PathfinderRequest } from "@pathfinder/pathfinder";
import updateRoute from "../../server/api/endpoints/_/api/notes/%23...path/patch.ts";
import createRoute from "../../server/api/endpoints/_/api/notes/post.ts";
import uploadRoute from "../../server/api/endpoints/_/api/files/post.ts";
import { DriverPeers } from "../../server/hub/drivers/peers.ts";
import { directoryNames, directoryTreeFiles } from "./directory_names.ts";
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
  /** Each way a new file is written: what is there after the failure, what
   * anyone was told, and the same request again once there is space. */
  async "new-files"(scope) {
    const disk = await smallDisk(scope);
    const v = await observedVault(scope, {
      vaultPath: disk.vaultPath,
      httpEverybody: "edit",
    });
    v.seed();
    const form = new FormData();
    form.set("file", new File([LONG], "photo.png"));
    form.set("directory", "pictures");
    const peers = new DriverPeers(v.hub.store);
    const created = peers.create("test", "Remote");
    const peer = peers.update(created.id, 1, { ...created, enabled: true });
    const answer = async (sending: ReturnType<typeof send>) => {
      const { status, body } = await sending;
      return [status, body.detail ?? body.saveResult?.status ?? body.filename];
    };
    const writers: Record<string, () => Promise<unknown>> = {
      note: () =>
        answer(send(createRoute, "", { path: "a/b/New", content: LONG })),
      upload: () => answer(send(uploadRoute, "", form)),
      "conflict copy": () =>
        answer(send(updateRoute, "note", {
          newContent: LONG,
          baseContent: "# Another text",
        })),
      "sync import": () =>
        v.operations.applyDriverImport(peer.id, [{
          path: "remote/Shared.md",
          revision: "r1",
          bytes: new TextEncoder().encode(LONG),
          expectedVersion: null,
        }]).then(
          ([{ status }]) => status,
          ({ status, message }) => [status, message],
        ),
    };
    const files = () =>
      directoryTreeFiles(v.vault).map(({ path }) => [
        path.slice(v.vault.length + 1),
        Deno.readTextFileSync(path) === LONG ? "whole" : "other",
      ]);
    const seen: Record<string, unknown> = {};
    for (const [name, write] of Object.entries(writers)) {
      disk.fill();
      const failed = await write();
      v.hub.scanNow();
      const left = directoryNames(v.vault), told = v.consumed();
      disk.free();
      const again = await write();
      seen[name] = { failed, left, told, again, files: files() };
      for (const entry of directoryNames(v.vault)) {
        Deno.removeSync(`${v.vault}/${entry}`, { recursive: true });
      }
      v.seed();
    }
    return seen;
  },
};

await fixtureScope(async (scope) => {
  console.log(
    `RESULT ${JSON.stringify(await SCENARIOS[Deno.args[0]](scope))}`,
  );
});
